import type { DropReason } from "@folkstats/core";
import { describe, expect, it } from "vitest";
import type { TraitWrite } from "./store/event-store.js";
import type { Site } from "./store/site-store.js";
import { fakeSiteStore } from "./test-helpers.js";
import { createTraitRecorder } from "./traits.js";

/**
 * The one check both identify paths pass their traits through (#178): the
 * site's allowlist, then the email shape, each drop counted, the rest written
 * with its source. The rows themselves, and the rule that a browser trait
 * never replaces a backend one, are in `traits.itest.ts`, on Postgres.
 */

async function setup(settings: {
	trait_keys?: string[];
	traits_allow_email?: boolean;
}) {
	const sites = fakeSiteStore("extended");
	const site: Site = await sites.create({
		slug: "a",
		name: "A",
		hostnames: ["a.test"],
		timeZone: "UTC",
		baseCurrency: "USD",
		settings,
	});
	const writes: TraitWrite[] = [];
	const notes: [string | null, DropReason][] = [];
	const recorder = createTraitRecorder({
		store: {
			writeTraits: async (input) => {
				writes.push(input);
				return { notAllowed: 0, email: 0 };
			},
		},
		drops: { note: (siteId, reason) => notes.push([siteId, reason]) },
	});
	return { site, writes, notes, recorder };
}

const at = new Date("2026-12-10T12:00:00Z");

describe("the trait recorder", () => {
	it("writes the allowlisted traits as text with their source, and counts each drop for the site", async () => {
		const t = await setup({ trait_keys: ["plan", "seats", "contact"] });
		const counts = await t.recorder.record({
			site: t.site,
			userId: "acct_1",
			traits: {
				plan: "pro",
				seats: 3,
				contact: "ada@example.com",
				other: "x",
				more: true,
			},
			source: "backend",
			at,
		});
		expect(counts).toEqual({
			stored: 2,
			dropped: { trait_not_allowed: 2, trait_email: 1 },
		});
		expect(t.writes).toEqual([
			{
				siteId: t.site.id,
				userId: "acct_1",
				traits: [
					{ key: "plan", value: "pro" },
					{ key: "seats", value: "3" },
				],
				source: "backend",
				at,
			},
		]);
		expect(t.notes).toEqual([
			[t.site.id, "trait_not_allowed"],
			[t.site.id, "trait_not_allowed"],
			[t.site.id, "trait_email"],
		]);
	});

	it("keeps nothing on a site that named no traits, the default, and writes nothing", async () => {
		const t = await setup({});
		const counts = await t.recorder.record({
			site: t.site,
			userId: "acct_1",
			traits: { plan: "pro" },
			source: "browser",
			at,
		});
		expect(counts).toEqual({
			stored: 0,
			dropped: { trait_not_allowed: 1, trait_email: 0 },
		});
		expect(t.writes).toEqual([]);
		expect(t.notes).toEqual([[t.site.id, "trait_not_allowed"]]);
	});

	it("keeps an email address on a site that allows it", async () => {
		const t = await setup({
			trait_keys: ["contact"],
			traits_allow_email: true,
		});
		const counts = await t.recorder.record({
			site: t.site,
			userId: "acct_1",
			traits: { contact: "ada@example.com" },
			source: "backend",
			at,
		});
		expect(counts.stored).toBe(1);
		expect(t.writes[0]?.traits).toEqual([
			{ key: "contact", value: "ada@example.com" },
		]);
		expect(t.notes).toEqual([]);
	});

	it("does nothing for no traits", async () => {
		const t = await setup({ trait_keys: ["plan"] });
		const counts = await t.recorder.record({
			site: t.site,
			userId: "acct_1",
			traits: {},
			source: "backend",
			at,
		});
		expect(counts).toEqual({
			stored: 0,
			dropped: { trait_not_allowed: 0, trait_email: 0 },
		});
		expect(t.writes).toEqual([]);
		expect(t.notes).toEqual([]);
	});
});
