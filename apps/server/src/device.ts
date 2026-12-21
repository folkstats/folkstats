import Bowser from "bowser";

const browsers = new Map([
	["Chrome", "Chrome"],
	["Firefox", "Firefox"],
	["Safari", "Safari"],
	["Microsoft Edge", "Edge"],
	["Opera", "Opera"],
	["Samsung Internet for Android", "Samsung Internet"],
]);
const systems = ["Windows", "macOS", "iOS", "Linux", "Android", "Chrome OS"];
const devices = ["mobile", "desktop", "tablet"];
const unknown = {
	device: "unknown",
	browser: "unknown",
	os: "unknown",
	browserMajor: null,
	osMajor: null,
};
export interface ReducedAgent {
	device: string;
	browser: string;
	browserMajor: number | null;
	os: string;
	osMajor: number | null;
}

// Keep no build, patch, model, engine or release name. Windows reports NT.
function major(value: string | undefined) {
	const number = /^(?:NT )?([1-9][0-9]{0,2})(?:\.|$)/.exec(value ?? "");
	return number ? Number(number[1]) : null;
}

/** Only at session start. Pass no client hints. Never use a parser fallback
 * name as a report label, since a name can be part of the input. */
export function reduceAgent(agent: string): ReducedAgent {
	if (!agent || agent.length > 2048 || /\p{Cc}/u.test(agent))
		return { ...unknown };
	try {
		const parsed = Bowser.parse(agent);
		const browser = browsers.get(parsed.browser.name ?? "") ?? "unknown";
		const os = systems.find((s) => s === parsed.os.name) ?? "unknown";
		if (browser === "unknown" && os === "unknown") return { ...unknown };
		return {
			device: devices.find((d) => d === parsed.platform.type) ?? "unknown",
			browser,
			os,
			browserMajor:
				browser === "unknown" ? null : major(parsed.browser.version),
			osMajor: os === "unknown" ? null : major(parsed.os.version),
		};
	} catch {
		// Fail closed without logging a parser error that could quote the input.
		return { ...unknown };
	}
}
