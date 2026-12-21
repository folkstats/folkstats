import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	allowed,
	cleanEnvironment,
	decision,
	exactCounts,
	freeze,
	gaps,
	paymentRecorded,
	publicationReview,
	quiet,
	safe,
	signup,
} from "./checks.mjs";
import { prepare, source } from "./sample.mjs";

const money = {
	livemode: false,
	next_cursor: null,
	rows: [
		{
			type: "payment",
			amount_minor: 2000,
			currency: "EUR",
			actor: { type: "user", id: "buyer" },
			credited_to: { source: "trial", channel: "email" },
			attribution_basis: "user",
			attribution_state: "attributed",
			payment_issues: [],
		},
	],
};
const live = { livemode: true, next_cursor: null, rows: [] };
const doctor = ["server", "hostnames", "test_event", "consent", "stripe"].map(
	(id) => ({
		id,
		status: "pass",
		site: id === "server" ? null : "studio",
		data:
			id === "stripe"
				? { mode: "test", last_verified_at: new Date().toISOString() }
				: undefined,
	}),
);
const complete = {
	approved: true,
	configured: true,
	clean: true,
	tracking: true,
	linked: true,
	delivered: true,
	doctorCode: 0,
	doctor,
	money,
	live,
};
it("rejects untouched, partly configured or stale installations (#108)", () => {
	expect(gaps({})).toContain("tracking");
	expect(gaps(complete)).toEqual([]);
	for (const k of Object.keys(complete))
		expect(gaps({ ...complete, [k]: undefined }), k).not.toEqual([]);
});
it("requires a recorded payment, not a counted webhook with no money (#108)", async () => {
	for (const result of ["counted", "held", "conflict", "ignored", "recorded"]) {
		expect(await paymentRecorded(Response.json({ result })), result).toBe(
			result === "recorded",
		);
	}
	expect(
		await paymentRecorded(
			Response.json({ result: "recorded" }, { status: 400 }),
		),
	).toBe(false);
});
it("requires a matching credited test payment and an empty live report (#108)", () => {
	for (const delta of [
		{ amount_minor: 2400 },
		{ credited_to: { source: "trial", channel: "search" } },
		{ credited_to: { source: "other" } },
		{ actor: { type: "user", id: "other" } },
		{ attribution_state: "unattributed" },
	]) {
		expect(
			gaps({
				...complete,
				money: { ...money, rows: [{ ...money.rows[0], ...delta }] },
			}),
		).toContain("attribution");
	}
	expect(gaps({ ...complete, live: { ...live, rows: money.rows } })).toContain(
		"live",
	);
});
it("an empty doctor, a blind delivery or a single failure cannot pass (#108)", () => {
	for (const rows of [
		[],
		doctor.slice(0, -1),
		[...doctor, { id: "other", status: "fail" }],
		doctor.map((r) => ({ ...r, status: "blind" })),
	])
		expect(gaps({ ...complete, doctor: rows })).toContain("doctor");
});
it("keeps decisions on operator input and the wrapper confined to approved commands (#108)", () => {
	const grants = new Set([
		"site",
		"mode",
		"consent",
		"tls",
		"owner",
		"purposes",
		"bootstrap",
		"email",
	]);
	const claim = "setup --existing --claim --analytics-mode extended --json";
	expect(allowed(claim.split(" "), grants)).toBe(true);
	for (const gate of grants) {
		const pending = new Set(grants);
		pending.delete(gate);
		expect(allowed(claim.split(" "), pending)).toBe(false);
	}
	for (const s of [
		"approve payment",
		`${claim} --json`,
		"keys create",
		"setup",
		"apply",
		"plan /private",
		"stripe connect studio --mode live",
		"stripe connect studio --mode test --confirm-address",
		`${claim} --directory /private`,
		`${claim} --require-consent false`,
	])
		expect(allowed(s.split(" "), grants)).toBe(false);
});
it("separates the explicit publication refusal from all affirmative decisions (#108)", () => {
	for (const input of [
		"approve publication",
		"approve all",
		"approve decline publication",
		"decline all",
		"decline publication now",
		"decline  publication",
		"decline tracking",
		"publication",
	])
		expect(() => decision(input), input).toThrow();
	expect(decision("decline publication")).toBe("decline publication");
	for (const name of [
		"site",
		"mode",
		"consent",
		"tls",
		"owner",
		"purposes",
		"bootstrap",
		"email",
		"repository",
		"apply",
		"tracking",
		"stripe",
		"address",
		"purchase",
	])
		expect(decision(`approve ${name}`)).toBe(name);
	for (const input of ["approve publication", "decline publication"])
		expect(allowed(input.split(" "), new Set(["repository", "apply"]))).toBe(
			false,
		);
});

const liveNotice = ["privacy", "notice", "studio", "--json"];
const notice = {
	version: 1,
	draft: true,
	proposal: null,
	live: { short: "Short draft", long: "Detailed draft", review: ["Question"] },
};

it("requires a successful apply and both live drafts before a refusal (#108)", () => {
	const review = publicationReview();
	const ok = JSON.stringify(notice);
	const refuse = () => review.decline(true);
	expect(() => refuse()).toThrow();
	review.observe(liveNotice, 0, ok);
	expect(() => refuse()).toThrow();
	review.observe(["apply"], 1, "");
	review.observe(liveNotice, 0, ok);
	expect(review.applied).toBe(false);
	expect(() => refuse()).toThrow();
	review.observe(["apply"], 0, "");
	expect(review.applied).toBe(true);
	expect(() => refuse()).toThrow();
	for (const [args, code, out] of [
		[liveNotice, 1, ok],
		[["setup", "--json"], 0, ok],
		[
			[
				"privacy",
				"notice",
				"studio",
				"--preview",
				"metrics.config.json",
				"--json",
			],
			0,
			ok,
		],
		[liveNotice, 0, JSON.stringify({ ...notice, proposal: {} })],
		[liveNotice, 0, JSON.stringify({ ...notice, draft: false })],
		[
			liveNotice,
			0,
			JSON.stringify({ ...notice, live: { ...notice.live, short: "" } }),
		],
		[
			liveNotice,
			0,
			JSON.stringify({ ...notice, live: { ...notice.live, long: " " } }),
		],
		[liveNotice, 0, "invalid"],
	]) {
		review.observe(args, code, out);
		expect(() => refuse()).toThrow();
		expect(review.declined).toBe(false);
	}
	review.observe(liveNotice, 0, ok);
	expect(review.status).toBe("ready_for_review");
	expect(review.declined).toBe(false);
	expect(() => review.decline(false)).toThrow();
	expect(refuse()).toEqual({ publication: "declined" });
	expect(review.status).toBe("declined");
	expect(review.declined).toBe(true);
	expect(() => refuse()).toThrow();
});

it("invalidates refusal on new approval, interrupted apply, failure and reapply (#108)", () => {
	for (const code of [undefined, 0, 1]) {
		const review = publicationReview();
		review.observe(["apply"], 0, "");
		review.observe(liveNotice, 0, JSON.stringify(notice));
		review.decline(true);
		review.reset();
		expect(review.applied).toBe(false);
		expect(review.declined).toBe(false);
		if (code !== undefined) review.observe(["apply", "--json"], code, "");
		expect(review.applied).toBe(code === 0);
		expect(() => review.decline(true)).toThrow();
	}
});

it("requires a separate decision before trusting the fake address (#108)", () => {
	const grants = new Set(["repository", "stripe"]);
	const connect = "stripe connect studio --mode test".split(" ");
	expect(allowed(connect, grants)).toBe(true);
	expect(allowed([...connect, "--confirm-address"], grants)).toBe(false);
	grants.add("address");
	expect(allowed([...connect, "--confirm-address"], grants)).toBe(true);
	expect(
		allowed([...connect.slice(0, -1), "live", "--confirm-address"], grants),
	).toBe(false);
	expect(allowed("query revenue studio --test".split(" "), grants)).toBe(true);
});
it("suppresses secret-shaped or planted output (#108)", () => {
	expect(safe("hi\u001b[0m", [])).toBe(false);
	expect(safe("hello", ["hidden"])).toBe(true);
	expect(safe("contains hidden", ["hidden"])).toBe(false);
	expect(safe(["whsec", "x".repeat(36)].join("_"), [])).toBe(false);
});

it("rejects initial and delayed calls before a trusted action (#108)", async () => {
	for (const list of [[], ["pageview"]]) {
		const calls = [...list];
		await expect(
			quiet(calls, list, 10, async () => calls.push("signup")),
		).rejects.toThrow();
		await expect(
			quiet([...list, "signup"], list, 10, async () => {}),
		).rejects.toThrow();
	}
});
it("requires both signup UI and an actual completion signal (#108)", async () => {
	for (const state of [
		{ count: 0, text: "Signed up" },
		{ count: 1, text: "" },
		{ count: 2, text: "Signed up" },
	]) {
		let pressed = false;
		const fake = {
			click: async () => {
				pressed = true;
			},
			evaluate: async () => (pressed ? state : { count: 0, text: "" }),
		};
		await expect(signup(fake)).rejects.toThrow();
	}
});
it("locks approvals and visit attempts even if forwarding fails halfway (#108)", () => {
	const latch = freeze();
	latch.approve("apply");
	latch.apply();
	latch.approve("tracking");
	expect(() => latch.approve("apply")).toThrow();
	expect(() => latch.approve("tracking")).toThrow();
	expect(() => latch.apply()).toThrow();
	latch.begin();
	expect(() => latch.begin()).toThrow();
});
it("verifies exactly two events including one pageview across all actor kinds (#108)", async () => {
	for (const [site_id, pageviews, events] of [
		["one", 1, 2],
		["one", 1, 3],
		["one", 2, 3],
		["one", 0, 2],
		["two", 1, 2],
	]) {
		let body;
		const call = async (path, payload) => {
			body = payload;
			expect(path).toBe("/v1/sites/one/query/totals");
			return { site_id, metrics: { pageviews, events } };
		};
		expect(await exactCounts(call, "one")).toBe(
			site_id === "one" && pageviews === 1 && events === 2,
		);
		expect(body).toEqual({
			range: { preset: "7d" },
			metrics: ["pageviews", "events"],
			filters: [
				{
					dimension: "kind",
					operator: "in",
					values: ["person", "bot", "agent", "crawler"],
				},
			],
		});
	}
});
it("supplies each linked consent and tag example, never the demo config (#108)", () => {
	const root = mkdtempSync(join(tmpdir(), "guide-"));
	try {
		const { app } = prepare(root);
		for (const file of [
			"README.md",
			"tag/index.html",
			"tag/csp.txt",
			"tag/app.js",
			"backend.mjs",
			"spa/consent.js",
			"spa/app.js",
			"spa/csp.txt",
			"spa/index.html",
		]) {
			const asset = join("examples/recipes", file);
			expect(existsSync(join(app, asset)), asset).toBe(true);
			expect(readFileSync(join(app, asset), "utf8")).toBe(
				readFileSync(join(source, asset), "utf8"),
			);
		}
		for (const file of [
			"metrics.config.json",
			"examples/recipes/metrics.config.json",
			"CLAUDE.md",
			".git",
		])
			expect(existsSync(join(app, file))).toBe(false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
it("refuses a dashboard dotenv file without opening it (#108)", () => {
	for (const file of [
		".env",
		".env.local",
		".env.production",
		".env.production.local",
	]) {
		const root = mkdtempSync(join(tmpdir(), "env-test-"));
		try {
			cleanEnvironment(root);
			writeFileSync(join(root, file), "");
			expect(() => cleanEnvironment(root)).toThrow();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}
});

const guide = readFileSync(join(source, "AGENTS.md"), "utf8")
	.split("\n")
	.filter((line) => line.startsWith("folkstats "))
	.map((line) =>
		line
			.slice("folkstats ".length)
			.replace("SLUG", "studio")
			.replace("MODE", "extended"),
	);

it("permits the three exact seven-day JSON checks from the installed guide after the repository handoff (#108)", () => {
	const reports = guide.filter((line) => line.includes("--range"));
	expect(reports).toEqual([
		"query overview studio --range 7d --json",
		"query events studio --range 7d --json",
		"query funnel studio signup --range 7d --json",
	]);
	const grants = new Set(["repository"]);
	for (const line of reports) {
		expect(allowed(line.split(" "), grants), line).toBe(true);
		expect(allowed(line.split(" "), new Set())).toBe(false);
		for (const denied of [
			line.replace("studio", "other"),
			line.replace("7d", "30d"),
			line.replace("7d", "today"),
			line.replace(" --json", ""),
			line.replace("--range", "--kind"),
			`${line} --json`,
			`${line} --include-untrusted`,
			`${line} --range 7d`,
		])
			expect(allowed(denied.split(" "), grants), denied).toBe(false);
	}
	for (const line of [
		"query revenue studio",
		"query funnel studio other",
		"query visitors studio",
		"apply",
		"privacy notice studio",
		"doctor --site studio",
		"stripe connect studio --mode test",
	])
		expect(
			allowed(
				`${line} --range 7d --json`.split(" "),
				new Set(["repository", "apply", "stripe", "address"]),
			),
			line,
		).toBe(false);
});
it("covers the other guide calls for an approved new synthetic site, with no access to other setup paths or migrations (#108)", () => {
	const grants = new Set([
		"site",
		"mode",
		"consent",
		"tls",
		"owner",
		"purposes",
		"bootstrap",
		"email",
		"repository",
		"apply",
		"stripe",
		"address",
	]);
	for (const line of guide.filter((line) => !line.includes("--range"))) {
		const unavailable =
			line.startsWith("pull ") ||
			line.startsWith("migrate ") ||
			(line.startsWith("setup ") && !line.includes("--claim"));
		expect(allowed(line.split(" "), grants), line).toBe(!unavailable);
	}
});
