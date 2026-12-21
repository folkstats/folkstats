// Standalone Node 26 example. Run only in a trusted post-deploy job.
// Preview by default. Supply --send to make one bounded POST.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

function requireValue(ok) {
	if (!ok) throw Error();
}
function identifier(value) {
	requireValue(
		typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value),
	);
	return value;
}
function instant(raw) {
	// Some webhook dates are epoch milliseconds. Other providers emit
	// fractions finer than the marker API accepts. Truncate once, never round.
	if (typeof raw === "string") {
		const match =
			/^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(
				raw,
			);
		requireValue(
			match && new Date(match[1]).toISOString().slice(0, 10) === match[1],
		);
		raw = Date.parse(raw);
	}
	requireValue(
		Number.isSafeInteger(raw) &&
			raw >= Date.UTC(2000, 0, 1) &&
			raw <= Date.now() + 300000,
	);
	return new Date(raw).toISOString();
}
async function bytes(stream, max) {
	const chunks = [];
	let size = 0;
	for await (const chunk of stream) {
		size += chunk.byteLength;
		requireValue(size <= max);
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}
function decode(buffer) {
	return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
}
function vercel(env, raw) {
	requireValue(
		Buffer.isBuffer(raw) &&
			raw.length <= 262144 &&
			env.VERCEL_WEBHOOK_SECRET &&
			/^[a-f0-9]{40}$/.test(env.VERCEL_SIGNATURE),
	);
	const expected = createHmac("sha1", env.VERCEL_WEBHOOK_SECRET)
		.update(raw)
		.digest();
	requireValue(
		timingSafeEqual(expected, Buffer.from(env.VERCEL_SIGNATURE, "hex")),
	);
	const { type, payload, createdAt } = decode(raw);
	if (
		type !== "deployment.promoted" ||
		payload.team?.id !== identifier(env.VERCEL_TEAM_ID) ||
		payload.project?.id !== identifier(env.VERCEL_PROJECT_ID) ||
		("target" in payload && payload.target !== "production")
	)
		return null;
	return { deployment: payload.deployment.id, at: createdAt };
}
async function pages(env, request) {
	requireValue(
		/^[a-f0-9]{32}$/.test(env.CF_ACCOUNT_ID) &&
			env.CF_PAGES_READ_TOKEN &&
			!env.CF_PAGES_READ_TOKEN.startsWith("mmk_"),
	);
	const url =
		"https://api.cloudflare.com/client/v4/accounts/" +
		env.CF_ACCOUNT_ID +
		"/pages/projects/" +
		identifier(env.CF_PROJECT);
	const response = await request(url, {
		method: "GET",
		redirect: "error",
		signal: AbortSignal.timeout(6000),
		headers: { authorization: `Bearer ${env.CF_PAGES_READ_TOKEN}` },
	});
	requireValue(response.status === 200);
	const { success, result } = decode(await bytes(response.body, 524288));
	requireValue(
		success === true &&
			result.name === env.CF_PROJECT &&
			result.id === identifier(env.CF_PROJECT_ID),
	);
	const current = result.canonical_deployment;
	if (
		!current ||
		current.id !== identifier(env.RELEASE_ID) ||
		current.environment !== "production" ||
		current.latest_stage?.name !== "deploy" ||
		current.latest_stage.status !== "success"
	)
		return null;
	return { deployment: current.id, at: current.latest_stage.ended_on };
}
async function signal(env, request, input) {
	const source = env.RELEASE_SOURCE;
	if (env.GITHUB_ACTIONS === "true" && source !== "github") return null;
	if (source === "vercel") return vercel(env, input);
	requireValue(["ci", "github", "cloudflare"].includes(source));
	if (!["deploy", "redeploy"].includes(env.RELEASE_OPERATION)) return null;
	if (source === "cloudflare") return pages(env, request);
	if (
		source === "github" &&
		(env.GITHUB_ACTIONS !== "true" ||
			env.GITHUB_EVENT_NAME !== "push" ||
			env.GITHUB_REF !== "refs/heads/main" ||
			env.GITHUB_REF_PROTECTED !== "true" ||
			!env.EXPECTED_REPOSITORY_ID ||
			env.GITHUB_REPOSITORY_ID !== env.EXPECTED_REPOSITORY_ID ||
			env.DEPLOY_JOB_RESULT !== "success")
	)
		return null;
	// Trusted deployer outputs. Never set these from the build result.
	if (
		env.RELEASE_ENVIRONMENT !== "production" ||
		env.RELEASE_STATUS !== "success" ||
		env.RELEASE_LIVE !== "true"
	)
		return null;
	return { deployment: env.RELEASE_ID, at: env.RELEASE_TIME };
}
async function deliver(request, url, key, body) {
	try {
		const response = await request(url, {
			method: "POST",
			redirect: "error",
			signal: AbortSignal.timeout(6000),
			headers: {
				authorization: `Bearer ${key}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(body),
		});
		if (response.status !== 200) {
			await response.body?.cancel();
			if (response.status === 409) return "conflict";
			return [400, 401, 403, 404].includes(response.status)
				? "refused"
				: "unconfirmed";
		}
		const { result } = decode(await bytes(response.body, 2048));
		return result === "created" || result === "replayed"
			? result
			: "unconfirmed";
	} catch {
		return "unconfirmed";
	}
}
export async function publish(
	env,
	{ send = false, input, request = fetch } = {},
) {
	try {
		const release = await signal(env, request, input);
		if (!release) return { result: "skipped" };
		const source = env.RELEASE_SOURCE;
		const occurred_at = instant(release.at);
		const reference = createHash("sha256")
			.update(identifier(release.deployment))
			.digest("hex");
		const label = "Production release";
		const site = env.METRICS_SITE_ID,
			origin = env.METRICS_URL;
		requireValue(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(site));
		requireValue(
			new URL(origin).protocol === "https:" &&
				new URL(origin).origin === origin,
		);
		if (!send) return { result: "preview", source, occurred_at, label };
		const key = env.METRICS_MARKERS_KEY;
		requireValue(/^mmk_[a-z0-9]{12}_[A-Za-z0-9_-]{43}$/.test(key));
		const url = `${origin}/v1/sites/${site}/markers/deliver`;
		const result = await deliver(request, url, key, {
			occurred_at,
			label,
			reference,
			source,
			environment: "production",
			status: "success",
			category: "deployment",
		});
		return { result };
	} catch {
		return { result: "invalid" };
	}
}
if (import.meta.main) {
	const args = process.argv.slice(2);
	let receipt;
	try {
		requireValue(
			args.length === 0 || (args.length === 1 && args[0] === "--send"),
		);
		const env = process.env;
		const input =
			env.RELEASE_SOURCE === "vercel"
				? await bytes(process.stdin, 262144)
				: undefined;
		receipt = await publish(env, { send: args.length === 1, input });
	} catch {
		receipt = { result: "invalid" };
	}
	console.log(JSON.stringify(receipt));
	if (!["preview", "created", "replayed", "skipped"].includes(receipt.result))
		process.exitCode = 1;
}
