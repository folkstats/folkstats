import { describe, expect, it } from "vitest";
import { load, type Options } from "../test/fake-page.js";

/**
 * `ids()` (#54), in the served script and in the module. It asks the server
 * for the visitor id and the session id of this page's open session, with a
 * `GET` to the event endpoint, and gives them with the checkout ref. It sends
 * nothing when nothing may be sent, waits for this page's page view, asks
 * once more after half a second when the answer has no ids, and gives null
 * rather than ids in any other form, so the ref never holds a character that
 * a Payment Link drops (https://docs.stripe.com/payment-links/url-parameters,
 * checked 2026-12-10). It always settles within 1.5 seconds, so a checkout
 * never waits on it, and the calls of one page view share one question
 * (review of #54). The fake page's storages throw when touched, and its
 * timers run on a clock that moves only when a test calls `advance`.
 */

const VISITOR = "00112233445566778899aabbccddeeff";
const SESSION = "0b7c1c4e-8d0e-4f5c-9a3b-2c1d0e9f8a7b";
const IDS = { ids: { visitor_id: VISITOR, session_id: SESSION } };
const GIVEN = {
	visitor_id: VISITOR,
	session_id: SESSION,
	ref: `mm1_${VISITOR}_${SESSION}`,
};
const PENDING = "pending";

type Ids = () => Promise<unknown>;

/** What a promise holds once the ready work has run, or `PENDING`. */
async function state(
	promise: Promise<unknown>,
	flush: () => Promise<unknown>,
): Promise<unknown> {
	let value: unknown = PENDING;
	void promise.then((given) => {
		value = given;
	});
	await flush();
	return value;
}

for (const via of ["script", "module"] as const) {
	const open = (options: Options = {}) => {
		const t = load({ via, ...options });
		return { ...t, ids: t.api?.ids as unknown as Ids };
	};

	describe(`ids() in the ${via}`, () => {
		it("asks the event endpoint for the ids of this page's session, with the site key and nothing of the page", async () => {
			const t = open({ answers: [IDS] });
			const promise = t.ids();
			expect(typeof (promise as { then?: unknown }).then).toBe("function");
			expect(await promise).toEqual(GIVEN);
			expect(t.asked).toHaveLength(1);
			const asked = t.asked[0] as {
				url: string;
				init: Record<string, unknown>;
			};
			const endpoint =
				via === "script"
					? "http://a.test/api/event"
					: "https://shop.example.test/api/event";
			expect(asked.url).toBe(`${endpoint}?site=mm_testkey`);
			expect(asked.init).toEqual({ credentials: "omit", cache: "no-store" });
			// The page view is the only event. `ids()` sends no event.
			expect(t.bodies().map((b) => b.type)).toEqual(["pageview"]);
			expect(t.errors).toEqual([]);
		});

		it("sends the tag's marker with the question, so a traffic rule of the site can answer null (#114)", async () => {
			const t = open({
				attrs: { "data-site": "mm_testkey", "data-marker": "e2e-run" },
				answers: [IDS],
			});
			await t.ids();
			expect(t.asked[0]?.url).toMatch(/\?site=mm_testkey&marker=e2e-run$/);
		});

		it("with consent given, marks the question with it", async () => {
			const t = open({
				attrs: { "data-site": "mm_testkey", "data-require-consent": "" },
				answers: [IDS],
			});
			t.api?.consent?.(true);
			expect(await t.ids()).toEqual(GIVEN);
			expect(t.asked[0]?.url).toMatch(/\?site=mm_testkey&consent=1$/);
		});

		it("gives null at once and asks nothing when consent is required and not given, or was taken back", async () => {
			const t = open({
				attrs: { "data-site": "mm_testkey", "data-require-consent": "" },
				answers: [IDS],
			});
			expect(await t.ids()).toBeNull();
			t.api?.consent?.(false);
			expect(await t.ids()).toBeNull();
			expect(t.asked).toEqual([]);
		});

		it("gives null and asks nothing when the browser sends Global Privacy Control, even after consent(true)", async () => {
			const t = open({ gpc: true, answers: [IDS] });
			t.api?.consent?.(true);
			expect(await t.ids()).toBeNull();
			expect(t.asked).toEqual([]);
			expect(t.sent).toEqual([]);
		});

		it("gives null and asks nothing on an excluded path", async () => {
			const t = open({
				attrs: { "data-site": "mm_testkey", "data-exclude": "/pricing" },
				answers: [IDS],
			});
			expect(await t.ids()).toBeNull();
			expect(t.asked).toEqual([]);
		});

		it("waits for this page's page view in manual mode, then asks", async () => {
			const t = open({
				attrs: { "data-site": "mm_testkey", "data-manual": "" },
				answers: [IDS],
			});
			const promise = t.ids();
			await t.advance(1000);
			expect(await state(promise, t.flush)).toBe(PENDING);
			expect(t.asked).toEqual([]);
			t.api?.page?.();
			expect(await promise).toEqual(GIVEN);
			expect(t.asked).toHaveLength(1);
		});

		it("gives null 1.5 seconds after the call when the page view never comes, and asks nothing for it later", async () => {
			const t = open({
				attrs: { "data-site": "mm_testkey", "data-manual": "" },
				answers: [IDS],
			});
			const promise = t.ids();
			await t.advance(1499);
			expect(await state(promise, t.flush)).toBe(PENDING);
			await t.advance(1);
			expect(await state(promise, t.flush)).toBeNull();
			t.api?.page?.();
			await t.advance(2000);
			expect(t.asked).toEqual([]);
			// The page view starts a new question.
			expect(await t.ids()).toEqual(GIVEN);
			expect(t.asked).toHaveLength(1);
		});

		it("waits while the page is prerendering and asks once it is shown, and gives null when it is never shown", async () => {
			const shown = open({ prerendering: true, answers: [IDS] });
			const promise = shown.ids();
			expect(shown.asked).toEqual([]);
			shown.show();
			expect(await promise).toEqual(GIVEN);
			const hidden = open({ prerendering: true, answers: [IDS] });
			const never = hidden.ids();
			await hidden.advance(1500);
			expect(await state(never, hidden.flush)).toBeNull();
			expect(hidden.asked).toEqual([]);
		});

		it("asks once more after half a second when the answer has no ids, as when the page view has not landed yet", async () => {
			const t = open({ answers: [{ ids: null }, IDS] });
			const promise = t.ids();
			await t.advance(499);
			expect(t.asked).toHaveLength(1);
			await t.advance(1);
			expect(t.asked).toHaveLength(2);
			expect(await state(promise, t.flush)).toEqual(GIVEN);
		});

		it("gives null after the second answer with no ids, and asks no more", async () => {
			const t = open({ answers: [{ ids: null }] });
			const promise = t.ids();
			await t.advance(500);
			expect(await state(promise, t.flush)).toBeNull();
			await t.advance(5000);
			expect(t.asked).toHaveLength(2);
		});

		it("gives null 1.5 seconds after the call when the server never answers", async () => {
			const t = open({ answers: ["hangs"] });
			const promise = t.ids();
			await t.advance(1499);
			expect(await state(promise, t.flush)).toBe(PENDING);
			await t.advance(1);
			expect(await state(promise, t.flush)).toBeNull();
			expect(t.asked).toHaveLength(1);
		});

		it("shares one question among every call of a page view, and asks again after a route change, a consent change or a reset", async () => {
			const t = open({ answers: [IDS] });
			const calls = Array.from({ length: 10 }, () => t.ids());
			const given = await Promise.all(calls);
			expect(given).toEqual(Array.from({ length: 10 }, () => GIVEN));
			expect(t.asked).toHaveLength(1);
			expect(await t.ids()).toEqual(GIVEN);
			expect(t.asked).toHaveLength(1);
			(t.history.pushState as (...a: unknown[]) => unknown)({}, "", "/next");
			await t.ids();
			await t.ids();
			expect(t.asked).toHaveLength(2);
			t.api?.consent?.(true);
			await t.ids();
			expect(t.asked).toHaveLength(3);
			t.api?.reset?.();
			await t.ids();
			expect(t.asked).toHaveLength(4);
		});

		it("asks again after a null answer, so a slow moment on mount does not leave checkout without ids for the page (review of #54)", async () => {
			const t = open({ answers: [{ ids: null }, { ids: null }, IDS] });
			const first = t.ids();
			await t.advance(500);
			expect(await state(first, t.flush)).toBeNull();
			expect(t.asked).toHaveLength(2);
			// Two minutes later, at checkout.
			await t.advance(120_000);
			expect(await t.ids()).toEqual(GIVEN);
			expect(t.asked).toHaveLength(3);
			// Ids are kept for the page view.
			expect(await t.ids()).toEqual(GIVEN);
			expect(t.asked).toHaveLength(3);
		});

		it("asks again after a first answer slower than the bound", async () => {
			const t = open({ answers: ["hangs", IDS] });
			const first = t.ids();
			await t.advance(1500);
			expect(await state(first, t.flush)).toBeNull();
			await t.advance(5000);
			expect(await t.ids()).toEqual(GIVEN);
			expect(t.asked).toHaveLength(2);
		});

		it("spaces the questions after a null, so a page that calls in a loop with no session spends less than an address's bucket refills", async () => {
			const t = open({ answers: [{ ids: null }] });
			const first = t.ids();
			await t.advance(500);
			expect(await state(first, t.flush)).toBeNull();
			// Within five seconds of the null, a call shares it and asks nothing.
			await t.advance(4000);
			expect(await state(t.ids(), t.flush)).toBeNull();
			expect(t.asked).toHaveLength(2);
			// A call every tenth of a second for a minute.
			for (let i = 0; i < 600; i++) {
				void t.ids();
				await t.advance(100);
			}
			// The bucket of an address refills 30 a minute (#66).
			expect(t.asked.length).toBeLessThan(30);
			expect(t.asked.length).toBeGreaterThan(2);
		});

		it("never gives ids in another form, so the ref never holds a character a Payment Link drops", async () => {
			for (const ids of [
				{ visitor_id: VISITOR.toUpperCase(), session_id: SESSION },
				{ visitor_id: `${VISITOR}0`, session_id: SESSION },
				{ visitor_id: VISITOR, session_id: `${SESSION}.x` },
				{ visitor_id: VISITOR, session_id: SESSION.replaceAll("-", "_") },
				{ visitor_id: `${VISITOR.slice(0, 31)}<`, session_id: SESSION },
				{ visitor_id: VISITOR, session_id: `${SESSION.slice(0, 35)}&` },
				{ visitor_id: VISITOR },
				{ visitor_id: 1, session_id: 2 },
				"ids",
			]) {
				const t = open({ answers: [{ ids }] });
				const promise = t.ids();
				await t.advance(500);
				expect(await state(promise, t.flush), JSON.stringify(ids)).toBeNull();
			}
		});

		it("gives null and throws nothing when fetch rejects, throws, is missing, or the answer is not JSON", async () => {
			for (const options of [
				{ fetchMode: "rejects" },
				{ fetchMode: "throws" },
				{ fetchMode: "missing" },
				{ answers: ["not-json"] },
				{ answers: ["rejects"] },
				{ answers: [null] },
			] as Options[]) {
				const t = open(options);
				const promise = t.ids();
				await t.advance(500);
				expect(
					await state(promise, t.flush),
					JSON.stringify(options),
				).toBeNull();
				expect(t.errors).toEqual([]);
			}
		});

		it("reads and writes no storage and no cookie", async () => {
			// Each of those throws in the fake page.
			const t = open({ answers: [IDS] });
			expect(await t.ids()).toEqual(GIVEN);
			expect(t.errors).toEqual([]);
		});
	});
}

describe("ids() in the module, before init", () => {
	it("waits for init, as a component's child asks before its parent starts the tracker", async () => {
		const pending: Promise<unknown>[] = [];
		const t = load({
			via: "module",
			answers: [IDS],
			before: (module) => {
				pending.push(module.ids?.() as Promise<unknown>);
			},
		});
		expect(await pending[0]).toEqual(GIVEN);
		expect(t.asked).toHaveLength(1);
	});

	it("gives null 1.5 seconds after the call when init never runs", async () => {
		const t = load({ via: "module", init: null, answers: [IDS] });
		const promise = t.module?.ids?.() as Promise<unknown>;
		await t.advance(1499);
		expect(await state(promise, t.flush)).toBe(PENDING);
		await t.advance(1);
		expect(await state(promise, t.flush)).toBeNull();
		expect(t.asked).toEqual([]);
	});

	it("gives null at once to the calls that waited when init fails", async () => {
		const pending: Promise<unknown>[] = [];
		const t = load({
			via: "module",
			answers: [IDS],
			before: (module) => {
				pending.push(module.ids?.() as Promise<unknown>);
			},
			init: {
				get site(): string {
					throw new Error("a broken options object");
				},
			},
		});
		expect(await state(pending[0] as Promise<unknown>, t.flush)).toBeNull();
		expect(t.errors).toEqual([]);
	});

	it("gives null on a server", async () => {
		const t = load({ via: "module", server: true, init: { site: "mm_k" } });
		expect(await (t.module?.ids?.() as Promise<unknown>)).toBeNull();
	});
});
