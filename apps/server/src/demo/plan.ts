import type { Channel } from "../sources/channels.js";
import {
	HOSTILE_CLASSES,
	HOSTILE_FIELDS,
	type HostileClass,
	type HostileField,
} from "./hostile.js";
import { Rng } from "./random.js";

/**
 * The plan of a demo dataset (#19): which sites it holds, how big each is and
 * what is planted where. It makes no events. Everything comes from the seed
 * and the end date, so one seed and one end date give one plan.
 */

export const DEFAULT_SEED = "demo";
/** The days the traffic covers, ending the day before `endDate`. */
export const WINDOW_DAYS = 90;
/** A site that went silent has no events in the last this many days. */
export const SILENT_DAYS = 14;
export const DAY_MS = 86_400_000;

export interface DatasetOptions {
	/** Any text. One seed makes one dataset. */
	seed: string;
	/**
	 * The first instant after the window, at 00:00 UTC. It is an argument and
	 * is never read from a clock here. The traffic covers the 90 days before it.
	 */
	endDate: Date;
	/** A multiple of the sessions a day. 1 is the default dataset. */
	scale: number;
}

export type SiteKind = "active" | "silent" | "empty";

/**
 * One session planted on one day of one site. A class or a channel is always
 * there, and so is a session in the last two weeks of every site that has not
 * gone silent, however small it is.
 */
export type Plant =
	| { kind: "alive"; day: number }
	| { kind: "channel"; channel: Channel; day: number }
	| { kind: "hostile"; field: HostileField; cls: HostileClass; day: number };

export interface DemoSite {
	/** The place in the plan. */
	index: number;
	/** Made from the seed. A site that is written into takes its own id instead. */
	id: string;
	slug: string;
	name: string;
	/** Public and made from the seed. It looks like a key and is not a secret. */
	siteKey: string;
	hostnames: string[];
	timeZone: string;
	baseCurrency: string;
	kind: SiteKind;
	createdAt: Date;
	/** Sessions a day at the start of the window, at scale 1, on an average weekday. */
	sessionsPerDay: number;
	/** The multiple of `sessionsPerDay` that the traffic has reached by the end of the window. */
	trend: number;
	/** Hours from UTC to the site's local time in standard time (half hours allowed). */
	utcOffsetHours: number;
	channelWeights: Record<Channel, number>;
	/** The share of sessions that look at the pricing page. */
	pricingRate: number;
	plants: Plant[];
	/** Opaque ids of actors that appear only through server events. Empty for most sites. */
	actors: string[];
	/**
	 * Whether the seed links some of the site's browser sessions to users
	 * (#78), and what else it plants among them: a visitor id linked to two
	 * users, which is marked as shared, or hostile user ids. Null for most
	 * sites. The links themselves are made in `links.ts`.
	 */
	identities: { shared: boolean; hostile: boolean } | null;
}

export function windowStart(endDate: Date): Date {
	return new Date(endDate.getTime() - WINDOW_DAYS * DAY_MS);
}

export function seedRng(seed: string): Rng {
	return Rng.from("molted-metrics-demo", seed);
}

const ADJECTIVES = [
	"amber",
	"birch",
	"cedar",
	"delta",
	"ember",
	"fern",
	"glacier",
	"harbor",
	"indigo",
	"juniper",
	"kestrel",
	"lumen",
	"maple",
	"nimbus",
	"onyx",
	"pebble",
	"quartz",
	"river",
	"sable",
	"tundra",
	"umber",
	"vesper",
	"willow",
	"zephyr",
] as const;
const NOUNS = [
	"notes",
	"ledger",
	"atlas",
	"forge",
	"garden",
	"journal",
	"studio",
	"works",
	"signal",
	"bridge",
	"market",
	"lab",
	"desk",
	"press",
	"kit",
	"cloud",
] as const;

/** Zones with their standard offset. New York, Berlin, Sydney and Auckland have daylight saving. */
const ZONES: readonly (readonly [string, number])[] = [
	["America/New_York", -5],
	["Europe/Berlin", 1],
	["UTC", 0],
	["Asia/Tokyo", 9],
	["Australia/Sydney", 10],
	["America/Los_Angeles", -8],
	["Asia/Kolkata", 5.5],
	["America/Sao_Paulo", -3],
	["Europe/London", 0],
	["Pacific/Auckland", 12],
];
const CURRENCIES = [
	"USD",
	"USD",
	"EUR",
	"GBP",
	"USD",
	"JPY",
	"EUR",
	"BRL",
	"INR",
	"AUD",
];

/** The growth or decline of each site by size rank, the biggest first. */
const TRENDS = [1.7, 0.6, 1.0, 1.35, 0.75, 1.2, 0.9, 2.0];

/** The sessions a day of the biggest site at scale 1. Each site below it is 0.8 of the one above. */
const TOP_SESSIONS_PER_DAY = 20;
const ACTIVE_SITES = 22;
/** The silent site was about this big before it stopped. */
const SILENT_SESSIONS_PER_DAY = 5;

const CHANNEL_BASE: Record<Channel, number> = {
	direct: 0.3,
	search: 0.3,
	social: 0.12,
	ai_assistant: 0.04,
	email: 0.06,
	paid: 0.07,
	referral: 0.11,
};

function shuffled<T>(rng: Rng, items: readonly T[]): T[] {
	const out = [...items];
	for (let i = out.length - 1; i > 0; i--) {
		const j = rng.int(0, i);
		[out[i], out[j]] = [out[j] as T, out[i] as T];
	}
	return out;
}

export function planSites(options: DatasetOptions): DemoSite[] {
	const root = seedRng(options.seed);
	const rng = root.fork("plan");

	// Names: pairs of two word lists, never repeated. 24 sites of 384 pairs.
	const pairs = shuffled(
		rng.fork("names"),
		ADJECTIVES.flatMap((adjective) =>
			NOUNS.map((noun) => [adjective, noun] as const),
		),
	);

	// Sizes: a falling ladder for the active sites, then the silent one and the
	// empty one, then all shuffled so that size says nothing about the order.
	type Draft = { kind: SiteKind; size: number; rank: number };
	const drafts: Draft[] = [
		...Array.from({ length: ACTIVE_SITES }, (_, rank) => ({
			kind: "active" as const,
			size: TOP_SESSIONS_PER_DAY * 0.8 ** rank,
			rank,
		})),
		{ kind: "silent", size: SILENT_SESSIONS_PER_DAY, rank: 5 },
		{ kind: "empty", size: 0, rank: 0 },
	];
	const order = shuffled(rng.fork("order"), drafts);

	const start = windowStart(options.endDate);
	const sites: DemoSite[] = order.map((draft, index) => {
		const site = rng.fork(`site:${index}`);
		const [adjective, noun] = pairs[index] as readonly [string, string];
		const stem = `${adjective}-${noun}`;
		const [timeZone, utcOffsetHours] = ZONES[index % ZONES.length] as readonly [
			string,
			number,
		];
		const hostnames = [`${stem}.example`, `www.${stem}.example`];
		if (index % 3 === 0) hostnames.push(`app.${stem}.example`);
		const weights = Object.fromEntries(
			(Object.keys(CHANNEL_BASE) as Channel[]).map((channel) => [
				channel,
				CHANNEL_BASE[channel] * (0.55 + site.next()),
			]),
		) as Record<Channel, number>;
		return {
			index,
			id: site.uuid(),
			slug: `demo-${stem}`,
			name: `${adjective.charAt(0).toUpperCase()}${adjective.slice(1)} ${noun.charAt(0).toUpperCase()}${noun.slice(1)}`,
			siteKey: `mm_${site.bytes(16).toString("hex")}`,
			hostnames,
			timeZone,
			baseCurrency: CURRENCIES[index % CURRENCIES.length] as string,
			kind: draft.kind,
			createdAt: new Date(start.getTime() - site.int(30, 400) * DAY_MS),
			sessionsPerDay: draft.size,
			trend:
				draft.kind === "active"
					? (TRENDS[draft.rank % TRENDS.length] as number)
					: 1,
			utcOffsetHours,
			channelWeights: weights,
			pricingRate: 0.1 + site.next() * 0.15,
			plants: [],
			actors: [],
			identities: null,
		};
	});

	// Planted sessions, so every hostile class in every field and every channel
	// is there however small the scale. They go to the active sites, never to
	// the silent one, whose last two weeks have to stay empty.
	const active = sites.filter((site) => site.kind === "active");
	for (const site of active) {
		site.plants.push({
			kind: "alive",
			day: WINDOW_DAYS - SILENT_DAYS + (site.index % SILENT_DAYS),
		});
	}
	let k = 0;
	for (const field of HOSTILE_FIELDS) {
		for (const cls of HOSTILE_CLASSES) {
			(active[(k * 5 + 1) % active.length] as DemoSite).plants.push({
				kind: "hostile",
				field,
				cls,
				day: (k * 7 + 3) % WINDOW_DAYS,
			});
			k++;
		}
	}
	const biggest = [...active].sort(
		(a, b) => b.sessionsPerDay - a.sessionsPerDay,
	)[0] as DemoSite;
	(Object.keys(CHANNEL_BASE) as Channel[]).forEach((channel, i) => {
		biggest.plants.push({
			kind: "channel",
			channel,
			day: (i * 11 + 4) % WINDOW_DAYS,
		});
	});

	// A few actors that only appear through server events, on two big sites.
	const bySize = [...active].sort(
		(a, b) => b.sessionsPerDay - a.sessionsPerDay,
	);
	const actorRng = rng.fork("actors");
	for (const site of [bySize[0], bySize[3]] as DemoSite[]) {
		for (let i = 0; i < 2; i++)
			site.actors.push(`svc_${actorRng.bytes(4).toString("hex")}`);
	}

	// Identified users (#78) on the two biggest sites. The biggest has the one
	// shared visitor id, and the next has the hostile user ids, so the rows of
	// the biggest site stay plain. It draws nothing from the seed.
	(bySize[0] as DemoSite).identities = { shared: true, hostile: false };
	(bySize[1] as DemoSite).identities = { shared: false, hostile: true };
	return sites;
}
