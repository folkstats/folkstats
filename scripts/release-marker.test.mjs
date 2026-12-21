import { spawnSync } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { publish } from "../examples/release-marker.mjs";

const key = [
	"mmk",
	randomBytes(6).toString("hex"),
	randomBytes(32).toString("base64url"),
].join("_");
const site = randomUUID(),
	other = randomUUID();
const privateText = `PRIVATE_${randomBytes(12).toString("hex")}`;
const time = "2026-03-08T03:01:02.321-07:00";
const utc = "2026-03-08T10:01:02.321Z";
const ci = {
	METRICS_SITE_ID: site,
	METRICS_URL: "https://metrics.test",
	METRICS_MARKERS_KEY: key,
	RELEASE_SOURCE: "ci",
	RELEASE_ENVIRONMENT: "production",
	RELEASE_STATUS: "success",
	RELEASE_OPERATION: "deploy",
	RELEASE_LIVE: "true",
	RELEASE_ID: "release-42",
	RELEASE_TIME: time,
	COMMIT_MESSAGE: privateText,
};
const github = {
	...ci,
	RELEASE_SOURCE: "github",
	GITHUB_ACTIONS: "true",
	GITHUB_REPOSITORY_ID: "123",
	EXPECTED_REPOSITORY_ID: "123",
	GITHUB_REF: "refs/heads/main",
	GITHUB_REF_PROTECTED: "true",
	GITHUB_EVENT_NAME: "push",
	DEPLOY_JOB_RESULT: "success",
	GITHUB_SHA: "one-build",
	GITHUB_RUN_ATTEMPT: "1",
};
const secret = randomBytes(32).toString("hex");
const promotion = {
	id: "delivery-one",
	type: "deployment.promoted",
	createdAt: Date.parse(utc),
	payload: {
		team: { id: "team_1" },
		project: { id: "prj_2" },
		deployment: { id: "dpl_3", meta: { message: privateText } },
	},
};
function webhook(event = promotion) {
	const input = Buffer.from(JSON.stringify(event, null, 2));
	return {
		input,
		env: {
			...ci,
			RELEASE_SOURCE: "vercel",
			VERCEL_TEAM_ID: "team_1",
			VERCEL_PROJECT_ID: "prj_2",
			VERCEL_WEBHOOK_SECRET: secret,
			VERCEL_SIGNATURE: createHmac("sha1", secret).update(input).digest("hex"),
		},
	};
}
const pages = {
	...ci,
	RELEASE_SOURCE: "cloudflare",
	CF_ACCOUNT_ID: randomBytes(16).toString("hex"),
	CF_PROJECT: "studio",
	CF_PROJECT_ID: randomUUID(),
	CF_PAGES_READ_TOKEN: secret,
};
const stage = {
	name: "deploy",
	status: "success",
	ended_on: "2026-03-08T10:01:02.321456Z",
};
const canonical = {
	id: pages.RELEASE_ID,
	environment: "production",
	latest_stage: stage,
};
const project = {
	success: true,
	result: {
		name: "studio",
		id: pages.CF_PROJECT_ID,
		canonical_deployment: canonical,
		privateText,
	},
};

// No network. Enforce the marker contract at the other end of the request,
// including scoped auth, a stable receipt and no extra publisher metadata.
function local({ cloud = project, fault } = {}) {
	const records = new Map(),
		posts = [],
		gets = [];
	async function request(url, options) {
		const path = new URL(url);
		const auth = new Headers(options.headers).get("authorization");
		if (options.method === "GET") {
			gets.push({
				url: String(url),
				redirect: options.redirect,
				authOK: auth === `Bearer ${secret}`,
			});
			return Response.json(cloud);
		}
		const data = JSON.parse(options.body);
		posts.push({
			method: options.method,
			format: new Headers(options.headers).get("content-type"),
			path: path.pathname,
			origin: path.origin,
			redirect: options.redirect,
			bounded: !!options.signal,
			authOK: auth === `Bearer ${key}`,
			data,
		});
		if (fault) return fault();
		const id = path.pathname + data.reference,
			old = records.get(id);
		if (old && old !== options.body)
			return Response.json({ message: privateText }, { status: 409 });
		records.set(id, options.body);
		return Response.json({ result: old ? "replayed" : "created" });
	}
	return {
		records,
		posts,
		gets,
		run: (env, input, send = true) => publish(env, { send, request, input }),
	};
}
it("runs the standalone vendor-free preview without a key or a request (#451)", async () => {
	// Parse only the documented static assignments. Never evaluate shell text.
	const guide = readFileSync(
		new URL("../docs/recipes/deployments.md", import.meta.url),
		"utf8",
	);
	const command = guide.split("```sh\n")[1].split("\n```")[0].split("\n");
	expect(command.pop()).toBe("node examples/release-marker.mjs");
	const demo = {};
	for (const line of command) {
		expect(line).toMatch(
			/^export (?:RELEASE_[A-Z_]+|METRICS_(?:SITE_ID|URL))=/,
		);
		for (const pair of line.slice(7).split(" ")) {
			const [name, value] = pair.split("=");
			expect(name).toMatch(/^(?:RELEASE_[A-Z_]+|METRICS_(?:SITE_ID|URL))$/);
			demo[name] = value;
		}
	}
	const src = fileURLToPath(
		new URL("../examples/release-marker.mjs", import.meta.url),
	);
	const p = spawnSync(process.execPath, [src], { encoding: "utf8", env: demo });
	expect(p.stdout).toContain('"result":"preview"');
	expect(JSON.parse(p.stdout)).toEqual({
		result: "preview",
		source: "ci",
		occurred_at: utc,
		label: "Production release",
	});
	expect(p.stderr).toBe("");
	expect(p.status).toBe(0);
	const fake = local();
	expect((await fake.run(demo, undefined, false)).result).toBe("preview");
	expect(fake.posts).toHaveLength(0);
});
it("sends a single safe instant per deployment on its exact site, including retries, redeploys and conflicts (#451)", async () => {
	const fake = local();
	expect(await fake.run(ci)).toEqual({ result: "created" });
	expect(await fake.run({ ...ci, RELEASE_TIME: utc })).toEqual({
		result: "replayed",
	});
	expect(
		await fake.run({ ...ci, RELEASE_TIME: "2026-04-03T08:13:59Z" }),
	).toEqual({ result: "conflict" });
	expect(
		await fake.run({
			...ci,
			RELEASE_ID: "release-43",
			RELEASE_OPERATION: "redeploy",
		}),
	).toEqual({ result: "created" });
	expect(await fake.run({ ...ci, METRICS_SITE_ID: other })).toEqual({
		result: "created",
	});
	expect(fake.records.size).toBe(3);
	expect(fake.posts[0]).toEqual({
		method: "POST",
		format: "application/json",
		origin: ci.METRICS_URL,
		path: `/v1/sites/${site}/markers/deliver`,
		authOK: true,
		bounded: true,
		redirect: "error",
		data: {
			environment: "production",
			status: "success",
			category: "deployment",
			source: "ci",
			label: "Production release",
			reference: expect.stringMatching(/^[0-9a-f]{64}$/),
			occurred_at: utc,
		},
	});
	expect(JSON.stringify(fake.posts)).not.toContain(privateText);
	expect(fake.posts.at(-1).path).toBe(`/v1/sites/${other}/markers/deliver`);
});
it("skips nonproduction, failed, unconfirmed, rollback and build-only evidence (#451)", async () => {
	const fake = local();
	for (const change of [
		{ RELEASE_ENVIRONMENT: "preview" },
		{ RELEASE_STATUS: "failure" },
		{ RELEASE_OPERATION: "rollback" },
		{ RELEASE_OPERATION: "build" },
		{ RELEASE_LIVE: "false" },
		{ RELEASE_LIVE: undefined },
	])
		expect(await fake.run({ ...ci, ...change })).toEqual({ result: "skipped" });
	expect(fake.posts).toHaveLength(0);
});
it("limits Actions to a successful protected push in the expected repository and deduplicates job retries (#451)", async () => {
	const fake = local();
	for (const change of [
		{ GITHUB_ACTIONS: undefined },
		{ GITHUB_EVENT_NAME: "pull_request_target" },
		{ GITHUB_EVENT_NAME: "pull_request" },
		{ GITHUB_REF: "refs/heads/preview" },
		{ GITHUB_REPOSITORY_ID: "999" },
		{ EXPECTED_REPOSITORY_ID: undefined },
		{ GITHUB_REF_PROTECTED: "false" },
		{ DEPLOY_JOB_RESULT: "skipped" },
		{ DEPLOY_JOB_RESULT: "failure" },
		{ RELEASE_LIVE: "false" },
	])
		expect((await fake.run({ ...github, ...change })).result).toBe("skipped");
	expect(fake.posts).toHaveLength(0);
	expect((await fake.run(github)).result).toBe("created");
	expect((await fake.run({ ...github, GITHUB_RUN_ATTEMPT: "2" })).result).toBe(
		"replayed",
	);
	expect((await fake.run({ ...github, RELEASE_ID: "release-45" })).result).toBe(
		"created",
	);
	expect(fake.records.size).toBe(2);
	expect(fake.posts[0].data.source).toBe("github");
});
it("verifies the raw Vercel promotion and bound account and project before accepting it (#451)", async () => {
	const fake = local();
	const { env, input } = webhook();
	for (const change of [
		{ VERCEL_SIGNATURE: "0".repeat(40) },
		{ VERCEL_SIGNATURE: "" },
		{ VERCEL_WEBHOOK_SECRET: "" },
		{ VERCEL_TEAM_ID: "other" },
		{ VERCEL_PROJECT_ID: "other" },
	])
		expect((await fake.run({ ...env, ...change }, input)).result).not.toBe(
			"created",
		);
	await fake.run(env, Buffer.concat([input, Buffer.from(" ")]));
	for (const type of [
		"deployment.ready",
		"deployment.succeeded",
		"deployment.rollback",
		"deployment.error",
		"deployment.canceled",
	]) {
		const other = webhook({ ...promotion, type });
		expect((await fake.run(other.env, other.input)).result).toBe("skipped");
	}
	expect(fake.posts).toHaveLength(0);
	expect(await fake.run(env, input)).toEqual({ result: "created" });
	const again = webhook({ ...promotion, id: "another-delivery" });
	expect(await fake.run(again.env, again.input)).toEqual({
		result: "replayed",
	});
	expect(fake.posts[0].data).toMatchObject({
		source: "vercel",
		occurred_at: utc,
	});
	expect(JSON.stringify(fake.posts)).not.toContain(privateText);
	expect(fake.records.size).toBe(1);
});
it("checks the canonical Cloudflare Pages deployment using separate read access, never latest build alone (#451)", async () => {
	for (const change of [
		{ environment: "preview" },
		{ id: "previous" },
		{ latest_stage: { ...stage, name: "build" } },
		{ latest_stage: { ...stage, status: "failure" } },
		{ latest_stage: { ...stage, status: "active" } },
		{ latest_stage: { ...stage, ended_on: null } },
		{ latest_stage: { ...stage, ended_on: "2026-03-01T10:00:00" } },
	]) {
		const fake = local({
			cloud: {
				...project,
				result: {
					...project.result,
					canonical_deployment: { ...canonical, ...change },
					latest_deployment: canonical,
				},
			},
		});
		await fake.run(pages);
		expect(fake.posts).toHaveLength(0);
	}
	for (const cloud of [
		{ ...project, success: false },
		{ ...project, result: { ...project.result, id: "other" } },
	]) {
		const fake = local({ cloud });
		await fake.run(pages);
		expect(fake.posts).toHaveLength(0);
	}
	const fake = local();
	await fake.run({ ...pages, RELEASE_OPERATION: "rollback" });
	expect(fake.posts).toHaveLength(0);
	expect(await fake.run(pages)).toEqual({ result: "created" });
	expect(fake.gets).toEqual([
		{
			url:
				"https://api.cloudflare.com/client/v4/accounts/" +
				pages.CF_ACCOUNT_ID +
				"/pages/projects/studio",
			redirect: "error",
			authOK: true,
		},
	]);
	expect(fake.posts[0].authOK).toBe(true);
	expect(fake.posts[0].data).toMatchObject({
		source: "cloudflare",
		occurred_at: utc,
	});
	expect(JSON.stringify(fake.posts)).not.toContain(privateText);
});
it("refuses bad destinations, credentials and instants without sending (#451)", async () => {
	const fake = local();
	for (const change of [
		{ METRICS_URL: "http://metrics.test" },
		{ METRICS_URL: "https://user@metrics.test" },
		{ METRICS_URL: "https://metrics.test/other" },
		{ METRICS_SITE_ID: "../other" },
		{ METRICS_MARKERS_KEY: "" },
		{ RELEASE_ID: "" },
		{ RELEASE_TIME: "2026-02-29T10:15:00Z" },
		{ RELEASE_TIME: "2026-01-01T10:00:00" },
		{ RELEASE_TIME: "2060-02-01T01:00:00Z" },
	])
		expect(await fake.run({ ...ci, ...change })).toEqual({ result: "invalid" });
	expect(fake.posts).toHaveLength(0);
});
it("bounds failures and never reflects the credential or a provider body (#451)", async () => {
	for (const [fault, result] of [
		[
			() => {
				throw Error(key + privateText);
			},
			"unconfirmed",
		],
		[
			() => Response.json({ error: privateText }, { status: 503 }),
			"unconfirmed",
		],
		[() => Response.json({ error: privateText }, { status: 403 }), "refused"],
		[() => Response.json({ result: privateText }), "unconfirmed"],
		[() => new Response(privateText.repeat(5000)), "unconfirmed"],
	]) {
		const fake = local({ fault });
		expect(await fake.run(ci)).toEqual({ result });
		expect(fake.posts).toHaveLength(1);
	}
});

it("never sends a marker credential to a provider, even on a mistaken assignment (#451)", async () => {
	const fake = local();
	await fake.run({ ...pages, CF_PAGES_READ_TOKEN: key });
	expect(fake.gets).toHaveLength(0);
	expect(fake.posts).toHaveLength(0);
});
it("keeps one marker when a second publisher accidentally reports the same deployment (#451)", async () => {
	const fake = local();
	expect(await fake.run(ci)).toEqual({ result: "created" });
	expect(await fake.run(github)).toEqual({ result: "conflict" });
	expect(fake.records.size).toBe(1);
});
it("rejects a conflicting preview target and never accepts oversized signed Vercel data (#451)", async () => {
	const fake = local();
	for (const payload of [
		{ ...promotion.payload, target: "preview" },
		{ ...promotion.payload, ignored: "x".repeat(262145) },
	]) {
		const { env, input } = webhook({ ...promotion, payload });
		await fake.run(env, input);
	}
	expect(fake.posts).toHaveLength(0);
});
it("requires a protected source for every Actions run, even if a generic release is selected (#451)", async () => {
	const fake = local();
	for (const GITHUB_EVENT_NAME of [
		"pull_request",
		"pull_request_target",
		"workflow_run",
		"push",
	]) {
		await fake.run({ ...ci, GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME });
	}
	expect(fake.posts).toHaveLength(0);
});
