import { expect, it } from "vitest";
import { eventsView } from "./events";
import { withKinds, withoutFilter, withRange } from "./query-state";

it("preserves complete event filters and starts on page one after a change", () => {
	const params = new URLSearchParams(
		"range=30d&events_offset=10&filter=event_name:eq:signup&kinds=bot",
	);
	expect(eventsView(params)).toMatchObject({
		offset: 10,
		range: { preset: "30d" },
		filters: [
			{ dimension: "kind", values: ["bot"] },
			{ dimension: "event_name", value: "signup" },
		],
	});
	for (const next of [
		withRange(params, "7d"),
		withKinds(params, ["person"]),
		withoutFilter(params, 0),
	])
		expect(eventsView(next).offset).toBe(0);
});
it("flags a full filter list rather than dropping a constraint for kind", () => {
	const params = new URLSearchParams();
	for (let i = 0; i < 10; i++) params.append("filter", `source:eq:sample${i}`);
	expect(eventsView(params).limited).toBe(false);
	expect(eventsView(params, ["agent"]).limited).toBe(true);
	params.append("filter", "source:eq:sample0");
	expect(eventsView(params).limited).toBe(false);
	params.append("filter", "source:eq:another");
	expect(eventsView(params).limited).toBe(true);
});
