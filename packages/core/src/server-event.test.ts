import { describe, expect, it } from "vitest";
import { EVENT_FIELD_STORAGE } from "./event.js";
import {
	IDEMPOTENCY_KEY_PATTERN,
	isUserId,
	MAX_IDEMPOTENCY_KEY_LENGTH,
	MAX_SERVER_EVENT_BYTES,
	MAX_SERVER_EVENTS,
	MAX_SERVER_EVENTS_BODY_BYTES,
	MAX_USER_ID_LENGTH,
	SERVER_EVENT_FIELD_STORAGE,
	SERVER_EVENT_TIME_WINDOW_MS,
	serverEventSchema,
	serverEventsBodySchema,
	serverEventTime,
} from "./server-event.js";

const site = "mm_0123456789abcdef0123456789abcdef";
const event = {
	site,
	type: "event",
	name: "signup",
	user_id: "acct_1",
	idempotency_key: "signup-retry-1",
};
const ok = (value: unknown) => serverEventSchema.safeParse(value).success;

describe("the caps of a server event", () => {
	it("are the decided numbers", () => {
		expect({
			MAX_SERVER_EVENTS,
			MAX_USER_ID_LENGTH,
			MAX_IDEMPOTENCY_KEY_LENGTH,
			MAX_SERVER_EVENTS_BODY_BYTES,
			SERVER_EVENT_TIME_WINDOW_MS,
		}).toEqual({
			MAX_SERVER_EVENTS: 100,
			MAX_USER_ID_LENGTH: 256,
			MAX_IDEMPOTENCY_KEY_LENGTH: 128,
			MAX_SERVER_EVENTS_BODY_BYTES: 1_048_576,
			SERVER_EVENT_TIME_WINDOW_MS: 86_400_000,
		});
	});

	it("leave room in the body for 100 events at the cap of one event", () => {
		expect(MAX_SERVER_EVENT_BYTES).toBe(8192);
		// The body is {"events":[...]} with a comma between two events.
		const wrapper = '{"events":[]}'.length + (MAX_SERVER_EVENTS - 1);
		expect(
			MAX_SERVER_EVENTS * MAX_SERVER_EVENT_BYTES + wrapper,
		).toBeLessThanOrEqual(MAX_SERVER_EVENTS_BODY_BYTES);
	});
});

describe("the size of one server event", () => {
	const bytes = (value: unknown) =>
		new TextEncoder().encode(JSON.stringify(value)).length;
	/** An event whose JSON is exactly `size` bytes, padded with properties. */
	function ofSize(size: number) {
		const properties: Record<string, string> = {};
		const sized = { ...event, properties };
		for (let n = 0; bytes(sized) < size; n++) {
			const key = `p${n}`;
			properties[key] = "";
			const room = size - bytes(sized);
			properties[key] = "x".repeat(Math.max(0, Math.min(500, room)));
		}
		expect(bytes(sized)).toBe(size);
		return sized;
	}

	it("refuses one event whose JSON is over 8192 bytes, though every field is within its cap", () => {
		// 30 properties of 500 control characters each, which JSON writes as
		// six bytes apiece, are about 90 kB.
		const properties: Record<string, string> = {};
		for (let i = 0; i < 30; i++) properties[`k${i}`] = "\u0001".repeat(500);
		const wide = { ...event, properties };
		expect(bytes(wide)).toBeGreaterThan(90_000);
		expect(ok(wide)).toBe(false);
		const refused = serverEventSchema.safeParse(wide);
		expect(refused.error?.issues.map((i) => i.path.join("."))).toEqual([""]);
	});

	it("takes an event of exactly 8192 bytes and refuses one of 8193", () => {
		expect(ok(ofSize(MAX_SERVER_EVENT_BYTES))).toBe(true);
		expect(ok(ofSize(MAX_SERVER_EVENT_BYTES + 1))).toBe(false);
	});

	it("counts bytes and not characters", () => {
		// 25 values of 100 four-byte characters are 2,500 characters and over
		// 10,000 bytes.
		const properties: Record<string, string> = {};
		for (let i = 0; i < 25; i++) properties[`k${i}`] = "\u{20000}".repeat(100);
		expect(ok({ ...event, properties })).toBe(false);
	});
});

describe("the server event schema", () => {
	it("accepts a custom event with a user id and a key", () => {
		expect(ok(event)).toBe(true);
		expect(
			ok({
				...event,
				url: "https://a.test/app",
				properties: { plan: "pro", seats: 3, trial: false },
				time: "2026-12-09T10:00:00Z",
			}),
		).toBe(true);
		expect(ok({ ...event, time: "2026-12-09T11:00:00+01:00" })).toBe(true);
	});

	it("needs a user id, a key, a name and the type event", () => {
		for (const field of [
			"user_id",
			"idempotency_key",
			"name",
			"type",
			"site",
		]) {
			const copy: Record<string, unknown> = { ...event };
			delete copy[field];
			expect(ok(copy), field).toBe(false);
		}
		expect(ok({ ...event, type: "pageview", url: "https://a.test/" })).toBe(
			false,
		);
	});

	it("holds the user id to 1 to 256 characters with no control character, NUL or lone surrogate", () => {
		expect(ok({ ...event, user_id: "" })).toBe(false);
		expect(ok({ ...event, user_id: "u".repeat(256) })).toBe(true);
		expect(ok({ ...event, user_id: "u".repeat(257) })).toBe(false);
		for (const bad of ["a\u0000b", "a\nb", "a\u001bb", "a\ud800b"]) {
			expect(ok({ ...event, user_id: bad }), JSON.stringify(bad)).toBe(false);
		}
		expect(ok({ ...event, user_id: "anna@example.test" })).toBe(true);
	});

	it("holds the key to 1 to 128 letters, digits and -_.:", () => {
		expect(IDEMPOTENCY_KEY_PATTERN.test("order:123:paid")).toBe(true);
		expect(ok({ ...event, idempotency_key: "k".repeat(128) })).toBe(true);
		for (const bad of ["", "k".repeat(129), "a b", "a/b", "ä", "a\u0000"]) {
			expect(ok({ ...event, idempotency_key: bad }), bad).toBe(false);
		}
	});

	it("takes only an ISO time", () => {
		for (const bad of ["yesterday", "1765274400000", "2026-12-09", ""]) {
			expect(ok({ ...event, time: bad }), bad).toBe(false);
		}
	});

	it("drops the browser's fields and any unknown key", () => {
		const parsed = serverEventSchema.parse({
			...event,
			referrer: "https://b.test/",
			click_id: true,
			test: true,
			visitor_id: "x",
		});
		expect(Object.keys(parsed).sort()).toEqual(
			["idempotency_key", "name", "site", "type", "user_id"].sort(),
		);
	});

	it("takes 1 to 100 events in a body", () => {
		const body = (n: number) => ({
			events: Array.from({ length: n }, () => event),
		});
		expect(serverEventsBodySchema.safeParse(body(0)).success).toBe(false);
		expect(serverEventsBodySchema.safeParse(body(1)).success).toBe(true);
		expect(serverEventsBodySchema.safeParse(body(100)).success).toBe(true);
		expect(serverEventsBodySchema.safeParse(body(101)).success).toBe(false);
	});

	it("lists every field the event of /api/event does not, with a reason", () => {
		const fields = Object.keys(serverEventSchema.shape).filter(
			(key) => !(key in EVENT_FIELD_STORAGE),
		);
		expect(fields.sort()).toEqual(
			Object.keys(SERVER_EVENT_FIELD_STORAGE).sort(),
		);
		const poisoned: Record<string, unknown> = {
			user_id: { ...event, user_id: "\u0000" },
		};
		for (const [field, entry] of Object.entries(SERVER_EVENT_FIELD_STORAGE)) {
			expect(entry.why.length, field).toBeGreaterThan(20);
			if ((entry.status as string) !== "checked") continue;
			expect(ok(poisoned[field]), field).toBe(false);
		}
		// Listed with the event of /api/event since #83, and refused here too.
		expect(EVENT_FIELD_STORAGE.user_id.status).toBe("checked");
		expect(ok(poisoned.user_id)).toBe(false);
	});
});

describe("the time window", () => {
	const now = new Date("2026-12-09T12:00:00.000Z");
	const at = (ms: number) => new Date(now.getTime() + ms).toISOString();

	it("keeps a client time at the clock and at exactly 24 hours before it", () => {
		expect(serverEventTime(at(0), now).toISOString()).toBe(at(0));
		expect(serverEventTime(at(-86_400_000), now).toISOString()).toBe(
			at(-86_400_000),
		);
		expect(serverEventTime(at(-3_600_000), now).toISOString()).toBe(
			at(-3_600_000),
		);
	});

	it("replaces a time one millisecond older than the window with the clock", () => {
		expect(serverEventTime(at(-86_400_001), now)).toEqual(now);
		expect(serverEventTime("2001-01-01T00:00:00Z", now)).toEqual(now);
	});

	it("replaces a time one millisecond ahead of the clock with the clock", () => {
		expect(serverEventTime(at(1), now)).toEqual(now);
		expect(serverEventTime("2099-01-01T00:00:00Z", now)).toEqual(now);
	});

	it("reads an offset, and gives the clock for no time", () => {
		expect(
			serverEventTime("2026-12-09T12:30:00+01:00", now).toISOString(),
		).toBe("2026-12-09T11:30:00.000Z");
		expect(serverEventTime(undefined, now)).toEqual(now);
	});
});

describe("isUserId (#79)", () => {
	it("takes what the user id of a server event takes, and nothing else", () => {
		for (const value of [
			"acct_1",
			"a",
			"x".repeat(MAX_USER_ID_LENGTH),
			"名前",
		]) {
			expect(isUserId(value), value).toBe(true);
			expect(ok({ ...event, user_id: value }), value).toBe(true);
		}
		for (const value of [
			"",
			"x".repeat(MAX_USER_ID_LENGTH + 1),
			"a\u0000b",
			"a\nb",
			"\ud800",
			5,
			null,
		]) {
			expect(isUserId(value), String(value)).toBe(false);
			expect(ok({ ...event, user_id: value }), String(value)).toBe(false);
		}
	});
});
