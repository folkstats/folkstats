import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CHANNELS, isChannel } from "./channels.js";

describe("the channels", () => {
	it("are the seven of #43, with the names that are stored", () => {
		expect([...CHANNELS]).toEqual([
			"direct",
			"search",
			"social",
			"ai_assistant",
			"email",
			"paid",
			"referral",
		]);
	});

	it("are the ones the migration's check allows", () => {
		const sql = readFileSync(
			new URL(
				"../../../../db/migrations/0007_session_sources.sql",
				import.meta.url,
			),
			"utf8",
		);
		const check =
			/sessions_channel_known check \(\s*channel in \(([^)]*)\)/.exec(sql);
		expect(check).not.toBeNull();
		const names = [...(check?.[1] ?? "").matchAll(/'([a-z_]+)'/g)].map(
			(match) => match[1],
		);
		expect(names).toEqual([...CHANNELS]);
	});

	it("are recognised by name only", () => {
		for (const channel of CHANNELS) expect(isChannel(channel)).toBe(true);
		for (const other of ["Search", "ai assistant", "", null, 3, "organic"]) {
			expect(isChannel(other)).toBe(false);
		}
	});
});
