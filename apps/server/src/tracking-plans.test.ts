import { describe, expect, it, vi } from "vitest";
import type {
	PlanRules,
	TrackingPlanStore,
} from "./store/tracking-plan-store.js";
import { captureLogger } from "./test-helpers.js";
import {
	createTrackingPlans,
	PLAN_RELOAD_INTERVAL_MS,
	planFromRules,
} from "./tracking-plans.js";

/**
 * The tracking plans in memory (#192): what a plan says about one event, and
 * how a change of plan reaches ingest without a restart.
 */

const SITE = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";

function rules(
	events: Record<string, Record<string, "string" | "number" | "boolean">>,
	page: Record<string, "string" | "number" | "boolean"> = {},
): PlanRules {
	return {
		pageProperties: new Map(Object.entries(page)),
		events: new Map(
			Object.entries(events).map(([name, keys]) => [
				name,
				new Map(Object.entries(keys)),
			]),
		),
	};
}

const SIGNUP = rules(
	{ signup: { plan: "string", seats: "number", trial: "boolean" } },
	{ section: "string" },
);

describe("what a plan says about one event (#192)", () => {
	const plan = planFromRules(SIGNUP);

	it("drops a custom event whose name the plan does not declare", () => {
		expect(
			plan.check({ type: "event", name: "other", properties: {} }),
		).toEqual({ drop: "undeclared_event" });
		// Case matters, as it does at ingest.
		expect(
			plan.check({ type: "event", name: "Signup", properties: {} }),
		).toEqual({ drop: "undeclared_event" });
	});

	it("keeps a declared event and removes what it does not declare, with one reason each", () => {
		expect(
			plan.check({
				type: "event",
				name: "signup",
				properties: { plan: "pro", seats: 3, trial: false },
			}),
		).toEqual({ drop: null, remove: [], reasons: [] });
		expect(
			plan.check({
				type: "event",
				name: "signup",
				properties: { plan: "pro", extra: 1, more: "x" },
			}),
		).toEqual({
			drop: null,
			remove: ["extra", "more"],
			reasons: ["undeclared_property"],
		});
	});

	it("removes a declared property whose value has another type, as property_type", () => {
		expect(
			plan.check({
				type: "event",
				name: "signup",
				properties: { plan: 1, seats: "3", trial: "yes", extra: true },
			}),
		).toEqual({
			drop: null,
			remove: ["plan", "seats", "trial", "extra"],
			reasons: ["undeclared_property", "property_type"],
		});
	});

	it("always declares a page view and checks its properties against the page properties", () => {
		expect(
			plan.check({ type: "pageview", name: null, properties: {} }),
		).toEqual({ drop: null, remove: [], reasons: [] });
		expect(
			plan.check({
				type: "pageview",
				name: null,
				properties: { section: "docs", plan: "pro" },
			}),
		).toEqual({
			drop: null,
			remove: ["plan"],
			reasons: ["undeclared_property"],
		});
		expect(
			plan.check({ type: "pageview", name: null, properties: { section: 2 } }),
		).toEqual({ drop: null, remove: ["section"], reasons: ["property_type"] });
	});

	it("drops every custom event and keeps page views bare with an empty plan", () => {
		const empty = planFromRules(rules({}));
		expect(
			empty.check({ type: "event", name: "signup", properties: {} }),
		).toEqual({ drop: "undeclared_event" });
		expect(
			empty.check({ type: "pageview", name: null, properties: { a: "b" } }),
		).toEqual({ drop: null, remove: ["a"], reasons: ["undeclared_property"] });
	});

	it("never takes a name of Object.prototype for a declared one", () => {
		const empty = planFromRules(rules({}));
		for (const name of [
			"constructor",
			"toString",
			"__proto__",
			"hasOwnProperty",
		]) {
			expect(
				empty.check({ type: "event", name, properties: {} }),
				name,
			).toEqual({ drop: "undeclared_event" });
			expect(
				empty.check({
					type: "pageview",
					name: null,
					properties: { [name]: "x" },
				}).drop,
			).toBeNull();
		}
	});
});

/** A store whose answers a test changes, and which counts its reads. */
function store(initial: Map<string, PlanRules>) {
	let current = initial;
	let failing: Error | null = null;
	const reads: (string | undefined)[] = [];
	const fake: Pick<TrackingPlanStore, "strictRules"> = {
		strictRules: async (siteId) => {
			reads.push(siteId);
			if (failing !== null) throw failing;
			if (siteId === undefined) return new Map(current);
			const one = current.get(siteId);
			return one === undefined ? new Map() : new Map([[siteId, one]]);
		},
	};
	return {
		fake,
		reads,
		set: (next: Map<string, PlanRules>) => {
			current = next;
		},
		fail: (error: Error | null) => {
			failing = error;
		},
	};
}

describe("the plans ingest holds in memory (#192)", () => {
	it("holds a plan only for a site in strict mode, and null lets everything through", async () => {
		const backing = store(new Map([[SITE, SIGNUP]]));
		const plans = createTrackingPlans({
			store: backing.fake,
			logger: captureLogger().logger,
		});
		expect(plans.forSite(SITE)).toBeNull();
		expect(await plans.reload()).toBe(true);
		expect(
			plans.forSite(SITE)?.check({ type: "event", name: "x", properties: {} }),
		).toEqual({ drop: "undeclared_event" });
		expect(plans.forSite(OTHER)).toBeNull();
	});

	it("reloads one site at once when its plan changes, and leaves the others", async () => {
		const backing = store(new Map([[SITE, SIGNUP]]));
		const plans = createTrackingPlans({
			store: backing.fake,
			logger: captureLogger().logger,
		});
		await plans.reload();
		backing.set(new Map([[OTHER, rules({})]]));
		await plans.reload(OTHER);
		// The site that was not reloaded keeps what it had until the next full reload.
		expect(plans.forSite(SITE)).not.toBeNull();
		expect(plans.forSite(OTHER)).not.toBeNull();
		await plans.reload(SITE);
		expect(plans.forSite(SITE)).toBeNull();
		expect(backing.reads).toEqual([undefined, OTHER, SITE]);
	});

	it("keeps the last plans when a reload fails, and logs a named line with no data", async () => {
		const { logger, lines } = captureLogger();
		const backing = store(new Map([[SITE, SIGNUP]]));
		const plans = createTrackingPlans({ store: backing.fake, logger });
		await plans.reload();
		class DriverError extends Error {
			code = "57P01";
		}
		backing.fail(new DriverError(`signup ${SITE}`));
		expect(await plans.reload()).toBe(false);
		expect(await plans.reload(SITE)).toBe(false);
		expect(plans.forSite(SITE)).not.toBeNull();
		const entries = lines.map((line) => JSON.parse(line));
		expect(entries).toEqual([
			expect.objectContaining({
				level: "warn",
				event: "tracking_plans_reload_failed",
				error_class: "DriverError",
				error_code: "57P01",
			}),
			expect.objectContaining({ event: "tracking_plans_reload_failed" }),
		]);
		for (const line of lines) {
			expect(line).not.toContain("signup");
			expect(line).not.toContain(SITE);
		}
	});

	it("reloads every site on its timer, until it is stopped", async () => {
		vi.useFakeTimers();
		try {
			const backing = store(new Map());
			const plans = createTrackingPlans({
				store: backing.fake,
				logger: captureLogger().logger,
			});
			plans.start();
			backing.set(new Map([[SITE, SIGNUP]]));
			await vi.advanceTimersByTimeAsync(PLAN_RELOAD_INTERVAL_MS - 1);
			expect(plans.forSite(SITE)).toBeNull();
			await vi.advanceTimersByTimeAsync(1);
			expect(plans.forSite(SITE)).not.toBeNull();
			plans.stop();
			backing.set(new Map());
			await vi.advanceTimersByTimeAsync(PLAN_RELOAD_INTERVAL_MS * 3);
			expect(plans.forSite(SITE)).not.toBeNull();
			expect(backing.reads).toEqual([undefined]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("runs one reload at a time, in the order asked, so a change made after a full reload began wins", async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let answer = new Map([[SITE, SIGNUP]]);
		const reads: string[] = [];
		const plans = createTrackingPlans({
			store: {
				strictRules: async (siteId) => {
					reads.push(siteId ?? "all");
					if (siteId === undefined) {
						// A full reload that read the old plan and is slow to finish.
						const old = new Map(answer);
						await gate;
						return old;
					}
					return new Map(
						answer.has(siteId)
							? [[siteId, answer.get(siteId) as PlanRules]]
							: [],
					);
				},
			},
			logger: captureLogger().logger,
		});
		const full = plans.reload();
		// The full reload has read the old plan and waits.
		await new Promise((resolve) => setImmediate(resolve));
		expect(reads).toEqual(["all"]);
		// The site leaves strict mode while the full reload waits.
		answer = new Map();
		const one = plans.reload(SITE);
		release();
		await Promise.all([full, one]);
		expect(reads).toEqual(["all", SITE]);
		expect(plans.forSite(SITE)).toBeNull();
	});
});

describe("the names and keys a plan declares, for the caps (#180)", () => {
	it("holds them for every site with a plan, strict or not, and reloads one site at once", async () => {
		let answer = new Map([
			[SITE, { names: new Set(["signup"]), keys: new Set(["plan"]) }],
		]);
		const reads: (string | undefined)[] = [];
		const plans = createTrackingPlans({
			store: {
				strictRules: async () => new Map(),
				declaredNames: async (siteId) => {
					reads.push(siteId);
					return new Map(
						[...answer].filter(([id]) => siteId === undefined || id === siteId),
					);
				},
			},
			logger: captureLogger().logger,
		});
		expect(plans.declared(SITE)).toBeNull();
		await plans.reload();
		// No site is in strict mode, and the declared names are held all the same.
		expect(plans.forSite(SITE)).toBeNull();
		expect(plans.declared(SITE)?.names.has("signup")).toBe(true);
		expect(plans.declared(SITE)?.keys.has("plan")).toBe(true);
		expect(plans.declared(OTHER)).toBeNull();
		answer = new Map([
			[OTHER, { names: new Set(["other"]), keys: new Set<string>() }],
		]);
		await plans.reload(OTHER);
		expect(plans.declared(SITE)).not.toBeNull();
		expect(plans.declared(OTHER)?.names.has("other")).toBe(true);
		await plans.reload(SITE);
		expect(plans.declared(SITE)).toBeNull();
		expect(reads).toEqual([undefined, OTHER, SITE]);
	});
});

describe("a read of the declared names that fails (#180)", () => {
	it("keeps the last declared names, still updates the strict plans, and logs a named line", async () => {
		let failNames = false;
		let strict = new Map<string, PlanRules>();
		const { logger, lines } = captureLogger();
		const plans = createTrackingPlans({
			store: {
				strictRules: async () => new Map(strict),
				declaredNames: async () => {
					if (failNames) {
						throw Object.assign(new Error("down"), { code: "57P01" });
					}
					return new Map([
						[SITE, { names: new Set(["signup"]), keys: new Set<string>() }],
					]);
				},
			},
			logger,
		});
		await plans.reload();
		expect(plans.forSite(SITE)).toBeNull();
		failNames = true;
		strict = new Map([[SITE, SIGNUP]]);
		expect(await plans.reload()).toBe(false);
		expect(plans.forSite(SITE)).not.toBeNull();
		expect(plans.declared(SITE)?.names.has("signup")).toBe(true);
		strict = new Map();
		expect(await plans.reload(SITE)).toBe(false);
		expect(plans.forSite(SITE)).toBeNull();
		expect(plans.declared(SITE)?.names.has("signup")).toBe(true);
		expect(
			lines.map((line) => JSON.parse(line)).map((entry) => entry.event),
		).toEqual(["tracking_plans_reload_failed", "tracking_plans_reload_failed"]);
	});
});
