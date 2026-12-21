import { type ParseArgsConfig, parseArgs } from "node:util";
import {
	ApiError,
	connect,
	DEFAULT_TIMEOUT_MS,
	Failure,
	UnreachableError,
} from "./client.js";
import {
	type CommandContext,
	type CommandSpec,
	type OptionSpec,
	UsageError,
} from "./command.js";
import { cliVersion } from "./commands/version.js";
import { CredentialsError, loadCredentials } from "./credentials.js";
import { escapeText } from "./escape.js";
import type { Io } from "./output.js";
import { GLOBAL_OPTIONS, REGISTRY } from "./registry.js";
import { looksLikeStripeSecret, SECRET_IN_ARGUMENT } from "./stripe/keys.js";

/**
 * The `folkstats` command (#77). It finds the command in the registry,
 * parses its flags with Node's own `util.parseArgs` in strict mode, runs it
 * and returns the exit code.
 *
 * - 0 success.
 * - 1 failure, which is any error answer from the API, an answer the CLI
 *   cannot read, or a site that no slug names.
 * - 2 usage error, which is an unknown command or flag, a missing or extra
 *   argument, a destructive command without `--confirm`, and missing or
 *   refused credentials. Also a successful plan with pending changes,
 *   which prints the plan and leaves standard error empty.
 * - 3 the server is unreachable: the connection was refused, the name did
 *   not resolve, or no answer came within the time limit.
 *
 * Errors go to standard error. They give the API's error code and fixed
 * message, and never a request body, a header or the key.
 */
export const EXIT = {
	ok: 0,
	failure: 1,
	usage: 2,
	pending: 2,
	unreachable: 3,
} as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export interface RunDeps {
	/** In-memory observations of the disposable consent exercise only. */
	consentProbe?: unknown;
	env: Record<string, string | undefined>;
	out: (text: string) => void;
	err: (text: string) => void;
	/** Replaces the global fetch. */
	fetch?: (request: Request) => Promise<Response>;
	/** The time limit of each request, 10 seconds unless given. */
	timeoutMs?: number;
	/**
	 * Standard input as text, read only by a command that asks for it. Empty
	 * unless given.
	 */
	input?: () => Promise<string>;
	/**
	 * How long `doctor` waits for the server to note its test event, and how
	 * often it looks (#97). The server writes the time within about a second.
	 * 5 seconds and 250 milliseconds unless given.
	 */
	roundTrip?: { waitMs: number; pollMs: number };
	/**
	 * The address of Stripe's API, `https://api.stripe.com` unless given
	 * (#42). Only a test gives one, the fake's on a loopback port. No
	 * environment variable or flag sets it, so a key is never sent elsewhere.
	 */
	stripeApiUrl?: string;
}

const PROGRAM = "folkstats";

/** The command the words name, and the words left after it. */
function findCommand(
	argv: string[],
): { spec: CommandSpec; rest: string[] } | null {
	const words = argv.slice(0, 3).join(" ");
	const two = argv.slice(0, 2).join(" ");
	const spec =
		REGISTRY.find((entry) => entry.name === words) ??
		REGISTRY.find((entry) => entry.name === two) ??
		REGISTRY.find((entry) => entry.name === argv[0]);
	if (spec === undefined) return null;
	return { spec, rest: argv.slice(spec.name.split(" ").length) };
}

function optionUsage(name: string, option: OptionSpec): string {
	return option.type === "string"
		? `--${name} ${option.value ?? "VALUE"}`
		: `--${name}`;
}

function rows(pairs: [string, string][]): string[] {
	const width = Math.max(...pairs.map(([left]) => left.length));
	return pairs.map(([left, right]) => `  ${left.padEnd(width)}  ${right}`);
}

/** The help of the whole program, built from the registry. */
export function programHelp(): string {
	return [
		`Usage: ${PROGRAM} <command> [options]`,
		"",
		"Commands",
		...rows(REGISTRY.map((spec) => [spec.name, spec.summary])),
		"",
		"Every command takes --json and --help.",
		"The server's address is METRICS_URL and the key is METRICS_API_KEY, from the environment or from the credentials file.",
		"Exit codes are 0 for success, 1 for a failure, 2 for a usage error or pending plan changes and 3 when the server cannot be reached.",
	].join("\n");
}

/** The help of one command, built from its registry entry. */
export function commandHelp(spec: CommandSpec): string {
	const options = { ...spec.options, ...GLOBAL_OPTIONS };
	const usage = [
		PROGRAM,
		spec.name,
		...spec.positionals.map((p) =>
			p.optional ? `[<${p.name}>]` : `<${p.name}>`,
		),
		"[options]",
	].join(" ");
	return [
		`Usage: ${usage}`,
		"",
		spec.summary,
		...(spec.positionals.length > 0
			? [
					"",
					"Arguments",
					...rows(spec.positionals.map((p) => [`<${p.name}>`, p.summary])),
				]
			: []),
		"",
		"Options",
		...rows(
			Object.entries(options).map(([name, option]) => [
				optionUsage(name, option),
				option.summary,
			]),
		),
		"",
		spec.operations.length === 0
			? (spec.providerHelp ?? "Makes no request.")
			: `Calls ${spec.operations.join(" and ")}.`,
	].join("\n");
}

/** A flag name from Node's message, only when it is plainly a name. */
function flagNamed(message: string): string | null {
	const quoted = /'(--?[A-Za-z0-9][A-Za-z0-9-]*)'/.exec(message)?.[1];
	return quoted ?? null;
}

/**
 * The text for a parse error. Node's own message can quote what was typed,
 * so only a plain flag name is taken from it.
 */
function parseErrorText(error: unknown): string {
	const code = (error as { code?: unknown }).code;
	const message = error instanceof Error ? error.message : "";
	const flag = flagNamed(message);
	switch (code) {
		case "ERR_PARSE_ARGS_UNKNOWN_OPTION":
			return flag ? `Unknown option ${flag}.` : "Unknown option.";
		case "ERR_PARSE_ARGS_INVALID_OPTION_VALUE":
			return flag
				? `Option ${flag} needs a value, or takes none.`
				: "An option needs a value, or takes none.";
		default:
			return "The arguments could not be read.";
	}
}

function parse(spec: CommandSpec, rest: string[]) {
	const strictOptions =
		spec.name.startsWith("polar ") ||
		spec.name === "reconcile" ||
		spec.name.startsWith("markers ") ||
		spec.name === "pull" ||
		spec.name === "setup" ||
		spec.name.startsWith("search-console ") ||
		spec.name.startsWith("migrate plausible ") ||
		spec.providerHelp;
	const options: ParseArgsConfig["options"] = {};
	for (const [name, option] of Object.entries({
		...spec.options,
		...GLOBAL_OPTIONS,
	})) {
		options[name] = {
			type: option.type,
			...(option.multiple ? { multiple: true } : {}),
		};
	}
	try {
		const parsed = parseArgs({
			args: rest,
			options,
			strict: true,
			allowPositionals: true,
			tokens: true,
		});
		if (
			strictOptions ||
			spec.name === "sites create" ||
			spec.name === "sites update"
		) {
			// A repeated origin or site must never silently change the target.
			const seen = new Set<string>();
			for (const token of parsed.tokens) {
				if (token.kind !== "option" || options[token.name]?.multiple) continue;
				if (seen.has(token.name))
					throw new UsageError(
						"Give each option only once unless marked repeatable.",
					);
				seen.add(token.name);
			}
		}
		return parsed;
	} catch (error) {
		if (error instanceof UsageError) throw error;
		// Avoid echoing even an unknown flag when the caller has provider access.
		throw new UsageError(
			strictOptions
				? "Check the options and their values."
				: parseErrorText(error),
		);
	}
}

/** The text of an error answer. It is escaped once, where it is written. */
function apiErrorText(error: ApiError): string {
	const body = error.body;
	if (body === null) {
		return `The server answered with status ${error.status}.`;
	}
	return [
		`The server refused the request with ${body.code}, status ${error.status}.`,
		body.message,
		...(body.fields && body.fields.length > 0
			? [`Fields ${body.fields.join(", ")}.`]
			: []),
		`Request id ${body.request_id}.`,
	].join(" ");
}

function unreachableText(error: UnreachableError): string {
	return error.timedOut
		? `The server at ${error.origin} did not answer within ${error.seconds} seconds.`
		: `Could not reach the server at ${error.origin}. The connection was refused or the name did not resolve.`;
}

/**
 * Writes the error on standard error, as one JSON line with `--json`, and
 * gives the exit code. Text from the server in it is escaped here, once.
 */
function report(
	io: Io,
	json: boolean,
	error: unknown,
	command: string | null,
): ExitCode {
	let code: ExitCode;
	let human: string;
	let machine: Record<string, unknown>;
	if (error instanceof UsageError) {
		code = EXIT.usage;
		const help = command ? `${PROGRAM} ${command} --help` : `${PROGRAM} --help`;
		human = `${error.message} See ${help}.`;
		machine = { code: "usage_error", message: error.message };
	} else if (error instanceof CredentialsError) {
		code = EXIT.usage;
		human = error.message;
		machine = { code: "credentials_refused", message: error.message };
	} else if (error instanceof UnreachableError) {
		code = EXIT.unreachable;
		human = unreachableText(error);
		machine = {
			code: "unreachable",
			message: human,
			timed_out: error.timedOut,
		};
	} else if (error instanceof ApiError) {
		code = EXIT.failure;
		human = apiErrorText(error);
		machine = error.body
			? { ...error.body, status: error.status }
			: {
					code: "unexpected_status",
					message: human,
					status: error.status,
				};
	} else if (error instanceof Failure) {
		code = EXIT.failure;
		human = error.message;
		machine = { code: "failed", message: error.message };
	} else {
		// An answer the client could not read, or a fault in the CLI. Only the
		// class is named, because a message can quote what was read.
		code = EXIT.failure;
		const kind = error instanceof Error ? error.name : typeof error;
		human = `The command failed. The server's answer could not be read, or the CLI met an error (${kind}).`;
		machine = { code: "failed", message: human };
	}
	io.err(
		json
			? escapeText(JSON.stringify({ error: machine }), "json")
			: escapeText(human),
	);
	return code;
}

export async function run(argv: string[], deps: RunDeps): Promise<ExitCode> {
	const io: Io = { out: deps.out, err: deps.err };
	const json = argv.includes("--json");
	// Reject provider credentials before parsing or resolving a site (#42, #453).
	const polarTokens = [
		deps.env.METRICS_POLAR_TEST_TOKEN,
		deps.env.METRICS_POLAR_LIVE_TOKEN,
	];
	if (
		argv.some(
			(arg) =>
				polarTokens.some(
					(token) => token && token.length >= 16 && arg.includes(token),
				) ||
				/polar_(?:oat|pat|at)_/i.test(arg) ||
				(argv[0] === "polar" && /whsec_/i.test(arg)),
		)
	) {
		return report(
			io,
			json,
			new UsageError(
				"Provider credentials belong only in the environment. Replace any credential exposed in shell history.",
			),
			null,
		);
	}
	if (argv.some(looksLikeStripeSecret)) {
		return report(io, json, new UsageError(SECRET_IN_ARGUMENT), null);
	}
	if (argv.length === 1 && argv[0] === "--version") {
		io.out(cliVersion());
		return EXIT.ok;
	}
	if (argv.length === 1 && argv[0] === "--help") {
		io.out(programHelp());
		return EXIT.ok;
	}
	const found = findCommand(argv);
	if (found === null) {
		const group = REGISTRY.some((spec) => spec.name.startsWith(`${argv[0]} `));
		if (argv.length === 0) io.err(programHelp());
		return report(
			io,
			json,
			new UsageError(
				argv.length === 0
					? "Name a command."
					: group
						? "Name a command of this group."
						: "Unknown command.",
			),
			null,
		);
	}
	const { spec, rest } = found;
	try {
		const { values, positionals } = parse(spec, rest);
		if (values.help === true) {
			io.out(commandHelp(spec));
			return EXIT.ok;
		}
		const required = spec.positionals.filter((p) => !p.optional).length;
		if (
			positionals.length < required ||
			positionals.length > spec.positionals.length
		) {
			throw new UsageError(
				spec.positionals.length === 0
					? "This command takes no argument."
					: `This command takes ${spec.positionals.map((p) => (p.optional ? `[<${p.name}>]` : `<${p.name}>`)).join(" ")}.`,
			);
		}
		// Checked before anything is read or sent, so a destructive command
		// without --confirm does nothing at all.
		if (spec.destructive && values.confirm !== true) {
			throw new UsageError(
				`${PROGRAM} ${spec.name} is destructive and does nothing without --confirm.`,
			);
		}
		const connectOptions = {
			fetch: deps.fetch,
			timeoutMs: deps.timeoutMs ?? DEFAULT_TIMEOUT_MS,
		};
		const context: CommandContext = {
			consentProbe: deps.consentProbe,
			values,
			positionals,
			json: values.json === true,
			io,
			input: deps.input ?? (async () => ""),
			roundTrip: deps.roundTrip ?? { waitMs: 5_000, pollMs: 250 },
			version: cliVersion(),
			env: deps.env,
			provider: {
				fetch: deps.fetch ?? fetch,
				timeoutMs: connectOptions.timeoutMs,
			},
			stripe: {
				base: deps.stripeApiUrl,
				fetch: deps.fetch,
				timeoutMs: deps.timeoutMs ?? DEFAULT_TIMEOUT_MS,
			},
			api: () => {
				const creds = loadCredentials(deps.env, { key: true, required: true });
				return connect({
					url: creds.url as URL,
					apiKey: creds.apiKey,
					...connectOptions,
				});
			},
			publicApi: () => {
				const creds = loadCredentials(deps.env, {
					key: false,
					required: false,
				});
				return creds.url === null
					? null
					: connect({ url: creds.url, apiKey: null, ...connectOptions });
			},
		};
		return (await spec.run(context)) === "pending" ? EXIT.pending : EXIT.ok;
	} catch (error) {
		return report(io, json, error, spec.name);
	}
}
