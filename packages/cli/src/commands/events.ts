import { randomUUID } from "node:crypto";
import { answer } from "../client.js";
import { type CommandContext, UsageError } from "../command.js";
import { fields, printJson } from "../output.js";

/**
 * The `events` commands (#73), clients of `POST /v1/events`. A key with the
 * `ingest` scope is enough. The site is named by its public site key, which
 * `sites show` prints, because a key that may only send events cannot read
 * the list of sites.
 */

const word = (value: unknown): string | undefined =>
	typeof value === "string" ? value : undefined;

/** The reasons of `refused` and `properties_removed` (#196, #176), in the order printed. */
const REFUSALS = ["undeclared_event", "event_name_cap"] as const;
const REMOVALS = [
	"undeclared_property",
	"property_type",
	"property_key_cap",
	"property_key_reserved",
] as const;

/** A count of the answer as text, or 0 when the server sent none. */
function count(group: unknown, word: string): string {
	if (typeof group !== "object" || group === null) return "0";
	return Object.hasOwn(group, word)
		? String((group as Record<string, unknown>)[word])
		: "0";
}

/**
 * Sends one server event and prints the counts of the answer: accepted,
 * duplicates and dropped, then what the site's tracking plan and its caps
 * refused or removed, by reason (#196). Each
 * property is `name=value` and is sent as text. Without `--idempotency` a new
 * key is made for the run, so a run that is repeated sends a second event.
 * With it, a repeated run writes nothing new.
 */
export async function eventsSend(context: CommandContext): Promise<void> {
	const { values } = context;
	const marker = word(values.marker);
	if (marker !== undefined && !/^[a-zA-Z0-9_-]{1,64}$/.test(marker))
		throw new UsageError(
			"--marker takes 1 to 64 letters, digits, dashes or underscores.",
		);
	const kind = word(values.kind);
	if (kind !== undefined && kind !== "agent")
		throw new UsageError("--kind takes only agent.");
	const site = word(values.site);
	const name = word(values.name);
	const user = word(values.user);
	if (site === undefined || name === undefined || user === undefined) {
		throw new UsageError("An event needs --site, --name and --user.");
	}
	const properties: Record<string, string> = {};
	const given = Array.isArray(values.property) ? values.property : [];
	for (const pair of given.map(String)) {
		const at = pair.indexOf("=");
		if (at < 1) {
			throw new UsageError("A property is written as name=value.");
		}
		// Defined, not assigned, so a name such as `__proto__` is a property
		// and never sets the object's prototype.
		Object.defineProperty(properties, pair.slice(0, at), {
			value: pair.slice(at + 1),
			enumerable: true,
			writable: true,
			configurable: true,
		});
	}
	const url = word(values.url);
	const time = word(values.time);
	const event = {
		site,
		type: "event" as const,
		name,
		user_id: user,
		...(marker === undefined ? {} : { marker }),
		...(kind === undefined ? {} : { kind: "agent" as const }),
		idempotency_key: word(values.idempotency) ?? randomUUID(),
		...(url === undefined ? {} : { url }),
		...(given.length === 0 ? {} : { properties }),
		...(time === undefined ? {} : { time }),
	};
	const sent = await answer(
		context.api().POST("/v1/events", { body: { events: [event] } }),
	);
	if (context.json) {
		printJson(context.io, sent);
		return;
	}
	// Every value goes through `fields`, which escapes text from the server.
	context.io.out(
		fields([
			["accepted", String(sent.accepted)],
			["duplicates", String(sent.duplicates)],
			["dropped", String(sent.dropped)],
			...REFUSALS.map((word): [string, string] => [
				`refused ${word}`,
				count(sent.refused, word),
			]),
			...(sent.refused?.internal
				? [
						["refused internal", count(sent.refused, "internal")] as [
							string,
							string,
						],
					]
				: []),
			...REMOVALS.map((word): [string, string] => [
				`properties_removed ${word}`,
				count(sent.properties_removed, word),
			]),
		]),
	);
}
