import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { expect } from "./fixtures.mjs";

const fromMcp = createRequire(
	new URL("../apps/mcp/package.json", import.meta.url),
);
const { Client } = fromMcp("@modelcontextprotocol/client");
const { StdioClientTransport } = fromMcp("@modelcontextprotocol/client/stdio");

// Check the template before starting the trusted local build. Never execute
// a path from the page or pass owner credentials to its child process.
export async function connectMcp(
	template,
	origin,
	site,
	auth,
	setup,
	exercise,
) {
	const config = JSON.parse(template).mcpServers.folkstats;
	expect(config).toEqual({
		command: "node",
		args: ["/absolute/path/to/folkstats/apps/mcp/dist/main.js"],
		env: { METRICS_URL: origin, METRICS_SITE_ID: site.id },
	});
	const keys = `${origin}/v1/keys`;
	const made = await fetch(keys, {
		method: "POST",
		headers: { ...auth, "content-type": "application/json" },
		body: JSON.stringify({
			name: `Synthetic MCP ${setup ? "setup" : "review"}`,
			site_id: site.id,
			scopes: setup ? ["read", "manage"] : ["read"],
		}),
	});
	expect(made.status).toBe(201);
	const { id, key } = await made.json();
	const client = new Client({ name: "onboarding", version: "1" });
	try {
		const transport = new StdioClientTransport({
			command: process.execPath,
			args: [
				fileURLToPath(new URL("../apps/mcp/dist/main.js", import.meta.url)),
			],
			env: {
				...config.env,
				METRICS_API_KEY: key,
				...(setup ? { METRICS_MCP_SETUP: "true" } : {}),
			},
			stderr: "pipe",
		});
		await client.connect(transport);
		const { tools } = await client.listTools();
		expect(tools.some((t) => t.name === "confirm_setup")).toBe(setup);
		const prompt = await client.getPrompt({ name: "finish_setup" });
		expect(prompt.messages[0].content.text).toContain("get_site");
		const call = async (name, args = {}) => {
			const result = await client.callTool({ name, arguments: args });
			if (result.isError) throw new Error(`MCP failed at ${name}`);
			return result.structuredContent;
		};
		expect(await call("get_site")).toMatchObject({
			site_key: site.site_key,
			slug: site.slug,
			require_consent: true,
			setup_enabled: setup,
		});
		await exercise(call);
	} finally {
		try {
			await client.close();
		} finally {
			const removed = await fetch(`${keys}/${id}`, {
				method: "DELETE",
				headers: auth,
			});
			expect(removed.ok).toBe(true);
		}
	}
}

export async function setupMcp(call) {
	for (const [kind, args] of [
		["goal", { event: "signup" }],
		["funnel", { slug: "signup", path: "/pricing", event: "signup" }],
	]) {
		const preview = await call(`preview_${kind}`, args);
		expect(preview.can_confirm).toBe(true);
		expect(preview.proposed).toMatchObject(
			kind === "goal"
				? { only_if_empty: true, events: { signup: { conversion: true } } }
				: {
						slug: "signup",
						steps: [{ path: "/pricing" }, { event: "signup" }],
						window_days: 7,
					},
		);
		expect(
			await call("confirm_setup", { preview_id: preview.preview_id }),
		).toEqual({ created: kind });
	}
}

export async function verifyMcp(call) {
	expect(await call("check_tracking", { event: "signup" })).toMatchObject({
		pageviews: 1,
		custom_events: 1,
		event: { declared: true, conversion: true, count: 1 },
	});
	expect(await call("get_funnel", { slug: "signup" })).toMatchObject({
		steps: [1, 1],
		counting_unit: "session",
	});
	expect(await call("get_overview")).toMatchObject({
		visitors: expect.any(Number),
		range: "7d",
	});
}
