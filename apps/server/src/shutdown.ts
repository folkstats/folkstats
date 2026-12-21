import { describeError, type Logger } from "./log.js";

/**
 * The shutdown hook. Code that holds something to drain registers a named
 * handler when it starts, for example a buffer or a job loop. On SIGTERM or
 * SIGINT the server stops accepting connections and then runs each handler
 * once, in reverse order of registration, so what was set up first is torn
 * down last. The database pool is registered first for that reason.
 *
 * A second signal runs nothing again. A time limit covers the whole run, and
 * when it passes the process exits with code 1 whatever is still pending.
 */

export type Signal = "SIGTERM" | "SIGINT";

export interface ShutdownOptions {
	logger: Logger;
	/** Stops the listener, and resolves when it has closed. */
	stopAccepting: () => Promise<void>;
	/** Ends the process. Injected so a test never kills itself. */
	exit: (code: number) => void;
	timeoutMs: number;
}

export interface Shutdown {
	register(name: string, handler: () => void | Promise<void>): void;
	run(signal: Signal): Promise<void>;
	/** Runs on the first SIGTERM or SIGINT on `target`, and not again. */
	listen(target: { on(signal: Signal, handler: () => void): unknown }): void;
}

export function createShutdown(options: ShutdownOptions): Shutdown {
	const { logger } = options;
	const handlers: { name: string; run: () => void | Promise<void> }[] = [];
	let started = false;

	async function run(signal: Signal): Promise<void> {
		if (started) {
			logger.log({ level: "warn", event: "shutdown_repeated", signal });
			return;
		}
		started = true;
		logger.log({ level: "info", event: "shutdown_started", signal });

		const timer = setTimeout(() => {
			logger.log({ level: "error", event: "shutdown_forced" });
			options.exit(1);
		}, options.timeoutMs);
		timer.unref();

		let failed = false;
		try {
			await options.stopAccepting();
			for (const handler of [...handlers].reverse()) {
				try {
					await handler.run();
					logger.log({
						level: "info",
						event: "shutdown_handler_done",
						handler: handler.name,
					});
				} catch (error) {
					failed = true;
					// The class and the code only. A driver message can hold values.
					logger.log({
						level: "error",
						event: "shutdown_handler_failed",
						handler: handler.name,
						...describeError(error),
					});
				}
			}
		} catch (error) {
			failed = true;
			logger.log({
				level: "error",
				event: "shutdown_handler_failed",
				handler: "stop accepting",
				...describeError(error),
			});
		}
		clearTimeout(timer);
		logger.log({ level: failed ? "error" : "info", event: "shutdown_done" });
		options.exit(failed ? 1 : 0);
	}

	return {
		register(name, handler) {
			if (started) {
				throw new Error("Shutdown has started. A handler cannot be added.");
			}
			handlers.push({ name, run: handler });
		},
		run,
		listen(target) {
			target.on("SIGTERM", () => void run("SIGTERM"));
			target.on("SIGINT", () => void run("SIGINT"));
		},
	};
}
