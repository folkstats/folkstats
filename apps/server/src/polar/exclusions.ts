import { createHmac, randomBytes } from "node:crypto";

// On a shared organization every dedicated endpoint may receive a
// sibling's refunds. For at most four hours recognize a verified but
// out-of-scope order without retaining its ID, customer, product or tag.
// Losing this hint on restart or eviction costs a retry. Only a signed
// receipt in the database can ever allow money to be recorded.
export function exclusions() {
	const key = randomBytes(32);
	const lifetime = 4 * 60 * 60 * 1000;
	const held = new Map<string, { expires: number; timer: NodeJS.Timeout }>();
	const digest = (revision: string, id: string) =>
		createHmac("sha256", key)
			.update(revision)
			.update(":")
			.update(id)
			.digest("hex");
	const forget = (hash: string) => {
		clearTimeout(held.get(hash)?.timer);
		held.delete(hash);
	};
	return {
		note(revision: string, id: string) {
			const hash = digest(revision, id);
			forget(hash);
			if (held.size >= 4096) {
				const oldest = held.keys().next();
				if (!oldest.done) forget(oldest.value);
			}
			held.set(hash, {
				expires: Date.now() + lifetime,
				timer: setTimeout(() => forget(hash), lifetime).unref(),
			});
		},
		has(revision: string, id: string) {
			const hash = digest(revision, id);
			return (held.get(hash)?.expires ?? 0) > Date.now();
		},
	};
}
