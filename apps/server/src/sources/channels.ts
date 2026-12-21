/**
 * The seven channels of a session's source (#43), as they are stored and as
 * the query API (#13) names them. This is the one place the list is written.
 * The migration's check (`sessions_channel_known`) holds the same seven
 * names, and a test compares the two.
 *
 * What each one means is in "Sessions and sources" in
 * `docs/architecture.md`.
 */
export const CHANNELS = [
	"direct",
	"search",
	"social",
	"ai_assistant",
	"email",
	"paid",
	"referral",
] as const;

export type Channel = (typeof CHANNELS)[number];

/** True for one of the seven stored names. */
export function isChannel(value: unknown): value is Channel {
	return (
		typeof value === "string" && (CHANNELS as readonly string[]).includes(value)
	);
}
