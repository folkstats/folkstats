import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Decision } from "@/lib/api/server";
import { TrafficOverride } from "./traffic-override";

function render(
	type: "visitor" | "user",
	decision: Decision | null | undefined,
	stopBots = false,
) {
	return renderToStaticMarkup(
		<TrafficOverride
			siteId={randomUUID()}
			actor={{ type, actor: randomUUID() }}
			csrf={randomUUID()}
			decision={decision}
			stopBots={stopBots}
		/>,
	);
}
it("keeps automatic labels distinct from manual ones and scopes visitor changes", () => {
	const html = render("visitor", null);
	expect(html).toContain("Automatic classification");
	expect(html).toContain(
		"past and future visits with this visitor ID unless they’re linked to an account",
	);
	expect(html).toContain("People can share a visitor ID");
	expect(html).not.toContain("No override");
	expect(html).toContain("Mark as person");
	expect(html).toContain("Mark as bot");
	expect(html).not.toContain('value="clear"');
});
it("shows the scope, origin and time of a saved account label and lets the owner restore automatic labels", () => {
	const html = render("user", {
		kind: "bot",
		at: "2026-12-10T11:22:00Z",
		by: "owner",
		key_id: null,
	});
	expect(html).toContain(
		"past and future visits and server events linked to this account",
	);
	expect(html).toContain("Marked as bot");
	expect(html).toContain("owner");
	expect(html).toContain("2026-12-10 11:22 UTC");
	expect(html).toContain("Use automatic labels");
	expect(html).toContain('value="clear"');
});
it("does not imply a failed decision read is automatic", () => {
	const html = render("visitor", undefined);
	expect(html).toContain("Classification unavailable");
	expect(html).not.toContain("<form");
});

it("warns before selecting a bot label only on sites that discard bot traffic", () => {
	expect(render("visitor", null, true)).toContain(
		"Discarded events cannot be recovered.",
	);
	expect(render("user", null, false)).not.toContain(
		"Discarded events cannot be recovered.",
	);
});
