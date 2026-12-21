// The harness chooses stored kinds with marks sent by a site's backend.
// A public marker can choose bot, but cannot undo that choice (#255).
import { randomUUID } from "node:crypto";
import { expect, test } from "./fixtures.mjs";

test("traffic markers exercise each kind in reports (#255)", async ({
	stack,
}) => {
	const slug = `traffic-${randomUUID().slice(0, 8)}`;
	const host = `${slug}.test`;
	const post = async (path, body, headers = undefined) => {
		const response = await fetch(stack.origin + path, {
			method: "POST",
			headers: {
				...(headers ?? (await stack.headers())),
				"content-type": "application/json",
			},
			body: JSON.stringify(body),
		});
		expect(response.ok, `${path} ${response.status}`).toBe(true);
		return response.json();
	};
	const kinds = ["person", "agent", "crawler", "bot"];
	const actions = [...kinds, "internal"];
	const rules = actions.map((action) => ({
		name: action,
		action,
		server_marker: `run-${action}`,
	}));
	const site = await post("/v1/sites", {
		slug,
		name: "Traffic",
		hostnames: [host],
		settings: {
			analytics_mode: "extended",
			traffic_rules: [
				...rules,
				{ name: "public", action: "bot", marker: "run-bot" },
			],
		},
	});
	const { key } = await post("/v1/keys", {
		site_id: site.id,
		name: "Traffic test",
		scopes: ["ingest"],
	});
	const events = actions.map((action) => ({
		site: site.site_key,
		name: "signup",
		type: "event",
		user_id: `test-${action}`,
		idempotency_key: randomUUID(),
		marker: `run-${action}`,
	}));
	const answer = await post(
		"/v1/events",
		{ events },
		{ authorization: `Bearer ${key}` },
	);
	expect(answer).toMatchObject({ accepted: 4, refused: { internal: 1 } });
	for (const marker of ["run-bot", "run-agent", "run-person"]) {
		const res = await fetch(`${stack.origin}/api/event`, {
			method: "POST",
			headers: { "content-type": "text/plain", "user-agent": "Example/1" },
			body: JSON.stringify({
				site: site.site_key,
				type: "pageview",
				url: `https://${host}/`,
				marker,
			}),
		});
		expect(res.status).toBe(202);
	}
	const actors = async (kind) =>
		(
			await post(`/v1/sites/${site.id}/query/actors`, {
				range: { preset: "7d" },
				...(kind
					? { filters: [{ dimension: "kind", operator: "eq", value: kind }] }
					: {}),
			})
		).rows;
	await expect
		.poll(async () => (await actors("bot")).length, { timeout: 30000 })
		.toBe(2);
	for (const kind of kinds) {
		const rows = await actors(kind === "person" ? undefined : kind);
		expect(rows).toHaveLength(kind === "bot" ? 2 : 1);
		expect(rows.find((row) => row.type === "user")).toMatchObject({
			kind,
			actor: `test-${kind}`,
		});
		if (kind === "bot")
			expect(rows.find((row) => row.type === "visitor")).toMatchObject({
				kind: "bot",
				sessions: 1,
			});
	}
});
