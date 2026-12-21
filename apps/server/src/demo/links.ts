import type { NewEvent, SessionRecord } from "../store/event-store.js";
import { siteBatches } from "./dataset.js";
import { HOSTILE_CLASSES, hostileUserId } from "./hostile.js";
import {
	DAY_MS,
	type DatasetOptions,
	type DemoSite,
	seedRng,
	WINDOW_DAYS,
	windowStart,
} from "./plan.js";
import type { Rng } from "./random.js";

/**
 * The identified users of the demo data (#78). The seed links some browser
 * sessions of the sites the plan names to users, through the store function
 * an identify takes (#79), so the Visitors page has users beside anonymous
 * visitors. One site gets hostile user ids, one of each class, and one visitor
 * id is linked to two users, which marks it as shared, as rule 5 of
 * `identity-links.ts` says.
 *
 * The choices come from a fork of the seed of their own, `links:<site>`, which
 * advances no other stream, so the sites, sessions, events and money a seed
 * made before are the same. A session is offered to the picker in the order
 * the generator makes it, and two numbers are drawn for each, whatever is
 * chosen, so one seed gives one set of links.
 *
 * In the default mode a later session of the same visitor id is anonymous
 * until a new identify links it, and a second user on a visitor id marks it as
 * shared. So a session of a visitor id whose session before it was linked is
 * linked to the same user or to none, and only the one planted pair gets two.
 *
 * The planted pair is a visitor id with two sessions. Its first session is
 * linked to one user, and then an identify for a second user comes on the same
 * session. That links nothing, because a session keeps its link, and marks the
 * visitor id as shared (rule 3 and rule 5). The second session stays
 * anonymous, so the visitor id is a row of the actors list with its mark.
 */

/** The share of new visitors' sessions that sign in. */
export const LINK_RATE = 0.1;
/** The users one site's links name. A user has several sessions. */
export const USER_POOL = 40;
/** The most links of one site, so a large seed stays quick. */
export const MAX_LINKS = 250;
/** The shared visitor id is the first one with two sessions on or after this day of the window. */
export const SHARED_FROM_DAY = WINDOW_DAYS - 20;
/** The chance that a visitor's second session of the day is linked again, to the same user. */
const AGAIN_RATE = 0.7;

/**
 * The days of the hostile user ids. The k-th class goes to the first session
 * of a new visitor on or after its day, so it is there however small the
 * scale. They run from day 37 to day 70 of the window, three days apart.
 */
const HOSTILE_FROM_DAY = WINDOW_DAYS - 53;

/**
 * One identify to apply, in order. The first for a session links it. The one
 * planted later for a second user on a linked session links nothing and marks
 * the visitor id as shared. The site is the one the session was written for.
 */
export interface DemoLink {
	sessionId: string;
	/** The visitor id the session started under. */
	visitorId: Buffer;
	userId: string;
	/** When the identify came, inside the session. */
	at: Date;
}

interface Seen {
	session: SessionRecord;
	user: string | null;
}

/** Decides, one session at a time, which sessions of one site are linked. */
export class LinkPicker {
	private readonly rng: Rng | null;
	private readonly users: string[] = [];
	private readonly start: number;
	private readonly hostile: { day: number; userId: string }[] = [];
	private readonly shared: boolean;
	private previous: Seen | null = null;
	private sharedDone = false;
	private count = 0;

	constructor(site: DemoSite, options: DatasetOptions) {
		this.start = windowStart(options.endDate).getTime();
		this.shared = site.identities?.shared ?? false;
		if (site.identities === null) {
			this.rng = null;
			return;
		}
		const root = seedRng(options.seed).fork(`links:${site.index}`);
		this.rng = root.fork("sessions");
		const names = root.fork("users");
		for (let i = 0; i < USER_POOL; i++) {
			this.users.push(`user_${names.bytes(4).toString("hex")}`);
		}
		if (site.identities.hostile) {
			HOSTILE_CLASSES.forEach((cls, k) => {
				this.hostile.push({
					day: HOSTILE_FROM_DAY + 3 * k,
					userId: hostileUserId(cls),
				});
			});
		}
	}

	/** The links to write for one session, the first time it is seen. */
	take(session: SessionRecord): DemoLink[] {
		if (this.rng === null) return [];
		const draw = this.rng.next();
		const pick = this.users[this.rng.int(0, USER_POOL - 1)] as string;
		const day = Math.floor((session.startedAt.getTime() - this.start) / DAY_MS);
		const previous = this.previous;
		const again =
			previous !== null && previous.session.visitorId.equals(session.visitorId);
		const links: DemoLink[] = [];
		let user: string | null = null;
		const due = this.hostile[0];
		if (!again && due !== undefined && due.day <= day) {
			user = due.userId;
			this.hostile.shift();
		} else if (
			again &&
			this.shared &&
			!this.sharedDone &&
			day >= SHARED_FROM_DAY
		) {
			// The planted pair. The first session is linked to one user, now
			// if it was not, at its start. An identify for another user then
			// comes on the same session, at its end, and marks the visitor id
			// as shared. This session stays anonymous.
			let first = previous.user;
			if (first === null) {
				first = pick;
				links.push(linkOf(previous.session, first, previous.session.startedAt));
			}
			const at = this.users.indexOf(first);
			links.push(
				linkOf(
					previous.session,
					this.users[(at + 1) % USER_POOL] as string,
					previous.session.lastActivityAt,
				),
			);
			this.sharedDone = true;
		} else if (again) {
			user = previous.user !== null && draw < AGAIN_RATE ? previous.user : null;
		} else if (draw < LINK_RATE && this.count < MAX_LINKS) {
			user = pick;
		}
		if (user !== null) links.push(linkOf(session, user));
		this.previous = { session, user };
		this.count += links.length;
		return links;
	}

	/** The links of the sessions of one batch, in the order they were made. */
	takeBatch(batch: readonly NewEvent[]): DemoLink[] {
		const links: DemoLink[] = [];
		let last: string | null = null;
		for (const event of batch) {
			if (event.session?.kind && event.session.kind !== "person") continue;
			const session = event.session;
			if (!session || session.id === last) continue;
			last = session.id;
			links.push(...this.take(session));
		}
		return links;
	}
}

function linkOf(
	session: SessionRecord,
	userId: string,
	at: Date = session.lastActivityAt,
): DemoLink {
	return { sessionId: session.id, visitorId: session.visitorId, userId, at };
}

/** Every identify of one site, in order, for tests and for the browser flows' own counts. */
export function* siteLinks(
	site: DemoSite,
	options: DatasetOptions,
	siteId: string = site.id,
): Generator<DemoLink> {
	if (site.identities === null) return;
	const picker = new LinkPicker(site, options);
	for (const batch of siteBatches(site, options, siteId)) {
		yield* picker.takeBatch(batch);
	}
}
