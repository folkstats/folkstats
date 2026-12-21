import { answer } from "../client.js";
import { type CommandContext, UsageError } from "../command.js";
import { fields, printJson } from "../output.js";

/**
 * `identify` (#83), a client of `POST /v1/identify`. A key with the `ingest`
 * scope is enough. It links the visitor's open session, which the server
 * finds from the address and the user agent of the browser's request, to the
 * site's own user id, and prints the outcome. It is the same call a site's
 * backend makes through the Node SDK, for a script or a test.
 *
 * The address and the user agent are a visitor's, so they are read from
 * standard input, the address on the first line and the user agent on the
 * second, and never from a flag, which a shell's history and the process
 * list would show (the review of #83).
 *
 * `--trait key=value`, repeated, sends traits (#178), each as text. The
 * server keeps only the keys on the site's allowlist, and the command prints
 * the counts it answers.
 */

const word = (value: unknown): string | undefined =>
	typeof value === "string" ? value : undefined;

export async function identify(context: CommandContext): Promise<void> {
	const { values } = context;
	const kind = word(values.kind);
	if (kind !== undefined && kind !== "agent")
		throw new UsageError("--kind takes only agent.");
	const site = word(values.site);
	const user = word(values.user);
	if (site === undefined || user === undefined) {
		throw new UsageError("An identify needs --site and --user.");
	}
	const traits = traitsOf(values.trait);
	const [first = "", second = ""] = (await context.input()).split(/\r?\n/);
	const address = first.trim();
	if (address === "") {
		throw new UsageError(
			"An identify reads the address from the first line of standard input.",
		);
	}
	const sent = await answer(
		context.api().POST("/v1/identify", {
			body: {
				site,
				user_id: user,
				kind,
				address,
				user_agent: second,
				...(traits === undefined ? {} : { traits }),
			},
		}),
	);
	if (context.json) {
		printJson(context.io, sent);
		return;
	}
	const pairs: [string, string][] = [["outcome", String(sent.outcome)]];
	if (sent.traits !== undefined) {
		pairs.push(
			["traits stored", String(sent.traits.stored)],
			["traits not allowed", String(sent.traits.dropped.trait_not_allowed)],
			["traits with an email", String(sent.traits.dropped.trait_email)],
		);
	}
	context.io.out(fields(pairs));
}

/**
 * The traits of `--trait key=value`, each value as text, or undefined when
 * none is given. A key given twice is a usage error, so nothing is dropped
 * without a word. Defined, not assigned, so a key such as `__proto__` is a
 * trait and never sets the object's prototype.
 */
function traitsOf(given: unknown): Record<string, string> | undefined {
	if (!Array.isArray(given) || given.length === 0) return undefined;
	const traits: Record<string, string> = {};
	for (const pair of given.map(String)) {
		const at = pair.indexOf("=");
		if (at < 1) throw new UsageError("A trait is written as key=value.");
		const key = pair.slice(0, at);
		if (Object.hasOwn(traits, key)) {
			throw new UsageError("Each trait key can be given once.");
		}
		Object.defineProperty(traits, key, {
			value: pair.slice(at + 1),
			enumerable: true,
			writable: true,
			configurable: true,
		});
	}
	return traits;
}
