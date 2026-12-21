import { randomUUID } from "node:crypto";
import {
	canonicalInbox,
	emailSettingsSchema,
	type emailSetupResultSchema,
	type emailStatusSchema,
	type MailKind,
} from "@folkstats/core";
import type { z } from "@hono/zod-openapi";
import type pg from "pg";
import type { Sealed, SecretBox } from "../auth/secret-box.js";
import { validHighlights } from "./highlights.js";
import { moltedSender, ProviderRefusal, provisioning } from "./molted.js";
import { PgEmailOutbox } from "./outbox.js";

import { PgSaleNotifications, type SaleOptions } from "./sales.js";

interface Recipient {
	id: string;
	to: string;
}
interface Account {
	apiKey: string;
	mailboxId: string;
	tenantId: string;
}
interface Registry {
	account?: Account;
	creation?: { address: string; tenantId: string };
	recipients: Recipient[];
	pending?: {
		inbox: string;
		admin?: string;
		phase: "creating" | "takeover" | "activation" | "restricting";
	};
}
interface Input {
	site_id: string;
	run_id: string;
	to: string;
	api_key?: string;
}
type Result = z.output<typeof emailSetupResultSchema>;
type Health = z.output<typeof emailStatusSchema>;
const stop = (state: Result["state"]): Result => ({
	state,
	recipient_id: null,
});
const context = "email-sender:1";
const defaults = emailSettingsSchema.parse({ recipients: [] });

export class PgEmailSetup {
	readonly outbox: PgEmailOutbox;
	readonly sales: PgSaleNotifications;
	constructor(
		private readonly pool: pg.Pool,
		private readonly box: SecretBox,
		private readonly baseUrl?: string,
		options?: SaleOptions,
	) {
		this.outbox = new PgEmailOutbox(
			pool,
			box,
			async ({ siteId, kind, to, guard }) => {
				const registry = await this.read(pool);
				if (!registry?.account) return null;
				const policy = await this.grants(registry, siteId, kind);
				if (
					kind === "sale" &&
					!(await this.sales.permitted(
						siteId,
						policy?.saleGrant ?? null,
						guard,
					))
				)
					return null;
				if (!policy?.recipients.some((recipient) => recipient.to === to))
					return null;
				const omitHighlights =
					kind === "digest" &&
					guard !== undefined &&
					!(await validHighlights(
						pool,
						siteId,
						policy.settings,
						JSON.parse(guard),
					).catch(() => false));
				return {
					omitHighlights,
					sender: this.sender(registry.account),
					connectionId: registry.account.tenantId,
					caps: { ...policy.settings.daily_caps, test: 10 },
				};
			},
			options?.clock,
		);
		this.sales = new PgSaleNotifications(
			pool,
			this.outbox,
			(site) => this.recipients(site, "sale"),
			options,
		);
	}

	private sender({ mailboxId, apiKey }: Account) {
		return moltedSender({ mailboxId, apiKey, baseUrl: this.baseUrl });
	}

	private async read(db: pg.Pool | pg.PoolClient): Promise<Registry | null> {
		const { rows } = await db.query<Sealed>(
			'select ciphertext,nonce,tag,key_version as "keyVersion" from email_sender',
		);
		if (!rows[0]) return null;
		const text = this.box.open(rows[0], context);
		if (!text) throw new ProviderRefusal();
		return JSON.parse(text);
	}

	private async save(db: pg.PoolClient, record: Registry) {
		const sealed = this.box.seal(JSON.stringify(record), context);
		await db.query(
			`insert into email_sender(ciphertext,nonce,tag,key_version) values ($1,$2,$3,$4)
    on conflict(singleton) do update set ciphertext=$1,nonce=$2,tag=$3,key_version=$4`,
			[sealed.ciphertext, sealed.nonce, sealed.tag, sealed.keyVersion],
		);
	}

	private async grants(
		registry: Registry,
		siteId: string,
		kind: MailKind,
		db: pg.Pool | pg.PoolClient = this.pool,
	) {
		const { rows } = await db.query<{
			email: unknown;
			analytics_mode: string;
			sale_grant: string | null;
		}>(
			"select settings->'email' as email,analytics_mode,sale_grant from sites where id=$1 and archived_at is null",
			[siteId],
		);
		const site = rows[0];
		if (!site) return null;
		const settings = emailSettingsSchema.safeParse(site.email).data ?? defaults;
		if (kind === "test")
			return { recipients: registry.recipients, settings, saleGrant: null };
		if (
			kind === "sale"
				? site.analytics_mode !== "extended" || settings.sales === "off"
				: !settings[kind]
		)
			return null;
		return {
			settings,
			saleGrant: site.sale_grant,
			recipients: registry.recipients.filter((r) =>
				settings.recipients.includes(r.id),
			),
		};
	}

	/** Internal read for the hosted scheduler. Never expose the account key. */
	async digestGrant(siteId: string) {
		const registry = await this.read(this.pool);
		if (!registry?.account) return null;
		const policy = await this.grants(registry, siteId, "digest");
		return (
			policy && {
				tenantId: registry.account.tenantId,
				recipients: policy.recipients,
				settings: policy.settings,
			}
		);
	}

	async recipients(
		siteId: string,
		kind: Exclude<MailKind, "test">,
		db: pg.Pool | pg.PoolClient = this.pool,
	): Promise<Recipient[]> {
		const registry = await this.read(db);
		return registry?.account
			? ((await this.grants(registry, siteId, kind, db))?.recipients ?? [])
			: [];
	}

	/** Persist progress before irreversible steps. Never replay an ambiguous signup or key grant. */
	private async prepare(
		db: pg.PoolClient,
		{ site_id, to, api_key }: Input,
	): Promise<Recipient | Result> {
		if (
			!(
				await db.query(
					"select 1 from sites where id=$1 and archived_at is null",
					[site_id],
				)
			).rowCount
		)
			return stop("review");
		const registry: Registry = (await this.read(db)) ?? { recipients: [] };
		const provider = provisioning(this.baseUrl);
		const pinned = registry.account;
		if (registry.pending && registry.pending.inbox !== to)
			return stop("review");
		if (registry.creation && !api_key && !registry.pending)
			return stop("review");
		if (!api_key && !pinned) {
			if (!registry.pending) {
				registry.pending = { phase: "creating", inbox: to };
				await this.save(db, registry);
				registry.pending.admin = await provider.register(to);
				registry.pending.phase = "takeover";
				await this.save(db, registry);
			}
			const pending = registry.pending;
			if (!pending.admin || pending.phase === "restricting")
				return stop("review");
			if (pending.phase === "takeover") {
				await provider.takeover(pending.admin);
				pending.phase = "activation";
				await this.save(db, registry);
				return stop("takeover");
			}
		}
		let apiKey = api_key ?? pinned?.apiKey ?? registry.pending?.admin;
		if (!apiKey) return stop("review");
		const access = await provider.access(apiKey, pinned?.mailboxId);
		if (pinned && pinned.tenantId !== access.tenantId) return stop("review");
		if (!access.plan) return stop("activation");
		const active = access.mailboxes.filter((m) => m.status === "active");
		let mailboxId =
			pinned?.mailboxId ?? (active.length === 1 ? active[0]?.id : undefined);
		// No update endpoint. Even an inactive or ambiguous list is never "fixed".
		if (registry.creation) {
			// A previous POST might have succeeded even if its answer was lost.
			// Reconcile by exact tenant and address, never by creating another one.
			const creation = registry.creation;
			if (creation.tenantId !== access.tenantId) return stop("review");
			mailboxId = active.find((m) => m.address === creation.address)?.id;
		} else if (!mailboxId && !access.mailboxes.length) {
			registry.creation = {
				address: `metrics-${randomUUID()}@agent.molted.email`,
				tenantId: access.tenantId,
			};
			await this.save(db, registry);
			mailboxId = await provider.create(
				apiKey,
				registry.creation.address,
				access.tenantId,
			);
		}
		if (!mailboxId) return stop("review");
		if (!api_key && registry.pending) {
			registry.pending.phase = "restricting";
			await this.save(db, registry);
			apiKey = await provider.restrict(apiKey, mailboxId);
		}
		const verified = await provider.access(apiKey, mailboxId);
		if (
			!verified.ready ||
			verified.tenantId !== access.tenantId ||
			!verified.mailboxes.some(
				(m) => m.id === mailboxId && m.status === "active",
			)
		)
			return stop("review");
		registry.account = { apiKey, mailboxId, tenantId: access.tenantId };
		delete registry.creation;
		delete registry.pending;
		let recipient = registry.recipients.find((r) => r.to === to);
		if (!recipient) {
			recipient = { id: randomUUID(), to };
			registry.recipients.push(recipient);
		}
		await this.save(db, registry);
		return recipient;
	}

	private async connect(input: Input) {
		const db = await this.pool.connect();
		let locked = false;
		try {
			locked = (
				await db.query(
					"select pg_try_advisory_lock(hashtext('molted-metrics:email-setup')) as ok",
				)
			).rows[0].ok;
			if (!locked) return stop("unavailable");
			return await this.prepare(db, input);
		} finally {
			try {
				if (locked) {
					await db.query(
						"select pg_advisory_unlock(hashtext('molted-metrics:email-setup'))",
					);
					locked = false;
				}
			} finally {
				db.release(locked);
			}
		}
	}

	async setup(input: Input): Promise<Result> {
		try {
			const recipient = await this.connect({
				...input,
				to: canonicalInbox(input.to),
			});
			if ("state" in recipient) return recipient;
			const siteId = input.site_id;
			const key = await this.outbox.enqueue({
				siteId,
				kind: "test",
				logicalKey: input.run_id,
				to: recipient.to,
				subject: "Folkstats email test",
				text: "Your Folkstats sender can submit messages. Report delivery requires separate approval.",
			});
			await this.outbox.run({ siteId, key });
			const result = await this.outbox.status(siteId, key);
			if (result === "accepted")
				return { state: "accepted", recipient_id: recipient.id };
			return stop(
				result === "failed" ||
					result === "cancelled" ||
					result === "uncertain" ||
					result === "approval"
					? "failed"
					: "held",
			);
		} catch (error) {
			return stop(error instanceof ProviderRefusal ? "review" : "unavailable");
		}
	}

	async status(): Promise<Health> {
		const { rows } =
			await this.pool.query(`select max(reserved_at) filter(where state='accepted') as sent,
  max(reserved_at) filter(where state in ('failed','uncertain','retry')) as failed from email_outbox`);
		const summary = {
			last_send_at: rows[0].sent?.toISOString() ?? null,
			last_failure_at: rows[0].failed?.toISOString() ?? null,
		};
		try {
			const registry = await this.read(this.pool);
			if (!registry?.account)
				return {
					...summary,
					configured: false,
					state: registry ? "pending" : "unconfigured",
				};
			const { apiKey, mailboxId, tenantId } = registry.account;
			const provider = provisioning(this.baseUrl);
			const info = await provider.access(apiKey, mailboxId);
			if (
				!info.ready ||
				info.tenantId !== tenantId ||
				!info.mailboxes.some((m) => m.id === mailboxId && m.status === "active")
			)
				throw new ProviderRefusal();
			await provider.checkBudget(apiKey);
			return { ...summary, configured: true, state: "ready" };
		} catch (error) {
			return {
				...summary,
				configured: true,
				state: error instanceof ProviderRefusal ? "blocked" : "unavailable",
			};
		}
	}
}
