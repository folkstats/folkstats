import { BLIND_PREFIX, type Outcome, type Site } from "./framework.js";

// Only fixed case names and outcomes leave the process. The Playwright
// recipe supplies observations in memory. There is no CLI flag, saved
// receipt, untrusted target URL or browser dependency in normal doctor.
const browser = {
	fresh:
		"Load the waiting tracker before any page view or identifier request. Keep analytics storage empty.",
	refusal: "Keep a refusal effective on later interactions and reloads.",
	grant:
		"Install one tracker. Release the pending view once and send one action after the grant.",
	navigation:
		"Count one view on a public navigation. Keep excluded paths silent.",
	reload: "Restore the analytics choice before sending the new view.",
	withdrawal:
		"Call consent(false) on withdrawal and stop new events and ID requests.",
	after_withdrawal:
		"Persist refusal in the site's own controls. Restore it on every page.",
	gpc: "Respect the browser GPC signal even after a grant.",
	accepted:
		"Check the endpoint, hostname, event declaration and consent signal. Wait for storage.",
};
const backend = {
	backend_page:
		"Check visit permission and GPC before reporting a page with consent.",
	backend_event:
		"Check the current account permission and GPC before backend events.",
	backend_identify:
		"Require both account and visit permission before identification.",
	backend_payment:
		"Settle billing independently. Recheck the original consent revision before reporting test revenue.",
};
const persistent = {
	cookie_accepted:
		"Check that both granted page views reached the HTTPS publisher's collector.",
	cookie_initial:
		"Enable waiting before loading the tracker. Start with a clean browser.",
	cookie_grant:
		"Check the HTTPS host, HttpOnly cookie attributes, lifetime and site policy.",
	cookie_reload:
		"Keep the same site and credential. Restore consent after navigation.",
	cookie_withdrawal:
		"Revoke the credential and expire the host cookie. Check the proxy.",
};
const record = (x: unknown): x is Record<string, unknown> =>
	x !== null && typeof x === "object" && !Array.isArray(x);
const repeat =
	"Repeat the isolated consent exercise in docs/doctor.md with fresh settings.";
type State = "pass" | "fail" | "blind" | "skip";

export function withVerification(
	site: Site,
	counter: Outcome,
	probe: unknown,
	now = Date.now(),
): Outcome {
	const s = site.settings;
	const decision =
		s.require_consent === true
			? "gated"
			: s.require_consent === false
				? "ungated"
				: "undecided";
	const cookies = s.identity_mode === "persistent";
	const supplied = probe !== undefined;
	const valid =
		record(probe) &&
		site.archived_at === null &&
		decision === "gated" &&
		s.respect_gpc === true &&
		typeof site.id === "string" &&
		site.id === probe.site &&
		typeof site.updated_at === "string" &&
		Number.isFinite(Date.parse(site.updated_at)) &&
		site.updated_at === probe.updated &&
		s.analytics_mode === "extended" &&
		(cookies || s.identity_mode === "cookieless") &&
		s.analytics_mode === probe.mode &&
		s.identity_mode === probe.identity &&
		typeof probe.started === "number" &&
		Number.isSafeInteger(probe.started) &&
		probe.started <= now &&
		now - probe.started <= 300000;
	const values = valid && record(probe.cases) ? probe.cases : {};
	const cases: Record<string, { status: State; fix: string | null }> = {};
	const notes: string[] = [],
		fixes = new Set<string>();
	function group(steps: Record<string, string>): State {
		let status: State = "pass";
		for (const [name, repair] of Object.entries(steps)) {
			const seen = Object.hasOwn(values, name) ? values[name] : undefined;
			const result = seen === true ? "pass" : seen === false ? "fail" : "blind";
			const fix =
				result === "pass" ? null : result === "fail" ? repair : repeat;
			if (fix) fixes.add(fix);
			cases[name] = { status: result, fix };
			notes.push(`${name} ${result}`);
			if (result === "fail" || (result === "blind" && status === "pass"))
				status = result;
		}
		return status;
	}
	const verification = {
		decision,
		browser: supplied && !cookies ? group(browser) : "blind",
		backend: supplied && !cookies ? group(backend) : "blind",
		persistent: cookies ? (supplied ? group(persistent) : "blind") : "skip",
		cases,
	};
	const data = {
		...(record(counter.data) ? counter.data : {}),
		counter_status: counter.status,
		verification,
	};
	if (!supplied)
		return {
			...counter,
			data,
			message:
				counter.message +
				" Browser and backend behaviour is unverified. " +
				(cookies ? "Cookie behaviour is unverified. " : "") +
				repeat,
		};
	const evidence = cookies
		? [verification.persistent]
		: [verification.browser, verification.backend];
	const status =
		counter.status === "fail" || evidence.includes("fail")
			? "fail"
			: counter.status === "blind" || evidence.includes("blind")
				? "blind"
				: counter.status;
	const message =
		(status === "blind" ? `${BLIND_PREFIX} ` : "") +
		"Synthetic checks only. " +
		notes.join(", ") +
		". " +
		(cookies
			? "Browser adapter and backend unobserved. "
			: "Persistent identity disabled. ") +
		counter.message;
	if (counter.fix) fixes.add(counter.fix);
	return {
		...counter,
		status,
		data,
		message,
		fix: [...fixes].join(" ") || null,
	};
}
