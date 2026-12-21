import type { ActorRow } from "@/lib/api/server";

/** A channel of the tool's own rules (#45), one of a fixed list. */
export type Channel = NonNullable<ActorRow["first_source"]>["channel"];

/**
 * The words for each channel. A channel is a name from the tool's own rules
 * and never text a visitor wrote, so it is shown as these words. A source
 * beside it is a visitor's text and goes through VisitorText.
 */
export const CHANNEL_LABELS: Record<Channel, string> = {
	direct: "Direct",
	search: "Search",
	social: "Social",
	ai_assistant: "AI assistant",
	email: "Email",
	paid: "Paid",
	referral: "Referral",
};
