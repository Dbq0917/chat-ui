import type { Message } from "$lib/types/Message";
import type { EndpointMessage } from "./endpoints";
import { statFile, tryDownloadFile } from "../files/downloadFile";
import type { ObjectId } from "mongodb";
import { withTrackioViewContext } from "$lib/utils/trackioView";
import { withPaperQuoteContext } from "$lib/utils/paper";
import { plainMentions } from "$lib/utils/mentionTokens";

export async function preprocessMessages(
	messages: Message[],
	convId: ObjectId
): Promise<EndpointMessage[]> {
	return Promise.resolve(messages)
		.then((msgs) => downloadFiles(msgs, convId))
		.then(injectTrackioViews)
		.then(stripEmptyInitialSystemMessage);
}

/**
 * Images are downloaded here: the prompt builder and the file-ref resolver need
 * their data on every request. Text and other files stay hash references with
 * just their size looked up — the prompt builder fetches only what the history
 * window keeps, and a file deleted from storage degrades to a placeholder
 * instead of failing the request with a 404.
 */
async function downloadFiles(messages: Message[], convId: ObjectId): Promise<EndpointMessage[]> {
	return Promise.all(
		messages.map<Promise<EndpointMessage>>((message) =>
			Promise.all(
				(message.files ?? []).map(async (file) => {
					if (file.type !== "hash") return file;
					if (!file.mime?.startsWith("image/")) {
						const stat = await statFile(file.value, convId);
						return stat ? { ...file, size: stat.size } : file;
					}
					const downloaded = await tryDownloadFile(file.value, convId);
					if (!downloaded) return file;
					// the bucket names a file by conversation id and hash, the message keeps the uploaded name
					return { ...downloaded, name: file.name || downloaded.name };
				})
			).then((files) => ({ ...message, files }))
		)
	);
}

function injectTrackioViews(messages: EndpointMessage[]): EndpointMessage[] {
	return messages.map((message) => {
		if (message.from !== "user") return message;
		const content = withTrackioViewContext(
			withPaperQuoteContext(plainMentions(message.content), message.paperQuotes ?? []),
			message.dashboardViews ?? []
		);
		return content === message.content ? message : { ...message, content };
	});
}

/**
 * Remove an initial system message if its content is empty/whitespace only.
 * This prevents sending an empty system prompt to any provider.
 */
function stripEmptyInitialSystemMessage(messages: EndpointMessage[]): EndpointMessage[] {
	if (!messages?.length) return messages;
	const first = messages[0];
	if (first?.from !== "system") return messages;

	const content = first?.content as unknown;
	const isEmpty = typeof content === "string" ? content.trim().length === 0 : false;

	if (isEmpty) {
		return messages.slice(1);
	}

	return messages;
}
