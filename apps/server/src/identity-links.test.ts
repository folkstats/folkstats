import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createEventBuffer } from "./event-buffer.js";
import { createIdentityLinker } from "./identity-links.js";
import type {
	NewEvent,
	SessionLinkInput,
	StoreLinkOutcome,
} from "./store/event-store.js";
import { fakeStore } from "./test-helpers.js";
import { createVisitorResolver, type IdentifyInput } from "./visitors.js";

/**
 * The identity linker with a fake store and a real visitor resolver (#79).
 * What it writes is tested against Postgres in `identity-links.itest.ts`.
 * These tests hold the order of an identify against the visitor's events and
 * when the buffer is asked to write.
 */
const SITE = randomUUID();
const MIN = 60_000;

/** A promise and the function that settles it, so a test decides when a call returns. */
function held<T>() {
	let release: (value: T) => void = () => {};
	const promise = new Promise<T>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}

const ticks = () => new Promise((resolve) => setTimeout(resolve, 20));

function setup(
	options: {
		answer?: (input: SessionLinkInput) => Promise<StoreLinkOutcome>;
		backingOff?: () => boolean;
		/** What the next regular flush does for a waiting identify. */
		written?: () => boolean;
	} = {},
) {
	const store = fakeStore();
	const calls: SessionLinkInput[] = [];
	store.linkSession = (input) => {
		calls.push(input);
		return options.answer?.(input) ?? Promise.resolve({ outcome: "linked" });
	};
	const resolver = createVisitorResolver({ store });
	let settles = 0;
	const waits: number[] = [];
	const buffer = {
		settle: async () => {
			settles++;
		},
		backingOff: options.backingOff ?? (() => false),
		waitForWrite: async (limitMs: number) => {
			waits.push(limitMs);
			return options.written?.() ?? true;
		},
	};
	const linker = createIdentityLinker({ store, visitors: resolver, buffer });
	const identify = (over: Partial<IdentifyInput> & { at: Date }) =>
		resolver.identify({
			siteId: SITE,
			socketAddress: "198.51.100.7",
			headers: new Headers({ "user-agent": "A/1" }),
			type: "pageview",
			url: "https://a.test/",
			...over,
		});
	return {
		store,
		resolver,
		linker,
		identify,
		calls,
		waits,
		settles: () => settles,
	};
}

describe("an identify and the visitor's events (#79)", () => {
	for (const [name, start, next] of [
		["on one day", "2026-12-06T10:00:00Z", "2026-12-06T10:05:00Z"],
		["across midnight", "2026-12-06T23:50:00Z", "2026-12-07T00:05:00Z"],
	] as const) {
		it(`keeps an event that comes during an identify out of the session it ends, ${name}`, async () => {
			const answer = held<StoreLinkOutcome>();
			const { linker, identify } = setup({ answer: () => answer.promise });
			const first = await identify({ at: new Date(start) });
			const linking = linker.linkSession({
				session: first.session,
				userId: "user-b",
				proof: "backend",
				at: new Date(Date.parse(start) + MIN),
			});
			await ticks();
			const event = identify({ at: new Date(next) });
			await ticks();
			answer.release({ outcome: "shared", linked: false });
			expect((await linking).outcome).toBe("shared");
			expect((await event).session.id).not.toBe(first.session.id);
		});
	}
});

describe("an identify for a session that is not the visitor's open one (#79)", () => {
	it("is refused when the session was ended before the identify came", async () => {
		const { linker, identify, calls } = setup();
		const first = await identify({ at: new Date("2026-12-06T10:00:00Z") });
		await identify({ at: new Date("2026-12-06T10:01:00Z"), reset: true });
		const done = await linker.linkSession({
			session: first.session,
			userId: "user-a",
			proof: "backend",
			at: new Date("2026-12-06T10:02:00Z"),
		});
		expect(done).toMatchObject({ outcome: "refused", reason: "session_ended" });
		expect(calls).toHaveLength(0);
		expect(linker.counters().refusedEnded).toBe(1);
	});

	it("is refused when the session has been idle for more than 30 minutes", async () => {
		const { linker, identify, calls } = setup();
		const first = await identify({ at: new Date("2026-12-06T10:00:00Z") });
		const done = await linker.linkSession({
			session: first.session,
			userId: "user-a",
			proof: "backend",
			at: new Date("2026-12-06T10:31:00Z"),
		});
		expect(done).toMatchObject({ outcome: "refused", reason: "session_ended" });
		expect(calls).toHaveLength(0);
	});

	it("links the visitor's open session", async () => {
		const { linker, identify, calls } = setup();
		const first = await identify({ at: new Date("2026-12-06T10:00:00Z") });
		const done = await linker.linkSession({
			session: first.session,
			userId: "user-a",
			proof: "backend",
			at: new Date("2026-12-06T10:01:00Z"),
		});
		expect(done.outcome).toBe("linked");
		expect(calls).toHaveLength(1);
	});
});

describe("when an identify asks the buffer to write (#79)", () => {
	const at = new Date("2026-12-06T10:01:00Z");

	it("does not ask when the session is linked already", async () => {
		const { linker, identify, settles } = setup({
			answer: async () => ({ outcome: "already_linked" }),
		});
		const first = await identify({ at: new Date("2026-12-06T10:00:00Z") });
		const done = await linker.linkSession({
			session: first.session,
			userId: "user-a",
			proof: "backend",
			at,
		});
		expect(done.outcome).toBe("already_linked");
		expect(settles()).toBe(0);
	});

	it("writes the buffer and tries once more when the session is not stored yet", async () => {
		const answers: StoreLinkOutcome[] = [
			{ outcome: "refused", reason: "session_not_stored" },
			{ outcome: "linked" },
		];
		const { linker, identify, settles, calls } = setup({
			answer: async () => answers.shift() as StoreLinkOutcome,
		});
		const first = await identify({ at: new Date("2026-12-06T10:00:00Z") });
		const done = await linker.linkSession({
			session: first.session,
			userId: "user-a",
			proof: "backend",
			at,
		});
		expect(done.outcome).toBe("linked");
		expect(settles()).toBe(1);
		expect(calls).toHaveLength(2);
	});

	it("does not force a write while the buffer waits after a failure, and refuses", async () => {
		const { linker, identify, settles, calls } = setup({
			answer: async () => ({
				outcome: "refused",
				reason: "session_not_stored",
			}),
			backingOff: () => true,
		});
		const first = await identify({ at: new Date("2026-12-06T10:00:00Z") });
		const done = await linker.linkSession({
			session: first.session,
			userId: "user-a",
			proof: "backend",
			at,
		});
		expect(done).toMatchObject({
			outcome: "refused",
			reason: "session_not_stored",
		});
		expect(settles()).toBe(0);
		expect(calls).toHaveLength(1);
	});
});

/*
 * The review of #83. Anyone can send a browser identify, so it must not be
 * able to make the buffer write. It waits for the buffer's next regular
 * flush instead and tries once more. The backend path, behind an ingest key,
 * still forces the write as #79 built it.
 */
describe("a browser identify and the buffer (review of #83)", () => {
	const at = new Date("2026-12-06T10:01:00Z");

	it("forces no write when the session is not stored yet, waits for the next regular flush and tries once more", async () => {
		const answers: StoreLinkOutcome[] = [
			{ outcome: "refused", reason: "session_not_stored" },
			{ outcome: "linked" },
		];
		const { linker, identify, settles, calls, waits } = setup({
			answer: async () => answers.shift() as StoreLinkOutcome,
		});
		const first = await identify({ at: new Date("2026-12-06T10:00:00Z") });
		const done = await linker.linkSession({
			session: first.session,
			userId: "user-a",
			proof: "browser_proof",
			at,
			write: "wait",
		});
		expect(done.outcome).toBe("linked");
		expect(settles()).toBe(0);
		expect(waits).toHaveLength(1);
		expect(waits[0]).toBeLessThanOrEqual(2_000);
		expect(calls).toHaveLength(2);
		expect(linker.counters().refusedNotStored).toBe(0);
	});

	it("is refused once as not stored when the session is still not stored after the wait", async () => {
		const { linker, identify, settles, calls } = setup({
			answer: async () => ({
				outcome: "refused",
				reason: "session_not_stored",
			}),
			written: () => false,
		});
		const first = await identify({ at: new Date("2026-12-06T10:00:00Z") });
		const done = await linker.linkSession({
			session: first.session,
			userId: "user-a",
			proof: "browser_proof",
			at,
			write: "wait",
		});
		expect(done).toMatchObject({
			outcome: "refused",
			reason: "session_not_stored",
		});
		expect(settles()).toBe(0);
		expect(calls).toHaveLength(2);
		expect(linker.counters().refusedNotStored).toBe(1);
	});

	it("causes no extra flush in a burst of page views with new user agents and identifies on their sessions", async () => {
		const store = fakeStore();
		let flushes = 0;
		const insert = store.insertBatch.bind(store);
		store.insertBatch = (batch) => {
			flushes++;
			return insert(batch);
		};
		store.linkSession = async (input) =>
			store.sessions.has(input.sessionId)
				? { outcome: "linked" }
				: { outcome: "refused", reason: "session_not_stored" };
		const resolver = createVisitorResolver({ store });
		const buffer = createEventBuffer({ store, logger: { log: () => {} } });
		const linker = createIdentityLinker({ store, visitors: resolver, buffer });
		const when = new Date();
		const pending: Promise<unknown>[] = [];
		for (let i = 0; i < 12; i++) {
			const seen = await resolver.identify({
				siteId: SITE,
				socketAddress: "198.51.100.7",
				headers: new Headers({ "user-agent": `Agent/${i}` }),
				type: "pageview",
				url: "https://a.test/",
				at: when,
			});
			buffer.add({ session: seen.session } as unknown as NewEvent);
			pending.push(
				linker.linkSession({
					session: seen.session,
					userId: "user-a",
					proof: "browser_proof",
					at: when,
					write: "wait",
				}),
			);
		}
		const done = (await Promise.all(pending)) as { outcome: string }[];
		expect(done.map((d) => d.outcome)).toEqual(Array(12).fill("linked"));
		// The regular flush a second after the first page view, and no more.
		expect(flushes).toBeLessThanOrEqual(2);
	});
});

describe("a link a payment makes for a stored session (#18)", () => {
	it("ends the visitor's open session when the link of an older session marks the id as shared", async () => {
		const { linker, identify, resolver, calls } = setup({
			answer: async () => ({ outcome: "shared", linked: false }),
		});
		const older = await identify({ at: new Date("2026-12-06T10:00:00Z") });
		// A reset starts a later session of the same visitor id, which is now
		// the open one.
		const later = await identify({
			at: new Date("2026-12-06T10:01:00Z"),
			reset: true,
		});
		expect(later.session.id).not.toBe(older.session.id);
		const at = new Date("2026-12-06T10:02:00Z");
		const done = await linker.linkStoredSession({
			session: older.session,
			userId: "user-b",
			proof: "backend",
			at,
		});
		expect(done).toBe("shared");
		expect(calls[0]?.sessionId).toBe(older.session.id);
		expect(resolver.isCurrent(later.session, at)).toBe(false);
		const next = await identify({ at: new Date("2026-12-06T10:03:00Z") });
		expect(next.session.id).not.toBe(later.session.id);
		expect(linker.counters().shared).toBe(1);
	});

	it("leaves the open session open when it is the one linked, and ends it when the link marks the id as shared", async () => {
		const linked = setup();
		const open = await linked.identify({
			at: new Date("2026-12-06T10:00:00Z"),
		});
		const at = new Date("2026-12-06T10:01:00Z");
		expect(
			await linked.linker.linkStoredSession({
				session: open.session,
				userId: "user-a",
				proof: "backend",
				at,
			}),
		).toBe("linked");
		expect(linked.resolver.isCurrent(open.session, at)).toBe(true);
		const same = await linked.identify({
			at: new Date("2026-12-06T10:02:00Z"),
		});
		expect(same.session.id).toBe(open.session.id);

		const shared = setup({
			answer: async () => ({ outcome: "shared", linked: false }),
		});
		const first = await shared.identify({
			at: new Date("2026-12-06T10:00:00Z"),
		});
		expect(
			await shared.linker.linkStoredSession({
				session: first.session,
				userId: "user-b",
				proof: "backend",
				at,
			}),
		).toBe("shared");
		expect(shared.resolver.isCurrent(first.session, at)).toBe(false);
	});

	it("links a session that is no longer open, without asking whether it is", async () => {
		const { linker, identify, calls } = setup();
		const first = await identify({ at: new Date("2026-12-06T10:00:00Z") });
		const done = await linker.linkStoredSession({
			session: first.session,
			userId: "user-a",
			proof: "backend",
			// Two hours later the session is long closed.
			at: new Date("2026-12-06T12:00:00Z"),
		});
		expect(done).toBe("linked");
		expect(calls).toHaveLength(1);
	});
});

describe("the hook after a new link (#24)", () => {
	function hooked(answer: StoreLinkOutcome) {
		const store = fakeStore();
		store.linkSession = () => Promise.resolve(answer);
		const resolver = createVisitorResolver({ store });
		const seen: unknown[] = [];
		const gate = held<void>();
		let hold = false;
		const linker = createIdentityLinker({
			store,
			visitors: resolver,
			buffer: { settle: async () => {}, backingOff: () => false },
			onLinked: async (link) => {
				seen.push(link);
				if (hold) await gate.promise;
			},
		});
		const identify = (at: Date) =>
			resolver.identify({
				siteId: SITE,
				socketAddress: "198.51.100.9",
				headers: new Headers({ "user-agent": "H/1" }),
				type: "pageview",
				url: "https://a.test/",
				at,
			});
		return {
			linker,
			identify,
			seen,
			holdNext: () => {
				hold = true;
			},
			release: () => gate.release(),
		};
	}

	it("is called once with the site, the user, the session and the time after an identify links", async () => {
		const { linker, identify, seen } = hooked({ outcome: "linked" });
		const first = await identify(new Date("2026-12-06T10:00:00Z"));
		const at = new Date("2026-12-06T10:01:00Z");
		await linker.linkSession({
			session: first.session,
			userId: "user-a",
			proof: "backend",
			at,
		});
		expect(seen).toEqual([
			{ siteId: SITE, userId: "user-a", sessionId: first.session.id, at },
		]);
	});

	it("is called after a payment links a stored session", async () => {
		const { linker, identify, seen } = hooked({ outcome: "linked" });
		const first = await identify(new Date("2026-12-06T10:00:00Z"));
		const at = new Date("2026-12-06T12:00:00Z");
		expect(
			await linker.linkStoredSession({
				session: first.session,
				userId: "user-b",
				proof: "backend",
				at,
			}),
		).toBe("linked");
		expect(seen).toEqual([
			{ siteId: SITE, userId: "user-b", sessionId: first.session.id, at },
		]);
	});

	for (const answer of [
		{ outcome: "already_linked" },
		{ outcome: "shared", linked: true },
		{ outcome: "refused", reason: "shared_visitor" },
	] as StoreLinkOutcome[]) {
		it(`is not called when the store answers ${answer.outcome}`, async () => {
			const { linker, identify, seen } = hooked(answer);
			const first = await identify(new Date("2026-12-06T10:00:00Z"));
			await linker.linkSession({
				session: first.session,
				userId: "user-a",
				proof: "backend",
				at: new Date("2026-12-06T10:01:00Z"),
			});
			await linker.linkStoredSession({
				session: first.session,
				userId: "user-a",
				proof: "backend",
				at: new Date("2026-12-06T10:02:00Z"),
			});
			expect(seen).toEqual([]);
		});
	}

	it("runs outside the visitor's lane, so the visitor's next event does not wait for it", async () => {
		const { linker, identify, holdNext, release } = hooked({
			outcome: "linked",
		});
		const first = await identify(new Date("2026-12-06T10:00:00Z"));
		holdNext();
		const linking = linker.linkSession({
			session: first.session,
			userId: "user-a",
			proof: "backend",
			at: new Date("2026-12-06T10:01:00Z"),
		});
		await ticks();
		// The hook is held, and an event of the same visitor still goes through.
		const next = await identify(new Date("2026-12-06T10:02:00Z"));
		expect(next.session.id).toBe(first.session.id);
		release();
		expect((await linking).outcome).toBe("linked");
	});
});
