import { describeError, type Logger } from "../log.js";
import type { StripeSecretStore } from "../store/stripe-secret-store.js";

/**
 * Writes the time of a signature that matched no held secret beside the
 * webhook's answer, never in its path (review of #42), as the key's
 * last-used time is written (#165). The answer does not wait, so it takes as
 * long whether a site holds a secret or not. A write that fails is logged
 * with the error's class and code and nothing else. The writes still in
 * flight are held here, so the shutdown hook can wait for them before the
 * pool closes (the server registers `drain`).
 *
 * The store writes a row at most once a minute unless a verified delivery
 * came in between, so a stranger who keeps posting changes one row a minute
 * at most for each site.
 */
export interface StripeFailureWriter {
	mark(siteId: string, at: Date): void;
	/** Resolves when every write started so far has finished, well or not. */
	drain(): Promise<void>;
}

export function createStripeFailureWriter(options: {
	secrets: Pick<StripeSecretStore, "markFailed">;
	logger: Logger;
}): StripeFailureWriter {
	const pending = new Set<Promise<void>>();
	return {
		mark(siteId, at) {
			const write = options.secrets.markFailed(siteId, at).catch((error) => {
				options.logger.log({
					level: "warn",
					event: "stripe_failure_write_failed",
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
