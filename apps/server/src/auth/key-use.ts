import { describeError, type Logger } from "../log.js";
import type { KeyStore } from "../store/key-store.js";

/**
 * Writes a key's last-used time beside the request, never in its path (#165).
 * A write that fails is logged with the error's class and code and nothing
 * else, and the request it came from has already been served. The writes
 * still in flight are held here, so the shutdown hook can wait for them
 * before the pool closes (the server registers `drain`).
 */
export interface KeyUseWriter {
	mark(id: string, now: Date): void;
	/** Resolves when every write started so far has finished, well or not. */
	drain(): Promise<void>;
}

export function createKeyUseWriter(options: {
	keys: KeyStore;
	logger: Logger;
}): KeyUseWriter {
	const pending = new Set<Promise<void>>();
	return {
		mark(id, now) {
			const write = options.keys.markKeyUsed(id, now).catch((error) => {
				options.logger.log({
					level: "warn",
					event: "key_used_write_failed",
					...describeError(error),
				});
			});
			pending.add(write);
			void write.finally(() => pending.delete(write));
		},
		async drain() {
			await Promise.all([...pending]);
		},
	};
}
