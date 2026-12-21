// @vitest-environment jsdom
import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { SetupSite } from "@/lib/onboarding";
import { Install } from "./install";
import { instructions } from "./instructions";

const site: SetupSite = {
	id: crypto.randomUUID(),
	slug: "paper-shop",
	hostnames: ["shop.example", "www.shop.example"],
	site_key: `mm_${"a".repeat(32)}`,
	settings: {
		analytics_mode: "privacy",
		require_consent: true,
		respect_gpc: true,
		allowed_params: [],
		excluded_paths: ["/private/*", "/a&b"],
		identity_mode: "cookieless",
	},
};
const origin = "https://metrics.example";
const preview = () => document.querySelector("pre")?.textContent;
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

it("starts with the site installation prompt and copies just the selected text", async () => {
	const writeText = vi.fn().mockResolvedValue(undefined);
	vi.stubGlobal("navigator", { clipboard: { writeText } });
	render(<Install site={site} />);
	expect(
		screen.getByRole("button", { name: "Agent", pressed: true }),
	).toBeTruthy();
	expect(preview()).toContain(window.location.origin);
	expect(preview()).toContain(site.site_key);
	fireEvent.click(screen.getByText("Copy prompt"));
	await screen.findByText("Copied.");
	expect(writeText).toHaveBeenCalledWith(preview());
	fireEvent.click(screen.getByText("Manual"));
	expect(screen.queryByText("Copied.")).toBeNull();
	expect(preview()).toContain("data-require-consent");
	expect(screen.getByText(/consent\(true\)/)).toBeTruthy();
	expect(screen.getByText(/consent\(false\)/)).toBeTruthy();
	writeText.mockRejectedValueOnce(new Error("blocked"));
	fireEvent.click(screen.getByText("Copy snippet"));
	await screen.findByText(/Clipboard unavailable/);
	expect(writeText).toHaveBeenLastCalledWith(preview());
	fireEvent.click(screen.getByText("CLI"));
	expect(preview()).toContain("pull --site paper-shop");
	expect(screen.getByText("METRICS_API_KEY")).toBeTruthy();
	fireEvent.click(screen.getByText("Copy commands"));
	await screen.findByText("Copied.");
	expect(writeText).toHaveBeenLastCalledWith(preview());
});

it("offers read-only follow-ups without carrying over the tracker or unknown fields", () => {
	const extra = { ...site, name: "untrusted text", credentials: "never copy" };
	render(<Install site={extra} />);
	const select = screen.getByLabelText("Agent task") as HTMLSelectElement;
	expect(select.options).toHaveLength(6);
	for (const option of Array.from(select.options).slice(1)) {
		fireEvent.change(select, { target: { value: option.value } });
		expect(preview()).toContain(site.slug);
		expect(preview()).toContain("read");
		expect(preview()).toContain("untrusted");
		expect(preview()).not.toContain(site.site_key);
		expect(preview()).not.toMatch(/untrusted text|never copy/);
	}
});

function ready(input: SetupSite = site, server = origin) {
	const result = instructions(input, server);
	if ("problem" in result) throw new Error("Missing instructions");
	return result;
}

it("uses the current collection choices independently and encodes HTML attributes", () => {
	for (const require_consent of [true, false]) {
		for (const respect_gpc of [true, false]) {
			const { snippet } = ready({
				...site,
				settings: { ...site.settings, require_consent, respect_gpc },
			});
			const tag = new DOMParser()
				.parseFromString(snippet, "text/html")
				.querySelector("script");
			expect(tag?.src).toBe(`${origin}/script.js`);
			expect(tag?.getAttribute("data-site")).toBe(site.site_key);
			expect(tag?.getAttribute("referrerpolicy")).toBe("no-referrer");
			expect(tag?.getAttribute("data-exclude")).toBe("/private/*,/a&b");
			expect(snippet).toContain("/a&amp;b");
			expect(tag?.hasAttribute("data-require-consent")).toBe(require_consent);
			expect(tag?.getAttribute("data-respect-gpc") === "false").toBe(
				!respect_gpc,
			);
		}
	}
});

it("keeps the existing site and uses a private, least-privilege handoff", () => {
	const { prompts, commands } = ready();
	const install = prompts["Install tracking"];
	for (const value of [
		site.slug,
		...site.hostnames,
		origin,
		site.site_key,
		"Privacy",
		"Global Privacy Control",
		"consent",
		"METRICS_API_KEY",
		"METRICS_URL",
		"read",
		"approval",
		"untrusted",
	]) {
		expect(install).toContain(value);
	}
	expect(install).not.toContain("/private/");
	expect(commands).toContain("pull --site paper-shop");
	expect(prompts["Review the last 30 days"]).toContain("--conversions");
	expect(install).toContain("data-site");
	expect(install).toContain("read-only");
	expect(install).toContain("Declare");
	expect(commands).toContain("validate");
	expect(commands).toContain("plan --json");
	expect(commands).not.toMatch(/apply|setup|keys create|METRICS_API_KEY=/);
	expect(prompts["Investigate a revenue drop"]).toContain("sales show");
	const extended = ready({
		...site,
		settings: { ...site.settings, analytics_mode: "extended" },
	});
	expect(extended.prompts["Investigate a revenue drop"]).toContain(
		"query revenue",
	);
});

it.each([
	"http://localhost:3210",
	"http://127.0.0.1:3210",
	"http://[::1]:3210",
])("accepts loopback %s", (server) => {
	expect(ready(site, server).snippet).toContain(`${server}/script.js`);
});

it.each([
	"http://remote.example",
	"http://localhost.example",
	"https://name@host.example",
	"https://host.example/path",
	'https://a"b.example',
	"https://host.example?query",
	"file:///tmp",
	"null",
])("rejects unsafe collector %s", (server) => {
	expect(instructions(site, server)).toHaveProperty("problem");
	expect(instructions(site, server)).not.toHaveProperty("mcp");
});

it.each([
	{ id: "bad; command" },
	{ slug: "bad; command" },
	{ hostnames: ["ok.example", "bad\ncommand"] },
	{ hostnames: [] },
	{ site_key: `${site.site_key}" defer="` },
	{ settings: { ...site.settings, require_consent: null } },
	{ settings: { ...site.settings, identity_mode: "persistent" as const } },
	{ settings: { ...site.settings, excluded_paths: ["/a,b"] } },
	{ settings: { ...site.settings, excluded_paths: ['/a"><script>'] } },
])("withholds unsafe or incomplete instructions (%#)", (patch) => {
	const guide = instructions({ ...site, ...patch }, origin);
	expect(guide).toHaveProperty("problem");
	expect(guide).not.toHaveProperty("mcp");
});

it("keeps reports available when the tracker needs a separate cookie setup", () => {
	render(
		<Install
			site={{
				...site,
				settings: {
					...site.settings,
					identity_mode: "persistent",
					analytics_mode: "extended",
				},
			}}
		/>,
	);
	expect(screen.getByText(/same-origin HTTPS/)).toBeTruthy();
	expect(screen.queryByText("Copy prompt")).toBeNull();
	const select = screen.getByLabelText("Agent task") as HTMLSelectElement;
	fireEvent.change(select, { target: { value: select.options[3]?.value } });
	expect(preview()).toContain("query overview");
});

// Supply a version flag as the CLI so no real CLI or credentials can be reached.
it("stops the entire CLI sequence before a missing or misdirected handoff", () => {
	const { commands } = ready();
	const run = (env: Record<string, string | undefined>) =>
		spawnSync("/bin/sh", ["-c", commands], {
			env: {
				NODE_ENV: "test",
				PATH: dirname(process.execPath),
				FOLKSTATS_CLI: "--version",
				...env,
			},
			encoding: "utf8",
		});
	const pair = { METRICS_URL: origin, METRICS_API_KEY: "synthetic" };
	for (const values of [
		{ METRICS_URL: origin },
		{ METRICS_API_KEY: "synthetic" },
		{ ...pair, METRICS_API_KEY: " " },
		{ ...pair, METRICS_URL: "https://another.example" },
	]) {
		const result = run(values);
		expect(result.status).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr).not.toContain("synthetic");
	}
	const success = run(pair);
	expect(success.status).toBe(0);
	expect(success.stdout).toBe(`${process.version}\n`.repeat(3));
});

it("matches approved Extended parameters, keeps them out of prompts and rejects unsafe lists", () => {
	const settings = {
		...site.settings,
		analytics_mode: "extended" as const,
		allowed_params: ["ref_code"],
	};
	const guide = ready({ ...site, settings });
	expect(guide.snippet).toContain('data-params="ref_code"');
	expect(guide.prompts["Install tracking"]).toContain("data-params");
	expect(guide.prompts["Install tracking"]).not.toContain("ref_code");
	expect(
		instructions(
			{ ...site, settings: { ...settings, allowed_params: ['bad" onload='] } },
			origin,
		),
	).toHaveProperty("problem");
});
it("keeps read-only CLI access available when the tracker needs a separate setup", () => {
	render(
		<Install
			site={{
				...site,
				settings: {
					...site.settings,
					identity_mode: "persistent",
					analytics_mode: "extended",
				},
			}}
		/>,
	);
	fireEvent.click(screen.getByText("CLI"));
	expect(preview()).toContain("pull --site paper-shop");
});
it("keeps the complete prompt behind a preview", () => {
	render(<Install site={site} />);
	expect(document.querySelector("pre")?.closest("details")?.open).toBe(false);
});

it("copies the MCP configuration and finish prompt separately", async () => {
	const writeText = vi.fn().mockResolvedValue(undefined);
	vi.stubGlobal("navigator", { clipboard: { writeText } });
	render(<Install site={site} />);
	fireEvent.click(screen.getByRole("button", { name: "MCP" }));
	expect(screen.queryByLabelText("Agent task")).toBeNull();
	expect(screen.getByRole("heading", { name: "Finish setup" })).toBeTruthy();
	expect(screen.getByText("METRICS_API_KEY")).toBeTruthy();
	const { mcp } = ready(site, window.location.origin);
	const summary = screen.getByText("MCP configuration");
	expect(summary.closest("details")?.open).toBe(false);
	expect(screen.getByText("Preview prompt").closest("details")?.open).toBe(
		false,
	);
	fireEvent.click(screen.getByText("Copy prompt"));
	await screen.findByText("Copied.");
	expect(writeText).toHaveBeenLastCalledWith(mcp.prompt);
	fireEvent.click(summary);
	fireEvent.click(screen.getByText("Copy configuration"));
	await screen.findAllByText("Copied.");
	expect(writeText).toHaveBeenLastCalledWith(mcp.configuration);
});

it("limits MCP to one site and keeps private inputs out of the host and agent text", () => {
	const extra = {
		...site,
		name: "untrusted text",
		credentials: "never copy",
		settings: {
			...site.settings,
			analytics_mode: "extended" as const,
			allowed_params: ["ref_code"],
		},
	};
	const { prompt, configuration } = ready(extra).mcp;
	expect(JSON.parse(configuration)).toEqual({
		mcpServers: {
			folkstats: {
				command: "node",
				args: ["/absolute/path/to/folkstats/apps/mcp/dist/main.js"],
				env: { METRICS_SITE_ID: site.id, METRICS_URL: origin },
			},
		},
	});
	for (const text of [configuration, prompt]) {
		expect(text).not.toMatch(
			/METRICS_API_KEY|untrusted text|never copy|ref_code|\/private\/|\/a&b/,
		);
	}
	for (const hint of [
		origin,
		site.slug,
		...site.hostnames,
		"Extended",
		"read-only",
		"untrusted",
		"get_site",
		"consent",
		"withdrawal",
		"Global Privacy Control",
		"approval",
		"check_tracking",
		"get_overview",
		"get_funnel",
		"preview_goal",
		"preview_funnel",
		"empty plan",
		"seven-day funnel",
		"setup_enabled",
		"can_confirm",
		"confirm_setup",
		"preview ID",
		"synthetic",
	])
		expect(prompt).toContain(hint);
});

it("never offers an MCP install prompt or config when tracker settings need review", () => {
	render(
		<Install
			site={{ ...site, settings: { ...site.settings, require_consent: null } }}
		/>,
	);
	fireEvent.click(screen.getByRole("button", { name: "MCP" }));
	expect(screen.getByRole("alert").textContent).toContain("Privacy & consent");
	expect(screen.queryByText("Copy prompt")).toBeNull();
	expect(screen.queryByText("Copy configuration")).toBeNull();
});
