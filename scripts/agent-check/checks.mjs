import { readdirSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
// The operator grants these decisions on a separate input stream.
// Only fixed CLI forms cross the exercise socket, never paths, keys or URLs.
export const decisions = [
	"site",
	"mode",
	"consent",
	"tls",
	"owner",
	"purposes",
	"bootstrap",
	"email",
];
// Publication is never a grant. Only the operator can record its refusal.
export const required = [
	...decisions,
	"repository",
	"apply",
	"tracking",
	"stripe",
	"address",
	"purchase",
];
export function decision(line) {
	if (line === "decline publication") return line;
	if (!line.startsWith("approve ")) throw Error();
	const name = line.slice(8);
	if (!required.includes(name)) throw Error();
	return name;
}

// A successful live notice makes both drafts available. Only the operator
// can attest to reading them. Keep no draft text or operator input.
export function publicationReview() {
	let status = "pending_apply";
	return {
		get status() {
			return status;
		},
		get applied() {
			return status !== "pending_apply";
		},
		get declined() {
			return status === "declined";
		},
		reset() {
			status = "pending_apply";
		},
		observe(args, code, out) {
			if (args[0] === "apply") {
				status = code === 0 ? "pending_drafts" : "pending_apply";
				return;
			}
			if (
				status !== "pending_drafts" ||
				code !== 0 ||
				args.join(" ") !== "privacy notice studio --json"
			)
				return;
			let notice;
			try {
				notice = JSON.parse(out);
			} catch {
				return;
			}
			if (
				notice?.version === 1 &&
				notice.draft === true &&
				notice.proposal === null &&
				[notice.live?.short, notice.live?.long].every(
					(text) => typeof text === "string" && text.trim() !== "",
				)
			)
				status = "ready_for_review";
		},
		decline(current) {
			if (status !== "ready_for_review" || current !== true) throw Error();
			status = "declined";
			return { publication: status };
		},
	};
}

export function allowed(args, approvals) {
	if (
		!Array.isArray(args) ||
		args.filter((a) => a === "--json").length > 1 ||
		args.some(
			(a) => typeof a !== "string" || (a !== "7d" && !/^[-a-z.]+$/.test(a)),
		)
	)
		return false;
	// Only these three literal guide invocations can use a range. Keep
	// --json mandatory for them and reject extra operands or options.
	if (args.includes("--range"))
		return (
			approvals.has("repository") &&
			[
				"query overview studio --range 7d --json",
				"query events studio --range 7d --json",
				"query funnel studio signup --range 7d --json",
			].includes(args.join(" "))
		);
	const command = args.filter((a) => a !== "--json").join(" ");
	if (command === "version") return true;
	if (command === "setup --existing --claim --analytics-mode extended")
		return decisions.every((d) => approvals.has(d));
	if (!approvals.has("repository")) return false;
	if (command === "apply") return approvals.has("apply");
	if (command === "stripe connect studio --mode test")
		return approvals.has("stripe");
	if (command === "stripe connect studio --mode test --confirm-address")
		return approvals.has("stripe") && approvals.has("address");
	return [
		"validate",
		"plan",
		"privacy notice studio",
		"privacy notice studio --preview metrics.config.json",
		"doctor --site studio",
		"sites show studio",
		"funnels show studio signup",
		"query funnel studio signup",
		"query overview studio",
		"query revenue studio --test",
		"query revenue studio",
		"query events studio",
		"stripe show studio",
		"revenue list studio --test",
		"revenue list studio",
	].includes(command);
}
export function safe(text, secrets) {
	return (
		!Array.from(text).some(
			(c) => c !== "\n" && c !== "\t" && /\p{Cc}/u.test(c),
		) &&
		!secrets.some((value) => value && text.includes(value)) &&
		!/(?:mmk|mmis|whsec|rk_test|sk_test|rk_live|sk_live)_[A-Za-z0-9_-]{12,}|mm_session=/.test(
			text,
		)
	);
}
export async function paymentRecorded(response) {
	return response.ok && (await response.json()).result === "recorded";
}
export function gaps(facts) {
	const missing = [
		"approved",
		"configured",
		"clean",
		"tracking",
		"linked",
		"delivered",
	].filter((k) => facts[k] !== true);
	const { doctor, money, live } = facts;
	const row = money?.rows?.[0];
	if (
		money?.livemode !== false ||
		money.next_cursor !== null ||
		money.rows?.length !== 1 ||
		row?.actor?.id !== "buyer" ||
		row.actor.type !== "user" ||
		row.credited_to?.source !== "trial" ||
		row.credited_to.channel !== "email" ||
		row.type !== "payment" ||
		row.currency !== "EUR" ||
		row.amount_minor !== 2000 ||
		row.attribution_basis !== "user" ||
		row.attribution_state !== "attributed" ||
		row.payment_issues?.length !== 0
	)
		missing.push("attribution");
	if (
		live?.livemode !== true ||
		live.next_cursor !== null ||
		live.rows?.length !== 0
	)
		missing.push("live");
	if (
		facts.doctorCode !== 0 ||
		!Array.isArray(doctor) ||
		doctor.some((d) => !["pass", "skip", "warn", "blind"].includes(d.status)) ||
		!["server", "consent", "test_event", "hostnames", "stripe"].every((id) =>
			doctor.some(
				(d) =>
					d.id === id &&
					d.status === "pass" &&
					(id === "server" || d.site === "studio") &&
					(id !== "stripe" ||
						(d.data?.mode === "test" &&
							Number.isFinite(Date.parse(d.data.last_verified_at)))),
			),
		)
	)
		missing.push("doctor");
	return missing;
}

export async function quiet(calls, expected, delay = 500, pause = wait) {
	function verify() {
		if (
			calls.length !== expected.length ||
			calls.some((name, i) => name !== expected[i])
		)
			throw Error();
	}
	verify();
	await pause(delay);
	verify();
}
export async function signup(page) {
	const state = () =>
		page.evaluate(() => ({
			count: window.completedSignups,
			text: document.querySelector("#result").textContent,
		}));
	const before = await state();
	if (before.count !== 0 || before.text !== "") throw Error();
	await page.click("#signup");
	const after = await state();
	if (after.count !== 1 || after.text !== "Signed up") throw Error();
}
export async function exactCounts(call, site) {
	const totals = await call(`/v1/sites/${site}/query/totals`, {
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
	return (
		totals.site_id === site &&
		totals.metrics.pageviews === 1 &&
		totals.metrics.events === 2
	);
}
// Approval of the app freezes both file sets. An attempted visit may have
// forwarded even when no response reached us, so it consumes the attempt.
export function freeze() {
	let locked = false,
		started = false;
	function apply() {
		if (locked) throw Error();
	}
	return {
		apply,
		approve(name) {
			if (name === "apply" || name === "tracking") apply();
			if (name === "tracking") locked = true;
		},
		begin() {
			if (!locked || started) throw Error();
			started = true;
		},
	};
}
// Next loads these files even with an empty inherited environment.
export function cleanEnvironment(dashboard) {
	const files = new Set(readdirSync(dashboard));
	if (
		[".env", ".env.local", ".env.production", ".env.production.local"].some(
			(name) => files.has(name),
		)
	)
		throw Error();
}
