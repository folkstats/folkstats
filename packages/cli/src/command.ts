import type { ApiClient, paths } from "@folkstats/api-client";
import type { Io } from "./output.js";

/**
 * The shape of one entry of the command registry (#77). The registry itself
 * is the table in `registry.ts`.
 */

type Method = "get" | "put" | "post" | "delete" | "patch";

/**
 * One operation of the OpenAPI document, written as its method and path,
 * such as `GET /v1/sites`. Only a pair the document holds is a valid value,
 * so a typo is a type error. The document has no operation ids, and a method
 * and a path name one operation in OpenAPI.
 */
export type Operation = {
	[P in keyof paths & string]: {
		[M in Method]: NonNullable<paths[P][M]> extends never
			? never
			: `${Uppercase<M>} ${P}`;
	}[Method];
}[keyof paths & string];

export interface OptionSpec {
	type: "string" | "boolean";
	/** The option may be given more than once, and its values are a list. */
	multiple?: true;
	/** The word for the value in the help, such as `NAME`. */
	value?: string;
	summary: string;
}

export interface PositionalSpec {
	name: string;
	summary: string;
	/** The argument may be left out. Only the last one may be optional. */
	optional?: true;
}

export type OptionValues = Record<
	string,
	string | boolean | (string | boolean)[] | undefined
>;

export interface CommandContext {
	consentProbe?: unknown;
	values: OptionValues;
	positionals: string[];
	json: boolean;
	io: Io;
	/**
	 * Standard input as text, for a value that must not be an argument, such
	 * as a visitor's address (#83). Read once, on demand.
	 */
	input: () => Promise<string>;
	/** The CLI's own version. */
	version: string;
	/** The client with the key, made on first use from the credentials. */
	api: () => ApiClient;
	/** How `doctor` waits for a test event to be noted (#97). */
	roundTrip: { waitMs: number; pollMs: number };
	/** A client with the address and no key, or null when no address is set. */
	publicApi: () => ApiClient | null;
	/** CLI-only provider reads. No Folkstats authorization or defaults. */
	provider: {
		fetch: (request: Request) => Promise<Response>;
		timeoutMs: number;
	};
	/** Environment-only provider credentials. */
	env: Readonly<Record<string, string | undefined>>;
	/** Where Stripe's API is and how it is called (#42). */
	stripe: {
		base: string | undefined;
		fetch: ((request: Request) => Promise<Response>) | undefined;
		timeoutMs: number;
	};
}

export interface CommandSpec {
	/** The words that name it, such as `sites list`. */
	name: string;
	/** One plain sentence for the help. */
	summary: string;
	/** A destructive command does nothing without `--confirm`. */
	destructive: boolean;
	/** Every operation the command may call. A test holds the command to it. */
	operations: readonly Operation[];
	/** For a command that contacts only an external API. */
	providerHelp?: string;
	positionals: readonly PositionalSpec[];
	options: Readonly<Record<string, OptionSpec>>;
	/** A successful preview may have pending changes (#88). */
	run: (
		context: CommandContext,
	) => Promise<void> | Promise<"pending" | "unchanged">;
}

/** A command used the wrong way. Exit 2. */
export class UsageError extends Error {
	override name = "UsageError";
}
