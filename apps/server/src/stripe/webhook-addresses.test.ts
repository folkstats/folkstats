import { readFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { normalizeAddress } from "@folkstats/core";
import { describe, expect, it } from "vitest";
import { addressBucketKey } from "../ingest-limits.js";
import {
	STRIPE_WEBHOOK_ADDRESSES,
	STRIPE_WEBHOOK_ADDRESSES_CHECKED,
	STRIPE_WEBHOOK_ADDRESSES_SOURCE,
} from "./webhook-addresses.js";

/**
 * The list of addresses Stripe publishes for its webhook deliveries (#318).
 * It is an outside fact, so it is written in the repository with the page it
 * was read from and the date, and the notes hold the same list. Nothing here
 * reads the network.
 */

const notes = readFileSync(
	new URL("../../../../docs/stripe-notes.md", import.meta.url),
	"utf8",
);

describe("Stripe's published webhook addresses (#318)", () => {
	it("holds the 15 addresses, each once, each a globally routable IPv4 address in normal form", () => {
		expect(STRIPE_WEBHOOK_ADDRESSES).toHaveLength(15);
		expect(new Set(STRIPE_WEBHOOK_ADDRESSES).size).toBe(15);
		for (const address of STRIPE_WEBHOOK_ADDRESSES) {
			expect(isIPv4(address), address).toBe(true);
			expect(normalizeAddress(address), address).toBe(address);
			expect(addressBucketKey(address), address).toBe(address);
		}
	});

	it("says where and when it was read, and the notes hold the same list", () => {
		expect(STRIPE_WEBHOOK_ADDRESSES_SOURCE).toBe(
			"https://stripe.com/files/ips/ips_webhooks.txt",
		);
		expect(STRIPE_WEBHOOK_ADDRESSES_CHECKED).toMatch(/^\d{4}-\d{2}-\d{2}$/);
		const listed = /```text\n([\s\S]*?)```/.exec(
			notes.slice(notes.indexOf("## Bursts and addresses")),
		);
		expect(listed, "the list in the notes").not.toBeNull();
		expect((listed?.[1] ?? "").trim().split("\n")).toEqual([
			...STRIPE_WEBHOOK_ADDRESSES,
		]);
		expect(notes).toContain(
			`${STRIPE_WEBHOOK_ADDRESSES_SOURCE}, checked ${STRIPE_WEBHOOK_ADDRESSES_CHECKED}`,
		);
	});
});
