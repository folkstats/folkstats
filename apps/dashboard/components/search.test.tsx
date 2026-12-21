// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { SearchReport, SearchSync } from "@/lib/api/server";
import * as panel from "./search-panel";
import { SearchPages } from "./search-results";

afterEach(cleanup);
it("withholds ranking, changes and recommendations on stale evidence, and never shows money on Privacy (#448)", () => {
	const row = {
		observations: 7,
		ai_observations: 0,
		opportunity: "low_ctr",
		landings: 15,
		conversions: 4,
		revenue: [{ currency: "EUR", minor_unit_digits: 2, net_minor: 400 }],
		overall: { impressions: 5000, clicks: 20, ctr: 0.004 },
	};
	const report = {
		current: {
			overall: { days: 7 },
			native: {
				coverage: "observed",
				unresolved_sessions: null,
				unresolved_movements: null,
				conversion_declared: true,
			},
		},
		sort: "impressions",
		mode: "privacy",
		pages: [
			{
				host: "books.test",
				path: "/works",
				current: row,
				previous: row,
				click_change: 15,
			},
		],
		changes: { overall: {} },
		offset: 0,
		next_offset: null,
	} as unknown as SearchReport;
	const view = render(
		<SearchPages weak={false} report={report} change={vi.fn()} />,
	);
	expect(view.container.textContent).not.toContain("+15");
	expect(screen.queryByRole("button", { name: "Losing clicks" })).toBeNull();
	view.rerender(<SearchPages compare weak report={report} change={vi.fn()} />);
	expect(view.container.textContent).toContain("Unmatched count unavailable");
	expect(view.container.textContent).toContain("Before the #447 upgrade");
	expect(view.container.textContent).not.toMatch(
		/Low CTR|\+15|Net revenue|EUR/,
	);
	for (const name of ["Gaining clicks", "Losing clicks", "Review CTR"])
		expect(screen.getByRole("button", { name }).hasAttribute("disabled")).toBe(
			true,
		);
	view.rerender(
		<SearchPages compare weak={false} report={report} change={vi.fn()} />,
	);
	expect(view.container.textContent).toContain("Low CTR");
	expect(view.container.textContent).toContain("+15");
	view.rerender(
		<SearchPages
			weak
			report={{ ...report, sort: "opportunities" }}
			change={vi.fn()}
		/>,
	);
	expect(view.container.textContent).not.toContain("/works");
	expect(view.container.textContent).not.toMatch(/Net revenue|EUR/);
});

it("checks import age separately from the delay of Google results (#448)", () => {
	expect(panel).toHaveProperty("searchDelayed");
	const now = Date.parse("2026-11-02T03:30:00Z");
	const sync = {
		today: "2026-11-01",
		data_through: "2026-10-31",
		delay_days: 1,
		state: "done",
		failure: null,
		next_day: null,
		retry_at: null,
		pending_days: [],
		last_success: "2026-10-31T03:30:00Z",
	} as unknown as SearchSync;
	expect(panel.searchDelayed(sync, now)).toBe(false);
	for (const last_success of [
		null,
		"invalid",
		"2026-10-31T03:29:59Z",
		"2026-11-02T03:30:01Z",
	])
		expect(panel.searchDelayed({ ...sync, last_success }, now)).toBe(true);
	expect(
		panel.searchDelayed({ ...sync, pending_days: ["2026-10-12"] }, now),
	).toBe(true);
});

it("allows a reviewed local disconnect when a host mismatch blocks new Google setup (#508)", async () => {
	const id = crypto.randomUUID();
	const hosts = ["studio.test"],
		property = "sc-domain:studio.test",
		revision = crypto.randomUUID();
	const removed: unknown[] = [];
	vi.stubGlobal("fetch", async (r: Request) => {
		if (r.url.endsWith("/oauth")) return Response.json({}, { status: 409 });
		if (r.method === "DELETE") removed.push(await r.json());
		return Response.json({
			site_id: id,
			hosts,
			property,
			checked_at: null,
			...(removed.length
				? { state: "disconnected", revision: null }
				: { state: "mismatch", revision }),
		});
	});
	try {
		render(
			<panel.SearchPanel id={id} csrf={crypto.randomUUID()} extended={false} />,
		);
		await screen.findByText("Check Google access");
		const help = screen.getByRole("button", { name: "About Search scope" });
		fireEvent.click(help);
		expect(
			screen.getAllByText(/Pacific dates and ignores traffic filters/).length,
		).toBeGreaterThan(0);
		fireEvent.click(help);
		expect(
			screen.queryByRole("button", { name: "Reconnect with Google" }),
		).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
		expect(removed).toEqual([]);
		fireEvent.click(screen.getByRole("button", { name: "Confirm disconnect" }));
		await screen.findByText("Connect Search Console");
		expect(removed).toEqual([{ property, revision, hosts }]);
	} finally {
		vi.unstubAllGlobals();
	}
});

it("keeps owner controls available during report failures and skips reports during a pending choice (#508)", async () => {
	const id = crypto.randomUUID();
	const grant = {
		site_id: id,
		hosts: ["studio.test"],
		property: "sc-domain:studio.test",
		revision: crypto.randomUUID(),
		state: "connected",
		checked_at: null,
	};
	let ready = false;
	let reports = 0;
	let forbidden = false;
	vi.stubGlobal("fetch", async (r: Request) => {
		if (r.url.endsWith("/oauth"))
			return Response.json({
				...grant,
				method: "oauth",
				enabled: true,
				schedule: "daily",
				refresh_days: 3,
				state: ready ? "ready" : "idle",
				properties: ready ? [grant.property] : [],
				flow_id: ready ? crypto.randomUUID() : null,
				expires_at: ready ? new Date(Date.now() + 600000).toISOString() : null,
			});
		if (r.url.endsWith("/sync")) {
			reports++;
			return Response.json({}, { status: forbidden ? 403 : 503 });
		}
		return Response.json(grant);
	});
	try {
		render(
			<panel.SearchPanel id={id} csrf={crypto.randomUUID()} extended={false} />,
		);
		await screen.findByRole("alert");
		expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Reconnect with Google" }),
		).toBeTruthy();
		expect(reports).toBe(1);
		ready = true;
		fireEvent.click(screen.getByRole("button", { name: "Reload" }));
		await screen.findByRole("button", { name: "Confirm connection" });
		expect(screen.getByRole("button", { name: "Cancel setup" })).toBeTruthy();
		expect(reports).toBe(1);
		expect(screen.queryByRole("alert")).toBeNull();
		ready = false;
		forbidden = true;
		fireEvent.click(screen.getByRole("button", { name: "Reload" }));
		await screen.findByRole("alert");
		expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull();
	} finally {
		vi.unstubAllGlobals();
	}
});
