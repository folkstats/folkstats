import { createHash } from "node:crypto";
import type { MailHealth, MailKind } from "@folkstats/core";
import type pg from "pg";
import type { Sealed, SecretBox } from "../auth/secret-box.js";
import { backoffMs } from "../jobs/definition.js";
import { withEmailFooter } from "./footer.js";
import type { EmailMessage, EmailSender, SendResult } from "./sender.js";

type Final = "accepted" | "approval" | "uncertain" | "failed" | "cancelled";
type State = MailHealth["state"] | Final;
type Envelope = Omit<EmailMessage, "idempotencyKey"> & {
	guards?: Record<string, string>;
	/** Both renderings belong to one destination, subject and logical key. */
	baseDigest?: Pick<EmailMessage, "text" | "html">;
};
interface Destination {
	siteId: string;
	kind: MailKind;
	to: string;
}
type Dispatch = Destination & {
	logicalKey: string;
	combinedSiteIds?: string[];
};
function outboxKey({
	siteId,
	combinedSiteIds,
	kind,
	logicalKey,
	to,
}: Dispatch) {
	return digest(
		JSON.stringify([
			combinedSiteIds ? "combined" : siteId.toLowerCase(),
			kind,
			logicalKey,
			to,
		]),
	).toString("hex");
}
interface Policy {
	sender: EmailSender;
	/** Stable across key rotations, different for a different sending account. */
	connectionId: string;
	caps: Record<MailKind, number>;
	/** Only a failed optional highlight check. Revoked authority returns null. */
	omitHighlights?: boolean;
}
/** Recheck the current recipient grant, kind and site. Null cancels the send. */
export type ResolveMail = (
	destination: Destination & { guard?: string | undefined },
) => Promise<Policy | null>;

interface Due extends Sealed {
	site_ids: string[];
	kind: MailKind;
	idempotency_key: string;
	attempts: number;
	first_attempt_at: Date | null;
	connection_hash: Buffer | null;
}
const digest = (text: string) => createHash("sha256").update(text).digest();
const context = (sites: string[], kind: MailKind, key: string) =>
	`email:${sites.join(",")}:${kind}:${key}`;
const MAX_ATTEMPTS = 5;
// A local stop, not a promise about the provider's deduplication window.
const RETRY_WINDOW_MS = 15 * 60000;

export class PgEmailOutbox {
	constructor(
		private readonly pool: pg.Pool,
		private readonly box: SecretBox,
		private readonly resolve: ResolveMail = async () => null,
		private readonly clock?: () => Date,
		// Cloud holds an ambiguous submission for operator reconciliation.
		private readonly attemptLimit: 1 | typeof MAX_ATTEMPTS = MAX_ATTEMPTS,
	) {}

	/** Skip costly report queries on repeated scheduler runs. The unique
	 * constraint in enqueue still arbitrates concurrent producers. */
	async hasEntry(input: Dispatch): Promise<boolean> {
		return Boolean(
			(
				await this.pool.query(
					"select 1 from email_outbox where idempotency_key=$1",
					[outboxKey(input)],
				)
			).rowCount,
		);
	}

	/** Producers pass a stable logical key for one event or reporting period. */
	async enqueue(
		input: Dispatch & Envelope,
		db: pg.Pool | pg.PoolClient = this.pool,
	): Promise<string> {
		const {
			siteId,
			kind,
			logicalKey,
			to,
			subject,
			text,
			html,
			combinedSiteIds,
		} = input;
		if (!logicalKey.trim() || !to.trim())
			throw new Error("Missing recipient or logical key.");
		const site = siteId.toLowerCase();
		const sites = combinedSiteIds
			? [...new Set(combinedSiteIds.map((id) => id.toLowerCase()))].sort()
			: [site];
		if (!sites.includes(site) || (combinedSiteIds && kind !== "digest"))
			throw new Error("Invalid email site list.");
		const key = outboxKey(input);
		const sealed = this.box.seal(
			JSON.stringify({
				to,
				subject,
				...withEmailFooter({ text, html }),
				guards: input.guards,
				baseDigest: input.baseDigest && withEmailFooter(input.baseDigest),
			}),
			context(sites, kind, key),
		);
		await db.query(
			`insert into email_outbox
        (site_id,kind,idempotency_key,created_at,next_at,ciphertext,nonce,tag,key_version,site_ids)
        values ($1,$2,$3,coalesce($4,now()),coalesce($4,now()),$5,$6,$7,$8,$9)
        on conflict (idempotency_key) do nothing`,
			[
				site,
				kind,
				key,
				this.clock?.(),
				sealed.ciphertext,
				sealed.nonce,
				sealed.tag,
				sealed.keyVersion,
				sites,
			],
		);
		return key;
	}

	async status(site: string, key: string): Promise<State | null> {
		const { rows } = await this.pool.query<{ state: State }>(
			"select state from email_outbox where $1=any(site_ids) and idempotency_key=$2",
			[site, key],
		);
		return rows[0]?.state ?? null;
	}

	/** Install-level, only for the existing all-site jobs read. */
	async health(): Promise<MailHealth[]> {
		return (
			await this.pool.query<MailHealth>(`select site as site_id,kind,state,daily_cap,count(*)::int as count
        from email_outbox,unnest(site_ids,daily_caps) as membership(site,daily_cap) where state not in ('accepted','cancelled')
        group by site,kind,state,daily_cap order by site,kind,state,daily_cap`)
		).rows;
	}

	/** Serialize batches even when the runner's lease changes. A session lock
	 * allows the attempt to commit before the HTTP request, without an open
	 * transaction across the network. A lost session releases its lock. */
	async run(only?: { siteId: string; key: string }) {
		const db = await this.pool.connect();
		let locked = false;
		try {
			const lock = await db.query<{ ok: boolean }>(
				"select pg_try_advisory_lock(hashtext('molted-metrics:email')) as ok",
			);
			if (!lock.rows[0]?.ok) return;
			locked = true;
			const { rows } = await db.query<Due>(
				`select site_ids,kind,idempotency_key,attempts,first_attempt_at,connection_hash,
           ciphertext,nonce,tag,key_version as "keyVersion" from email_outbox
           where next_at<=coalesce($1,now()) and ($2::text is null or (idempotency_key=$2 and site_id=$3 and kind='test'))
           order by (kind='digest'),next_at,created_at,idempotency_key limit 10`,
				[this.clock?.(), only?.key, only?.siteId],
			);
			for (const row of rows) await this.attempt(db, row);
		} finally {
			try {
				if (locked) {
					await db.query(
						"select pg_advisory_unlock(hashtext('molted-metrics:email'))",
					);
					locked = false;
				}
			} finally {
				// Never return a connection that might still own the lock.
				db.release(locked);
			}
		}
	}

	private async permissions(
		row: Due,
		to: string,
		{ guards, baseDigest }: Pick<Envelope, "guards" | "baseDigest">,
	) {
		const caps: number[] = [];
		let omitHighlights = false;
		let account: Policy | undefined;
		for (const siteId of row.site_ids) {
			const policy = await this.resolve({
				siteId,
				kind: row.kind,
				to,
				guard: guards?.[siteId],
			});
			if (!policy || (account && account.connectionId !== policy.connectionId))
				return null;
			if (policy.omitHighlights) {
				if (row.kind !== "digest" || !baseDigest || row.attempts !== 0)
					return null;
				omitHighlights = true;
			}
			const cap = policy.caps[row.kind];
			if (
				!Number.isSafeInteger(cap) ||
				cap < 0 ||
				cap > 2147483647 ||
				!policy.connectionId.trim()
			)
				throw new Error("Invalid email policy.");
			caps.push(cap);
			account ??= policy;
		}
		return account ? { ...account, caps, omitHighlights } : null;
	}

	private async attempt(db: pg.PoolClient, row: Due) {
		const { site_ids: sites, kind, idempotency_key: key, attempts } = row;
		let caps: number[] | null = null;
		const finish = async (state: Final) => {
			await db.query(
				`update email_outbox set state=$2,next_at=null,daily_caps=$3,
            ciphertext=null,nonce=null,tag=null,key_version=null where idempotency_key=$1`,
				[key, state, caps],
			);
		};
		const hold = async (state: "budget_low" | "budget_unavailable" | "cap") => {
			await db.query(
				`update email_outbox set state=$2,daily_caps=$3,next_at=coalesce($4,now())+interval '1 minute'
            where idempotency_key=$1`,
				[key, state, caps, this.clock?.()],
			);
		};
		const opened = this.box.open(row, context(sites, kind, key));
		if (opened === null) return finish(attempts ? "uncertain" : "failed");
		// Conditions are sealed locally and never forwarded to the sender.
		const envelope: Envelope = JSON.parse(opened);
		const { to, subject, text, html, baseDigest } = envelope;
		const policy = await this.permissions(row, to, envelope);
		if (!policy) return finish(attempts ? "uncertain" : "cancelled");
		const connection = digest(policy.connectionId);
		caps = policy.caps;
		const clock = async () => {
			if (this.clock) return this.clock();
			const at = (await db.query<{ at: Date }>("select now() as at")).rows[0]
				?.at;
			if (!at) throw new Error("Missing database time.");
			return at;
		};
		const expired = (at: Date) =>
			row.first_attempt_at !== null &&
			at.getTime() - row.first_attempt_at.getTime() >= RETRY_WINDOW_MS;
		if (
			attempts >= this.attemptLimit ||
			expired(await clock()) ||
			(row.connection_hash && !row.connection_hash.equals(connection))
		)
			return finish("uncertain");
		// A one-message batch makes the next read see the previous reservation,
		// including mail from another site using the same provider account.
		const budget = await policy.sender.budget().catch(() => null);
		if (!budget) return hold("budget_unavailable");
		if (
			Math.min(
				budget.hourly,
				budget.daily,
				budget.monthly,
				budget.negativeSignals,
			) <= 1
		)
			return hold("budget_low");
		// A grant can change while the provider answers. Recheck every site.
		const current = await this.permissions(row, to, envelope);
		if (!current || current.connectionId !== policy.connectionId)
			return finish(attempts ? "uncertain" : "cancelled");
		caps = current.caps;
		const now = await clock();
		if (expired(now)) return finish("uncertain");
		const { rows } = await db.query<{ used: number; archived: boolean }>(
			`
        select archived_at is not null as archived, (select count(*)::int from email_outbox
           where kind=$2 and s.id=any(site_ids) and idempotency_key<>$3
             and reserved_at >= $4::timestamptz - interval '48 hours'
             and (reserved_at at time zone s.time_zone)::date=($4::timestamptz at time zone s.time_zone)::date) as used
        from sites s where s.id=any($1) order by s.id`,
			[sites, kind, key, now],
		);
		if (rows.length !== sites.length || rows.some((day) => day.archived))
			return finish(attempts ? "uncertain" : "cancelled");
		if (rows.some((day, i) => day.used >= (current.caps[i] ?? 0)))
			return hold("cap");
		const due = new Date(now.getTime() + backoffMs(attempts + 1));
		// Downgrade the entire combined digest if any highlight became stale.
		// Commit the exact base copy with the first reservation, before the
		// network call. No retry may upgrade it or edit a submitted report.
		const fallback =
			baseDigest && (policy.omitHighlights || current.omitHighlights);
		const body = fallback ? baseDigest : { text, html };
		const mail = {
			to,
			subject,
			text: body.text,
			...(body.html === undefined ? {} : { html: body.html }),
		};
		const replacement = fallback
			? this.box.seal(JSON.stringify(mail), context(sites, kind, key))
			: null;
		const claim = await db.query(
			`update email_outbox set state='sending',attempts=attempts+1,
        first_attempt_at=coalesce(first_attempt_at,$2),next_at=$3,reserved_at=$2,daily_caps=$4,connection_hash=$5,
        ciphertext=coalesce($7,ciphertext),nonce=coalesce($8,nonce),
        tag=coalesce($9,tag),key_version=coalesce($10,key_version)
        where idempotency_key=$1 and attempts=$6 and next_at is not null`,
			[
				key,
				now,
				due,
				caps,
				connection,
				attempts,
				replacement?.ciphertext,
				replacement?.nonce,
				replacement?.tag,
				replacement?.keyVersion,
			],
		);
		if (!claim.rowCount) return;
		const result: SendResult = await current.sender
			.send({ ...mail, idempotencyKey: key })
			.catch(() => "unavailable" as const);
		switch (result) {
			case "queued":
			case "scheduled":
				return finish("accepted");
			case "pending_approval":
				return finish("approval");
			case "duplicate":
				return finish("uncertain");
			case "rejected":
			case "blocked":
				return finish(attempts ? "uncertain" : "failed");
			case "unavailable":
				if (attempts + 1 >= this.attemptLimit) return finish("uncertain");
				await db.query(
					"update email_outbox set state='retry' where idempotency_key=$1",
					[key],
				);
		}
	}
}
