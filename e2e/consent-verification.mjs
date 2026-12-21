import { randomUUID } from "node:crypto";
import { backend } from "../examples/recipes/backend.mjs";
import config from "../examples/recipes/metrics.config.json" with {
	type: "json",
};
import { run } from "../packages/cli/dist/run.js";
import { expect } from "./fixtures.mjs";
import { publisher } from "./persistent-proxy.mjs";
import { startRecipe } from "./recipe-apps.mjs";

async function emptyStorage(page, choice = null) {
	return page.evaluate(
		async (expected) =>
			localStorage.length === 0 &&
			sessionStorage.length === Number(expected !== null) &&
			sessionStorage.getItem("example.analytics.v1") === expected &&
			document.cookie === "" &&
			(await indexedDB.databases()).length === 0 &&
			(await caches.keys()).length === 0,
		choice,
	);
}

// Reduce requests at dispatch, before any server filter or drop.
// Never carry the bodies, URLs, handoff IDs or credentials into results.
function classify(request, site) {
	try {
		const url = new URL(request.url());
		if (url.pathname !== "/api/event") return "other";
		if (request.method() === "GET") {
			return url.searchParams.get("site") === site &&
				url.searchParams.get("consent") === "1"
				? "ids"
				: "other";
		}
		const data = request.postDataJSON();
		if (data.site !== site || data.consent !== true) return "other";
		if (data.type === "event" && data.name === "ExampleAction") return "action";
		if (data.type === "pageview") {
			const path = new URL(data.url).pathname;
			if (path === "/start" || path === "/finish") return path;
		}
	} catch {}
	return "other";
}
export async function probeApp(
	page,
	collector,
	{ site },
	accepted,
	state = {},
) {
	const app = await startRecipe("spa", collector, { site });
	const sent = [];
	page.on("request", (r) => {
		if (r.method() === "OPTIONS") return;
		if (new URL(r.url()).origin === collector) sent.push(classify(r, site));
		else if (["ping", "fetch", "xhr"].includes(r.resourceType()))
			sent.push("other");
	});

	const start = `${app.origin}/start`;

	async function check(choice, ...extra) {
		// Later observations also catch delayed beacons, including pagehide.
		await page.waitForTimeout(150);
		const observed = sent.splice(0);
		// The IDs question can race the page view and retry once.
		if (
			extra.includes("ids") &&
			observed.filter((x) => x === "ids").length === 2
		)
			extra.push("ids");
		return (
			observed.sort().join(",") === extra.sort().join(",") &&
			(await page.context().cookies()).length === 0 &&
			(await emptyStorage(page, choice))
		);
	}
	const exercise = () =>
		page.evaluate(async () => {
			const sdk = await import("/browser.js");
			sdk.track("ExampleAction");
			return Boolean(await sdk.ids());
		});
	try {
		await page.goto(start);
		state.fresh = !(await exercise()) && (await check(null));
		await page.click("#deny");
		const refused = !(await exercise()) && (await check("deny"));
		await page.reload();
		state.refusal = refused && !(await exercise()) && (await check("deny"));
		await page.click("#give");
		await page.click("#give");
		const first = await check("allow", "/start");
		const handoff = await exercise();
		const action = await check("allow", "action", "ids");
		state.grant = first && handoff && action;
		const stored = await accepted?.(1, 2);
		await page.click("#private");
		const excluded = await check("allow");
		await page.click("#finish");
		const navigated = await check("allow", "/finish");
		state.navigation = excluded && navigated;
		await page.reload();
		state.reload = await check("allow", "/finish");
		await page.click("#deny");
		state.withdrawal = !(await exercise()) && (await check("deny"));
		await page.reload();
		const restored = !(await exercise()) && (await check("deny"));
		await page.goto(start);
		state.after_withdrawal =
			restored && !(await exercise()) && (await check("deny"));
		await page.addInitScript(() =>
			Object.defineProperty(navigator, "globalPrivacyControl", { value: true }),
		);
		await page.reload();
		await page.click("#give");
		await page.click("#finish");
		state.gpc = !(await exercise()) && (await check("allow"));
		await page.goto("about:blank");
		state.gpc &&= sent.length === 0;
		if (accepted) state.accepted = stored && (await accepted(3, 4));
		return state;
	} finally {
		await app.close();
	}
}

// Spy on the SDK boundary, independently of any browser observation.
export async function probeBackend(factory = backend, result = {}) {
	const all = {
		revision: 1,
		gpc: false,
		visit: true,
		payment: true,
		account: true,
	};
	const none = { ...all, visit: false, payment: false, account: false };
	const checks = {
		backend_page: true,
		backend_event: true,
		backend_identify: true,
		backend_payment: true,
	};
	for (const [before, after, want, signal] of [
		[null, null, ""],
		[none, all, ""],
		[{ ...all, gpc: true }, all, ""],
		[all, all, "", true],
		[{ ...none, visit: true }, all, "P"],
		[{ ...none, account: true }, all, "E"],
		[{ ...all, payment: false }, all, "PEI"],
		[all, none, "PEI"],
		[all, { ...all, revision: 3 }, "PEI"],
		[all, all, "PEIM"],
	]) {
		let choice = before;
		const userId = randomUUID();
		const request = new Request("https://example.test/", {
			headers: signal ? { "sec-gpc": "1" } : {},
		});
		let sent = "";
		const app = factory({
			mode: "extended",
			userId,
			current: () => choice,
			ingest: {
				pageRequest: (req, opts) => {
					sent += req === request && opts?.consent === true ? "P" : "!P";
				},
				track: (args) => {
					sent +=
						args.userId === userId && args.name === "ExampleAction"
							? "E"
							: "!E";
				},
				identify: (req, id) => {
					sent += req === request && id === userId ? "I" : "!I";
				},
			},
			revenue: {
				revenue: (args) => {
					sent +=
						args.userId === userId && args.livemode === false ? "M" : "!M";
				},
			},
		});
		await app.page(request);
		await app.event(request);
		await app.identify(request);
		const callback = app.checkout(request);
		choice = after;
		await callback(
			{ id: "synthetic", amount: 123, currency: "EUR", paidAt: new Date() },
			() => {
				sent += "S";
			},
		);
		const observed = (code) =>
			sent.split(code).length - 1 === Number(want.includes(code)) &&
			!sent.includes(`!${code}`);
		checks.backend_page &&= observed("P");
		checks.backend_event &&= observed("E");
		checks.backend_identify &&= observed("I");
		checks.backend_payment &&=
			observed("M") &&
			sent.split("S").length === 2 &&
			(!want.includes("M") || sent.endsWith("SM"));
	}
	return Object.assign(result, checks);
}

async function probeCookies(page, stack, site, state, accepted) {
	const cookie = await publisher(page, stack, site);
	const sent = [];
	page.on("request", (r) => {
		if (new URL(r.url()).pathname !== "/api/event") return;
		let kind = "other";
		try {
			if (r.method() === "POST") {
				const data = r.postDataJSON();
				if (
					data.type === "consent" &&
					data.site === site.site_key &&
					data.consent === false
				)
					kind = "clear";
				if (
					data.type === "pageview" &&
					data.site === site.site_key &&
					data.consent === true
				)
					kind = "view";
			} else kind = classify(r, site.site_key);
		} catch {}
		sent.push(kind);
	});
	const start = Date.now() / 1000;
	const empty = async (expected) => {
		const id = await page.evaluate(async () =>
			Boolean(await window.folkstats.ids()),
		);
		await page.waitForTimeout(150);
		return (
			sent.splice(0).join(",") === expected &&
			!id &&
			(await page.context().cookies()).length === 0 &&
			(await emptyStorage(page))
		);
	};
	const grant = async () => {
		await page.evaluate(() => window.folkstats.consent(true));
		const ready = await eventually(async () => !!(await cookie()));
		const handoff = await page.evaluate(async () =>
			Boolean(await window.folkstats.ids()),
		);
		return (
			/^view,ids(,ids)?$/.test(sent.splice(0).join(",")) && handoff && ready
		);
	};
	await page.goto("https://localhost/");
	state.cookie_initial = await empty("");
	const handoff = await grant();
	const first = await cookie();
	state.cookie_grant =
		handoff &&
		!!first &&
		first.httpOnly &&
		first.secure &&
		first.sameSite === "Lax" &&
		first.path === "/" &&
		first.domain === "localhost" &&
		first.expires >= start + 86395 &&
		first.expires < Date.now() / 1000 + 86405 &&
		(await page.context().cookies()).length === 1 &&
		(await emptyStorage(page));
	await page.reload();
	const next = await grant();
	state.cookie_reload =
		next &&
		!!first &&
		(await cookie())?.value === first.value &&
		(await emptyStorage(page));
	await page.evaluate(() => window.folkstats.consent(false));
	const cleared = await eventually(async () => !(await cookie()));
	state.cookie_withdrawal = cleared && (await empty("clear"));
	state.cookie_accepted = await accepted(2, 2);
}

// No observations when a required API is unavailable. A measured
// counter that stays wrong through the flush window is a failed case.
async function eventually(observe, timeout = 5000) {
	let seen;
	try {
		await expect
			.poll(
				async () => {
					seen = await observe();
					return seen;
				},
				{ timeout },
			)
			.toBe(true);
	} catch {}
	return seen;
}

async function verifyOne(browser, stack, identity) {
	const auth = await stack.headers();
	async function api(path, body, method = "POST", headers = auth) {
		const res = await fetch(stack.origin + path, {
			method,
			headers: { ...headers, "content-type": "application/json" },
			body: JSON.stringify(body),
			redirect: "error",
		});
		if (!res.ok) throw Error(`Fixture API refused (${res.status}).`);
		if (res.status !== 204) return res.json();
	}
	const slug = `probe-${randomUUID().slice(0, 8)}`;
	const persistent = identity === "persistent";
	const site = await api("/v1/sites", {
		slug,
		name: "Consent exercise",
		hostnames: ["localhost"],
		settings: {
			...config.site.settings,
			analytics_mode: "extended",
			require_consent: true,
			respect_gpc: true,
			identity_mode: identity,
			...(persistent ? { cookie_lifetime: "P1D" } : {}),
		},
	});
	const path = `/v1/sites/${site.id}`;
	let reader, page;
	try {
		await api(
			`${path}/tracking-plan`,
			{ events: config.tracking_plan.events },
			"PUT",
		);
		reader = await api("/v1/keys", {
			site_id: site.id,
			name: "Observer",
			scopes: ["read"],
		});
		const headers = { authorization: `Bearer ${reader.key}` };
		const fresh = await api(path, undefined, "GET", headers);
		const started = Date.now();
		async function accepted(views, events) {
			return eventually(async () => {
				const result = await api(
					`${path}/query/totals`,
					{
						range: { preset: "7d" },
						metrics: ["pageviews", "events"],
						filters: [
							{
								dimension: "kind",
								operator: "in",
								values: ["person", "bot", "agent", "crawler"],
							},
						],
					},
					"POST",
					headers,
				);
				return (
					result.metrics.pageviews === views && result.metrics.events === events
				);
			}, 15000);
		}
		const cases = {};
		try {
			page = await browser.newPage();
			if (persistent) {
				await probeCookies(page, stack, site, cases, accepted);
			} else {
				await page.route(`${stack.origin}/**`, (route) => route.continue());
				await probeApp(
					page,
					stack.origin,
					{ site: site.site_key },
					accepted,
					cases,
				);
			}
		} catch {
			/* An unreachable fixture leaves the observation blind. */
		}
		if (!persistent) {
			try {
				await probeBackend(backend, cases);
			} catch {
				/* Independent of the page. */
			}
		}
		let output = "";
		await run(["doctor", "--site", site.id, "--json"], {
			consentProbe: {
				site: site.id,
				updated: fresh.updated_at,
				mode: "extended",
				identity,
				started,
				cases,
			},
			env: { METRICS_URL: stack.origin, METRICS_API_KEY: reader.key },
			input: async () => "",
			out: (text) => {
				output += text;
			},
			err: () => {},
		});
		const row = JSON.parse(output).find((r) => r.id === "consent");
		const result = row?.data?.verification;
		console.log(
			JSON.stringify({
				profile: identity,
				status: row?.status,
				verification: result,
			}),
		);
		console.log(row?.message, row?.fix ?? "");
		expect.soft(row?.status).toBe("pass");
		return result;
	} finally {
		await page?.close();
		if (reader) await api(`/v1/keys/${reader.id}`, undefined, "DELETE");
		await api(path, { hostnames: [`${slug}.test`] }, "PATCH");
		await api(path, { archived: true }, "PATCH");
	}
}

export async function verifySample(browser, stack) {
	return [
		await verifyOne(browser, stack, "cookieless"),
		await verifyOne(browser, stack, "persistent"),
	];
}
