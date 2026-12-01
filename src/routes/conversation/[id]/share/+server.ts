import { authCondition } from "$lib/server/auth";
import { config } from "$lib/server/config";
import { collections } from "$lib/server/database";
import { logger } from "$lib/server/logger";
import { createConversationShare } from "$lib/server/share/publishShare";
import {
	getShareThumbnailPng,
	shareThumbnailPrompt,
} from "$lib/server/shareThumbnail/shareThumbnail";
import type { SharedConversation } from "$lib/types/SharedConversation";
import { error } from "@sveltejs/kit";
import { ObjectId } from "mongodb";

// Render the social-preview thumbnail as soon as the share link exists, off
// the response path: link unfurlers (Slack, iMessage, ...) typically fetch
// the og:image within seconds of the link being created, and rendering it
// here means they hit the cache instead of paying for a fresh render.
function prewarmShareThumbnail(shared: SharedConversation): void {
	getShareThumbnailPng({
		prompt: shareThumbnailPrompt(shared),
		isHuggingChat: config.isHuggingChat,
		appName: config.PUBLIC_APP_NAME,
	}).catch((err) => logger.warn({ err }, "Failed to prewarm share thumbnail"));
}

export async function POST({ params, locals }) {
	const conversation = await collections.conversations.findOne({
		_id: new ObjectId(params.id),
		...authCondition(locals),
	});

	if (!conversation) {
		error(404, "Conversation not found");
	}

	// createConversationShare waits for every attachment copy to finish and rolls
	// the partial publish back on failure, so the link below is always complete.
	let shared: SharedConversation;
	try {
		shared = await createConversationShare(conversation);
	} catch (err) {
		logger.error({ err, conversationId: params.id }, "Failed to publish conversation share");
		error(500, "Failed to create share link");
	}

	prewarmShareThumbnail(shared);

	return new Response(
		JSON.stringify({
			shareId: shared._id,
		}),
		{ headers: { "Content-Type": "application/json" } }
	);
}
