import { pipeline } from "node:stream/promises";
import { MongoServerError, type ObjectId } from "mongodb";
import { nanoid } from "nanoid";
import { collections } from "$lib/server/database";
import { logger } from "$lib/server/logger";
import { hashConv } from "$lib/utils/hashConv";
import type { Conversation } from "$lib/types/Conversation";
import type { SharedConversation } from "$lib/types/SharedConversation";

/** mongo duplicate key error code (the hash index on sharedConversations is unique) */
const DUPLICATE_KEY = 11000;

/**
 * Hashes are computed from the immutable message content, so an unchanged
 * conversation always maps to the same share. Concurrent publishes for one
 * hash coalesce here: a double click must never copy the attachments twice.
 */
const inFlightShares = new Map<string, Promise<SharedConversation>>();

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Copy every GridFS attachment of `sourceConversationId` into the share's own
 * `${shareId}-` namespace. Each copy is awaited through the stream pipeline so
 * the upload is fully flushed (file document plus chunks) before it counts.
 * Resolves with the number of attachments copied; rejects with the first copy
 * failure after every copy has settled, so callers can roll the whole publish
 * back instead of leaving a half-copied snapshot behind.
 */
export async function copyConversationAttachments(
	sourceConversationId: ObjectId | string,
	shareId: string
): Promise<number> {
	const sourcePrefix = `${sourceConversationId.toString()}-`;
	const files = await collections.bucket
		.find({ filename: { $regex: `^${escapeRegExp(sourcePrefix)}` } })
		.toArray();

	// Every upload stream mints its GridFS file/chunk id up front; tracking them
	// lets a failed publish remove partial chunks even when no files document was
	// inserted yet.
	const uploadIds: ObjectId[] = [];

	const results = await Promise.allSettled(
		files.map(async (file) => {
			const targetFilename = file.filename.replace(sourcePrefix, `${shareId}-`);
			// copy by downloading and re-uploading; pipeline waits for the upload
			// to finish and destroys both streams if either side fails
			const downloadStream = collections.bucket.openDownloadStream(file._id);
			const uploadStream = collections.bucket.openUploadStream(targetFilename, {
				metadata: { ...file.metadata, conversation: shareId },
			});
			uploadIds.push(uploadStream.id);
			await pipeline(downloadStream, uploadStream);
		})
	);

	const firstFailure = results.find(
		(result): result is PromiseRejectedResult => result.status === "rejected"
	);
	if (firstFailure) {
		// The whole publish is aborted: drop every copy this attempt opened,
		// including the ones that had already finished.
		await Promise.all(
			uploadIds.map((id) =>
				collections.bucket.delete(id).catch((err) => {
					logger.warn(
						{ err, shareId, fileId: id.toString() },
						"Failed to delete partial share copy"
					);
				})
			)
		);
		throw firstFailure.reason;
	}
	return files.length;
}

/** Delete every GridFS object under a share prefix; `bucket.delete` removes its chunks too. */
export async function deleteShareAttachments(shareId: string): Promise<void> {
	const files = await collections.bucket
		.find({ filename: { $regex: `^${escapeRegExp(`${shareId}-`)}` } })
		.toArray();
	await Promise.all(files.map((file) => collections.bucket.delete(file._id)));
}

/** Remove a failed publish's record (if any) together with every copy it wrote. */
async function rollbackPublish(shareId: string): Promise<void> {
	await collections.sharedConversations.deleteOne({ _id: shareId }).catch((err) => {
		logger.warn({ err, shareId }, "Failed to remove shared conversation during rollback");
	});
	await deleteShareAttachments(shareId).catch((err) => {
		logger.warn({ err, shareId }, "Failed to remove copied attachments during rollback");
	});
}

function isDuplicateKeyError(err: unknown): boolean {
	return err instanceof MongoServerError && err.code === DUPLICATE_KEY;
}

async function publishNewShare(
	conversation: Conversation,
	hash: string
): Promise<SharedConversation> {
	// The id is minted up front because copies are stored under its prefix, but
	// the share record is inserted only after every copy has completed: the
	// link is handed to the page only when the snapshot is fully readable.
	const shareId = nanoid(7);

	try {
		await copyConversationAttachments(conversation._id, shareId);

		const shared: SharedConversation = {
			_id: shareId,
			hash,
			createdAt: new Date(),
			updatedAt: new Date(),
			rootMessageId: conversation.rootMessageId,
			messages: conversation.messages,
			title: conversation.title,
			model: conversation.model,
			preprompt: conversation.preprompt,
		};

		try {
			await collections.sharedConversations.insertOne(shared);
		} catch (err) {
			if (!isDuplicateKeyError(err)) throw err;
			// A racing publish (another request or process) already committed the
			// same hash. Discard this attempt's copies and return the winner so
			// the hash never points at two share id's.
			await deleteShareAttachments(shareId);
			const winner = await collections.sharedConversations.findOne({ hash });
			if (winner) return winner;
			throw err;
		}

		return shared;
	} catch (err) {
		await rollbackPublish(shareId);
		throw err;
	}
}

/**
 * Publish a share snapshot for a conversation.
 *
 * - An existing share for the same message hash is returned as-is: the record
 *   only exists once its attachment copies are complete, so hash hits never
 *   hand back a half-copied share.
 * - Concurrent calls with the same hash share one in-flight publish.
 * - Any failure before the record is committed rolls the partial copies (and
 *   any record) back, leaving no share behind for a retry to collide with.
 *
 * The returned document embeds the conversation's messages by value and the
 * attachments live under the share id's own GridFS prefix, so later edits or
 * deletions of the original conversation do not affect the published share.
 */
export async function createConversationShare(
	conversation: Conversation
): Promise<SharedConversation> {
	const hash = await hashConv(conversation);

	const existingShare = await collections.sharedConversations.findOne({ hash });
	if (existingShare) {
		return existingShare;
	}

	const pending = inFlightShares.get(hash);
	if (pending) {
		return pending;
	}

	const publish = publishNewShare(conversation, hash).finally(() => {
		inFlightShares.delete(hash);
	});
	inFlightShares.set(hash, publish);
	return publish;
}
