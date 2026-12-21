import { randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configFileSchema } from "@folkstats/core";
import { afterEach, expect, it } from "vitest";
import { run } from "./run.js";
import { noticeFixture, siteFixture } from "./testing/fixtures.js";
import { fakeApiKey } from "./testing/secrets.js";

const dirs: string[] = [];
afterEach(() => {
	for (const path of dirs.splice(0))
		rmSync(path, { recursive: true, force: true });
});

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((ready) => {
		resolve = ready;
	});
	return { resolve, promise };
}
function fixture(mode: "privacy" | "extended" = "privacy") {
	const dir = mkdtempSync(join(tmpdir(), "mm-setup-"));
	dirs.push(dir);
	const path = (file: string) => join(dir, ".molted-metrics", file);
	const config = join(dir, "metrics.config.json");
	const state = path("setup.json");
	const repo = path("repository.env");
	const parent = fakeApiKey(),
		child = fakeApiKey();
	const site = siteFixture({
		slug: "shop",
		name: "shop",
		hostnames: ["shop.example"],
		site_key: `mm_${randomBytes(16).toString("hex")}`,
	});
	site.settings.analytics_mode = mode;
	site.settings.require_consent = false;
	const env = {
		METRICS_URL: "https://metrics.example",
		METRICS_API_KEY: parent,
	};
	const access = {
		id: parent.slice(4, 16),
		scopes: ["read", "manage"],
		site_id: null as string | null,
		revoked_at: null,
	};
	const created = {
		id: child.slice(4, 16),
		key: child,
		name: "",
		scopes: ["read", "manage"],
		site_id: site.id,
	};
	const calls: string[] = [];
	let exists = false,
		minted = false;
	const started = deferred();
	const gate = deferred();
	const faults = {
		invalidNotice: false,
		wrongPurge: false,
		wrongObjection: false,
		missingObjection: false,
		wrongRetention: false,
		pause: false,
		timeout: false,
		conflict: false,
		patch: false,
		site: false,
		key: false,
		deny: false,
	};
	const fetch = async (req: Request) => {
		const url = new URL(req.url);
		const op = `${req.method} ${url.pathname}`;
		calls.push(op);
		if (url.origin !== env.METRICS_URL || req.redirect !== "manual")
			throw new Error();
		if (faults.deny)
			return Response.json(
				{ error: { code: parent, message: child, request_id: child } },
				{ status: 403 },
			);
		if (op === "GET /v1/keys")
			return Response.json({
				keys: [
					access,
					...(minted ? [{ ...created, key: undefined, revoked_at: null }] : []),
				],
			});
		if (op === "GET /v1/sites")
			return Response.json({ sites: exists ? [site] : [] });
		if (op === "POST /v1/sites") {
			const body = (await req.json()) as {
				name: string;
				settings: { analytics_mode: string; require_consent: boolean };
			};
			if (
				body.settings.analytics_mode !== mode ||
				body.settings.require_consent !== false
			)
				throw new Error();
			exists = true;
			if (faults.conflict) return Response.json({}, { status: 409 });
			site.name = body.name;
			if (faults.site) throw new Error(parent);
			return Response.json(site, { status: 201 });
		}
		if (op === `PATCH /v1/sites/${site.id}`) {
			site.name = ((await req.json()) as { name: string }).name;
			if (faults.patch) throw new Error();
			return Response.json(site);
		}
		if (op === `POST /v1/sites/${site.id}/privacy-notice`) {
			if ((await req.text()) !== "{}") throw new Error();
			const notice = noticeFixture(
				parent,
				faults.invalidNotice,
				faults.wrongRetention ? 24 : site.settings.retention_months,
				mode,
			);
			if (faults.wrongPurge)
				notice.live.capabilities.purge = !notice.live.capabilities.purge;
			if (faults.wrongObjection)
				notice.live.capabilities.objection =
					!notice.live.capabilities.objection;
			if (faults.missingObjection)
				Reflect.deleteProperty(notice.live.capabilities, "objection");
			return Response.json(notice);
		}
		if (op === "POST /v1/keys") {
			started.resolve();
			if (faults.pause && calls.filter((x) => x === op).length === 1)
				await gate.promise;
			const body = (await req.json()) as {
				site_id: string;
				name: string;
				scopes: string[];
			};
			if (
				body.site_id !== site.id ||
				body.scopes.sort().join(",") !== "manage,read"
			)
				throw new Error();
			if (faults.timeout) throw new Error();
			created.name = body.name;
			minted = true;
			if (faults.key) throw new Error(child);
			return Response.json(created, { status: 201 });
		}
		throw new Error();
	};
	const flags = [
		"--existing",
		"--directory",
		dir,
		"--slug",
		"shop",
		"--hostname",
		"shop.example",
	];
	const consent = ["--require-consent", "false"];
	async function setup(
		options = consent,
		variables: Record<string, string | undefined> = env,
		args = flags,
		json = true,
	) {
		let output = "",
			error = "",
			prompt = false;
		const code = await run(
			["setup", ...args, ...options, ...(json ? ["--json"] : [])],
			{
				env: variables,
				fetch,
				input: async () => {
					prompt = true;
					throw new Error();
				},
				out: (t) => {
					output += t;
				},
				err: (t) => {
					error += t;
				},
			},
		);
		expect(prompt).toBe(false);
		const safe =
			output +
			error +
			[state, config]
				.map((p) => (existsSync(p) ? readFileSync(p, "utf8") : ""))
				.join("");
		for (const value of [
			parent,
			child,
			variables.METRICS_OWNER_EMAIL,
			variables.METRICS_OWNER_PASSWORD,
		])
			if (value) expect(safe.includes(value)).toBe(false);
		return { code, error, output };
	}
	return {
		started,
		gate,
		setup,
		dir,
		path,
		config,
		state,
		repo,
		flags,
		env,
		access,
		created,
		calls,
		site,
		faults,
		child,
	};
}

it("leaves a refused draft and reasoned human steps even with --yes, then accepts an explicit choice", async () => {
	const x = fixture();
	const draft = await x.setup(["--yes"]);
	expect(draft.code).toBe(0);
	const file = JSON.parse(readFileSync(x.config, "utf8"));
	expect(file.privacy).toEqual({ mode: "privacy" });
	expect(configFileSchema.safeParse(file).success).toBe(false);
	const exit = await run(["apply", x.config], {
		env: x.env,
		out: () => {},
		err: () => {},
		fetch: async () => {
			x.calls.push("unexpected");
			throw new Error();
		},
	});
	expect(exit).toBe(1);
	expect(x.calls).toEqual([]);
	const { human, next } = JSON.parse(draft.output);
	for (const step of ["consent", "tls", "bootstrap", "stripe", "email"])
		expect(human).toContainEqual({ step, why: expect.stringMatching(/.{20}/) });
	expect(next.join(" ")).toContain("--require-consent");
	expect((await x.setup()).code).toBe(0);
	expect(
		configFileSchema.safeParse(JSON.parse(readFileSync(x.config, "utf8")))
			.success,
	).toBe(true);
});

it("resumes a committed site with a lost response and keeps one site key and byte-identical results", async () => {
	const x = fixture();
	x.faults.site = true;
	expect((await x.setup()).code).toBe(3);
	const one = await x.setup();
	expect(one.code).toBe(0);
	for (const path of [x.state, x.repo, x.config])
		expect(statSync(path).mode & 0o777).toBe(0o600);
	expect(readFileSync(x.path(".gitignore"), "utf8").trim()).toBe("*");
	const saved = readFileSync(x.repo, "utf8");
	expect(saved.includes(x.child)).toBe(true);
	expect(saved.includes(x.env.METRICS_API_KEY)).toBe(false);
	const mtimes = () =>
		[x.state, x.repo, x.config].map((p) => statSync(p).mtimeMs);
	const before = mtimes();
	const two = await x.setup();
	expect(two).toEqual(one);
	expect(mtimes()).toEqual(before);
	expect(x.calls.filter((c) => c.startsWith("POST"))).toEqual([
		"POST /v1/sites",
		"POST /v1/keys",
		`POST /v1/sites/${x.site.id}/privacy-notice`,
		`POST /v1/sites/${x.site.id}/privacy-notice`,
	]);
	expect(Object.keys(JSON.parse(two.output)).sort()).toEqual([
		"done",
		"human",
		"next",
		"notice",
	]);
});

it("will not adopt an unrelated site after a creation conflict", async () => {
	const x = fixture();
	x.faults.conflict = true;
	expect((await x.setup()).code).toBe(1);
	expect((await x.setup()).code).toBe(1);
	expect(x.calls).not.toContain("POST /v1/keys");
});
it("binds the recovered site to its UUID before removing the temporary name", async () => {
	const x = fixture();
	x.faults.patch = true;
	expect((await x.setup()).code).toBe(3);
	expect(x.site.name).toBe("shop");
	expect((await x.setup()).code).toBe(0);
	expect(x.calls.filter((c) => c.startsWith("PATCH"))).toHaveLength(1);
});
it("refuses a substituted site after a lost rename", async () => {
	const x = fixture();
	x.faults.patch = true;
	expect((await x.setup()).code).toBe(3);
	x.site.id = siteFixture().id;
	expect((await x.setup()).code).toBe(1);
	expect(x.calls).not.toContain("POST /v1/keys");
});

it("serializes concurrent grant creation for the same setup", async () => {
	const x = fixture();
	x.faults.pause = true;
	const first = x.setup();
	await x.started.promise;
	const second = await x.setup();
	x.gate.resolve();
	expect((await first).code).toBe(0);
	expect(second.code).toBe(1);
	expect(x.calls.filter((c) => c === "POST /v1/keys")).toHaveLength(1);
});
it("never puts secret-like labels in a draft", async () => {
	const x = fixture();
	x.flags[4] = randomBytes(32).toString("hex").slice(0, 60);
	expect((await x.setup([])).code).toBe(2);
	expect(existsSync(x.config)).toBe(false);
});
it("names an absent owner even before the consent choice", async () => {
	const x = fixture();
	const result = await x.setup([], {}, x.flags.slice(1));
	expect(
		JSON.parse(result.output).human.map((h: { step: string }) => h.step),
	).toContain("owner");
});
it("will not send a credential from a different repository environment", async () => {
	const x = fixture();
	await x.setup();
	x.calls.length = 0;
	writeFileSync(
		x.repo,
		readFileSync(x.repo, "utf8").replace("metrics.example", "other.example"),
	);
	expect((await x.setup()).code).toBe(1);
	expect(x.calls).toEqual([]);
});
it("binds a draft to the original destination before a key exists", async () => {
	const x = fixture();
	expect((await x.setup([])).code).toBe(0);
	x.env.METRICS_URL = "https://another.example";
	expect((await x.setup()).code).toBe(1);
	expect(x.calls).toEqual([]);
});
it("will not repeat an unresolved key request even if list has no result yet", async () => {
	const x = fixture();
	x.faults.timeout = true;
	expect((await x.setup()).code).toBe(3);
	x.faults.timeout = false;
	const retry = await x.setup();
	expect(retry.code).toBe(1);
	expect(retry.error).toContain("grant.json");
	expect(x.calls.filter((c) => c === "POST /v1/keys")).toHaveLength(1);
	expect(existsSync(x.repo)).toBe(false);
});
it("redacts the server origin on connection failure", async () => {
	const x = fixture();
	const label = randomBytes(20).toString("hex");
	x.env.METRICS_URL = `https://${label}.example`;
	x.faults.site = true;
	const failed = await x.setup();
	expect(failed.code).toBe(3);
	expect(failed.error.includes(label)).toBe(false);
});
it("refuses a second grant when an issued secret was lost", async () => {
	const x = fixture();
	x.faults.key = true;
	expect((await x.setup()).code).toBe(3);
	const result = await x.setup();
	expect(result.code).toBe(1);
	expect(result.error).toMatch(/revoke/i);
	expect(x.calls.filter((c) => c === "POST /v1/keys")).toHaveLength(1);
});

it("does not invent owner mail or sign in with ambient credentials", async () => {
	const x = fixture();
	const result = await x.setup(
		["--yes", "--require-consent", "true"],
		{ METRICS_OWNER_PASSWORD: fakeApiKey() },
		x.flags.slice(1),
	);
	expect(result.code).toBe(0);
	expect(JSON.parse(result.output).human).toContainEqual({
		step: "owner",
		why: expect.stringContaining("METRICS_OWNER_EMAIL"),
	});
	expect(x.calls).toEqual([]);
	const missing = await fixture().setup(undefined, {
		METRICS_URL: x.env.METRICS_URL,
	});
	expect(missing.code).toBe(1);
	expect(missing.error).toContain("METRICS_API_KEY");
});

it.each(["read", "manage", "restricted", "refused"])(
	"fails before site creation with %s access and redacts any hostile error",
	async (kind) => {
		const x = fixture();
		if (kind === "restricted") x.access.site_id = x.site.id;
		else if (kind === "refused") x.faults.deny = true;
		else x.access.scopes = [kind];
		const result = await x.setup();
		expect(result.code).toBe(1);
		expect(result.error).toMatch(/read.*manage/);
		expect(x.calls).toEqual(["GET /v1/keys"]);
	},
);

it.each(["site", "mode", "host", "scope", "key"])(
	"refuses a mismatched %s in the response before saving credentials",
	async (kind) => {
		const x = fixture();
		if (kind === "site") x.created.site_id = "another";
		if (kind === "mode") x.site.settings.analytics_mode = "extended";
		if (kind === "host") x.site.hostnames = ["other.example"];
		if (kind === "scope") x.created.scopes.push("revenue");
		if (kind === "key") x.created.key += "\nATTACK=x";
		expect((await x.setup()).code).toBe(1);
		expect(existsSync(x.repo)).toBe(false);
	},
);

it.each(["mode", "origin", "consent", "state", "target", "env", "config"])(
	"refuses a changed or unsafe %s before further calls",
	async (kind) => {
		const x = fixture();
		expect((await x.setup()).code).toBe(0);
		const args = ["--require-consent", kind === "consent" ? "true" : "false"];
		if (kind === "mode") args.push("--analytics-mode", "extended");
		if (kind === "origin") x.env.METRICS_URL = "https://other.example";
		if (kind === "target") x.flags[4] = "other";
		if (kind === "state") chmodSync(x.state, 0o644);
		if (kind === "env") chmodSync(x.repo, 0o644);
		if (kind === "config") writeFileSync(x.config, "customer");
		x.calls.length = 0;
		expect((await x.setup(args)).code).toBe(1);
		expect(x.calls).toEqual([]);
	},
);

it.each(["state", "config", "pre-existing"])(
	"protects the destination from an unsafe %s",
	async (kind) => {
		const x = fixture();
		const file = join(x.dir, "customer");
		writeFileSync(file, "before");
		if (kind === "pre-existing") writeFileSync(x.config, "existing");
		else
			symlinkSync(
				kind === "state" ? x.dir : file,
				kind === "state" ? x.path("") : x.config,
			);
		expect((await x.setup()).code).toBe(1);
		expect(x.calls).toEqual([]);
		expect(readFileSync(file, "utf8")).toBe("before");
	},
);

it("rejects insecure origins and repeated options before contacting a server", async () => {
	const x = fixture();
	for (const url of [
		"https://unsafe$(id).example",
		"https://unsafe`id`.example",
		"http://remote.example",
		"https://user@metrics.example",
		"https://metrics.example/path",
		"https://metrics.example/#bad",
	])
		expect(
			(await x.setup(undefined, { ...x.env, METRICS_URL: url })).code,
		).toBe(2);
	expect(
		(await x.setup(["--require-consent", "true", "--require-consent", "false"]))
			.code,
	).toBe(2);
	expect(x.calls).toEqual([]);
	expect(existsSync(x.state)).toBe(false);
});
it("hands both offline proposals to the owner without deciding consent or assuming a banner (#409)", async () => {
	for (const mode of ["privacy", "extended"]) {
		const x = fixture();
		const draft = await x.setup(["--yes", "--analytics-mode", mode]);
		const { human, next, notice } = JSON.parse(draft.output);
		expect(notice).toMatchObject({
			source: "proposal",
			draft: true,
			version: 1,
			cookie: null,
			settings: {
				analytics_mode: mode,
				require_consent: null,
				retention_months: 24,
				respect_gpc: true,
				identity_mode: "cookieless",
			},
			capabilities: {
				identify: mode === "extended",
				payment_links: mode === "extended",
				daily_sales: mode === "privacy",
			},
		});
		expect(notice.short).toContain("[Accept]");
		expect(notice.long).toContain("older than 24 calendar months");
		expect(notice.review.join(" ")).toContain("undecided");
		expect(notice.review.join(" ")).not.toContain("currently accepts visits");
		expect(notice.review.join(" ")).toContain("No live site checked");
		expect(next.join(" ")).toContain("existing consent");
		for (const step of ["purposes", "consent", "publication"])
			expect(human.map((row: { step: string }) => row.step)).toContain(step);
		expect(x.calls).toEqual([]);
		const plain = await x.setup(
			["--yes", "--analytics-mode", mode],
			x.env,
			x.flags,
			false,
		);
		for (const phrase of [
			"Short draft",
			"Detailed draft",
			"Review before use",
			"Undecided",
			"Global Privacy Control",
			"older than 24 calendar months",
			mode,
		])
			expect(plain.output).toContain(phrase);
	}
});
it("reads live facts for this site and rebuilds the drafts without echoing privileged response text (#409)", async () => {
	const x = fixture();
	const { notice, done, next } = JSON.parse((await x.setup()).output);
	expect(notice).toMatchObject({
		source: "live",
		settings: { require_consent: false, analytics_mode: "privacy" },
		capabilities: { identify: false },
	});
	expect(notice.short).toContain("daily sales");
	expect(notice.long).toContain("Global Privacy Control");
	expect(notice.review.join(" ")).toContain("retention");
	expect(next.join(" ")).toContain("withdrawal");
	expect(done.join(" ")).toContain("drafts");
	expect(x.calls.at(-1)).toBe(`POST /v1/sites/${x.site.id}/privacy-notice`);
	x.faults.invalidNotice = true;
	expect((await x.setup()).code).toBe(1);
	x.faults.invalidNotice = false;
	expect((await x.setup()).code).toBe(0);
	expect(x.calls.filter((c) => c === "POST /v1/keys")).toHaveLength(1);
});

it("preserves pending retention when resuming setup and rejects mismatched live facts #102", async () => {
	const x = fixture();
	expect((await x.setup()).code).toBe(0);
	x.site.settings.retention_months = null;
	x.faults.wrongRetention = true;
	expect((await x.setup()).code).toBe(1);
	x.faults.wrongRetention = false;
	const resumed = await x.setup();
	expect(resumed.code).toBe(0);
	const { notice } = JSON.parse(resumed.output);
	expect(notice.settings.retention_months).toBeNull();
	expect(notice.capabilities.purge).toBe(false);
	expect(notice.long).not.toContain("older than 24 calendar months");
	expect(
		JSON.parse(readFileSync(x.config, "utf8")).site.settings ?? {},
	).not.toHaveProperty("retention_months");
	x.faults.wrongPurge = true;
	expect((await x.setup()).code).toBe(1);
	expect(x.calls.filter((c) => c.startsWith("PATCH "))).toHaveLength(1);
});

it("refuses to describe an active window when live purge facts disagree #102", async () => {
	const x = fixture();
	x.faults.wrongPurge = true;
	expect((await x.setup()).code).toBe(1);
});

it.each(["extended", "privacy"] as const)(
	"checks live objection support before describing individual rights in %s setup (#104)",
	async (mode) => {
		const x = fixture(mode);
		const args = ["--analytics-mode", mode, "--require-consent", "false"];
		const checked = async () => {
			const result = await x.setup(args);
			expect(result.code).toBe(0);
			const { notice } = JSON.parse(result.output);
			expect(notice.capabilities.objection).toBe(mode === "extended");
			expect(
				notice.long.includes("The operator can delete linked history."),
			).toBe(mode === "extended");
		};
		await checked();
		x.faults.wrongObjection = true;
		expect((await x.setup(args)).code).toBe(1);
		x.faults.wrongObjection = false;
		x.site.settings.retention_months = null;
		x.faults.missingObjection = true;
		expect((await x.setup(args)).code).toBe(1);
		x.faults.missingObjection = false;
		await checked();
		expect(x.calls.filter((call) => call === "POST /v1/keys")).toHaveLength(1);
	},
);
