import { MAX_AMOUNT_MINOR, type RevenueType } from "@folkstats/core";
import { answer } from "../client.js";
import { type CommandContext, UsageError } from "../command.js";
import { fields, printJson, table } from "../output.js";
import { findSite } from "./sites.js";

/**
 * `revenue send` (#14), a client of `POST /v1/revenue`, for testing a setup
 * by hand or from a script. It needs a key with the `revenue` scope. The
 * site is named by its public site key, as `events send` names it. An amount
 * is digits only and checked here. The server checks every other field.
 *
 * It prints the attribution the server answered (#18), which is its state
 * and its basis and no touch, so it holds nothing a visitor wrote.
 */

const word = (value: unknown): string | undefined =>
	typeof value === "string" ? value : undefined;

/**
 * An amount from the command line, digits only and at most the largest whole
 * number JSON carries exactly, or a usage error. A decimal is refused here,
 * because `Number` would round it, so `0.99999999999999999` would send 1.
 */
function amount(text: string, flag: string): number {
	if (!/^\d+$/.test(text) || Number(text) > MAX_AMOUNT_MINOR) {
		throw new UsageError(
			`${flag} takes a whole number in the minor unit, at most ${MAX_AMOUNT_MINOR}.`,
		);
	}
	return Number(text);
}

export async function revenueSend(context: CommandContext): Promise<void> {
	const { values } = context;
	const site = word(values.site);
	const provider = word(values.provider);
	const object = word(values.object);
	const type = word(values.type);
	const time = word(values.time);
	const amountText = word(values.amount);
	const currency = word(values.currency);
	if (
		site === undefined ||
		provider === undefined ||
		object === undefined ||
		type === undefined ||
		time === undefined ||
		amountText === undefined ||
		currency === undefined
	) {
		throw new UsageError(
			"A revenue event needs --site, --provider, --object, --type, --time, --amount and --currency.",
		);
	}
	// Live or test money is never guessed.
	const live = values.live === true;
	const test = values.test === true;
	if (live === test) {
		throw new UsageError("A revenue event needs --live or --test, not both.");
	}
	const settledText = word(values["settled-amount"]);
	const withTaxText = word(values["amount-with-tax"]);
	const optional: [string, unknown][] = [
		["payment_object_id", word(values.payment)],
		[
			"amount_with_tax_minor",
			withTaxText === undefined
				? undefined
				: amount(withTaxText, "--amount-with-tax"),
		],
		[
			"settled_amount_minor",
			settledText === undefined
				? undefined
				: amount(settledText, "--settled-amount"),
		],
		["settled_currency", word(values["settled-currency"])],
		["customer_ref", word(values.customer)],
		["subscription_ref", word(values.subscription)],
		["product_ref", word(values.product)],
		["user_id", word(values.user)],
		["visitor_id", word(values.visitor)],
		["session_id", word(values.checkout)],
	];
	const body = {
		site,
		provider,
		provider_object_id: object,
		// The server checks the type against its list.
		type: type as RevenueType,
		occurred_at: time,
		amount_minor: amount(amountText, "--amount"),
		currency,
		livemode: live,
		...Object.fromEntries(optional.filter(([, value]) => value !== undefined)),
	};
	const sent = await answer(context.api().POST("/v1/revenue", { body }));
	if (context.json) {
		printJson(context.io, sent);
		return;
	}
	const attribution = sent.attribution ?? null;
	context.io.out(
		fields([
			["outcome", String(sent.outcome)],
			...(sent.payment_known === undefined
				? []
				: [["payment_known", String(sent.payment_known)] as [string, string]]),
			["attribution", attribution === null ? "none" : attribution.state],
			...(attribution === null
				? []
				: [["basis", attribution.basis ?? "none"] as [string, string]]),
		]),
	);
}

/**
 * `revenue states` (#24), a client of `GET /v1/sites/{id}/revenue/states`.
 * How many revenue rows of a site are attributed and how many are in each
 * of the three kinds of unexplained money, and how many refunds wait for
 * their payment's figures, by reason and since when (#265). Counts only.
 */
export async function revenueStates(context: CommandContext): Promise<void> {
	const api = context.api();
	const found = await findSite(api, context.positionals[0] ?? "", "The site");
	const test = context.values.test === true;
	const states = await answer(
		api.GET("/v1/sites/{id}/revenue/states", {
			params: {
				path: { id: found.id },
				query: { mode: test ? "test" : "live" },
			},
		}),
	);
	if (context.json) {
		printJson(context.io, states);
		return;
	}
	context.io.out(
		fields([
			["site", found.site?.slug ?? found.id],
			["money", states.livemode ? "live" : "test"],
		]),
	);
	context.io.out("");
	context.io.out(
		table(
			["state", "rows"],
			states.states.map((row) => [row.state, String(row.rows)]),
		),
	);
	context.io.out("");
	context.io.out(
		states.held.length === 0
			? "No refund waits for its payment."
			: table(
					["waiting refunds", "rows", "oldest received"],
					states.held.map((row) => [
						row.reason,
						String(row.rows),
						row.oldest_received_at,
					]),
				),
	);
}

/**
 * `revenue recompute` (#24), a client of
 * `POST /v1/sites/{id}/revenue/recompute`. Without `--confirm` it asks the
 * server for a run that writes nothing and prints how many rows it would
 * change. With it, the same run is written.
 */
export async function revenueRecompute(context: CommandContext): Promise<void> {
	const api = context.api();
	const found = await findSite(api, context.positionals[0] ?? "", "The site");
	const confirm = context.values.confirm === true;
	const done = await answer(
		api.POST("/v1/sites/{id}/revenue/recompute", {
			params: { path: { id: found.id } },
			body: { confirm },
		}),
	);
	if (context.json) {
		printJson(context.io, done);
		return;
	}
	context.io.out(
		fields([
			["site", found.site?.slug ?? found.id],
			["not attributed", String(done.examined)],
			[done.applied ? "changed" : "would change", String(done.changed)],
		]),
	);
	context.io.out("");
	context.io.out(
		done.applied
			? "The rows were written. Attributed money was not touched."
			: "Nothing was written. Run it again with --confirm to write these changes.",
	);
}
