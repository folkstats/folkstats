import { createHmac, timingSafeEqual } from "node:crypto";

// https://polar.sh/docs/integrate/webhooks/delivery (2026-12-13).
// Only dedicated, newly issued Standard Webhooks endpoints. No fallback
// to the pre-September 8 legacy HMAC key or to the other mode.
export function polarKey(secret: string): Buffer | null {
	if (secret.length > 255 || !secret.startsWith("whsec_")) return null;
	const encoded = secret.slice(6),
		key = Buffer.from(encoded, "base64");
	return key.length >= 16 && key.toString("base64") === encoded ? key : null;
}

export function verifyPolar(
	headers: Headers,
	bytes: Uint8Array,
	key: Buffer,
	now: Date,
): boolean {
	const id = headers.get("webhook-id") ?? "";
	const stamp = headers.get("webhook-timestamp") ?? "";
	const signatures = headers.get("webhook-signature") ?? "";
	if (
		!/^[A-Za-z0-9_-]{1,128}$/.test(id) ||
		!/^\d{10}$/.test(stamp) ||
		signatures.length > 1024
	)
		return false;
	const expected = createHmac("sha256", key)
		.update(`${id}.${stamp}.`)
		.update(bytes)
		.digest();
	let match = false;
	for (const entry of signatures.split(" ")) {
		if (!/^v1,[A-Za-z0-9+/]{43}=$/.test(entry)) continue;
		const encoded = entry.slice(3),
			provided = Buffer.from(encoded, "base64");
		if (
			provided.toString("base64") === encoded &&
			timingSafeEqual(expected, provided)
		)
			match = true;
	}
	return (
		match && Math.abs(Math.floor(now.getTime() / 1000) - Number(stamp)) <= 300
	);
}
