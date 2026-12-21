// The demo seed records this exact reason instead of running detection.
export const DEMO_BOT_REASON =
	"This synthetic session demonstrates a sign of automation.";

export function botReason(reason: string): string {
	return reason === DEMO_BOT_REASON ? "Simulated bot activity" : reason;
}
