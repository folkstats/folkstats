import type { PropertyType, TrackingPlan } from "@folkstats/core";
import type { DeclaredNames } from "../name-register.js";

/**
 * Every read and write of the tracking plans (#192, migration 0018) goes
 * through this interface. A plan belongs to one site and is replaced whole.
 */

/**
 * What ingest needs of a site's plan: the names, the keys and the types. The
 * descriptions stay in the database.
 */
export interface PlanRules {
	/** A page view's property keys and their types. */
	pageProperties: Map<string, PropertyType>;
	/** Each declared event's name, with its property keys and their types. */
	events: Map<string, Map<string, PropertyType>>;
}

export interface TrackingPlanStore {
	/** The stored plan of one site, in its normal form. Empty when it has none. */
	get(siteId: string): Promise<TrackingPlan>;
	/**
	 * Replaces the site's plan whole, in one transaction that holds the site's
	 * row. False when there is no such site. With onlyIfEmpty, returns
	 * "conflict" if the locked plan has events or page properties (#41).
	 * Neither refusal writes anything.
	 */
	replace(
		siteId: string,
		plan: TrackingPlan,
		onlyIfEmpty?: true,
	): Promise<boolean | "conflict">;
	/**
	 * The rules of every site in strict mode, by site id, read in one
	 * statement. With `siteId`, only that site's, and an empty map when it is
	 * not in strict mode or does not exist. A site in strict mode with no plan
	 * has empty rules.
	 */
	strictRules(siteId?: string): Promise<Map<string, PlanRules>>;
	/**
	 * The event names and property keys the plan of every site with a plan
	 * declares, in strict mode or not, by site id, read in one statement
	 * (#180). With `siteId`, only that site's, and an empty map when it has
	 * no plan. The keys of page views and of every event are in one set.
	 */
	declaredNames(siteId?: string): Promise<Map<string, DeclaredNames>>;
}
