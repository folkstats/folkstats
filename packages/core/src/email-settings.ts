import { createHash } from "node:crypto";
import { z } from "zod";

/** Public settings hold only opaque recipient IDs. No address or provider credential. */
const daily = z.int().min(1).max(1000);
export const emailSettingsSchema = z
	.object({
		recipients: z
			.array(z.uuid())
			.max(100)
			.refine(
				(ids) => new Set(ids).size === ids.length,
				"Name each recipient once.",
			),
		digest: z.boolean().default(false),
		digest_search: z
			.boolean()
			.default(false)
			.describe(
				"Allow public Google Search comparisons from completed imports in this site's weekly digest.",
			),
		digest_changes: z
			.boolean()
			.default(false)
			.describe(
				"Allow a comparison for a recorded change in this site's weekly digest.",
			),
		digest_weekday: z
			.int()
			.min(1)
			.max(7)
			.default(1)
			.describe(
				"Start the delivery day at noon UTC. Monday is 1 and Sunday is 7. A combined report uses the latest weekday selected by its sites.",
			),
		digest_mode: z
			.enum(["combined", "per_site"])
			.default("combined")
			.describe(
				"Combine authorized sites by recipient or deliver this site separately.",
			),
		sales: z
			.enum(["off", "first", "every"])
			.default("off")
			.describe(
				"Extended sites only. Choose first for the first payment per customer, every to include repeats and renewals, or off to disable sale notifications.",
			),
		sales_test: z
			.boolean()
			.default(false)
			.describe(
				"Also notify about test payments on an Extended site. Requires sale notifications.",
			),
		silence: z.boolean().default(false),
		silence_window_minutes: z
			.int()
			.min(5)
			.max(1440)
			.default(120)
			.describe(
				"Minutes without site activity before comparing the same local hours in both prior weeks.",
			),
		silence_threshold: z
			.int()
			.min(1)
			.max(10000)
			.default(5)
			.describe("Minimum stored events required in each comparison interval."),
		daily_caps: z
			.object({
				digest: daily.default(3),
				sale: daily.default(10),
				silence: daily.default(4),
			})
			.strict()
			.prefault({}),
	})
	.strict()
	.describe(
		"Grant enabled reports only to recipient IDs returned by email setup. An omitted switch is off. Set the whole section to null to revoke every grant.",
	);
export type EmailSettings = z.output<typeof emailSettingsSchema>;

/** This can exclude known nonreceiving destinations. Only an inbox owner can attest access. */
export const inboxSchema = z
	.email()
	.max(254)
	.refine((value) => {
		const domain = value.split("@")[1]?.toLowerCase() ?? "";
		return !/(^|\.)(?:example\.(?:com|org|net)|test|invalid|example|localhost|agent\.molted\.email)$/.test(
			domain,
		);
	}, "Use your own external inbox.");

/** A domain is case-insensitive. Only the recipient controls the local part. */
export function canonicalInbox(address: string) {
	return address.replace(/@.+$/, (domain) => domain.toLowerCase());
}
export const emailStatusSchema = z.object({
	configured: z.boolean(),
	state: z.enum(["ready", "unconfigured", "pending", "blocked", "unavailable"]),
	last_send_at: z.iso.datetime().nullable(),
	last_failure_at: z.iso.datetime().nullable(),
});
export const emailSetupResultSchema = z.object({
	state: z.enum([
		"takeover",
		"activation",
		"review",
		"unavailable",
		"accepted",
		"held",
		"failed",
	]),
	recipient_id: z.uuid().nullable(),
});

/** Only this boolean may appear in public notice drafts. */
export function emailDelivery(settings: EmailSettings | null | undefined) {
	return (
		!!settings?.recipients.length &&
		(settings.digest || settings.sales !== "off" || settings.silence)
	);
}

/** A private comparison input, never a draft field or proof of approval.
 * Include the site so shared recipient lists have different revisions. */
export function emailGrantRevision(
	siteId: string,
	settings: EmailSettings | null | undefined,
) {
	if (!settings || !emailDelivery(settings)) return undefined;
	// A new boolean digest section changes what recipients may learn only
	// while that report is on. Schedules, thresholds and caps do not.
	const sections = settings.digest
		? Object.entries(settings)
				.filter(([name, on]) => name.startsWith("digest_") && on === true)
				.map(([name]) => name)
				.sort()
		: [];
	return createHash("sha256")
		.update(
			JSON.stringify([
				siteId.toLowerCase(),
				settings.recipients.toSorted(),
				settings.digest,
				sections,
				settings.sales,
				settings.sales !== "off" && settings.sales_test,
				settings.silence,
			]),
		)
		.digest("hex");
}

export const silenceStatusSchema = z
	.object({
		state: z.enum([
			"active",
			"silent",
			"quiet",
			"not_enough_history",
			"disabled",
		]),
		as_of: z.iso.datetime(),
		last_event_at: z.iso.datetime().nullable(),
		window_minutes: z.int().min(5).max(1440),
		threshold: z.int().min(1).max(10000),
	})
	.refine((value) => {
		if (value.state !== "active") return true;
		if (!value.last_event_at) return false;
		const age = Date.parse(value.as_of) - Date.parse(value.last_event_at);
		return age >= 0 && age < value.window_minutes * 60000;
	});
export type SilenceStatus = z.output<typeof silenceStatusSchema>;
