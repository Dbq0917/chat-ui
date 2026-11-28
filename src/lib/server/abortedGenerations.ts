// Shouldn't be needed if we dove into sveltekit internals, see https://github.com/huggingface/chat-ui/pull/88#issuecomment-1523173850

import { logger } from "$lib/server/logger";
import { collections } from "$lib/server/database";
import { onExit } from "./exitHandler";

export class AbortedGenerations {
	private static instance: AbortedGenerations;

	private abortedGenerations: Record<string, { updatedAt: Date; generationId?: string }> = {};

	private constructor() {
		// Poll every 500ms for faster abort detection (reduced from 1000ms)
		const interval = setInterval(() => this.updateList(), 500);
		onExit(() => clearInterval(interval));

		this.updateList();
	}

	public static getInstance(): AbortedGenerations {
		if (!AbortedGenerations.instance) {
			AbortedGenerations.instance = new AbortedGenerations();
		}

		return AbortedGenerations.instance;
	}

	/**
	 * A marker naming a generation only applies to that generation; a marker
	 * without one (legacy stop request) applies to every run in the conversation.
	 */
	public getAbortTime(conversationId: string, generationId?: string): Date | undefined {
		const marker = this.abortedGenerations[conversationId];
		if (!marker) return undefined;
		if (marker.generationId && generationId && marker.generationId !== generationId) {
			return undefined;
		}
		return marker.updatedAt;
	}

	private async updateList() {
		try {
			const aborts = await collections.abortedGenerations.find({}).sort({ createdAt: 1 }).toArray();

			this.abortedGenerations = Object.fromEntries(
				aborts.map((abort) => [
					abort.conversationId.toString(),
					{
						updatedAt: abort.updatedAt ?? abort.createdAt,
						...(abort.generationId ? { generationId: abort.generationId } : {}),
					},
				])
			);
		} catch (err) {
			logger.error(err, "Error updating aborted generations list");
		}
	}
}
