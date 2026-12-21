// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LiveActivity } from "./live-activity";

const read = vi.fn();
const answer = (visitors: number, site_id = "one") => {
	const now = Date.now();
	return Response.json({
		visitors,
		site_id,
		since: new Date(now - 300000).toISOString(),
		until: new Date(now).toISOString(),
		window_seconds: 300,
	});
};
const advance = async (ms: number) => {
	await act(async () => {
		await vi.advanceTimersByTimeAsync(ms);
	});
};
beforeEach(() => {
	vi.useFakeTimers();
	read.mockReset().mockImplementation(() => Promise.resolve(answer(0)));
	vi.stubGlobal("fetch", read);
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.useRealTimers();
});
it("reads only the site's rolling count, updates, pauses and resumes immediately", async () => {
	const view = render(<LiveActivity id="one" />);
	await advance(0);
	const req = read.mock.calls[0]?.[0] as Request;
	expect(req.url).toBe(
		`${window.location.origin}/v1/sites/one/query/live?countries=true`,
	);
	expect(req.method).toBe("GET");
	expect(req.redirect).toBe("error");
	expect(req.cache).toBe("no-store");
	expect(screen.getByTestId("live-count").textContent).toBe("0");
	read.mockImplementation(() => Promise.resolve(answer(12)));
	await advance(15000);
	expect(screen.getByTestId("live-count").textContent).toBe("12");
	fireEvent.click(screen.getByRole("button", { name: "Pause updates" }));
	await advance(30000);
	expect(screen.getByText("Paused")).toBeTruthy();
	expect(screen.getByText("Last 5 minutes")).toBeTruthy();
	expect(screen.getByTestId("live-count").textContent).toBe("12");
	expect(
		screen.getByRole("list", { name: "Observed visitor counts" }),
	).toBeTruthy();
	expect(read).toHaveBeenCalledTimes(2);
	fireEvent.click(screen.getByRole("button", { name: "Resume updates" }));
	await advance(0);
	expect(read).toHaveBeenCalledTimes(3);
	view.unmount();
	await advance(30000);
	expect(read).toHaveBeenCalledTimes(3);
});
it("refreshes the site day at midnight, and pauses both readings without asking Privacy for money", async () => {
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
	vi.setSystemTime(new Date("2026-12-17T23:59:50Z"));
	const csrf = crypto.randomUUID();
	const reads: Request[] = [];
	read.mockImplementation(async (req: Request) => {
		if (req.method === "GET") return answer(0);
		reads.push(req);
		const now = new Date();
		const date = now.toISOString().slice(0, 10);
		const hour = (n: number) =>
			new Date(Date.parse(date) + n * 3600000).toISOString();
		return Response.json({
			site_id: "one",
			interval: "hour",
			range: { time_zone: "UTC", from: hour(0), to: hour(24) },
			freshness: { as_of: now.toISOString() },
			metrics: { visitors: now.getUTCHours() },
			points: Array.from({ length: 24 }, (_, i) => ({
				label: hour(i).slice(0, 16),
				start: hour(i),
				end: hour(i + 1),
				metrics: { visitors: 1 },
			})),
		});
	});
	render(<LiveActivity id="one" csrf={csrf} />);
	await advance(0);
	expect(screen.getByTestId("summary-visitors").textContent).toBe("23");
	expect(reads.map((r) => new URL(r.url).pathname)).toEqual([
		"/v1/sites/one/query/totals",
		"/v1/sites/one/query/timeseries",
	]);
	for (const r of reads) {
		expect(r.redirect).toBe("error");
		expect(r.cache).toBe("no-store");
		expect(new URL(r.url).origin).toBe(window.location.origin);
		expect(r.headers.get("x-csrf-token") === csrf).toBe(true);
		expect(await r.json()).toMatchObject({
			range: { preset: "today" },
			filters: [{ dimension: "kind", operator: "in", values: ["person"] }],
		});
	}
	await advance(10000);
	expect(screen.getByTestId("summary-visitors").textContent).toBe("0");
	expect(reads).toHaveLength(4);
	fireEvent.click(screen.getByRole("button", { name: "Pause updates" }));
	await advance(90000);
	expect(reads).toHaveLength(4);
	fireEvent.click(screen.getByRole("button", { name: "Resume updates" }));
	await advance(0);
	expect(reads).toHaveLength(6);
});

it("never displays a failed, mismatched or invalid response as zero or keeps an old count current", async () => {
	read
		.mockResolvedValueOnce(answer(3))
		.mockResolvedValueOnce(answer(4, "other"))
		.mockResolvedValueOnce(answer(-1))
		.mockRejectedValueOnce(new Error("offline"));
	render(<LiveActivity id="one" />);
	await advance(0);
	expect(screen.getByTestId("live-count").textContent).toBe("3");
	for (let i = 0; i < 3; i++) {
		await advance(15000);
		expect(screen.queryByTestId("live-count")).toBeNull();
		expect(screen.getByText("Live count unavailable")).toBeTruthy();
	}
	await advance(15000);
	expect(screen.getByTestId("live-count").textContent).toBe("0");
});
it("replays the current count to a late rail without another request or a stale reading", async () => {
	read.mockResolvedValueOnce(answer(35));
	const view = render(<LiveActivity id="one" />);
	await advance(0);
	const seen = vi.fn();
	const onCount = (event: Event) => seen((event as CustomEvent).detail);
	window.addEventListener("folkstats:live-count", onCount);
	try {
		const ready = () => fireEvent(window, new Event("folkstats:live-ready"));
		ready();
		expect(seen).toHaveBeenLastCalledWith({ id: "one", visitors: 35 });
		expect(read).toHaveBeenCalledTimes(1);
		fireEvent.click(screen.getByRole("button", { name: "Pause updates" }));
		seen.mockClear();
		ready();
		expect(seen).not.toHaveBeenCalled();
	} finally {
		window.removeEventListener("folkstats:live-count", onCount);
		view.unmount();
	}
});

it("reports a confirmed zero once while keeping country lookup warnings (#672)", async () => {
	const empty = { ...(await answer(0).json()), countries: [] };
	read.mockResolvedValueOnce(Response.json(empty));
	read.mockResolvedValueOnce(
		Response.json({
			...empty,
			country_lookup: { status: "unconfigured" },
		}),
	);
	render(<LiveActivity id="one" />);
	await advance(0);
	expect(screen.getByTestId("live-count").textContent).toBe("0");
	expect(screen.queryByRole("heading", { name: "Countries" })).toBeNull();
	await advance(15000);
	expect(screen.getByText(/Country lookup is off/)).toBeTruthy();
	expect(screen.queryByText(/No visitors in the last five minutes/)).toBeNull();
});
it("requests country totals, keeps missing locations and exposes the slow rotation", async () => {
	const now = Date.now();
	read.mockResolvedValueOnce(
		Response.json({
			visitors: 13,
			site_id: "one",
			since: new Date(now - 300000).toISOString(),
			until: new Date(now).toISOString(),
			window_seconds: 300,
			countries: [
				{ country: "BR", visitors: 11, recent: 3 },
				{ country: null, visitors: 2, recent: 0 },
			],
		}),
	);
	render(<LiveActivity id="one" />);
	await advance(0);
	expect(screen.getByText("Brazil")).toBeTruthy();
	expect(screen.getByText("Unknown country")).toBeTruthy();
	expect(screen.getByText("11")).toBeTruthy();
	expect(screen.getByTestId("live-count").textContent).toBe("13");
	expect(
		(
			screen.getByRole("combobox", {
				name: "Globe rotation",
			}) as HTMLSelectElement
		).value,
	).toBe("120");
	const req = read.mock.calls[0]?.[0] as Request;
	expect(new URL(req.url).searchParams.get("countries")).toBe("true");
});
it.each([
	[{ country: "BR", visitors: 5, recent: 0 }],
	[{ country: "BR", visitors: 4, recent: 5 }],
	[
		{ country: "BR", visitors: 2, recent: 1 },
		{ country: "BR", visitors: 2, recent: 0 },
	],
	[{ country: "<x>", visitors: 4, recent: 0 }],
])(
	"discards a malformed breakdown and keeps the independent count (%#)",
	async (...countries) => {
		const now = Date.now();
		read.mockResolvedValueOnce(
			Response.json({
				visitors: 4,
				site_id: "one",
				since: new Date(now - 300000).toISOString(),
				until: new Date(now).toISOString(),
				window_seconds: 300,
				countries,
			}),
		);
		render(<LiveActivity id="one" />);
		await advance(0);
		expect(screen.getByTestId("live-count").textContent).toBe("4");
		expect(screen.getByText("Country data unavailable")).toBeTruthy();
		expect(screen.queryByText("Brazil")).toBeNull();
	},
);

it("keeps the chosen rotation while awaiting a new reading after pause or tab changes", async () => {
	const reading = async () =>
		Response.json({
			...(await answer(1).json()),
			countries: [{ country: "BR", visitors: 1, recent: 0 }],
			country_lookup: {
				status: "stale",
				month: "2020-03",
				attribution_url: "https://db-ip.com",
			},
		});
	read.mockImplementation(reading);
	render(<LiveActivity id="one" />);
	await advance(0);
	const speed = () =>
		screen.getByRole("combobox", {
			name: "Globe rotation",
		}) as HTMLSelectElement;
	fireEvent.change(speed(), { target: { value: "0" } });
	fireEvent.click(screen.getByRole("button", { name: "Pause updates" }));
	fireEvent.click(screen.getByRole("button", { name: "Resume updates" }));
	expect(screen.queryByText("Country data unavailable")).toBeNull();
	expect(screen.queryByText("Brazil")).toBeNull();
	await advance(0);
	expect(speed().value).toBe("0");
	const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
	fireEvent(document, new Event("visibilitychange"));
	hidden.mockReturnValue(false);
	fireEvent(document, new Event("visibilitychange"));
	expect(screen.queryByText("Brazil")).toBeNull();
	await advance(0);
	expect(speed().value).toBe("0");
	expect(screen.getByText("Brazil")).toBeTruthy();
	expect(screen.getByText(/Country lookup is out of date/)).toBeTruthy();
});

it("aborts pending work when hidden and ignores late replies", async () => {
	let finish: (r: Response) => void = () => {};
	read.mockImplementationOnce(
		() =>
			new Promise<Response>((resolve) => {
				finish = resolve;
			}),
	);
	render(<LiveActivity id="one" />);
	await advance(0);
	const req = read.mock.calls[0]?.[0] as Request;
	const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
	fireEvent(document, new Event("visibilitychange"));
	expect(req.signal.aborted).toBe(true);
	await advance(45000);
	expect(read).toHaveBeenCalledTimes(1);
	hidden.mockReturnValue(false);
	fireEvent(document, new Event("visibilitychange"));
	await advance(0);
	finish(answer(99));
	await advance(0);
	expect(screen.getByTestId("live-count").textContent).toBe("0");
});

it("holds the last complete observation if paused mid-refresh and trims old samples", async () => {
	render(<LiveActivity id="one" />);
	await advance(0);
	await advance(330000);
	expect(screen.getAllByRole("listitem")).toHaveLength(21);
	fireEvent.click(screen.getByRole("button", { name: "Pause updates" }));
	read.mockImplementationOnce(() => new Promise<Response>(() => {}));
	fireEvent.click(screen.getByRole("button", { name: "Resume updates" }));
	fireEvent.click(screen.getByRole("button", { name: "Pause updates" }));
	expect(screen.getByTestId("live-count").textContent).toBe("0");
	expect(screen.getAllByRole("listitem")).toHaveLength(21);
});
