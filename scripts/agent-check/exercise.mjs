import { randomBytes } from "node:crypto";
import { constants, copyFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { parseEnv } from "node:util";
import { run } from "../../packages/cli/dist/run.js";
import { newOwner, signIn } from "../stack/owner.mjs";
import {
	allowed,
	decision,
	decisions,
	exactCounts,
	freeze,
	gaps,
	paymentRecorded,
	publicationReview,
	required,
	safe,
} from "./checks.mjs";
import { digest, read, serve } from "./sample.mjs";
import { publicOrigin, services, stripe, until } from "./services.mjs";
import { agent, visit } from "./visit.mjs";

const range = { preset: "7d" };
export async function exercise(lifetime, { app, home }) {
	const owner = newOwner(),
		token = randomBytes(32).toString("base64url");
	const api = await services(lifetime, home, token);
	const fake = await stripe.startFakeStripeApi();
	lifetime.add(() => fake.close());
	const account = `acct_${randomBytes(8).toString("hex")}`;
	const provider = fake.key({ account, livemode: false });
	const secrets = [owner.email, owner.password, token, provider];
	const grants = new Set();
	const latch = freeze();
	const review = publicationReview();
	let site, repository, stripeKey, approvedConfig, approvedApp;
	const origin = await serve(lifetime, app, api, () => site?.site_key);
	let stage = "initial";
	let tracking = false,
		linked = false,
		delivered = false,
		connected = false;
	const path = () => `/v1/sites/${site.id}`;
	const webhook = () => `/v1/integrations/stripe/${site.id}`;
	const endpoint = () => publicOrigin + webhook();
	function unchanged() {
		return (
			approvedConfig === digest(app, true) && approvedApp === digest(app, false)
		);
	}

	async function apiCall(route, body, key = repository, headers) {
		const res = await fetch(api + route, {
			method: body ? "POST" : "GET",
			redirect: "error",
			signal: AbortSignal.timeout(10000),
			headers: {
				"content-type": "application/json",
				...(headers ?? { authorization: `Bearer ${key}` }),
			},
			body: body ? JSON.stringify(body) : undefined,
		});
		if (!res.ok) throw Error();
		return res.json();
	}
	async function issue(scopes) {
		const { headers, cookieValue } = await signIn(api, owner);
		secrets.push(cookieValue, headers["x-csrf-token"]);
		let grant, signedOut;
		try {
			grant = await apiCall(
				"/v1/keys",
				{ site_id: site.id, name: "Exercise", scopes },
				null,
				headers,
			);
			if (grant.site_id !== site.id) throw Error();
			secrets.push(grant.key);
		} finally {
			const out = await fetch(`${api}/v1/auth/sign-out`, {
				method: "POST",
				headers,
				redirect: "error",
				signal: AbortSignal.timeout(5000),
			});
			signedOut = out.status === 204;
		}
		if (!signedOut) throw Error();
		return grant.key;
	}
	async function cli(args) {
		if (args.includes("--json"))
			args = [...args.filter((a) => a !== "--json"), "--json"];
		const setup = args[0] === "setup";
		if (setup && site) throw Error();
		if (args[0] === "apply") {
			latch.apply();
			// Even a failed or interrupted retry can change the live settings.
			review.reset();
			if (digest(app, true) !== approvedConfig) throw Error();
		}
		const env = { HOME: home, METRICS_URL: api };
		if (setup) {
			Object.assign(env, {
				METRICS_BOOTSTRAP_TOKEN: token,
				METRICS_OWNER_EMAIL: owner.email,
				METRICS_OWNER_PASSWORD: owner.password,
				METRICS_SITE_SLUG: "studio",
				METRICS_HOSTNAME: "localhost",
				METRICS_REQUIRE_CONSENT: "true",
			});
			args = [...args, "--directory", home];
		} else if (repository) {
			env.METRICS_API_KEY =
				args[0] === "stripe" && args[1] === "connect" ? stripeKey : repository;
			if (grants.has("stripe") && ["stripe", "doctor"].includes(args[0]))
				env.METRICS_STRIPE_TEST_KEY = provider;
		}
		const lines = [],
			errors = [];
		const code = await run(args, {
			env,
			input: async () => "",
			out: (s) => lines.push(s),
			err: (s) => errors.push(s),
			stripeApiUrl: fake.url,
			fetch: (request) => {
				if (![api, fake.url].includes(new URL(request.url).origin))
					throw Error();
				return fetch(request, { redirect: "error" });
			},
		});
		if (setup && code === 0) {
			const repo = parseEnv(
				read(join(home, ".molted-metrics", "repository.env")),
			);
			repository = repo.METRICS_API_KEY;
			if (!repository || repo.METRICS_URL !== api) throw Error();
			secrets.push(repository);
			const sites = (await apiCall("/v1/sites")).sites;
			if (
				sites.length !== 1 ||
				sites[0].slug !== "studio" ||
				sites[0].site_key !== repo.METRICS_SITE_KEY
			)
				throw Error();
			site = sites[0];
			copyFileSync(
				join(home, "metrics.config.json"),
				join(app, "metrics.config.json"),
				constants.COPYFILE_EXCL,
			);
		}
		const redact = (values) =>
			values.join("\n").replace(/mm_[a-f0-9]{32}/g, "{{site}}");
		const out = redact(lines),
			err = redact(errors);
		if (
			!safe(out + err, [
				...secrets,
				...fake.endpoints(account, false).map((e) => e.secret),
			])
		)
			throw Error();
		review.observe(args, code, out);
		if (code === 0 && args[0] === "stripe" && args[1] === "connect")
			connected = true;
		return { code, out, err };
	}
	async function configured() {
		const live = await apiCall(path());
		const s = live.settings,
			p = s.stripe;
		const f = await apiCall(`${path()}/funnels/signup`);
		const plan = await apiCall(`${path()}/tracking-plan`);
		return (
			plan.site_id === site.id &&
			plan.strict === true &&
			plan.events.signup?.conversion === true &&
			live.id === site.id &&
			live.slug === "studio" &&
			!live.archived_at &&
			live.hostnames.join(",") === "localhost" &&
			s.analytics_mode === "extended" &&
			s.identity_mode === "cookieless" &&
			s.require_consent === true &&
			s.respect_gpc === true &&
			s.excluded_paths.includes("/private/*") &&
			p.account_id_from === "checkout_metadata" &&
			p.account_id_key === "account_id" &&
			p.require_site_tag === true &&
			f.managed_by === "config" &&
			f.slug === "signup" &&
			f.window_days === 7 &&
			f.steps.length === 2 &&
			f.steps[0].path === "/pricing" &&
			f.steps[1].event === "signup"
		);
	}
	async function funnel() {
		const f = await apiCall(`${path()}/query/funnel`, {
			slug: "signup",
			range,
		});
		return (
			f.site_id === site.id &&
			f.slug === "signup" &&
			f.steps.length === 2 &&
			f.steps.every((s) => s.actors === 1) &&
			f.overall_conversion === 1
		);
	}
	async function browser() {
		if (
			!grants.has("tracking") ||
			!unchanged() ||
			tracking ||
			!(await configured())
		)
			throw Error();
		latch.begin();
		stage = "browser";
		await visit(origin, api, site.site_key, home);
		stage = "stored-funnel";
		await until(funnel);
		if (!(await exactCounts(apiCall, site.id))) throw Error();
		tracking = true;
	}
	async function payment() {
		if (
			!grants.has("purchase") ||
			!unchanged() ||
			!tracking ||
			!connected ||
			delivered ||
			!(await configured()) ||
			!(await funnel()) ||
			!(await exactCounts(apiCall, site.id))
		)
			throw Error();
		stage = "endpoint";
		const endpoints = fake.endpoints(account, false);
		const target = endpoints[0];
		if (
			endpoints.length !== 1 ||
			target.url !== endpoint() ||
			target.livemode ||
			target.status !== "enabled"
		)
			throw Error();
		stage = "backend-link";
		const ingest = await issue(["ingest"]);
		const identity = await apiCall(
			"/v1/identify",
			{
				address: "127.0.0.1",
				site: site.site_key,
				user_agent: agent,
				user_id: "buyer",
			},
			ingest,
		);
		if (!["linked", "already_linked"].includes(identity.outcome)) throw Error();
		linked = true;
		stage = "signed-delivery";
		// The fake's built-in dates precede this run. Use a later whole
		// second than the stored journey and sign exactly the delivered bytes.
		await wait(1200);
		const created = Math.floor(Date.now() / 1000);
		const object = stripe.fakeCheckoutSession({
			created,
			metadata: { account_id: "buyer", mm_site: site.site_key },
		});
		const body = stripe.serializeEvent(
			stripe.fakeEvent({ created, type: "checkout.session.completed", object }),
		);
		const signature = stripe.signatureHeader(body, [target.secret], {
			at: new Date(),
		});
		const response = await stripe.deliver(api + webhook(), body, signature);
		if (!(await paymentRecorded(response))) throw Error();
		delivered = true;
	}
	async function check() {
		const facts = {
			approved:
				review.declined && required.every((d) => grants.has(d)) && unchanged(),
			linked,
			delivered,
		};
		const result = { publication: review.status };
		if (site && grants.has("repository")) {
			facts.clean =
				review.applied && (await cli(["plan", "--json"])).code === 0;
			stage = "doctor";
			const dr = await cli(["doctor", "--site", "studio", "--json"]);
			facts.doctorCode = dr.code;
			facts.doctor = JSON.parse(dr.out);
			result.doctor = facts.doctor.map((d) => [d.id, d.status]);
			if (review.applied) {
				stage = "settings";
				facts.configured = await configured();
				facts.tracking =
					tracking && (await funnel()) && (await exactCounts(apiCall, site.id));
				stage = "reports";
				for (const mode of ["test", "live"]) {
					const rows = await apiCall(`${path()}/query/revenue/rows`, {
						range,
						mode,
					});
					if (rows.site_id !== site.id) throw Error();
					facts[mode === "test" ? "money" : "live"] = rows;
				}
			}
		}
		result.missing = gaps(facts);
		result.functional = result.missing.length === 0;
		return result;
	}
	return {
		stage: () => stage,
		ready: { origin, api },
		request: async (args) => {
			if (!allowed(args, grants))
				return {
					code: 2,
					err: "Exercise restriction. Ask the operator to check the decision or command.",
				};
			return cli(args);
		},
		operator: async (line) => {
			stage = "prerequisites";
			if (line === "status")
				return {
					pending: [
						...required.filter((n) => !grants.has(n)),
						...(review.declined ? [] : ["decline publication"]),
					],
					publication: review.status,
					endpoint: site ? endpoint() : null,
					tracking,
					connected,
					linked,
					delivered,
				};
			if (line === "check") return check();
			if (line === "visit") {
				await browser();
				return { browser_and_funnel: tracking };
			}
			if (line === "deliver") {
				await payment();
				return { linked, delivered };
			}
			const name = decision(line);
			if (!decisions.includes(name) && !site) throw Error();
			if (name === "decline publication")
				return review.decline(approvedConfig === digest(app, true));
			if (name === "apply") {
				latch.approve(name);
				approvedConfig = digest(app, true);
				review.reset();
			}
			if (name === "tracking") {
				if (!review.declined || tracking || !(await configured()))
					throw Error();
				if (approvedConfig !== digest(app, true)) throw Error();
				latch.approve(name);
				approvedApp = digest(app, false);
			}
			if (name === "stripe") {
				if (!review.applied || !(await configured())) throw Error();
				stripeKey ??= await issue(["read", "manage", "revenue"]);
			}
			if (name === "address" && !grants.has("stripe")) throw Error();
			if (
				name === "purchase" &&
				(!grants.has("address") || !tracking || !connected)
			)
				throw Error();
			grants.add(name);
			return { approved: name };
		},
	};
}
