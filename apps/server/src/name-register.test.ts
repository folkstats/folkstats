import { describe, expect, it } from "vitest";
import {
	createNameRegister,
	type DeclaredNames,
	NAME_CAP_KEYS,
	NAME_CAP_SETTINGS,
	readNameCaps,
} from "./name-register.js";

/**
 * The register of names and keys in memory, and the caps it decides (#180).
 * Ingest asks it about every browser event, so it answers from memory, and
 * reads a site's stored register once, on that site's first event.
 */

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";

/** A store whose stored register a test sets, and which counts its reads. */
function backing(stored: Record<string, { names: string[]; keys: string[] }>) {
	const reads: string[] = [];
	let failing: Error | null = null;
	return {
		reads,
		fail: (error: Error | null) => {
			failing = error;
		},
		store: {
			readRegister: async (siteId: string) => {
				reads.push(siteId);
				if (failing !== null) throw failing;
				return stored[siteId] ?? { names: [], keys: [] };
			},
		},
	};
}

const site = (id: string, names: number, keys: number) => ({
	id,
	settings: { max_event_names: names, max_property_keys: keys },
});

const event = (
	name: string | null,
	properties: Record<string, string | number | boolean> = {},
) => ({
	type: name === null ? ("pageview" as const) : ("event" as const),
	name,
	properties,
});

/** Checks an event and, unless it is dropped, admits what is kept of it. */
function send(
	register: ReturnType<typeof createNameRegister>,
	at: ReturnType<typeof site>,
	sent: ReturnType<typeof event>,
	declared: DeclaredNames | null = null,
) {
	const verdict = register.check(at, sent, declared);
	if (verdict.drop === null) {
		const removed = new Set(verdict.remove);
		register.admit(
			at.id,
			sent.name,
			Object.keys(sent.properties).filter((key) => !removed.has(key)),
		);
	}
	return verdict;
}

async function loaded(
	stored: Record<string, { names: string[]; keys: string[] }> = {},
	...sites: string[]
) {
	const made = backing(stored);
	const register = createNameRegister({ store: made.store });
	for (const id of sites.length === 0 ? [A] : sites) {
		await register.ready(id);
	}
	return { register, ...made };
}

describe("the settings of the caps (#180)", () => {
	it("defaults to 500 names and 1000 keys, each a whole number from 1 to 10000", () => {
		expect(NAME_CAP_KEYS).toEqual(["max_event_names", "max_property_keys"]);
		expect(NAME_CAP_SETTINGS).toEqual({
			max_event_names: { default: 500, min: 1, max: 10_000 },
			max_property_keys: { default: 1000, min: 1, max: 10_000 },
		});
	});

	it("reads a stored value that is missing or out of bounds as the default", () => {
		expect(readNameCaps({})).toEqual({
			max_event_names: 500,
			max_property_keys: 1000,
		});
		expect(
			readNameCaps({ max_event_names: 0, max_property_keys: "7" }),
		).toEqual({ max_event_names: 500, max_property_keys: 1000 });
		expect(
			readNameCaps({ max_event_names: 10_001, max_property_keys: 2.5 }),
		).toEqual({ max_event_names: 500, max_property_keys: 1000 });
		expect(
			readNameCaps({ max_event_names: 1, max_property_keys: 10_000 }),
		).toEqual({ max_event_names: 1, max_property_keys: 10_000 });
	});
});

describe("the cap on event names (#180)", () => {
	it("stops a flood of invented names at the cap, and the names it knows keep working", async () => {
		const { register } = await loaded({ [A]: { names: ["signup"], keys: [] } });
		const at = site(A, 3, 1000);
		const verdicts = Array.from(
			{ length: 50 },
			(_, i) => send(register, at, event(`invented-${i}`)).drop,
		);
		// One stored name and two new ones fill the cap of three.
		expect(verdicts.slice(0, 2)).toEqual([null, null]);
		expect(new Set(verdicts.slice(2))).toEqual(new Set(["event_name_cap"]));
		expect(send(register, at, event("signup")).drop).toBeNull();
		expect(send(register, at, event("invented-1")).drop).toBeNull();
		expect(register.held(A)).toEqual({ names: 3, keys: 0 });
	});

	it("never caps a page view, which has no name", async () => {
		const { register } = await loaded();
		const at = site(A, 1, 1000);
		expect(send(register, at, event("one")).drop).toBeNull();
		expect(send(register, at, event("two")).drop).toBe("event_name_cap");
		expect(send(register, at, event(null)).drop).toBeNull();
	});

	it("never refuses a name the tracking plan declares, at the cap or past it", async () => {
		const { register } = await loaded();
		const at = site(A, 1, 1000);
		const declared = {
			names: new Set(["signup", "purchase"]),
			keys: new Set<string>(),
		};
		expect(send(register, at, event("other"), declared).drop).toBeNull();
		expect(send(register, at, event("signup"), declared).drop).toBeNull();
		expect(send(register, at, event("purchase"), declared).drop).toBeNull();
		expect(send(register, at, event("another"), declared).drop).toBe(
			"event_name_cap",
		);
	});

	it("keeps every name a stored register holds past the cap, and admits no new one", async () => {
		const names = Array.from({ length: 8 }, (_, i) => `stored-${i}`);
		const { register } = await loaded({ [A]: { names, keys: [] } });
		const at = site(A, 5, 1000);
		for (const name of names) {
			expect(send(register, at, event(name)).drop, name).toBeNull();
		}
		expect(send(register, at, event("new")).drop).toBe("event_name_cap");
		expect(register.held(A)).toEqual({ names: 8, keys: 0 });
	});

	it("keeps sites apart: one site at its cap leaves another site's names alone", async () => {
		const { register } = await loaded({}, A, B);
		for (let i = 0; i < 10; i++)
			send(register, site(A, 2, 1000), event(`n${i}`));
		expect(send(register, site(A, 2, 1000), event("n9")).drop).toBe(
			"event_name_cap",
		);
		// The same names are new on the other site, and fit under its own cap.
		expect(send(register, site(B, 2, 1000), event("n8")).drop).toBeNull();
		expect(send(register, site(B, 2, 1000), event("n9")).drop).toBeNull();
		expect(register.held(A)).toEqual({ names: 2, keys: 0 });
		expect(register.held(B)).toEqual({ names: 2, keys: 0 });
	});

	it("does not admit what it only checked", async () => {
		const { register } = await loaded();
		const at = site(A, 1, 1000);
		expect(register.check(at, event("checked"), null).drop).toBeNull();
		expect(register.held(A)).toEqual({ names: 0, keys: 0 });
		expect(send(register, at, event("sent")).drop).toBeNull();
		expect(register.check(at, event("checked"), null).drop).toBe(
			"event_name_cap",
		);
	});
});

describe("the cap on property keys (#180)", () => {
	it("removes the keys of a flood past the cap, keeps the rest of the event, and the keys it knows keep working", async () => {
		const { register } = await loaded({ [A]: { names: [], keys: ["plan"] } });
		const at = site(A, 500, 3);
		const first = send(
			register,
			at,
			event("e", { plan: "pro", a: 1, b: 2, c: 3, d: 4 }),
		);
		// One stored key and two new ones fill the cap of three.
		expect(first).toEqual({ drop: null, remove: ["c", "d"] });
		for (let i = 0; i < 40; i++) {
			expect(send(register, at, event(null, { [`k${i}`]: i }))).toEqual({
				drop: null,
				remove: [`k${i}`],
			});
		}
		expect(send(register, at, event("e", { plan: "x", a: 1, b: 2 }))).toEqual({
			drop: null,
			remove: [],
		});
		expect(register.held(A)).toEqual({ names: 1, keys: 3 });
	});

	it("never removes a key the tracking plan declares", async () => {
		const { register } = await loaded();
		const at = site(A, 500, 1);
		const declared = {
			names: new Set<string>(),
			keys: new Set(["plan", "seats"]),
		};
		expect(
			send(
				register,
				at,
				event("e", { x: 1, plan: "a", seats: 2, y: 3 }),
				declared,
			),
		).toEqual({ drop: null, remove: ["y"] });
	});

	it("keeps sites apart for keys too", async () => {
		const { register } = await loaded({}, A, B);
		send(register, site(A, 500, 1), event("e", { a: 1 }));
		expect(send(register, site(A, 500, 1), event("e", { b: 1 }))).toEqual({
			drop: null,
			remove: ["b"],
		});
		expect(send(register, site(B, 500, 1), event("e", { b: 1 }))).toEqual({
			drop: null,
			remove: [],
		});
	});

	it("does not count the keys of an event the name cap drops", async () => {
		const { register } = await loaded();
		const at = site(A, 1, 2);
		send(register, at, event("first"));
		expect(send(register, at, event("second", { a: 1, b: 2 })).drop).toBe(
			"event_name_cap",
		);
		expect(register.held(A)).toEqual({ names: 1, keys: 0 });
	});
});

describe("loading a site's register (#180)", () => {
	it("reads a site's stored register once, however many events wait for it", async () => {
		const { register, reads } = await loaded({}, A);
		expect(register.ready(A)).toBeNull();
		const waiting = [register.ready(B), register.ready(B), register.ready(B)];
		expect(waiting.every((wait) => wait instanceof Promise)).toBe(true);
		await Promise.all(waiting);
		expect(register.ready(B)).toBeNull();
		expect(reads).toEqual([A, B]);
	});

	it("reads again after a read that failed, and checks nothing until one worked", async () => {
		const made = backing({ [A]: { names: ["signup"], keys: [] } });
		const register = createNameRegister({ store: made.store });
		made.fail(new Error("down"));
		await expect(register.ready(A)).rejects.toThrow("down");
		expect(() => register.check(site(A, 1, 1), event("x"), null)).toThrow();
		made.fail(null);
		await register.ready(A);
		expect(register.check(site(A, 1, 1), event("x"), null).drop).toBe(
			"event_name_cap",
		);
		expect(made.reads).toEqual([A, A]);
	});
});
