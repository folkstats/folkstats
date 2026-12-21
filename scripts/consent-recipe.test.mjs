import { expect, it } from "vitest";
import { backend } from "../examples/recipes/backend.mjs";
import { connectConsent } from "../examples/recipes/spa/consent.js";

it("subscribes before late initialization, changes or withdrawal, and ignores other purposes (#409)", () => {
	let listener,
		state,
		gpc = false;
	const calls = [];
	const events = new EventTarget();
	const tool = {
		read: () => state,
		subscribe: (fn) => {
			listener = fn;
		},
	};
	connectConsent(
		tool,
		(choice) => calls.push(choice),
		events,
		() => gpc,
	);
	expect(calls).toEqual([false]);
	state = { marketing: "allow" };
	listener();
	expect(calls.at(-1)).toBe(false);
	state = { analytics: "allow" };
	listener();
	expect(calls.at(-1)).toBe(true);
	state = { analytics: "deny" };
	listener();
	expect(calls.at(-1)).toBe(false);
	state = { analytics: "allow" };
	gpc = true;
	listener();
	expect(calls.at(-1)).toBe(false);
	gpc = false;
	events.dispatchEvent(
		Object.assign(new Event("pageshow"), { persisted: true }),
	);
	expect(calls.at(-1)).toBe(true);
	tool.read = () => {
		throw new Error();
	};
	listener();
	expect(calls.at(-1)).toBe(false);
});

const allowed = {
	visit: true,
	account: true,
	payment: true,
	gpc: false,
	revision: 1,
};
const invoice = {
	id: "test-order",
	amount: 123,
	currency: "EUR",
	paidAt: new Date(),
};
function fixture(mode = "extended") {
	let choice;
	const calls = [];
	const app = backend({
		mode,
		userId: "buyer",
		current: () => choice,
		ingest: {
			pageRequest: (_, opts) => calls.push(["page", opts.consent]),
			identify: (_, id) => calls.push(["identify", id]),
			track: (event) => calls.push(["event", event.userId]),
		},
		revenue: { revenue: (r) => calls.push(["revenue", r.userId, r.livemode]) },
	});
	return {
		calls,
		app,
		choose: (record) => {
			choice = record;
		},
	};
}
const request = (gpc = false) =>
	new Request("https://shop.example/text", {
		headers: gpc ? { "sec-gpc": "1" } : {},
	});
it("checks independent backend-only events, identify and reported page permission, mode and GPC (#409)", async () => {
	const x = fixture();
	for (const permission of [
		undefined,
		{},
		{ ...allowed, gpc: true },
		{ ...allowed, gpc: undefined },
		{ ...allowed, visit: false, account: false },
	]) {
		x.choose(permission);
		await x.app.page(request());
		await x.app.event();
		await x.app.identify(request());
	}
	expect(x.calls).toEqual([]);
	x.choose({ ...allowed, account: false });
	await x.app.page(request());
	await x.app.event();
	await x.app.identify(request());
	expect(x.calls).toEqual([["page", true]]);
	x.choose(allowed);
	await x.app.page(request(true));
	await x.app.identify(request(true));
	await x.app.event(request(true));
	expect(x.calls).toEqual([["page", true]]);
	await x.app.identify(request());
	await x.app.event();
	expect(x.calls).toEqual([
		["page", true],
		["identify", "buyer"],
		["event", "buyer"],
	]);
	const privacy = fixture("privacy");
	privacy.choose(allowed);
	await privacy.app.page(request());
	await privacy.app.identify(request());
	await privacy.app.event();
	await privacy.app.checkout(request())(invoice, () => {});
	expect(privacy.calls).toEqual([["page", true]]);
});

it("settles every delayed payment while suppressing unauthorized, withdrawn or re-granted links (#409)", async () => {
	const x = fixture();
	let settled = 0;
	const pay = () => {
		settled++;
	};
	for (const [initial, later, gpc] of [
		[undefined, allowed],
		[allowed, undefined],
		[allowed, { ...allowed, payment: false }],
		[{ ...allowed, payment: false }, allowed],
		[allowed, { ...allowed, account: false }],
		[allowed, { ...allowed, revision: 2 }],
		[allowed, { ...allowed, gpc: true }],
		[allowed, allowed, true],
	]) {
		x.choose(initial);
		const callback = x.app.checkout(request(gpc));
		x.choose(later);
		await callback(invoice, pay);
	}
	expect(settled).toBe(8);
	expect(x.calls).toEqual([]);
	x.choose(allowed);
	await x.app.checkout(request())(invoice, pay);
	expect(settled).toBe(9);
	expect(x.calls).toEqual([["revenue", "buyer", false]]);
});

it("fails closed if the choice tool fails while wiring a change callback (#409)", () => {
	const calls = [];
	connectConsent(
		{
			read: () => ({ analytics: "allow" }),
			subscribe: (fn) => {
				fn();
				throw new Error();
			},
		},
		(choice) => calls.push(choice),
		new EventTarget(),
		() => false,
	);
	expect(calls).toEqual([false]);
});
it("never gates necessary settlement on the decision store or a failed optional report (#409)", async () => {
	let offline = false,
		paid = 0;
	const choices = () => {
		if (offline) throw new Error();
		return allowed;
	};
	const app = backend({
		mode: "extended",
		userId: "buyer",
		current: choices,
		revenue: {
			revenue() {
				throw new Error();
			},
		},
	});
	const settle = () => {
		paid++;
	};
	const callback = app.checkout(request());
	offline = true;
	await callback(invoice, settle);
	expect(paid).toBe(1);
	offline = false;
	await app.checkout(request())(invoice, settle);
	expect(paid).toBe(2);
});
