import type { components } from "@folkstats/api-client";
import { answer } from "../client.js";
import type { CommandContext } from "../command.js";
import { fields, printJson, table } from "../output.js";
import { findSite } from "./sites.js";

/**
 * `sites tracking-plan` (#192), a client of
 * `GET /v1/sites/{id}/tracking-plan`. Every name, key and description is the
 * operator's text from the server, and goes through `escapeText` when it is
 * printed, as every server string does. The plan is written with `apply`.
 */

type TrackingPlan = components["schemas"]["TrackingPlan"];

export const STRICT_WITH_NO_EVENTS =
	"Strict mode is on and the plan declares no events, so every custom event is dropped.";
export const NOT_STRICT =
	"Strict mode is off, so nothing is dropped for the site's plan.";

function printPlan(context: CommandContext, label: string, plan: TrackingPlan) {
	if (context.json) {
		printJson(context.io, plan);
		return;
	}
	const events = Object.entries(plan.events);
	const pageProperties = Object.entries(plan.page_properties);
	context.io.out(
		fields([
			["tracking plan of", label],
			["strict", plan.strict ? "yes" : "no"],
			["events", String(events.length)],
			["page properties", String(pageProperties.length)],
		]),
	);
	context.io.out("");
	if (!plan.strict) context.io.out(NOT_STRICT);
	else if (events.length === 0) context.io.out(STRICT_WITH_NO_EVENTS);
	if (pageProperties.length === 0) {
		context.io.out("Page views declare no properties.");
	} else {
		context.io.out("");
		context.io.out(
			table(
				["PAGE PROPERTY", "TYPE", "DESCRIPTION"],
				pageProperties.map(([key, property]) => [
					key,
					property.type,
					property.description,
				]),
			),
		);
	}
	if (events.length === 0) {
		context.io.out("The plan declares no events.");
		return;
	}
	context.io.out("");
	context.io.out(
		table(
			["EVENT", "PROPERTY", "TYPE", "DESCRIPTION"],
			events.flatMap(([name, event]) => [
				[
					name,
					"",
					"",
					event.conversion
						? `Conversion. ${event.description}`
						: event.description,
				],
				...Object.entries(event.properties).map(([key, property]) => [
					name,
					key,
					property.type,
					property.description,
				]),
			]),
		),
	);
}

export async function sitesTrackingPlan(
	context: CommandContext,
): Promise<void> {
	const api = context.api();
	const found = await findSite(api, context.positionals[0] ?? "", "The site");
	const plan = await answer(
		api.GET("/v1/sites/{id}/tracking-plan", {
			params: { path: { id: found.id } },
		}),
	);
	printPlan(context, found.site?.slug ?? found.id, plan);
}
