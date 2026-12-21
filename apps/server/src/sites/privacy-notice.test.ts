import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
	draftNotice,
	emailSettingsSchema,
	NOTICE_TEMPLATE_VERSION,
} from "@folkstats/core";
import { expect, it } from "vitest";
import { createApp } from "../app.js";
import {
	fakeKeyStore,
	fakeOwnerStore,
	fakeSiteStore,
	ownerSession,
	requestFromPeer,
	testKey,
	testOptions,
} from "../test-helpers.js";
import { noticeSchema } from "./privacy-notice.js";

const planted = "do-not-render";
async function fixture(
	mode: "privacy" | "extended" = "privacy",
	persistent = false,
) {
	const sites = fakeSiteStore(mode);
	const owners = fakeOwnerStore();
	const owner = await ownerSession(owners);
	const keys = fakeKeyStore();
	const site = await sites.create({
		name: planted,
		slug: "shop",
		hostnames: [`${planted}.test`],
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: {
			...(persistent && {
				identity_mode: "persistent" as const,
				cookie_lifetime: "P2M",
			}),
			excluded_paths: [`/${planted}`],
			...(mode === "extended" && {
				trait_keys: ["planted"],
				traits_allow_email: true,
			}),
		},
	});
	const app = createApp(
		testOptions({ dashboardOrigin: "http://127.0.0.1:9", sites, owners, keys }),
	);
	async function read(
		body: unknown = {},
		headers: Record<string, string> = owner.headers,
	) {
		return requestFromPeer(
			app,
			"127.0.0.1",
			`/v1/sites/${site.id}/privacy-notice`,
			{
				method: "POST",
				headers: { ...headers, "content-type": "application/json" },
				body: JSON.stringify(body),
			},
		);
	}
	return { site, keys, read, sites };
}

it("previews keep without changing the existing count disclosure (#213)", async () => {
	const { read } = await fixture();
	const res = await read({
		preview: { slug: "shop", settings: { declared_bots: "keep" } },
	});
	expect(res.status).toBe(200);
	const out = noticeSchema.parse(await res.json());
	expect(out.live.long).toContain("count declared bots by day and path");
	expect(out.proposal?.draft.long).toContain(
		"bot label without a visitor ID or session",
	);
	expect(out.proposal?.changed).toContain("declared_bots");
});

it("returns reviewable Privacy drafts with pending consent and unavailable evidence (#407)", async () => {
	expect(NOTICE_TEMPLATE_VERSION).toBeGreaterThanOrEqual(5);
	const { read } = await fixture();
	const reply = await read();
	expect(reply.status).toBe(200);
	expect(reply.headers.get("cache-control")).toContain("no-store");
	const result = noticeSchema.parse(await reply.json());
	expect(result).toMatchObject({
		review: { state: "unavailable", revision: null },
		version: 1,
		draft: true,
		live: {
			settings: {
				analytics_mode: "privacy",
				require_consent: null,
				retention_months: 24,
			},
			capabilities: {
				identify: false,
				payment_links: false,
				purge: true,
				objection: false,
				delivery: false,
			},
			cookie: null,
		},
		evidence: { browser: "unknown", consent_missing: "unknown" },
		proposal: null,
	});
	const { short, long, review } = result.live;
	expect(review.join(" ")).toContain("OAuth lists properties");
	const example = readFileSync(
		new URL("../../../../docs/privacy-notice.md", import.meta.url),
		"utf8",
	);
	expect(example.split("### Short draft\n\n")[1]).toBe(
		`${short}\n\n### Detailed draft\n\n${long}\n\n### Review checklist\n\n${review.map((q) => `- ${q}`).join("\n")}\n`,
	);
	for (const word of [
		"Accept",
		"Reject",
		"Preferences",
		"[details link]",
		"[preferences link]",
	])
		expect(short).toContain(word);
	for (const word of [
		"hash",
		"session",
		"mm_session",
		"retention",
		"withdraw",
		"[contact]",
		"[recipients]",
		"[transfers]",
		"[operator]",
		"[legal basis]",
	])
		expect(long).toContain(word);
	expect(review.join(" ")).toMatch(/consent.*undecided/i);
	expect(JSON.stringify(result)).not.toMatch(
		/do-not-render|__Host-mm_|anonymous|compliant|GDPR-ready/i,
	);
});

it("previews Polar account linkage only for Extended sites", async () => {
	for (const mode of ["extended", "privacy"] as const) {
		const { site, read } = await fixture(mode);
		const response = await read({
			preview: { slug: site.slug, settings: { polar: "account" } },
		});
		if (mode === "privacy") {
			expect(response.status).toBe(400);
			continue;
		}
		expect(response.status).toBe(200);
		const out = noticeSchema.parse(await response.json());
		expect(out.proposal?.changed).toEqual(["polar"]);
		expect(out.proposal?.draft.long).toContain("Polar");
		expect(out.proposal?.draft.long).toContain("external account");
		expect(out.live.long).not.toContain("Polar");
	}
});
it("keeps a persistent proposal apart from live Extended settings, with no free text or writes (#407)", async () => {
	const { site, read } = await fixture("extended");
	const proposal = {
		slug: site.slug,
		settings: {
			require_consent: true,
			identity_mode: "persistent",
			cookie_lifetime: "P2M",
		},
	};
	const before = await read({ preview: proposal });
	expect(before.status).toBe(200);
	const out = noticeSchema.parse(await before.json());
	expect(out.live.cookie).toBeNull();
	expect(out.live.long).not.toContain("__Host-mm_");
	expect(out.live.capabilities).toMatchObject({
		identify: true,
		objection: true,
		payment_links: true,
	});
	expect(out.proposal).not.toBeNull();
	expect(out.proposal?.changed.sort()).toEqual([
		"cookie_lifetime",
		"identity_mode",
		"require_consent",
	]);
	expect(out.proposal?.draft.cookie).toMatchObject({
		name: `__Host-mm_${site.siteKey}`,
		lifetime: "P2M",
	});
	expect(out.proposal?.draft.long).toContain("2 calendar months");
	// The owner can also return to an undecided state through the site API.
	const undecided = await read({
		preview: { slug: site.slug, settings: { require_consent: null } },
	});
	expect(undecided.status).toBe(200);
	expect(
		noticeSchema.parse(await undecided.json()).proposal?.draft.settings
			.require_consent,
	).toBeNull();
	expect(noticeSchema.parse(await (await read()).json()).live).toEqual(
		out.live,
	);
	expect(JSON.stringify(out)).not.toContain(planted);
});

it("describes a configured cookie without claiming it was set (#407)", async () => {
	const { read, site } = await fixture("extended", true);
	const reply = await read();
	expect(reply.status).toBe(200);
	const result = noticeSchema.parse(await reply.json());
	expect(result.live.long).toContain(`__Host-mm_${site.siteKey}`);
	expect(result.evidence.cookie_issued).toBe("unknown");
	expect(result.live.long).toMatch(/provisional/);
	expect(result.live.long).toMatch(/only after a grant/i);
	expect(result.live.review.join(" ")).toMatch(/earlier cookie/);
	expect(() =>
		draftNotice(result.live.settings, result.evidence, "malformed", false),
	).toThrow("Invalid public site key");
	for (const require_consent of [true, false]) {
		const answer = noticeSchema.parse(
			await (
				await read({
					preview: { slug: site.slug, settings: { require_consent } },
				})
			).json(),
		);
		expect(answer.proposal?.draft.long).toContain(
			require_consent ? "only after a grant" : "before any choice",
		);
		expect(answer.proposal?.draft.long).not.toContain("provisional");
	}
	expect(result.live.long).toMatch(/earlier sessions/i);
	expect(result.live.long).toMatch(/HttpOnly/);
	expect(JSON.stringify(result)).not.toContain(site.identityGeneration);
});

it("requires read on this site and refuses a different slug, mode and arbitrary fields (#407)", async () => {
	const { read, site, keys } = await fixture();
	const key = (siteId: string, scope: "read" | "manage" = "read") =>
		testKey(keys, { siteId, scopes: [scope] });
	expect((await read({}, (await key(site.id)).headers)).status).toBe(200);
	expect((await read({}, (await key(randomUUID())).headers)).status).toBe(404);
	expect((await read({}, (await key(site.id, "manage")).headers)).status).toBe(
		403,
	);
	for (const preview of [
		{ slug: "different", settings: {} },
		{ slug: "shop", settings: { analytics_mode: "extended" } },
		{ slug: "shop", settings: { identity_mode: "persistent" } },
		{ slug: "shop", settings: { extra: planted } },
		{ slug: "shop", settings: { retention_months: null } },
		{ slug: "shop", settings: { cookie_lifetime: "P14M" } },
	]) {
		const response = await read({ preview });
		expect(response.status).toBe(400);
		expect(await response.text()).not.toContain(planted);
	}
});

it("compares material settings in a fixed order including retention, cookie lifetime and template (#411)", async () => {
	const { read } = await fixture("extended", true);
	const { live, evidence } = noticeSchema.parse(await (await read()).json());
	const module = await import("./privacy-notice.js");
	expect(module).toHaveProperty("noticeFacts");
	const facts = (fields: Record<string, unknown>, version = 1) =>
		module.noticeFacts(
			{ ...live, settings: { ...live.settings, ...fields } },
			evidence,
			version,
		);
	const before = facts({ retention_months: 6, require_consent: true });
	expect(facts({ require_consent: true, retention_months: 6 })).toEqual(before);
	for (const [field, value] of Object.entries({
		retention_months: 9,
		identity_mode: "cookieless",
		cookie_lifetime: "P1M",
		traits: false,
		respect_gpc: false,
		require_consent: false,
		polar: "payments",
		strict: true,
		analytics_mode: "privacy",
	})) {
		expect(
			facts({ retention_months: 6, require_consent: true, [field]: value }),
			field,
		).not.toEqual(before);
	}
	expect(facts({}, 2)).not.toEqual(facts({}, 1));
	expect(
		module.noticeFacts(
			live,
			{
				...evidence,
				browser: "recent",
				cookie_issued: "seen",
				consent_missing: "seen",
			},
			1,
		),
	).toEqual(facts({}));
	for (const key of [
		"account_links",
		"stripe_configured",
		"payments",
		"payment_links",
		"stored_traits",
		"stored_import",
		"daily_sales",
	] as const)
		expect(
			module.noticeFacts(live, { ...evidence, [key]: "seen" }, 1),
			key,
		).not.toEqual(facts({}));
});

it("reports only a topic when active recipient grants differ in a preview (#22, #411)", async () => {
	const { sites, site, read } = await fixture();
	const recipient = randomUUID();
	const email = emailSettingsSchema.parse({
		digest: true,
		recipients: [recipient],
	});
	await sites.update(site.id, { settings: { email } });
	const revision = "a".repeat(64);
	const preview = { slug: site.slug, settings: { email_delivery: true } };
	const unchanged = noticeSchema.parse(await (await read({ preview })).json());
	expect(unchanged.live.capabilities.delivery).toBe(true);
	expect(unchanged.proposal?.changes).toEqual([]);
	const result = await read({
		preview: { ...preview, delivery_revision: revision },
	});
	expect(result.status).toBe(200);
	const inconsistent = await read({
		preview: {
			...preview,
			settings: { email_delivery: false },
			delivery_revision: revision,
		},
	});
	expect(inconsistent.status).toBe(400);
	const text = await result.text();
	expect(text).not.toContain(recipient);
	expect(text).not.toContain(revision);
	const body = noticeSchema.parse(JSON.parse(text));
	expect(body.proposal?.changes).toEqual(["Report recipients"]);
	expect(body.proposal?.changed).toEqual(["email_delivery"]);
	expect(body.review).toEqual(unchanged.review);
});

it("keeps pending retention out of purge promises and previews a window only when supplied", async () => {
	for (const mode of ["privacy", "extended"] as const) {
		const { site, read } = await fixture(mode);
		site.settings.retention_months = null;
		const response = await read();
		expect(response.status).toBe(200);
		const { live, evidence } = noticeSchema.parse(await response.json());
		expect(live.settings.retention_months).toBeNull();
		expect(live.capabilities.purge).toBe(false);
		expect(live.long).toContain("No retention window has been chosen");
		expect(live.long).toContain("kept indefinitely");
		expect(
			live.long.includes(
				"Account links and traits may also be kept indefinitely.",
			),
		).toBe(mode === "extended");
		expect(live.review.join(" ")).toContain("Choose a retention window");
		expect(JSON.stringify([live.short, live.long, live.review])).not.toMatch(
			/null (?:calendar )?months?|daily job removes|last successful purge|expired sessions lose|traits go when/i,
		);
		const preview = async (settings: unknown) =>
			read({ preview: { slug: site.slug, settings } });
		const unchanged = noticeSchema.parse(await (await preview({})).json());
		expect(unchanged.proposal?.draft).toEqual(live);
		expect(unchanged.proposal?.changes).toEqual([]);
		const proposed = noticeSchema.parse(
			await (await preview({ retention_months: 1 })).json(),
		);
		expect(proposed.live).toEqual(live);
		expect(proposed.evidence).toEqual(evidence);
		expect(proposed.proposal).toMatchObject({
			changed: ["retention_months"],
			changes: ["How long analytics records are kept"],
			draft: {
				settings: { retention_months: 1 },
				capabilities: { purge: true, objection: mode === "extended" },
			},
		});
		expect(proposed.proposal?.draft.long).toContain(
			"older than 1 calendar month.",
		);
		expect((await preview({ retention_months: null })).status).toBe(400);
		expect((await preview({ retention_months: 0 })).status).toBe(400);
	}
});

it("keeps individual deletion and exclusion independent of the retention window (#104)", async () => {
	for (const mode of ["extended", "privacy"] as const) {
		const { site, read } = await fixture(mode);
		for (const months of [24, null] as const) {
			site.settings.retention_months = months;
			const response = await read();
			expect(response.status).toBe(200);
			const { live } = noticeSchema.parse(await response.json());
			expect(live.capabilities).toMatchObject({
				purge: months !== null,
				objection: mode === "extended",
			});
			for (const statement of [
				"The operator can delete linked history.",
				"Separately, the operator can exclude an account ID or an active persistent cookie.",
				"Visits without a matching ID can continue.",
				"Accounting records remain.",
			])
				expect(live.long.includes(statement), statement).toBe(
					mode === "extended",
				);
		}
	}
});
