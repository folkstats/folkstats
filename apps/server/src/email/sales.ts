import { randomUUID } from "node:crypto";
import { emailSettingsSchema } from "@folkstats/core";
import type pg from "pg";
import type { EventStore } from "../store/event-store.js";
import { withEmailFooter } from "./footer.js";
import type { PgEmailOutbox } from "./outbox.js";
import { type Sale, saleMessage } from "./sale-message.js";

export interface SaleOptions {
	store: EventStore;
	publicUrl?: string | undefined;
	clock?: () => Date;
}
interface Recipient {
	id: string;
	to: string;
}
interface Pending extends Sale {
	sale_grant: string;
	first_payment: boolean;
}
interface Site {
	id: string;
	sale_grant: string;
	settings: unknown;
	exclusions: unknown;
	today: string;
	used: number;
}
const fields = `r.id,r.site_id,r.occurred_at,r.livemode,r.amount_minor,r.currency,r.product_ref,
 case when not r.actor_unlinked then r.attribution_state end as attribution_state,r.first_channel,r.last_channel,r.first_landing_page`;
function origin(value?: string) {
	if (!value || !URL.canParse(value)) return null;
	const url = new URL(value);
	return url.protocol === "https:" && url.href === `${url.origin}/`
		? url.origin
		: null;
}

export class PgSaleNotifications {
	constructor(
		private readonly pool: pg.Pool,
		private readonly outbox: PgEmailOutbox,
		private readonly recipients: (site: string) => Promise<Recipient[]>,
		private readonly options?: SaleOptions,
	) {}

	private async visit(site: string, payment: string) {
		return (await this.options?.store.saleContext?.(site, payment)) ?? null;
	}

	async preview(site: string, live: boolean) {
		const row = (
			await this.pool.query<Sale & { exclusions: unknown }>(
				`select ${fields},coalesce(s.settings->'excluded_paths','[]'::jsonb) as exclusions
 from revenue_events r join sites s on s.id=r.site_id
 where r.site_id=$1 and s.analytics_mode='extended' and s.archived_at is null
 and r.livemode=$2 and r.movement='payment' and r.amount_minor>0
 order by r.received_at desc,r.id desc limit 1`,
				[site, live],
			)
		).rows[0];
		return row
			? withEmailFooter(
					saleMessage(row, await this.visit(site, row.id), row.exclusions),
				)
			: null;
	}

	// The guard is inside the sealed envelope only. A reduced snapshot of a
	// linked purchase must not outlive the link or the grant in a held queue.
	async permitted(
		site: string,
		grant: string | null,
		guard: string | undefined,
	) {
		if (!grant || !guard) return false;
		const [generation, paymentId, hadActor, hadSource] = JSON.parse(guard);
		if (grant !== generation) return false;
		if (!paymentId) return true; // Counts only.
		const found = await this.pool.query(
			`
 select 1 from revenue_events r join sites s on r.site_id=s.id
 where r.site_id=$1 and r.id=$2 and r.sale_grant=$3 and s.sale_grant=$3 and r.sale_staged
 and (not r.actor_unlinked or not ($4::boolean or $5::boolean))
 and (r.livemode or s.settings#>'{email,sales_test}'='true'::jsonb)
 and (not $4::boolean or r.user_id is not null or r.session_id is not null)
 and (not $5::boolean or r.attribution_state='attributed')`,
			[site, paymentId, grant, hadActor, hadSource],
		);
		return found.rowCount === 1;
	}

	async timeline(token: string) {
		const row = (
			await this.pool.query<{
				id: string;
				site_id: string;
				slug: string;
				livemode: boolean;
			}>(
				`
 select r.id,r.site_id,s.slug,r.livemode from revenue_events r join sites s on s.id=r.site_id
 where not r.actor_unlinked and r.sale_token=$1 and s.sale_grant=r.sale_grant and s.archived_at is null
 and s.analytics_mode='extended'`,
				[token],
			)
		).rows[0];
		if (!row) return null;
		const actor = (await this.visit(row.site_id, row.id))?.actor;
		if (!actor) return null;
		const params = new URLSearchParams({
			type: actor.type,
			actor: actor.id,
			...(!row.livemode ? { mode: "test" } : {}),
		});
		return `/s/${encodeURIComponent(row.slug)}/timeline?${params}`;
	}

	// The accounting write never calls the producer or provider. One producer
	// atomically records its decisions, overflow counts and sealed envelopes.
	async run() {
		const db = await this.pool.connect();
		try {
			await db.query("begin");
			await db.query(
				"set local lock_timeout='250ms';set local statement_timeout='5s'",
			);
			const lock = await db.query<{ ok: boolean }>(
				"select pg_try_advisory_xact_lock(hashtext('molted-metrics:sales')) as ok",
			);
			if (lock.rows[0]?.ok) await this.stage(db);
			await db.query("commit");
		} catch (error) {
			await db.query("rollback");
			throw error;
		} finally {
			db.release();
		}
	}

	private async stage(db: pg.PoolClient) {
		const now = this.options?.clock?.() ?? new Date();
		await db.query(
			`delete from sale_overflow o using sites s where o.site_id=s.id and o.grant_id is distinct from s.sale_grant`,
		);
		// Only stored, positive payments ever carry a grant. Old rows with no
		// order predate all current grants, but count as prior purchases.
		const { rows } = await db.query<Pending>(`
 with batch as materialized (
 select r.* from revenue_events r where r.sale_grant is not null and not r.sale_staged
 order by r.sale_order limit 25)
 select ${fields},r.sale_grant,
 (r.type='payment' and (r.customer_ref is not null or r.user_id is not null)
 and not exists(select from revenue_events p where p.site_id=r.site_id
 and p.provider=r.provider and p.livemode=r.livemode and p.movement='payment'
 and p.amount_minor>0 and (p.sale_order is null or p.sale_order<r.sale_order)
 and ((r.customer_ref is not null and p.customer_ref=r.customer_ref)
 or (r.customer_ref is null and p.user_id=r.user_id)))) as first_payment
 from batch r order by r.sale_order`);
		const sites = await db.query<Site>(
			`select s.id,s.sale_grant,s.settings->'email' as settings,coalesce(s.settings->'excluded_paths','[]'::jsonb) as exclusions,
 ($1::timestamptz at time zone s.time_zone)::date::text as today,
 (select count(*)::int from email_outbox e where e.site_id=s.id and e.kind='sale'
 and e.created_at >= $1::timestamptz - interval '48 hours'
 and (e.created_at at time zone s.time_zone)::date=($1::timestamptz at time zone s.time_zone)::date) as used
 from sites s where s.sale_grant is not null and
 (s.id=any($2::uuid[]) or exists(select from sale_overflow o where o.site_id=s.id
 and o.grant_id=s.sale_grant and o.day<($1::timestamptz at time zone s.time_zone)::date))`,
			[now, rows.map((r) => r.site_id)],
		);
		const tokens = new Map<string, string>();
		for (const site of sites.rows) {
			await this.forSite(
				db,
				site,
				rows.filter(
					(r) => r.site_id === site.id && r.sale_grant === site.sale_grant,
				),
				tokens,
			);
		}
		// Also retire superseded grants. Acquire row locks only for this last
		// statement, and touch no financial, identity or attribution fields.
		if (rows.length)
			await db.query(
				`update revenue_events r set sale_staged=true,sale_token=t.token
 from unnest($1::uuid[],$2::uuid[]) as t(id,token)
 where r.id=t.id and not r.sale_staged`,
				[rows.map((r) => r.id), rows.map((r) => tokens.get(r.id) ?? null)],
			);
	}

	private async forSite(
		db: pg.PoolClient,
		site: Site,
		payments: Pending[],
		tokens: Map<string, string>,
	) {
		const settings = emailSettingsSchema.parse(site.settings);
		const targets = (await this.recipients(site.id)).filter((r) =>
			settings.recipients.includes(r.id),
		);
		let remaining = Math.max(0, settings.daily_caps.sale - site.used);
		const queue = async (
			to: string,
			logicalKey: string,
			message: { subject: string; text: string },
			snapshot?: [string, boolean, boolean],
		) => {
			await this.outbox.enqueue(
				{
					siteId: site.id,
					kind: "sale",
					logicalKey,
					to,
					guards: {
						[site.id]: JSON.stringify([site.sale_grant, ...(snapshot ?? [])]),
					},
					...message,
				},
				db,
			);
			remaining--;
		};
		// One aggregate per recipient across closed local dates. Oldest missed
		// recipient goes first even when one day's cap cannot reach everyone.
		if (remaining > 0) {
			const due = await db.query<{
				recipient_id: string;
				live: string;
				test: string;
				last: string;
			}>(
				`
 select recipient_id,sum(live_count) as live,sum(test_count) as test,max(day)::text as last
 from sale_overflow where site_id=$1 and grant_id=$2 and day<$3
 group by recipient_id order by min(day),recipient_id`,
				[site.id, site.sale_grant, site.today],
			);
			for (const total of due.rows) {
				if (!remaining) break;
				const target = targets.find((t) => t.id === total.recipient_id);
				if (!target) continue;
				const lines = [];
				if (total.live !== "0")
					lines.push(`Additional live sales ${total.live}`);
				if (total.test !== "0")
					lines.push(`Additional test sales ${total.test}`);
				await queue(target.to, `summary:${site.sale_grant}:${total.last}`, {
					subject:
						total.test === "0"
							? "Additional payments"
							: "Additional payments including test sales",
					text: lines.join("\n"),
				});
				await db.query(
					"delete from sale_overflow where site_id=$1 and grant_id=$2 and recipient_id=$3 and day<$4",
					[site.id, site.sale_grant, target.id, site.today],
				);
			}
		}
		const counts = new Map<string, { live: number; test: number }>();
		const base = origin(this.options?.publicUrl);
		for (const payment of payments) {
			let token: string | null = null;
			if (
				(settings.sales === "every" ||
					(settings.sales === "first" && payment.first_payment)) &&
				(payment.livemode || settings.sales_test)
			) {
				const individuals = targets.slice(0, remaining);
				if (individuals.length) {
					const visit = await this.visit(site.id, payment.id);
					token = visit?.actor && base ? randomUUID() : null;
					const message = saleMessage(
						payment,
						visit,
						site.exclusions,
						token ? `${base}/v1/email/sales/${token}` : undefined,
					);
					for (const recipient of individuals)
						await queue(recipient.to, `payment:${payment.id}`, message, [
							payment.id,
							!!visit?.actor,
							payment.attribution_state === "attributed",
						]);
				}
				for (const missed of targets.slice(individuals.length)) {
					const count = counts.get(missed.id) ?? { live: 0, test: 0 };
					if (payment.livemode) count.live++;
					else count.test++;
					counts.set(missed.id, count);
				}
			}
			if (token) tokens.set(payment.id, token);
		}
		for (const [recipient, count] of counts) {
			await db.query(
				`insert into sale_overflow(site_id,grant_id,day,recipient_id,live_count,test_count)
 values($1,$2,$3,$4,$5,$6) on conflict (site_id,grant_id,day,recipient_id) do update set
 live_count=sale_overflow.live_count+excluded.live_count,test_count=sale_overflow.test_count+excluded.test_count`,
				[
					site.id,
					site.sale_grant,
					site.today,
					recipient,
					count.live,
					count.test,
				],
			);
		}
	}
}
