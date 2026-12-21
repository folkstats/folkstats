import { describeError, type Logger } from "./log.js";

/**
 * An error outside any request, such as a driver error from background work,
 * would otherwise be printed by Node as plain text with its message and
 * stack, and a driver message can hold row values. These handlers log one
 * line with the class and code only and exit 1. The target and the exit
 * function are injected so a test never kills itself.
 */
export interface FatalOptions {
	logger: Logger;
	target: {
		on(
			event: "uncaughtException" | "unhandledRejection",
			handler: (error: unknown) => void,
		): unknown;
	};
	exit: (code: number) => void;
}

export function installFatalHandlers(options: FatalOptions): void {
	let handled = false;
	const handle = (error: unknown) => {
		if (!handled) {
			handled = true;
			options.logger.log({
				level: "error",
				event: "fatal_error",
				...describeError(error),
			});
		}
		options.exit(1);
	};
	options.target.on("uncaughtException", handle);
	options.target.on("unhandledRejection", handle);
}
