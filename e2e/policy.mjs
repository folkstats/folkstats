// Watches a page for what a content security policy is there to stop, so a
// flow that loads text from strangers can say that nothing got through. Call
// `watchPolicy(page)` before the first `page.goto`. It records, for every page
// the tab loads from then on:
//
// - each `securitypolicyviolation` event, with the directive and what was
//   blocked, from an init script that runs before any script of the page;
// - each call of `alert`, `confirm` or `prompt`, which a payload from the demo
//   data would make (`alert(1)`), and each dialog the browser opened;
// - the headers of each document response, with the policy, the nonce it names
//   and the two other headers the server sets.
//
// What it cannot see: a payload that runs and calls none of those three (the
// demo strings call `alert`, a different payload would not), a violation in a
// frame from another origin (the policy has none and the guard in
// fixtures.mjs refuses other hosts), and a page that is blocked before a
// script can run at all, which shows up as the flow failing to find its
// elements. A policy sent as a `<meta>` tag is not read. Only the header is.
//
// The records live in this process, so they survive a navigation. `clear()`
// forgets them between steps of one flow.

const INIT = () => {
	const send = (kind, data) => {
		try {
			window.__mmWatch(kind, data);
		} catch {}
	};
	window.addEventListener(
		"securitypolicyviolation",
		(event) =>
			send("violation", {
				directive: event.effectiveDirective,
				blocked: event.blockedURI,
				sample: String(event.sample ?? "").slice(0, 80),
				source: event.sourceFile,
				// The element that carried the blocked text, so a report names it.
				element: event.target?.tagName
					? `${event.target.tagName.toLowerCase()}.${String(event.target.getAttribute?.("class") ?? "").slice(0, 60)}`
					: "",
				line: event.lineNumber,
				disposition: event.disposition,
			}),
		true,
	);
	for (const name of ["alert", "confirm", "prompt"]) {
		window[name] = (message) => {
			send("executed", `${name}(${String(message).slice(0, 80)})`);
			return name === "confirm" ? false : null;
		};
	}
};

/** Each distinct violation once, with how often it happened, for a short failure message. */
export function summary(violations) {
	const counts = new Map();
	for (const v of violations) {
		const where = v.source ? new URL(v.source).pathname : "";
		const key = `${v.directive} blocked ${v.blocked || "?"} on ${v.element} at ${where}`;
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return [...counts].map(([key, n]) => `${n} x ${key}`);
}

/** The nonce a policy names in script-src, or null. */
export function nonceOf(policy) {
	const script = String(policy ?? "")
		.split(";")
		.map((part) => part.trim())
		.find((part) => part.startsWith("script-src"));
	return /'nonce-([A-Za-z0-9+/=]+)'/.exec(script ?? "")?.[1] ?? null;
}

/**
 * @param {import("@playwright/test").Page} page
 */
export async function watchPolicy(page) {
	const violations = [];
	const executed = [];
	const documents = [];
	await page.exposeFunction("__mmWatch", (kind, data) => {
		if (kind === "violation") violations.push(data);
		else executed.push(data);
	});
	await page.addInitScript(INIT);
	page.on("dialog", (dialog) => {
		executed.push(`dialog ${dialog.type()}`);
		dialog.dismiss().catch(() => {});
	});
	page.on("response", (response) => {
		if (response.request().resourceType() !== "document") return;
		const headers = response.headers();
		documents.push({
			url: response.url(),
			status: response.status(),
			policy: headers["content-security-policy"] ?? null,
			reportOnly: headers["content-security-policy-report-only"] ?? null,
			nosniff: headers["x-content-type-options"] ?? null,
			referrerPolicy: headers["referrer-policy"] ?? null,
		});
	});
	return {
		violations,
		executed,
		documents,
		clear() {
			violations.length = 0;
			executed.length = 0;
			documents.length = 0;
		},
		/** Throws with what was seen, when a page broke the policy or ran a payload. */
		expectClean(expect) {
			expect(summary(violations), "policy violations").toEqual([]);
			expect(executed, "scripts or dialogs that ran").toEqual([]);
			expect(documents.length, "document responses seen").toBeGreaterThan(0);
			for (const doc of documents) {
				const where = `${doc.status} ${new URL(doc.url).pathname}`;
				expect(doc.policy, `policy on ${where}`).toMatch(/^default-src 'self'/);
				expect(nonceOf(doc.policy), `nonce on ${where}`).toMatch(
					/^[A-Za-z0-9+/]{22,}/,
				);
				expect(doc.policy, `script-src on ${where}`).not.toMatch(
					/script-src[^;]*'unsafe-(inline|eval)'/,
				);
				expect(doc.reportOnly, `report only on ${where}`).toBeNull();
				expect(doc.nosniff, `nosniff on ${where}`).toBe("nosniff");
				expect(doc.referrerPolicy, `referrer policy on ${where}`).toBe(
					"same-origin",
				);
			}
		},
	};
}
