import { propertyTypeOf } from "@folkstats/core";
import type { PlanVerdict, TrackingPlan, TrackingPlans } from "./ingest.js";
import { describeError, type Logger } from "./log.js";
import type { DeclaredNames } from "./name-register.js";
import type {
	PlanRules,
	TrackingPlanStore,
} from "./store/tracking-plan-store.js";

/**
 * The tracking plans ingest holds in memory (#192). Ingest's check is
 * synchronous, so the plans of the sites in strict mode are read before an
 * event arrives and kept here: the names, the keys and the types, and no
 * description. A site that is not in strict mode has none here, and ingest
 * lets its events through. Beside them it holds the names and keys the plan
 * of every site declares, strict or not, which the caps on names and keys
 * never refuse (#180).
 *
 * A change reaches ingest two ways. A route that changes a plan or a site's
 * `strict` setting reloads that site at once, in the process that served it.
 * A timer reloads every site every 30 seconds, for a server that runs more
 * than one process or a change made by hand. Reloads run one at a time, in
 * the order asked, so a change made while a full reload was reading is never
 * overwritten by what that reload read.
 *
 * A reload that fails keeps the last plans and logs
 * `tracking_plans_reload_failed` with the class and the code of the error,
 * and nothing else. The strict plans and the declared names are read apart,
 * so a failure of one keeps the last of it and the other is still updated.
 * The timer is stopped by the shutdown hook.
 */

/** How often every plan is read again. */
export const PLAN_RELOAD_INTERVAL_MS = 30_000;

const NO_REMOVAL: PlanVerdict = { drop: null, remove: [], reasons: [] };

/** What one site's plan says about one event. */
export function planFromRules(rules: PlanRules): TrackingPlan {
	return {
		check(event) {
			let declared = rules.pageProperties;
			if (event.type === "event") {
				// A Map holds only what the plan declared, so a name of
				// Object.prototype is never taken for one.
				const found = rules.events.get(event.name ?? "");
				if (found === undefined) return { drop: "undeclared_event" };
				declared = found;
			}
			const remove: string[] = [];
			let undeclared = false;
			let wrongType = false;
			for (const [key, value] of Object.entries(event.properties)) {
				const type = declared.get(key);
				if (type === undefined) {
					undeclared = true;
					remove.push(key);
				} else if (type !== propertyTypeOf(value)) {
					wrongType = true;
					remove.push(key);
				}
			}
			if (remove.length === 0) return NO_REMOVAL;
			return {
				drop: null,
				remove,
				reasons: [
					...(undeclared ? (["undeclared_property"] as const) : []),
					...(wrongType ? (["property_type"] as const) : []),
				],
			};
		},
	};
}

export interface LiveTrackingPlans extends TrackingPlans {
	/** The names and keys the site's plan declares, strict or not, or null (#180). */
	declared(siteId: string): DeclaredNames | null;
	/**
	 * Reads the plans of every site in strict mode, or of one site, again.
	 * True when it worked. A failure keeps the last plans, is logged, and is
	 * never thrown.
	 */
	reload(siteId?: string): Promise<boolean>;
	/** Starts the timer that reloads every site. */
	start(): void;
	/** Stops the timer. The shutdown hook calls it. */
	stop(): void;
}

export interface TrackingPlansOptions {
	/**
	 * Without `declaredNames`, no name or key counts as declared to the caps
	 * (#180). A test of strict mode alone leaves it out.
	 */
	store: Pick<TrackingPlanStore, "strictRules"> &
		Partial<Pick<TrackingPlanStore, "declaredNames">>;
	logger: Logger;
	/** Defaults to `PLAN_RELOAD_INTERVAL_MS`. */
	intervalMs?: number;
}

export function createTrackingPlans(
	options: TrackingPlansOptions,
): LiveTrackingPlans {
	const intervalMs = options.intervalMs ?? PLAN_RELOAD_INTERVAL_MS;
	let plans = new Map<string, TrackingPlan>();
	let declared = new Map<string, DeclaredNames>();
	let queue: Promise<unknown> = Promise.resolve();
	let timer: ReturnType<typeof setInterval> | null = null;
	/** A full reload is waiting or running, so a tick of the timer adds none. */
	let fullPending = false;

	/** The class and the code only. Never a site, a name or a message. */
	function failed(error: unknown): false {
		options.logger.log({
			level: "warn",
			event: "tracking_plans_reload_failed",
			...describeError(error),
		});
		return false;
	}

	/**
	 * Reads the strict plans and the declared names apart, so a failure of
	 * one keeps the last of it and still takes the other.
	 */
	async function read(siteId: string | undefined): Promise<boolean> {
		const strict = await readStrict(siteId).then(() => true, failed);
		const names = await readDeclared(siteId).then(() => true, failed);
		return strict && names;
	}

	async function readStrict(siteId: string | undefined): Promise<void> {
		const rules = await options.store.strictRules(siteId);
		if (siteId === undefined) {
			plans = new Map(
				[...rules].map(([id, site]) => [id, planFromRules(site)]),
			);
			return;
		}
		const site = rules.get(siteId);
		const next = new Map(plans);
		if (site === undefined) next.delete(siteId);
		else next.set(siteId, planFromRules(site));
		plans = next;
	}

	async function readDeclared(siteId: string | undefined): Promise<void> {
		if (options.store.declaredNames === undefined) return;
		const names = await options.store.declaredNames(siteId);
		if (siteId === undefined) {
			declared = names;
			return;
		}
		const next = new Map(declared);
		const own = names.get(siteId);
		if (own === undefined) next.delete(siteId);
		else next.set(siteId, own);
		declared = next;
	}

	function reload(siteId?: string): Promise<boolean> {
		if (siteId === undefined) fullPending = true;
		const run = queue.then(async () => {
			if (siteId === undefined) fullPending = false;
			return read(siteId);
		});
		queue = run;
		return run;
	}

	return {
		forSite: (siteId) => plans.get(siteId) ?? null,
		declared: (siteId) => declared.get(siteId) ?? null,
		reload,
		start() {
			if (timer !== null) return;
			timer = setInterval(() => {
				if (!fullPending) void reload();
			}, intervalMs);
			timer.unref();
		},
		stop() {
			if (timer !== null) clearInterval(timer);
			timer = null;
		},
	};
}
