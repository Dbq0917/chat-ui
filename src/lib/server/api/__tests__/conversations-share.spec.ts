import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { collections, ready } from "$lib/server/database";
import { deleteMlFilesOf, writeMlFileVersion } from "$lib/server/mlFiles/store";
import { deleteStoredFilesOf } from "$lib/server/files/toolImages";
import { hashConv } from "$lib/utils/hashConv";
import type { Message } from "$lib/types/Message";
import {
	cleanupTestData,
	createTestConversation,
	createTestLocals,
	createTestUser,
} from "./testHelpers";

import { POST } from "../../../../routes/conversation/[id]/share/+server";
import { GET as GET_OUTPUT } from "../../../../routes/conversation/[id]/output/[sha256]/+server";

// The thumbnail prewarm is fire-and-forget and irrelevant to the publish contract;
// stub it so the suite stays fast and does not render fonts/resvg.
vi.mock("$lib/server/shareThumbnail/shareThumbnail", () => ({
	getShareThumbnailPng: vi.fn(async () => Buffer.from("thumbnail-png")),
	shareThumbnailPrompt: vi.fn(() => "share prompt"),
}));

// PNG signature/header prefix plus a distinct payload per image, so copies can be compared byte-for-byte.
const PNG_HEADER = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUl", "base64");
function imageBytes(index: number): Buffer {
	return Buffer.concat([
		PNG_HEADER,
		Buffer.from(`image-${index}-payload`.repeat(index + 1), "utf8"),
	]);
}

const FIVE_SHA = Array.from({ length: 5 }, (_, index) =>
	(index + 1).toString(16).padStart(64, "0")
);

async function parseJson<T>(res: Response): Promise<T> {
	return (await res.json()) as T;
}

const postShare = (locals: App.Locals, id: string) => POST({ locals, params: { id } } as never);

const readOutput = (locals: App.Locals, shareId: string, sha: string) =>
	GET_OUTPUT({
		locals,
		params: { id: shareId, sha256: sha },
		request: new Request(`http://localhost/conversation/${shareId}/output/${sha}`),
	} as never);

async function expectStatus(promise: Promise<Response>, status: number) {
	try {
		await promise;
		expect.fail("Should have thrown");
	} catch (e: unknown) {
		expect((e as { status: number }).status).toBe(status);
	}
}

/** Upload a GridFS attachment the same way `uploadFile` does: `${convId}-${sha}`. */
async function putAttachment(
	conversationId: ObjectId,
	sha: string,
	bytes: Buffer,
	mime = "image/png"
): Promise<void> {
	const upload = collections.bucket.openUploadStream(`${conversationId.toString()}-${sha}`, {
		metadata: { conversation: conversationId.toString(), mime },
	});
	await new Promise<void>((resolve, reject) => {
		upload.once("finish", () => resolve());
		upload.once("error", reject);
		upload.end(bytes);
	});
}

async function bucketFilenames(): Promise<string[]> {
	const files = await collections.bucket.find({}, { projection: { filename: 1 } }).toArray();
	return files.map((file) => file.filename);
}

async function countBucketFiles(filter: Record<string, unknown>): Promise<number> {
	return (await collections.bucket.find(filter).toArray()).length;
}

/**
 * The attachment group from conversations-files.spec.ts: five image attachments in
 * GridFS plus the versioned `train.py` / `configs/sft.yaml` virtual files.
 */
async function withSharedAttachmentConversation() {
	const user = await createTestUser();
	const messages: Message[] = [
		{ id: "msg-user-1", from: "user", content: "here are five pictures" },
		{ id: "msg-assistant-1", from: "assistant", content: "they all copied over" },
	];
	const conv = await createTestConversation(user.locals, {
		title: "Five images share",
		messages,
	});

	for (let index = 0; index < FIVE_SHA.length; index += 1) {
		await putAttachment(conv._id, FIVE_SHA[index], imageBytes(index));
	}

	await writeMlFileVersion({
		conversationId: conv._id,
		name: "train.py",
		content: "print(1)\n",
		origin: "write",
		summary: "first cut",
		attribution: { messageId: "msg-user-1", generationId: "gen-1", toolUuid: "uuid-1" },
	});
	await writeMlFileVersion({
		conversationId: conv._id,
		name: "train.py",
		content: "print(2)\n",
		origin: "edit",
		attribution: { agent: "sandbox_task" },
	});
	await writeMlFileVersion({
		conversationId: conv._id,
		name: "configs/sft.yaml",
		content: "lr: 1e-4\n",
		origin: "write",
	});

	return { user, locals: user.locals, conv, messages };
}

beforeAll(async () => {
	await ready;
});

describe.sequential("POST /conversation/[id]/share with attachments", () => {
	afterEach(async () => {
		await cleanupTestData();
		vi.restoreAllMocks();
	});

	it("returns the link only after all five copies are complete and every image reads back", async () => {
		const { locals, conv } = await withSharedAttachmentConversation();

		const res = await postShare(locals, conv._id.toString());
		expect(res.status).toBe(200);
		const { shareId } = await parseJson<{ shareId: string }>(res);
		expect(shareId).toHaveLength(7);

		const share = await collections.sharedConversations.findOne({ _id: shareId });
		expect(share).toBeTruthy();
		expect(share?.hash).toBe(await hashConv(conv));
		expect(share?.title).toBe("Five images share");
		expect(share?.messages).toHaveLength(2);

		// An anonymous reader, exactly like the first open of the shared link.
		const reader = createTestLocals();
		for (let index = 0; index < FIVE_SHA.length; index += 1) {
			const output = await readOutput(reader, shareId, FIVE_SHA[index]);
			expect(output.status).toBe(200);
			const bytes = Buffer.from(await output.arrayBuffer());
			expect(bytes).toEqual(imageBytes(index));
		}

		const copies = await collections.bucket
			.find({ filename: { $regex: `^${shareId}-` } })
			.toArray();
		expect(copies.map((file) => file.filename).sort()).toEqual(
			FIVE_SHA.map((sha) => `${shareId}-${sha}`).sort()
		);
	});

	it("returns the same share on a repeated click without a second copy set", async () => {
		const { locals, conv } = await withSharedAttachmentConversation();

		const first = await parseJson<{ shareId: string }>(
			await postShare(locals, conv._id.toString())
		);
		const secondRes = await postShare(locals, conv._id.toString());
		expect(secondRes.status).toBe(200);
		const second = await parseJson<{ shareId: string }>(secondRes);
		expect(second.shareId).toBe(first.shareId);

		const shares = await collections.sharedConversations
			.find({ hash: await hashConv(conv) })
			.toArray();
		expect(shares).toHaveLength(1);

		const shareCopies = await collections.bucket
			.find({ filename: { $regex: `^${first.shareId}-` } })
			.toArray();
		expect(shareCopies).toHaveLength(FIVE_SHA.length);
		// five originals plus five copies, nothing duplicated by the repeat click
		expect(await bucketFilenames()).toHaveLength(FIVE_SHA.length * 2);
	});

	it("coalesces concurrent clicks into one publish and one copy set", async () => {
		const { locals, conv } = await withSharedAttachmentConversation();

		const [first, second] = await Promise.all([
			postShare(locals, conv._id.toString()).then((res) => parseJson<{ shareId: string }>(res)),
			postShare(locals, conv._id.toString()).then((res) => parseJson<{ shareId: string }>(res)),
		]);

		expect(first.shareId).toBe(second.shareId);
		expect(
			await collections.sharedConversations.countDocuments({ hash: await hashConv(conv) })
		).toBe(1);
		expect(await countBucketFiles({ filename: { $regex: `^${first.shareId}-` } })).toBe(
			FIVE_SHA.length
		);
		expect(await bucketFilenames()).toHaveLength(FIVE_SHA.length * 2);
	});

	it("fails with 500 and rolls the record and every partial copy back when a copy breaks", async () => {
		const { locals, conv } = await withSharedAttachmentConversation();

		const downloadSpy = vi
			.spyOn(collections.bucket, "openDownloadStream")
			.mockImplementationOnce(() => {
				throw new Error("simulated copy failure");
			});

		try {
			await expectStatus(postShare(locals, conv._id.toString()), 500);
		} finally {
			downloadSpy.mockRestore();
		}

		expect(
			await collections.sharedConversations.countDocuments({ hash: await hashConv(conv) })
		).toBe(0);

		const filenames = await bucketFilenames();
		expect(filenames).toHaveLength(FIVE_SHA.length);
		expect(filenames.every((filename) => filename.startsWith(`${conv._id}-`))).toBe(true);
	});

	it("succeeds on retry after a rolled-back failure and still produces exactly one share", async () => {
		const { locals, conv } = await withSharedAttachmentConversation();

		const downloadSpy = vi
			.spyOn(collections.bucket, "openDownloadStream")
			.mockImplementationOnce(() => {
				throw new Error("simulated copy failure");
			});
		await expectStatus(postShare(locals, conv._id.toString()), 500);
		downloadSpy.mockRestore();

		const res = await postShare(locals, conv._id.toString());
		expect(res.status).toBe(200);
		const { shareId } = await parseJson<{ shareId: string }>(res);

		expect(
			await collections.sharedConversations.countDocuments({ hash: await hashConv(conv) })
		).toBe(1);
		expect(await countBucketFiles({ filename: { $regex: `^${shareId}-` } })).toBe(FIVE_SHA.length);

		const reader = createTestLocals();
		for (const sha of FIVE_SHA) {
			const output = await readOutput(reader, shareId, sha);
			expect(output.status).toBe(200);
		}
	});

	it("keeps the published snapshot independent of later adds and the original deletion", async () => {
		const { locals, conv, messages } = await withSharedAttachmentConversation();

		const { shareId } = await parseJson<{ shareId: string }>(
			await postShare(locals, conv._id.toString())
		);
		const published = await collections.sharedConversations.findOne({ _id: shareId });
		expect(published).toBeTruthy();

		// After the share is out: the owner adds a sixth attachment and a message...
		const addedSha = "a".repeat(64);
		await putAttachment(conv._id, addedSha, imageBytes(9));
		await collections.conversations.updateOne(
			{ _id: conv._id },
			{ $push: { messages: { id: "msg-later", from: "user", content: "after sharing" } } }
		);

		// ...then deletes the whole original conversation through the same cleanup
		// the DELETE /api/v2/conversations/[id] route runs.
		await collections.conversations.deleteOne({ _id: conv._id });
		await deleteMlFilesOf([conv._id]);
		await deleteStoredFilesOf([conv._id]);

		// The share record is the frozen snapshot from publish time.
		const stillPublished = await collections.sharedConversations.findOne({ _id: shareId });
		expect(stillPublished?.messages).toEqual(messages);
		expect(stillPublished?.messages).toHaveLength(2);

		// All five shared copies survived the original's deletion and still serve.
		const reader = createTestLocals();
		for (let index = 0; index < FIVE_SHA.length; index += 1) {
			const output = await readOutput(reader, shareId, FIVE_SHA[index]);
			expect(output.status).toBe(200);
			expect(Buffer.from(await output.arrayBuffer())).toEqual(imageBytes(index));
		}

		// The later-added attachment was never part of the share...
		expect(await countBucketFiles({ filename: `${shareId}-${addedSha}` })).toBe(0);
		// ...and the share still owns exactly its five copies.
		expect(await countBucketFiles({ filename: { $regex: `^${shareId}-` } })).toBe(FIVE_SHA.length);
	});

	it("reuses the conversations-files attachment group without disturbing the owner files", async () => {
		const { locals, conv } = await withSharedAttachmentConversation();
		const { shareId } = await parseJson<{ shareId: string }>(
			await postShare(locals, conv._id.toString())
		);

		// The versioned virtual files from conversations-files.spec.ts stay owned by
		// the original conversation and are untouched by publishing the share.
		const rows = await collections.mlFiles
			.find({ conversationId: conv._id, name: "train.py" })
			.sort({ version: -1 })
			.toArray();
		expect(rows.map((row) => row.version)).toEqual([2, 1]);
		expect(rows[0]?.content).toBe("print(2)\n");

		// The share link itself serves the image attachment group.
		const reader = createTestLocals();
		for (const sha of FIVE_SHA) {
			expect((await readOutput(reader, shareId, sha)).status).toBe(200);
		}
	});

	it("throws 404 for another user's conversation and for a missing conversation", async () => {
		const { conv } = await withSharedAttachmentConversation();
		const other = await createTestUser();
		await expectStatus(postShare(other.locals, conv._id.toString()), 404);
		await expectStatus(postShare(createTestLocals(), new ObjectId().toString()), 404);
	});

	it("publishes a text-only conversation with zero attachments", async () => {
		const user = await createTestUser();
		const conv = await createTestConversation(user.locals, {
			title: "No files",
			messages: [{ id: "msg-1", from: "user", content: "just text" }] as Message[],
		});

		const res = await postShare(user.locals, conv._id.toString());
		expect(res.status).toBe(200);
		const { shareId } = await parseJson<{ shareId: string }>(res);
		expect(shareId).toHaveLength(7);
		expect(await countBucketFiles({ filename: { $regex: `^${shareId}-` } })).toBe(0);

		const repeat = await parseJson<{ shareId: string }>(
			await postShare(user.locals, conv._id.toString())
		);
		expect(repeat.shareId).toBe(shareId);
	});
});
