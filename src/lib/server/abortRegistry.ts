import { logger } from "$lib/server/logger";

/**
 * Tracks active upstream generation requests so they can be cancelled on demand.
 * Multiple controllers can be registered per conversation (for threaded/background runs),
 * each stamped with the generation it belongs to so a stop can name a single run.
 */
export class AbortRegistry {
	private static instance: AbortRegistry;

	private controllers = new Map<string, Map<AbortController, string | undefined>>();

	public static getInstance(): AbortRegistry {
		if (!AbortRegistry.instance) {
			AbortRegistry.instance = new AbortRegistry();
		}
		return AbortRegistry.instance;
	}

	public register(conversationId: string, controller: AbortController, generationId?: string) {
		const key = conversationId.toString();
		let set = this.controllers.get(key);
		if (!set) {
			set = new Map();
			this.controllers.set(key, set);
		}
		set.set(controller, generationId);
		controller.signal.addEventListener(
			"abort",
			() => {
				this.unregister(key, controller);
			},
			{ once: true }
		);
	}

	/**
	 * With a generationId only that run's controllers are aborted; without one
	 * (legacy stop requests carry no id) the whole conversation is stopped.
	 */
	public abort(conversationId: string, generationId?: string) {
		const set = this.controllers.get(conversationId);
		if (!set?.size) return;

		logger.debug({ conversationId, generationId }, "Aborting active generation via AbortRegistry");
		for (const [controller, registeredId] of set) {
			if (generationId !== undefined && registeredId !== generationId) continue;
			if (!controller.signal.aborted) {
				controller.abort();
			}
		}
		if (set.size === 0) {
			this.controllers.delete(conversationId);
		}
	}

	public unregister(conversationId: string, controller: AbortController) {
		const set = this.controllers.get(conversationId);
		if (!set) return;
		set.delete(controller);
		if (set.size === 0) {
			this.controllers.delete(conversationId);
		}
	}
}
