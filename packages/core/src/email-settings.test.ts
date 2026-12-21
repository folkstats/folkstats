import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { emailGrantRevision, emailSettingsSchema } from "./email-settings.js";

it("compares enabled report access privately, ignoring order, disabled grants and limits (#22, #411)", () => {
	const a = randomUUID(),
		b = randomUUID(),
		site = randomUUID();
	const grant = emailSettingsSchema.parse({ digest: true, recipients: [a, b] });
	const revision = emailGrantRevision(site, grant);
	expect(emailGrantRevision(randomUUID(), grant)).not.toBe(revision);
	expect(revision).toMatch(/^[a-f0-9]{64}$/);
	expect(
		emailGrantRevision(site, {
			...grant,
			recipients: [b, a],
			daily_caps: { ...grant.daily_caps, digest: 2 },
		}),
	).toBe(revision);
	expect(
		emailGrantRevision(site, { ...grant, recipients: [a, randomUUID()] }),
	).not.toBe(revision);
	expect(emailGrantRevision(site, { ...grant, silence: true })).not.toBe(
		revision,
	);
	expect(emailGrantRevision(site, { ...grant, sales: "first" })).not.toBe(
		emailGrantRevision(site, { ...grant, sales: "every" }),
	);
	expect(emailGrantRevision(site, { ...grant, digest: false })).toBeUndefined();
	expect(
		emailGrantRevision(site, { ...grant, recipients: [] }),
	).toBeUndefined();
	const sales = { ...grant, sales: "every" as const };
	expect(emailGrantRevision(site, sales)).not.toBe(
		emailGrantRevision(site, { ...sales, sales_test: true }),
	);
	const section = { ...grant, digest_search: true };
	expect(emailGrantRevision(site, section)).not.toBe(revision);
	expect(
		emailGrantRevision(site, { ...section, digest: false, silence: true }),
	).toBe(emailGrantRevision(site, { ...grant, digest: false, silence: true }));
	expect(emailGrantRevision(site, null)).toBeUndefined();
});
