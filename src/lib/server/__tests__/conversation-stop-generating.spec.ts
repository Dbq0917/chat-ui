import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

import { collections, ready } from "$lib/server/database";
import { AbortRegistry } from "$lib/server/abortRegistry";
import { enqueueInput } from "$lib/server/queuedInputs/store";
import {
	cleanupTestData,
	createTestConversation,
	createTestLocals,
	createTestUser,
} from "$lib/server/api/__tests__/testHelpers";
import { POST } from "../../../routes/conversation/[id]/stop-generating/+server";

// `collections` is undefined until the database IIFE resolves.
beforeAll(async () => {
	await ready;
});

describe.sequential("POST /conversation/[id]/stop-generating", () => {
	afterEach(async () => {
		vi.restoreAllMocks();
		await collections.queuedInputs.deleteMany({});
		await cleanupTestData();
	});

	it(
		"creates abort marker and aborts active registry controllers",
		{ timeout: 30000 },
		async () => {
			const { locals } = await createTestUser();
			const conversation = await createTestConversation(locals);
			const abortSpy = vi.spyOn(AbortRegistry.getInstance(), "abort");

			const response = await POST({
				params: { id: conversation._id.toString() },
				locals,
			} as never);

			expect(response.status).toBe(200);
			expect(abortSpy).toHaveBeenCalledWith(conversation._id.toString());

			const marker = await collections.abortedGenerations.findOne({
				conversationId: conversation._id,
			});
			expect(marker).not.toBeNull();
			expect(marker?.createdAt).toBeInstanceOf(Date);
			expect(marker?.updatedAt).toBeInstanceOf(Date);
		}
	);

	it("stores the stop point from the request body on the marker", async () => {
		const { locals } = await createTestUser();
		const conversation = await createTestConversation(locals);
		const generationId = "22222222-2222-4222-8222-222222222222";

		const response = await POST({
			params: { id: conversation._id.toString() },
			locals,
			request: new Request("http://localhost/stop-generating", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ generationId, seenContentLength: 1234 }),
			}),
		} as never);

		expect(response.status).toBe(200);
		const marker = await collections.abortedGenerations.findOne({
			conversationId: conversation._id,
		});
		expect(marker?.generationId).toBe(generationId);
		expect(marker?.seenContentLength).toBe(1234);
	});

	it("aborts only the controllers registered for the stopped generation", async () => {
		const { locals } = await createTestUser();
		const conversation = await createTestConversation(locals);
		const key = conversation._id.toString();
		const generationId = "33333333-3333-4333-8333-333333333333";
		const otherGenerationId = "44444444-4444-4444-8444-444444444444";
		const registry = AbortRegistry.getInstance();
		const stopped = new AbortController();
		const kept = new AbortController();
		registry.register(key, stopped, generationId);
		registry.register(key, kept, otherGenerationId);

		try {
			const response = await POST({
				params: { id: key },
				locals,
				request: new Request("http://localhost/stop-generating", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ generationId, seenContentLength: 10 }),
				}),
			} as never);

			expect(response.status).toBe(200);
			expect(stopped.signal.aborted).toBe(true);
			expect(kept.signal.aborted).toBe(false);
		} finally {
			registry.unregister(key, stopped);
			registry.unregister(key, kept);
		}
	});

	it("without a generation id falls back to aborting the whole conversation", async () => {
		const { locals } = await createTestUser();
		const conversation = await createTestConversation(locals);
		const key = conversation._id.toString();
		const registry = AbortRegistry.getInstance();
		const first = new AbortController();
		const second = new AbortController();
		registry.register(key, first, "55555555-5555-4555-8555-555555555555");
		registry.register(key, second, "66666666-6666-4666-8666-666666666666");

		try {
			await POST({ params: { id: key }, locals } as never);
			expect(first.signal.aborted).toBe(true);
			expect(second.signal.aborted).toBe(true);
		} finally {
			registry.unregister(key, first);
			registry.unregister(key, second);
		}
	});

	it("cancels only the queued inputs the stopping page named", async () => {
		const { locals } = await createTestUser();
		const conversation = await createTestConversation(locals);
		const mine = await enqueueInput({
			conversationId: conversation._id,
			text: "from this tab",
			source: "web",
		});
		const otherTabs = await enqueueInput({
			conversationId: conversation._id,
			text: "from another tab",
			source: "web",
		});

		const response = await POST({
			params: { id: conversation._id.toString() },
			locals,
			request: new Request("http://localhost/stop-generating", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ queuedInputIds: [mine._id.toString()] }),
			}),
		} as never);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ cancelledQueuedInputs: [mine._id.toString()] });
		expect(
			await collections.queuedInputs.findOne({ _id: mine._id }).then((row) => row?.status)
		).toBe("cancelled");
		expect(
			await collections.queuedInputs.findOne({ _id: otherTabs._id }).then((row) => row?.status)
		).toBe("queued");
	});

	it("without queued input ids falls back to cancelling the whole queue", async () => {
		const { locals } = await createTestUser();
		const conversation = await createTestConversation(locals);
		const first = await enqueueInput({
			conversationId: conversation._id,
			text: "one",
			source: "web",
		});
		const second = await enqueueInput({
			conversationId: conversation._id,
			text: "two",
			source: "web",
		});

		const response = await POST({
			params: { id: conversation._id.toString() },
			locals,
		} as never);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			cancelledQueuedInputs: [first._id.toString(), second._id.toString()],
		});
	});

	it("ignores malformed stop-point bodies but still records the stop", async () => {
		const { locals } = await createTestUser();
		const conversation = await createTestConversation(locals);

		const response = await POST({
			params: { id: conversation._id.toString() },
			locals,
			request: new Request("http://localhost/stop-generating", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ generationId: "not-a-uuid", seenContentLength: -5 }),
			}),
		} as never);

		expect(response.status).toBe(200);
		const marker = await collections.abortedGenerations.findOne({
			conversationId: conversation._id,
		});
		expect(marker).not.toBeNull();
		expect(marker?.generationId).toBeUndefined();
		expect(marker?.seenContentLength).toBeUndefined();
	});

	it("updates updatedAt while preserving createdAt on repeated stop", async () => {
		const { locals } = await createTestUser();
		const conversation = await createTestConversation(locals);

		await POST({
			params: { id: conversation._id.toString() },
			locals,
		} as never);
		const firstMarker = await collections.abortedGenerations.findOne({
			conversationId: conversation._id,
		});

		await new Promise((resolve) => setTimeout(resolve, 5));

		await POST({
			params: { id: conversation._id.toString() },
			locals,
		} as never);
		const secondMarker = await collections.abortedGenerations.findOne({
			conversationId: conversation._id,
		});

		expect(firstMarker).not.toBeNull();
		expect(secondMarker).not.toBeNull();
		expect(secondMarker?.createdAt.getTime()).toBe(firstMarker?.createdAt.getTime());
		expect(secondMarker?.updatedAt.getTime()).toBeGreaterThan(
			firstMarker?.updatedAt.getTime() ?? 0
		);
	});

	it("throws 404 when conversation is not found", async () => {
		const { locals } = await createTestUser();
		const missingId = new ObjectId().toString();

		try {
			await POST({
				params: { id: missingId },
				locals,
			} as never);
			expect.fail("Expected 404 error");
		} catch (e: unknown) {
			expect((e as { status: number }).status).toBe(404);
		}
	});

	it("throws 401 for unauthenticated requests", async () => {
		const locals = createTestLocals({ user: undefined, sessionId: undefined });

		try {
			await POST({
				params: { id: new ObjectId().toString() },
				locals,
			} as never);
			expect.fail("Expected 401 error");
		} catch (e: unknown) {
			expect((e as { status: number }).status).toBe(401);
		}
	});
});
