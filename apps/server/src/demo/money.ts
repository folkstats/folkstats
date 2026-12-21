import { MIN_REVENUE_TIME_MS } from "@folkstats/core";
import type { NewEvent, SessionRecord } from "../store/event-store.js";
import type { NewRevenueEvent } from "../store/revenue-store.js";
import { DEFAULT_BATCH_SIZE, siteBatches } from "./dataset.js";
import { HOSTILE_CLASSES, hostileUserId } from "./hostile.js";
import { type DemoLink, LinkPicker, SHARED_FROM_DAY } from "./links.js";
import {
	DAY_MS,
	type DatasetOptions,
	type DemoSite,
	SILENT_DAYS,
	seedRng,
	WINDOW_DAYS,
	windowStart,
} from "./plan.js";
import type { Rng } from "./random.js";

/**
 * The money of the demo data (#14, #227). Customers pay for a plan and renew
 * it every 30 days, on the provider `demo`. The seed writes each row through
 * the revenue store, as `POST /v1/revenue` does, and the store's own resolver
 * gives it its attribution (#18, #24). Nothing here writes a snapshot or a
 * state. A customer's kind decides only what its rows say, the way a site's
 * backend would say it.
 *
 * - `account` names the user id of a session the seed linked (#78), and pays
 *   a little after one of that user's linked sessions. It resolves by `user`.
 * - `checkout` names no user and carries the visitor id and session id of a
 *   session of the site that no one signed in to, as a checkout hands them
 *   over (#18). It pays a little after that session started. It resolves by
 *   `session`. No user is named, so no route would link the session.
 * - `backend` names an account id that no session is linked to. It is
 *   `no_web_session`.
 * - `anonymous` names a customer and nothing else. It is `unattributed`.
 * - `early` names an account id, and its first payment moved before the
 *   window, so before the site's first event. It and its renewals are
 *   `before_install`.
 *
 * Renewals copy their customer's snapshot (`customer`). The busiest site, the
 * one with the planted channels, has every kind, the dataset's one refund,
 * one dispute that was won, one payment in a second currency and one payment
 * in test mode, so a page about money has something in every row.
 *
 * The choices come from a fork of the seed of their own, `revenue:<site>`,
 * which advances no other stream, so the sites, sessions, events and links a
 * seed made before are the same. A session is offered in the order the
 * generator makes it and a link in the order the link picker makes it, so the
 * size of a batch changes nothing.
 */

export type CustomerKind =
	| "account"
	| "checkout"
	| "backend"
	| "anonymous"
	| "early";

/** The plans a demo customer pays for, with their price in the minor unit. */
const PLANS: readonly (readonly [string, number])[] = [
	["starter", 1900],
	["pro", 4900],
	["team", 9900],
];
/** A demo subscription renews every 30 days. */
export const RENEW_DAYS = 30;

/** How often each kind is drawn on a site that is not the busiest. */
const KINDS: readonly (readonly [CustomerKind, number])[] = [
	["checkout", 5],
	["backend", 1],
	["anonymous", 1],
	["early", 1],
];
/** The same on a site whose sessions the seed links to users. */
const KINDS_WITH_ACCOUNTS: readonly (readonly [CustomerKind, number])[] = [
	["account", 5],
	...KINDS,
];

/**
 * The customers of the busiest site, each with the day of the window its
 * money is planned on. Every kind, three accounts and two checkouts, the
 * second of them in another currency.
 */
const SHOWCASE: readonly (readonly [CustomerKind, number])[] = [
	["account", 3],
	["checkout", 8],
	["backend", 12],
	["anonymous", 16],
	["account", 20],
	["checkout", 30],
	["account", 40],
	["early", 0],
];
/** The customer of `SHOWCASE` that pays in another currency. */
const FOREIGN = 5;

const HOSTILE = new Set(HOSTILE_CLASSES.map(hostileUserId));

interface Customer {
	kind: CustomerKind;
	price: number;
	productRef: string;
	customerRef: string;
	subscriptionRef: string;
	/** The site's own id for an account that no session is linked to. */
	accountId: string;
	currency: string;
	/** The planned day of the first money, from the start of the window. */
	day: number;
	/** The time of day of planned money. */
	atMs: number;
	/** How long after its session started or its link a payment comes. */
	delayMs: number;
	/** How many days before the window an early customer first paid. */
	earlyDays: number;
	/** The session a checkout pays in, once found. */
	session: SessionRecord | null;
	/** The link an account pays after, once found. */
	link: DemoLink | null;
}

/** Whether a site is the one that holds every kind of money. */
export function isShowcase(site: DemoSite): boolean {
	return site.plants.some((plant) => plant.kind === "channel");
}

/**
 * Chooses the money of one site while its batches are written, then gives
 * its rows. `takeBatch` takes each batch after it is written, with the links
 * the link picker made for it, and `rows` is called once at the end.
 */
export class MoneyPicker {
	private readonly customers: Customer[] = [];
	/** Checkouts still looking for a session, by planned day. */
	private readonly checkouts: Customer[] = [];
	/** Accounts still looking for a link, by planned day. */
	private readonly accounts: Customer[] = [];
	private readonly start: number;
	/** The first instant with no money, where the site's traffic ends. */
	private readonly until: number;
	private readonly end: number;
	private readonly ids: Rng;
	private readonly testMode: Rng;
	private readonly showcase: boolean;
	/** A checkout takes no session that starts on this day or later. */
	private readonly checkoutBefore: number;
	/** Sessions that have a link, and their visitor ids. */
	private readonly linkedSessions = new Set<string>();
	private readonly linkedVisitors = new Set<string>();
	/** Users an account already pays as. */
	private readonly paying = new Set<string>();

	constructor(
		private readonly site: DemoSite,
		options: DatasetOptions,
		private readonly siteId: string = site.id,
	) {
		this.start = windowStart(options.endDate).getTime();
		this.end = options.endDate.getTime();
		const days =
			site.kind === "silent" ? WINDOW_DAYS - SILENT_DAYS : WINDOW_DAYS;
		this.until = this.start + days * DAY_MS;
		this.showcase = isShowcase(site);
		// The shared visitor id of #78 is planted on or after this day, and the
		// session it marks may be linked after a checkout took it. So a
		// checkout of that site pays in an earlier session.
		this.checkoutBefore = site.identities?.shared
			? Math.min(days, SHARED_FROM_DAY)
			: days;
		const root = seedRng(options.seed).fork(`revenue:${site.index}`);
		this.ids = root.fork("ids");
		this.testMode = root.fork("test-mode");
		if (site.kind === "empty") return;
		const rng = root.fork("customers");
		const plan: (readonly [CustomerKind, number])[] = [];
		if (this.showcase) plan.push(...SHOWCASE);
		else {
			const kinds = site.identities === null ? KINDS : KINDS_WITH_ACCOUNTS;
			const count = site.kind === "silent" ? 1 : rng.int(1, 4);
			for (let c = 0; c < count; c++) {
				const kind = rng.weighted(kinds);
				const last = kind === "checkout" ? this.checkoutBefore : days;
				plan.push([kind, rng.int(0, last - 1)]);
			}
		}
		const other = site.baseCurrency === "EUR" ? "USD" : "EUR";
		plan.forEach(([kind, day], c) => {
			const [product, price] = rng.pick(PLANS);
			this.customers.push({
				kind,
				price,
				productRef: `price_demo_${product}`,
				customerRef: `cus_demo_${rng.bytes(4).toString("hex")}`,
				subscriptionRef: `sub_demo_${rng.bytes(4).toString("hex")}`,
				accountId: `acct_demo_${rng.bytes(3).toString("hex")}`,
				currency: this.showcase && c === FOREIGN ? other : site.baseCurrency,
				day,
				atMs: rng.int(0, DAY_MS - 1),
				delayMs: rng.int(2, 90) * 60_000,
				earlyDays: rng.int(1, 29),
				session: null,
				link: null,
			});
		});
		const byDay = (a: Customer, b: Customer) => a.day - b.day;
		this.checkouts.push(
			...this.customers.filter((c) => c.kind === "checkout").sort(byDay),
		);
		this.accounts.push(
			...this.customers.filter((c) => c.kind === "account").sort(byDay),
		);
	}

	/**
	 * One written batch and the links made for it. A batch is passed over in
	 * one step when no waiting checkout's day has come by its last event,
	 * because a batch holds whole days in order and no session of it starts
	 * on a later day than its last event. So a site's events are read in a
	 * few batches at most, one for each checkout, never all of them.
	 */
	takeBatch(batch: readonly NewEvent[], links: readonly DemoLink[]): void {
		for (const link of links) this.takeLink(link);
		const waiting = this.checkouts[0];
		const last = batch[batch.length - 1];
		if (waiting === undefined || last === undefined) return;
		if (last.receivedAt.getTime() < this.dayStart(waiting.day)) return;
		let previous: string | null = null;
		for (const event of batch) {
			if (event.session?.kind && event.session.kind !== "person") continue;
			const session = event.session;
			if (!session || session.id === previous) continue;
			previous = session.id;
			const next = this.checkouts[0];
			if (next === undefined) return;
			if (this.eligible(session, next)) {
				next.session = session;
				this.checkouts.shift();
			}
		}
	}

	/** Whether a checkout may pay in this session. */
	private eligible(session: SessionRecord, checkout: Customer): boolean {
		const started = session.startedAt.getTime();
		return (
			started >= this.dayStart(checkout.day) &&
			started < this.dayStart(this.checkoutBefore) &&
			// A linked session resolves by its user. A checkout stays with a
			// visitor id that never signed in.
			!this.linkedSessions.has(session.id) &&
			!this.linkedVisitors.has(session.visitorId.toString("hex"))
		);
	}

	/**
	 * A link the seed made, in order. Only a session's first link links it
	 * (rule 3 of `identity-links.ts`). An account takes the first link on or
	 * after its planned day whose user no other account took and is not one
	 * of the hostile strings.
	 */
	private takeLink(link: DemoLink): void {
		if (this.linkedSessions.has(link.sessionId)) return;
		this.linkedSessions.add(link.sessionId);
		this.linkedVisitors.add(link.visitorId.toString("hex"));
		const waiting = this.accounts[0];
		if (
			waiting === undefined ||
			link.at.getTime() < this.dayStart(waiting.day) ||
			HOSTILE.has(link.userId) ||
			this.paying.has(link.userId)
		) {
			return;
		}
		waiting.link = link;
		this.paying.add(link.userId);
		this.accounts.shift();
	}

	private dayStart(day: number): number {
		return this.start + day * DAY_MS;
	}

	/** The rows of the site, oldest first. Called once, after the last batch. */
	rows(): NewRevenueEvent[] {
		if (this.site.kind === "empty") return [];
		const hex = (bytes: number) => this.ids.bytes(bytes).toString("hex");
		const rows: NewRevenueEvent[] = [];
		/** The first payment of each customer, with the kind it paid as. */
		const firsts: { row: NewRevenueEvent; kind: CustomerKind }[] = [];
		for (const customer of this.customers) {
			const { kind, first, userId, explicitIds } = this.firstOf(customer);
			// The first payment always, even one a little past the end of a
			// silent site's traffic, then a renewal every 30 days while it lasts.
			for (
				let at = first, n = 0;
				n === 0 || at < this.until;
				at += RENEW_DAYS * DAY_MS
			) {
				const row = this.row({
					providerObjectId: `in_demo_${hex(4)}`,
					type: n === 0 ? "payment" : "renewal",
					occurredAt: new Date(at),
					amountMinor: customer.price,
					currency: customer.currency,
					customerRef: customer.customerRef,
					subscriptionRef: customer.subscriptionRef,
					productRef: customer.productRef,
					userId,
					...(n === 0 && explicitIds !== null ? { explicitIds } : {}),
				});
				if (n++ === 0) firsts.push({ row, kind });
				rows.push(row);
			}
		}

		if (this.showcase) {
			// Half of an account's first payment is given back two days later.
			// The refund copies the payment's snapshot.
			const refunded = (firsts.find((f) => f.kind === "account") ?? firsts[0])
				?.row;
			if (refunded !== undefined) {
				rows.push(
					this.about(refunded, {
						providerObjectId: `re_demo_${hex(4)}`,
						type: "refund",
						occurredAt: this.clip(refunded.occurredAt.getTime() + 2 * DAY_MS),
						amountMinor: Math.floor(refunded.amountMinor / 2),
					}),
				);
			}
			// A checkout's first payment is disputed three days later, and the
			// dispute is won nine days after that, two movements of one object.
			const disputed = (
				firsts.find(
					(f) =>
						f.kind === "checkout" && f.row.currency === this.site.baseCurrency,
				) ?? firsts[0]
			)?.row;
			if (disputed !== undefined) {
				const object = `dp_demo_${hex(4)}`;
				const opened = this.clip(disputed.occurredAt.getTime() + 3 * DAY_MS, 2);
				rows.push(
					this.about(disputed, {
						providerObjectId: object,
						type: "dispute",
						occurredAt: opened,
						amountMinor: disputed.amountMinor,
					}),
					this.about(disputed, {
						providerObjectId: object,
						type: "dispute_reversed",
						occurredAt: this.clip(opened.getTime() + 9 * DAY_MS),
						amountMinor: disputed.amountMinor,
					}),
				);
			}
			// One payment in test mode, which a default read leaves out.
			rows.push(
				this.row({
					providerObjectId: `in_demo_${hex(4)}`,
					type: "payment",
					occurredAt: new Date(
						this.dayStart(this.testMode.int(0, WINDOW_DAYS - 1)) +
							this.testMode.int(0, DAY_MS - 1),
					),
					amountMinor: 100,
					livemode: false,
				}),
			);
		}
		// Stable, so rows of one instant keep the order they were made in.
		return rows.sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
	}

	/**
	 * When a customer first paid and what its first payment says. A checkout
	 * that found no session pays as an anonymous customer on its planned day,
	 * and an account that found no link as a backend one.
	 */
	private firstOf(customer: Customer): {
		kind: CustomerKind;
		first: number;
		userId: string | null;
		explicitIds: NewRevenueEvent["explicitIds"];
	} {
		const planned = this.dayStart(customer.day) + customer.atMs;
		if (customer.kind === "checkout" && customer.session !== null) {
			const session = customer.session;
			return {
				kind: "checkout",
				first: this.clip(
					session.startedAt.getTime() + customer.delayMs,
				).getTime(),
				userId: null,
				explicitIds: {
					visitorId: session.visitorId.toString("hex"),
					sessionId: session.id,
				},
			};
		}
		if (customer.kind === "account" && customer.link !== null) {
			const link = customer.link;
			return {
				kind: "account",
				first: this.clip(link.at.getTime() + customer.delayMs).getTime(),
				userId: link.userId,
				explicitIds: null,
			};
		}
		if (customer.kind === "early") {
			// Before the window, so before the site's first event, and never
			// before the floor of a revenue time. At the earliest end the
			// command takes, the floor is the start of the window itself.
			return {
				kind: "early",
				first: Math.max(
					MIN_REVENUE_TIME_MS,
					this.dayStart(-customer.earlyDays) + customer.atMs,
				),
				userId: customer.accountId,
				explicitIds: null,
			};
		}
		if (customer.kind === "anonymous" || customer.kind === "checkout") {
			return {
				kind: "anonymous",
				first: planned,
				userId: null,
				explicitIds: null,
			};
		}
		return {
			kind: "backend",
			first: planned,
			userId: customer.accountId,
			explicitIds: null,
		};
	}

	/** The instant, or `room` milliseconds before the end of the window when it is later. */
	private clip(at: number, room = 1): Date {
		return new Date(Math.min(at, this.end - room));
	}

	private row(
		fields: Pick<
			NewRevenueEvent,
			"providerObjectId" | "type" | "occurredAt" | "amountMinor"
		> &
			Partial<NewRevenueEvent>,
	): NewRevenueEvent {
		return {
			siteId: this.siteId,
			provider: "demo",
			paymentObjectId: null,
			receivedAt: fields.occurredAt,
			currency: this.site.baseCurrency,
			settledAmountMinor: null,
			settledCurrency: null,
			livemode: true,
			customerRef: null,
			subscriptionRef: null,
			productRef: null,
			userId: null,
			...fields,
		};
	}

	/** A refund, a dispute or a reversal of a payment, with its refs. */
	private about(
		payment: NewRevenueEvent,
		fields: Pick<
			NewRevenueEvent,
			"providerObjectId" | "type" | "occurredAt" | "amountMinor"
		>,
	): NewRevenueEvent {
		return this.row({
			...fields,
			paymentObjectId: payment.providerObjectId,
			currency: payment.currency,
			customerRef: payment.customerRef,
			subscriptionRef: payment.subscriptionRef,
			productRef: payment.productRef,
			userId: payment.userId,
		});
	}
}

/**
 * Every revenue row of one site, for tests and small runs. It makes the
 * site's batches and links again, as the seed does, and keeps none of them.
 * `siteId` is the site the rows are written for.
 */
export function revenueRows(
	site: DemoSite,
	options: DatasetOptions,
	siteId: string = site.id,
	batchSize: number = DEFAULT_BATCH_SIZE,
): NewRevenueEvent[] {
	if (site.kind === "empty") return [];
	const links = new LinkPicker(site, options);
	const money = new MoneyPicker(site, options, siteId);
	for (const batch of siteBatches(site, options, siteId, batchSize)) {
		money.takeBatch(batch, links.takeBatch(batch));
	}
	return money.rows();
}
