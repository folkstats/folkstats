import { answer, Failure } from "../client.js";
import type { CommandContext } from "../command.js";
import { CHECKS } from "../doctor/checks.js";
import {
	type DoctorContext,
	runChecks,
	type Site,
	type StripeConnection,
	UnknownSite,
} from "../doctor/framework.js";
import { counts, renderText } from "../doctor/render.js";
import { printJson } from "../output.js";

/**
 * `doctor` (#97). It runs the checks of `doctor/checks.ts` in order and prints
 * what each found. The exit code is 1 when any check failed and 0 otherwise,
 * `warn` (#290), `blind` and `skip` included, so a reader has to read them,
 * which the output is worded to make plain. A server that cannot be reached makes the first
 * check blind and not exit 3, because the doctor's job is to say what it saw
 * and what it did not. A missing or refused key is exit 2, as for every
 * command that needs one, because nothing could be tried.
 *
 * `--site` limits the checks about a site to that one, by id or slug.
 */

/** The most sites the list route gives in one answer. */
const LIST_LIMIT = 500;

export async function doctor(context: CommandContext): Promise<void> {
	// Credentials first, so that a missing key is a usage error before anything
	// is sent.
	const api = context.api();
	const publicApi = context.publicApi();
	if (publicApi === null) {
		throw new Failure("No server address is set.");
	}
	const ref =
		typeof context.values.site === "string" ? context.values.site : null;
	let sites: Promise<Site[]> | null = null;
	const loadSites = async (): Promise<Site[]> => {
		const { sites: listed } = await answer(
			api.GET("/v1/sites", {
				params: {
					query: {
						limit: LIST_LIMIT,
						sort: "name",
						direction: "asc",
						...(ref === null ? {} : { include_archived: "true" }),
					},
				},
			}),
		);
		if (ref === null) return listed;
		const wanted = ref.toLowerCase();
		const found = listed.filter(
			(site) => site.slug === ref || site.id.toLowerCase() === wanted,
		);
		if (found.length === 0)
			throw new UnknownSite("No site has that id or slug.");
		return found;
	};
	const connections = new Map<string, Promise<StripeConnection>>();
	const doctorContext: DoctorContext = {
		consentProbe:
			context.consentProbe === undefined
				? undefined
				: ref === null
					? null
					: context.consentProbe,
		stripeConnection: (site) => {
			const cached = connections.get(site.id);
			if (cached) return cached;
			const read = answer(
				api.GET("/v1/sites/{id}/stripe", { params: { path: { id: site.id } } }),
			);
			connections.set(site.id, read);
			return read;
		},
		api,
		publicApi,
		cliVersion: context.version,
		roundTrip: context.roundTrip,
		sites: () => {
			sites ??= loadSites();
			return sites;
		},
		env: context.env,
		provider: context.provider,
		stripe: context.stripe,
	};
	const results = await runChecks(CHECKS, doctorContext);
	if (context.json) {
		printJson(
			context.io,
			results.map((r) => ({
				id: r.id,
				site: r.site,
				status: r.status,
				message: r.message,
				fix: r.fix,
				...(r.data === undefined ? {} : { data: r.data }),
			})),
		);
	} else {
		for (const line of renderText(results)) context.io.out(line);
	}
	if (counts(results).fail > 0) throw new Failure("One or more checks failed.");
}
