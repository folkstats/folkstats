import {
	normalizeTrackingPlan,
	type PlanProperties,
	type PropertyType,
	type TrackingPlan,
} from "@folkstats/core";
import { Kysely, PostgresDialect, sql } from "kysely";
import type pg from "pg";
import type { DeclaredNames } from "../name-register.js";
import type { PlanRules, TrackingPlanStore } from "./tracking-plan-store.js";

/**
 * The tracking plans in Postgres (#192, migration 0018). A plan is replaced
 * whole in one transaction that holds its site's row, so two writes of one
 * plan never mix, and every read is one statement, so it never sees half of
 * a write.
 */

/** One row of a read: the site, an event, or a property of an event or of page views. */
interface PlanRow {
	site_id: string;
	kind: "site" | "event" | "property";
	event_name: string | null;
	key: string | null;
	type: PropertyType | null;
	description: string | null;
}

/** The sites in strict mode. Only a stored true is strict. */
const STRICT = sql`s.settings @> '{"strict": true}'::jsonb`;

export class PgTrackingPlanStore implements TrackingPlanStore {
	private readonly db: Kysely<Record<string, never>>;

	constructor(pool: pg.Pool) {
		// The pool belongs to the caller. Kysely is not destroyed here.
		this.db = new Kysely<Record<string, never>>({
			dialect: new PostgresDialect({ pool }),
		});
	}

	async get(siteId: string): Promise<TrackingPlan> {
		const { rows } = await sql<PlanRow & { conversion: boolean }>`
			select e.site_id, 'event' as kind, e.name as event_name, null as key,
				null as type, e.description, e.conversion
			from tracking_plan_events e
			where e.site_id = ${siteId}
			union all
			select p.site_id, 'property' as kind, p.event_name, p.key, p.type,
				p.description, false
			from tracking_plan_properties p
			where p.site_id = ${siteId}`.execute(this.db);
		const page: [string, PlanProperties[string]][] = [];
		const events = new Map<
			string,
			{
				description: string;
				conversion: boolean;
				properties: [string, PlanProperties[string]][];
			}
		>();
		for (const row of rows) {
			if (row.kind === "event") {
				events.set(row.event_name as string, {
					description: row.description as string,
					conversion: row.conversion,
					properties: [],
				});
			}
		}
		for (const row of rows) {
			if (row.kind !== "property") continue;
			const property = {
				type: row.type as PropertyType,
				description: row.description as string,
			};
			if (row.event_name === null) page.push([row.key as string, property]);
			else
				events
					.get(row.event_name)
					?.properties.push([row.key as string, property]);
		}
		// Built with `Object.fromEntries`, so a name such as `__proto__` is an
		// own key like any other.
		return normalizeTrackingPlan({
			page_properties: Object.fromEntries(page),
			events: Object.fromEntries(
				[...events].map(([name, event]) => [
					name,
					{
						description: event.description,
						conversion: event.conversion,
						properties: Object.fromEntries(event.properties),
					},
				]),
			),
		});
	}

	async replace(
		siteId: string,
		plan: TrackingPlan,
		onlyIfEmpty?: true,
	): Promise<boolean | "conflict"> {
		const events = Object.entries(plan.events);
		const properties = [
			...Object.entries(plan.page_properties).map(([key, property]) => ({
				event: null as string | null,
				key,
				...property,
			})),
			...events.flatMap(([name, event]) =>
				Object.entries(event.properties).map(([key, property]) => ({
					event: name as string | null,
					key,
					...property,
				})),
			),
		];
		return await this.db.transaction().execute(async (trx) => {
			// One write of a site's plan at a time, and none for a site that is gone.
			const locked = await sql<{
				id: string;
			}>`select id from sites where id = ${siteId} for update`.execute(trx);
			if (locked.rows.length === 0) return false;
			if (onlyIfEmpty) {
				// Read in a separate statement after the lock so we see the
				// committed plan of any writer we waited for (#41).
				const current = await sql`
					select 1 where exists (select 1 from tracking_plan_events where site_id = ${siteId})
						or exists (select 1 from tracking_plan_properties where site_id = ${siteId})`.execute(
					trx,
				);
				if (current.rows.length > 0) return "conflict";
			} else {
				// The properties of the events go with them.
				await sql`delete from tracking_plan_properties where site_id = ${siteId}`.execute(
					trx,
				);
				await sql`delete from tracking_plan_events where site_id = ${siteId}`.execute(
					trx,
				);
			}
			if (events.length > 0) {
				await sql`
					insert into tracking_plan_events (site_id, name, description, conversion)
					select ${siteId}::uuid, e.name, e.description, e.conversion
					from unnest(
						${events.map(([name]) => name)}::text[],
						${events.map(([, event]) => event.description)}::text[],
						${events.map(([, event]) => event.conversion ?? false)}::boolean[]
					) as e(name, description, conversion)`.execute(trx);
			}
			if (properties.length > 0) {
				await sql`
					insert into tracking_plan_properties
						(site_id, event_name, key, type, description)
					select ${siteId}::uuid, p.event_name, p.key, p.type, p.description
					from unnest(
						${properties.map((property) => property.event)}::text[],
						${properties.map((property) => property.key)}::text[],
						${properties.map((property) => property.type)}::text[],
						${properties.map((property) => property.description)}::text[]
					) as p(event_name, key, type, description)`.execute(trx);
			}
			return true;
		});
	}

	async strictRules(siteId?: string): Promise<Map<string, PlanRules>> {
		const only = siteId === undefined ? sql`` : sql`and s.id = ${siteId}`;
		// One statement, so it reads one state of every plan.
		const { rows } = await sql<PlanRow>`
			select s.id as site_id, 'site' as kind, null as event_name, null as key,
				null as type, null as description
			from sites s
			where ${STRICT} ${only}
			union all
			select e.site_id, 'event' as kind, e.name, null, null, null
			from tracking_plan_events e
			join sites s on s.id = e.site_id
			where ${STRICT} ${only}
			union all
			select p.site_id, 'property' as kind, p.event_name, p.key, p.type, null
			from tracking_plan_properties p
			join sites s on s.id = p.site_id
			where ${STRICT} ${only}`.execute(this.db);
		const found = new Map<string, PlanRules>();
		for (const row of rows) {
			if (row.kind === "site") {
				found.set(row.site_id, {
					pageProperties: new Map(),
					events: new Map(),
				});
			}
		}
		for (const row of rows) {
			if (row.kind === "event") {
				found.get(row.site_id)?.events.set(row.event_name as string, new Map());
			}
		}
		for (const row of rows) {
			if (row.kind !== "property") continue;
			const site = found.get(row.site_id);
			if (site === undefined) continue;
			const keys =
				row.event_name === null
					? site.pageProperties
					: site.events.get(row.event_name);
			keys?.set(row.key as string, row.type as PropertyType);
		}
		return found;
	}

	async declaredNames(siteId?: string): Promise<Map<string, DeclaredNames>> {
		const onlyEvents =
			siteId === undefined ? sql`` : sql`where e.site_id = ${siteId}`;
		const onlyKeys =
			siteId === undefined ? sql`` : sql`where p.site_id = ${siteId}`;
		// One statement, so it reads one state of the plan.
		const { rows } = await sql<{
			site_id: string;
			kind: "name" | "key";
			text: string;
		}>`
			select e.site_id, 'name' as kind, e.name as text
			from tracking_plan_events e ${onlyEvents}
			union all
			select p.site_id, 'key' as kind, p.key as text
			from tracking_plan_properties p ${onlyKeys}`.execute(this.db);
		const found = new Map<string, { names: Set<string>; keys: Set<string> }>();
		for (const row of rows) {
			let site = found.get(row.site_id);
			if (site === undefined) {
				site = { names: new Set(), keys: new Set() };
				found.set(row.site_id, site);
			}
			(row.kind === "name" ? site.names : site.keys).add(row.text);
		}
		return found;
	}
}
