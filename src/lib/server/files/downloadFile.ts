import { error } from "@sveltejs/kit";
import type { GridFSFile } from "mongodb";
import { collections } from "$lib/server/database";
import type { Conversation } from "$lib/types/Conversation";
import type { SharedConversation } from "$lib/types/SharedConversation";
import type { MessageFile } from "$lib/types/Message";

async function streamBucketFile(file: GridFSFile): Promise<Buffer> {
	const fileStream = collections.bucket.openDownloadStream(file._id);
	return new Promise<Buffer>((resolve, reject) => {
		const chunks: Uint8Array[] = [];
		fileStream.on("data", (chunk) => chunks.push(chunk));
		fileStream.on("error", reject);
		fileStream.on("end", () => resolve(Buffer.concat(chunks)));
	});
}

export async function downloadFile(
	sha256: string,
	convId: Conversation["_id"] | SharedConversation["_id"]
): Promise<MessageFile & { type: "base64" }> {
	const fileId = collections.bucket.find({ filename: `${convId.toString()}-${sha256}` });

	const file = await fileId.next();
	if (!file) {
		error(404, "File not found");
	}
	if (file.metadata?.conversation !== convId.toString()) {
		error(403, "You don't have access to this file.");
	}

	const mime = file.metadata?.mime;
	const name = file.filename;

	const buffer = await streamBucketFile(file);

	return { type: "base64", name, value: buffer.toString("base64"), mime };
}

/**
 * metadata only, no content: what a placeholder needs to name a file that was
 * never fetched, and what the history window needs to plan around it. Missing
 * or foreign files come back undefined rather than throwing.
 */
export async function statFile(
	sha256: string,
	convId: Conversation["_id"] | SharedConversation["_id"]
): Promise<{ name: string; mime?: string; size: number } | undefined> {
	const file = await collections.bucket.find({ filename: `${convId.toString()}-${sha256}` }).next();
	if (!file) return undefined;
	if (file.metadata?.conversation !== convId.toString()) return undefined;
	return { name: file.filename, mime: file.metadata?.mime, size: file.length };
}

/**
 * downloadFile without the 404: a file that was deleted from storage must not
 * fail the whole request, the caller renders a placeholder instead.
 */
export async function tryDownloadFile(
	sha256: string,
	convId: Conversation["_id"] | SharedConversation["_id"]
): Promise<(MessageFile & { type: "base64" }) | undefined> {
	const fileId = collections.bucket.find({ filename: `${convId.toString()}-${sha256}` });

	const file = await fileId.next();
	if (!file) return undefined;
	if (file.metadata?.conversation !== convId.toString()) return undefined;

	const buffer = await streamBucketFile(file);

	return {
		type: "base64",
		name: file.filename,
		value: buffer.toString("base64"),
		mime: file.metadata?.mime,
		size: file.length,
	};
}
