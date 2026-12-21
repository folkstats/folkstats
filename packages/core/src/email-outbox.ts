import { z } from "zod";

/** Also the exact line allowed by the CLI's reduced sale preview. */
export const EMAIL_FOOTER = "Sent by Folkstats through Molted Email.";

export const MAIL_KINDS = ["sale", "silence", "digest", "test"] as const;
export type MailKind = (typeof MAIL_KINDS)[number];

/** No message content, grant, account, address or idempotency key. */
export const mailHealthSchema = z.array(
	z.object({
		site_id: z.uuid(),
		kind: z.enum(MAIL_KINDS),
		state: z.enum([
			"pending",
			"sending",
			"retry",
			"cap",
			"budget_unavailable",
			"budget_low",
			"approval",
			"uncertain",
			"failed",
		]),
		daily_cap: z.int().nonnegative().nullable(),
		count: z.int().positive(),
	}),
);
export type MailHealth = z.infer<typeof mailHealthSchema>[number];
