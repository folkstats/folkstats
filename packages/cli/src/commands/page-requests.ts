import { answer } from "../client.js";
import { type CommandContext, UsageError } from "../command.js";
import { fields, printJson } from "../output.js";

/**
 * `page-requests send` (#89), a client of `POST /v1/page-requests`. A key
 * with the `ingest` scope is enough. It reports one page request a site's
 * server served, as the Node SDK's `pageRequest` does, for a script or a
 * test, and prints the outcome and the drop reason when there is one.
 *
 * The address and the user agent are a visitor's, so they are read from
 * standard input, the address on the first line and the user agent on the
 * second, and never from a flag, which a shell's history and the process
 * list would show, as for `identify`.
 */

const word = (value: unknown): string | undefined =>
	typeof value === "string" ? value : undefined;

export async function pageRequestsSend(context: CommandContext): Promise<void> {
	const { values } = context;
	const site = word(values.site);
	const url = word(values.url);
	if (site === undefined || url === undefined) {
		throw new UsageError("A page request needs --site and --url.");
	}
	const referrer = word(values.referrer);
	const [first = "", second = ""] = (await context.input()).split(/\r?\n/);
	const address = first.trim();
	if (address === "") {
		throw new UsageError(
			"A page request reads the address from the first line of standard input.",
		);
	}
	const sent = await answer(
		context.api().POST("/v1/page-requests", {
			body: {
				site,
				url,
				...(referrer === undefined ? {} : { referrer }),
				address,
				user_agent: second,
				...(values.consent === true ? { consent: true } : {}),
				...(values.gpc === true ? { gpc: true } : {}),
				...(word(values.marker) === undefined
					? {}
					: { marker: word(values.marker) as string }),
			},
		}),
	);
	if (context.json) {
		printJson(context.io, sent);
		return;
	}
	const pairs: [string, string][] = [["outcome", String(sent.outcome)]];
	if (sent.reason !== null && sent.reason !== undefined) {
		pairs.push(["reason", String(sent.reason)]);
	}
	context.io.out(fields(pairs));
}
