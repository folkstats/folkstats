/**
 * The one logger. A line is one JSON object on stderr.
 *
 * The set of fields is closed. `LogEntry` names every field a line can hold,
 * and `createLogger` copies exactly those fields by name, so a value that is
 * not listed here cannot reach a line even through a cast. A new field is a
 * change to this file and to the leak test beside it.
 *
 * What a line never holds, because it is written by a stranger or names one:
 * an address, a user agent, a cookie, an authorization header, a key, a path,
 * a query, a body, a header of any kind or the message of an error. A request
 * line names the route pattern and the request id and nothing else from the
 * request. The id is made by the server and never taken from the client.
 */

export type LogLevel = "info" | "warn" | "error";

/** Every event the server logs. Each has a fixed meaning and no free text. */
export type LogEvent =
	| "request"
	| "event_write_failed"
	| "event_excluded"
	| "event_buffer_dropped"
	| "event_buffer_flush_failed"
	| "event_buffer_drain_failed"
	| "test_event_marks_failed"
	| "drop_counts_failed"
	| "drop_counts_full"
	| "drop_counts_unwritten"
	| "bot_counts_failed"
	| "bot_counts_full"
	| "bot_counts_unwritten"
	| "traffic_counts_failed"
	| "traffic_counts_full"
	| "traffic_counts_unwritten"
	| "key_used_write_failed"
	| "stripe_failure_write_failed"
	| "tracking_plans_reload_failed"
	| "site_lookup_failed"
	| "name_register_read_failed"
	| "partitions_missing"
	| "partitions_strays"
	| "partitions_check_failed"
	| "one_address_raised"
	| "one_address_cleared"
	| "listening"
	| "migrations_applied"
	| "env_invalid"
	| "migrations_failed"
	| "shutdown_started"
	| "shutdown_repeated"
	| "shutdown_handler_done"
	| "shutdown_handler_failed"
	| "shutdown_done"
	| "shutdown_forced"
	| "fatal_error"
	| "job_done"
	| "job_failed"
	| "job_dead"
	| "job_claim_lost"
	| "job_released"
	| "jobs_tick_failed"
	| "late_resolution_failed";

/** Why events were dropped. A fixed list, written in code, never request data. */
export type DropReason = "buffer_full" | "unstorable";

export interface LogEntry {
	level: LogLevel;
	event: LogEvent;
	/** Made by the server for each request. */
	request_id?: string;
	method?: string;
	/** The matched route pattern, or one of a few fixed names. Never the path. */
	route?: string;
	status?: number;
	duration_ms?: number;
	/** The class name of an unexpected error. Never its message. */
	error_class?: string;
	/** A driver or system code such as ECONNREFUSED or 23505. */
	error_code?: string;
	port?: number;
	count?: number;
	/** Why events were dropped, from the fixed list above. */
	reason?: DropReason;
	signal?: "SIGTERM" | "SIGINT";
	/** The name a shutdown handler was registered under. Written in code. */
	handler?: string;
	/**
	 * The name of a background job (#63), as its schedule declares it in code.
	 * Never a payload, because a job has none.
	 */
	job?: string;
	/**
	 * Text written by this program at boot. The environment error names
	 * variables and never shows a value. Never request data.
	 */
	message?: string;
}

export interface Logger {
	log(entry: LogEntry): void;
}

const METHODS = new Set([
	"GET",
	"HEAD",
	"POST",
	"PUT",
	"PATCH",
	"DELETE",
	"OPTIONS",
]);

/** A method is logged only when it is a standard one. The rest read OTHER. */
export function safeMethod(method: string): string {
	return METHODS.has(method) ? method : "OTHER";
}

const NAME = /^[A-Za-z][A-Za-z0-9_$]{0,63}$/;
const CODE = /^[A-Za-z0-9_]{1,32}$/;

/** The class name and the driver code of an error, and nothing else about it. */
export function describeError(error: unknown): {
	error_class: string;
	error_code?: string;
} {
	const name =
		error !== null && typeof error === "object"
			? (error as { constructor?: { name?: unknown } }).constructor?.name
			: undefined;
	const code =
		error !== null && typeof error === "object"
			? (error as { code?: unknown }).code
			: undefined;
	return {
		error_class: typeof name === "string" && NAME.test(name) ? name : "Error",
		...(typeof code === "string" && CODE.test(code)
			? { error_code: code }
			: {}),
	};
}

/** `write` receives one complete line, newline included. */
export function createLogger(
	write: (line: string) => void = (line) => {
		process.stderr.write(line);
	},
): Logger {
	return {
		log(entry) {
			// Fields are copied one by one. Nothing is spread from the entry.
			const line = {
				time: new Date().toISOString(),
				level: entry.level,
				event: entry.event,
				request_id: entry.request_id,
				method: entry.method,
				route: entry.route,
				status: entry.status,
				duration_ms: entry.duration_ms,
				error_class: entry.error_class,
				error_code: entry.error_code,
				port: entry.port,
				count: entry.count,
				reason: entry.reason,
				signal: entry.signal,
				handler: entry.handler,
				job: entry.job,
				message: entry.message,
			};
			write(`${JSON.stringify(line)}\n`);
		},
	};
}
