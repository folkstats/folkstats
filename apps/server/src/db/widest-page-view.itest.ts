import { resolve } from "node:path";
import { MAX_PARAM_VALUE_LENGTH, MAX_PATH_LENGTH } from "@folkstats/core";
import { beforeAll, describe, expect, it } from "vitest";
import { createEventBuffer, type EventBuffer } from "../event-buffer.js";
import { ingest } from "../ingest.js";
import { MAX_HOST_LENGTH } from "../sources/classify.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import type { Site } from "../store/site-store.js";
import { captureLogger } from "../test-helpers.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { createVisitorResolver } from "../visitors.js";
import { runMigrations } from "./migrate.js";

/**
 * The largest page view ingest accepts, through ingest, the resolver, the
 * buffer and the store, on a database with every migration (#158). Its event
 * and its session are stored, and nothing is dropped as unstorable.
 *
 * Through ingest a path is plain ASCII (the address parser escapes every
 * other character) and is cut at 512 characters. A campaign value is cut at
 * 100 UTF-16 code units, and the most bytes 100 code units take in UTF-8 is
 * 300, three for each character of the Basic Multilingual Plane. A referrer's
 * host is ASCII too, at most 253 characters. So the widest page view has a
 * path of 512 characters that do not compress, five campaign values of 100
 * CJK characters each and a host of 253 characters. A session row with
 * every text column at the most the table allows is in
 * `index-row-size.itest.ts`.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

/** `length` characters of plain ASCII that do not compress. */
function narrow(length: number, seed: number): string {
	const letters =
		"abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-x";
	let state = seed >>> 0;
	let out = "";
	for (let i = 0; i < length; i++) {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		out += letters[state >>> 26];
	}
	return out;
}

/** `MAX_PARAM_VALUE_LENGTH` CJK characters, three bytes each, that do not repeat. */
function cjk(seed: number): string {
	return Array.from({ length: MAX_PARAM_VALUE_LENGTH }, (_, i) =>
		String.fromCharCode(0x4e00 + ((i * 37 + seed * 101) % 5000)),
	).join("");
}

let site: Site;
let sites: PgSiteStore;
let store: PgEventStore;

beforeAll(async () => {
	const pool = scratch().pool;
	await runMigrations({ pool, directory });
	sites = new PgSiteStore(pool);
	site = await sites.create({
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { analytics_mode: "extended" },
		slug: "wide",
		name: "Wide",
		hostnames: ["wide.test"],
	});
	store = new PgEventStore(pool);
});

describe("the largest page view ingest accepts", () => {
	it("is stored, its event and its session, and nothing is dropped", async () => {
		const buffer: EventBuffer = createEventBuffer({
			store,
			logger: captureLogger().logger,
		});
		const resolver = createVisitorResolver({ store });
		const path = `/${narrow(MAX_PATH_LENGTH - 1, 21)}`;
		const query = [
			"utm_source",
			"utm_medium",
			"utm_campaign",
			"utm_term",
			"utm_content",
		]
			.map((name, i) => `${name}=${cjk(i)}`)
			.join("&");
		// Labels of 63, 63, 63 and 61 characters, the longest a host can be.
		const host = [63, 63, 63, 61]
			.map((n, i) => `h${narrow(n - 1, 30 + i)}`)
			.join(".")
			.toLowerCase();
		expect(host).toHaveLength(MAX_HOST_LENGTH);
		const body = JSON.stringify({
			site: site.siteKey,
			type: "pageview",
			url: `https://wide.test${path}?${query}`,
			referrer: `https://${host}/from`,
		});
		await ingest(
			new Request("http://x.test/api/event", {
				method: "POST",
				headers: { "content-type": "text/plain", "user-agent": "Agent/1" },
				body,
			}),
			{ sink: buffer, sites, visitors: resolver },
			"198.51.100.7",
		);
		for (let i = 0; i < 20 && buffer.counters().buffered > 0; i++) {
			await buffer.flush();
		}
		expect(buffer.counters()).toMatchObject({
			buffered: 0,
			flushed: 1,
			droppedUnstorable: 0,
		});
		const row = await scratch().pool.query(
			`select length(e.path) as path,
			        octet_length(s.utm_source) as utm_source, octet_length(s.utm_medium) as utm_medium,
			        octet_length(s.utm_campaign) as utm_campaign, octet_length(s.utm_term) as utm_term,
			        octet_length(s.utm_content) as utm_content,
			        length(s.referrer_host) as host, length(s.landing_page) as landing,
			        length(s.exit_page) as exit
			 from events e join sessions s on s.id = e.session_id and s.site_id = e.site_id
			 where e.type = 'pageview' and e.site_id = $1::uuid`,
			[site.id],
		);
		expect(row.rows).toEqual([
			{
				path: MAX_PATH_LENGTH,
				utm_source: 3 * MAX_PARAM_VALUE_LENGTH,
				utm_medium: 3 * MAX_PARAM_VALUE_LENGTH,
				utm_campaign: 3 * MAX_PARAM_VALUE_LENGTH,
				utm_term: 3 * MAX_PARAM_VALUE_LENGTH,
				utm_content: 3 * MAX_PARAM_VALUE_LENGTH,
				host: MAX_HOST_LENGTH,
				landing: MAX_PATH_LENGTH,
				exit: MAX_PATH_LENGTH,
			},
		]);
		await buffer.drain();
	});
});
