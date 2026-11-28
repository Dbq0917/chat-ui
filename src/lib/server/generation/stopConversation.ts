import { authCondition } from "$lib/server/auth";
import { collections } from "$lib/server/database";
import { AbortRegistry } from "$lib/server/abortRegistry";
import {
	MAX_QUEUED_INPUTS,
	cancelAllQueuedInputs,
	cancelQueuedInputs,
} from "$lib/server/queuedInputs/store";
import { error } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { z } from "zod";

const stopPointSchema = z.object({
	generationId: z.string().uuid(),
	seenContentLength: z.number().int().nonnegative(),
});

// A stop from a current client also names the queued inputs its own page is
// holding, so only those are taken back — another tab's queue survives.
const stopBodySchema = stopPointSchema.partial().extend({
	queuedInputIds: z
		.array(z.string().refine((id) => ObjectId.isValid(id)))
		.max(MAX_QUEUED_INPUTS * 2)
		.optional(),
});

/**
 * Ideally, we'd be able to detect the client-side abort, see https://github.com/huggingface/chat-ui/pull/88#issuecomment-1523173850
 */
export async function stopConversation({
	params,
	locals,
	request,
}: {
	params: { id: string };
	locals: App.Locals;
	request: Request;
}) {
	if (!locals.user && !locals.sessionId) {
		error(401, "Unauthorized");
	}

	const conversationId = new ObjectId(params.id);

	const conversation = await collections.conversations.findOne({
		_id: conversationId,
		...authCondition(locals),
	});

	if (!conversation) {
		error(404, "Conversation not found");
	}

	// Optional stop body from the stopping client (see AbortedGeneration).
	// Parsed leniently: a stop must succeed even with a missing or malformed
	// body (legacy clients send none), and those get the conversation-wide stop.
	let stopBody: z.infer<typeof stopBodySchema> | undefined;
	try {
		stopBody = stopBodySchema.parse(await request.json());
	} catch {
		stopBody = undefined;
	}
	const stopPoint =
		stopBody?.generationId !== undefined && stopBody?.seenContentLength !== undefined
			? { generationId: stopBody.generationId, seenContentLength: stopBody.seenContentLength }
			: undefined;

	// cancelled before the abort since an ending turn starts whatever is still queued
	const cancelledQueuedInputs =
		stopBody?.queuedInputIds !== undefined
			? await cancelQueuedInputs(
					conversationId,
					stopBody.queuedInputIds.map((id) => new ObjectId(id))
				)
			: await cancelAllQueuedInputs(conversationId);
	await abortRunningTurn(conversationId, stopPoint);

	return Response.json({ cancelledQueuedInputs });
}

export async function abortRunningTurn(
	conversationId: ObjectId,
	stopPoint?: z.infer<typeof stopPointSchema>
): Promise<void> {
	// Write the marker before aborting the in-process registry so a finalize
	// triggered by a same-pod abort always finds the stop point on it.
	await collections.abortedGenerations.updateOne(
		{ conversationId },
		{
			$set: { updatedAt: new Date(), ...stopPoint },
			$setOnInsert: { createdAt: new Date() },
		},
		{ upsert: true }
	);

	const registry = AbortRegistry.getInstance();
	const key = conversationId.toString();
	// a stop naming its generation leaves the conversation's other runs alone
	if (stopPoint?.generationId !== undefined) {
		registry.abort(key, stopPoint.generationId);
	} else {
		registry.abort(key);
	}
}
