import { createRoute, z } from "@hono/zod-openapi";
import { describe, expect, it } from "vitest";
import {
	buildOpenApiDocument,
	checkOpenApi,
	readCommittedDocument,
	renderOpenApiDocument,
	STALE_MESSAGE,
} from "./openapi.js";

describe("the committed OpenAPI document", () => {
	it("matches the one generated from the routes", () => {
		// The same comparison as `pnpm openapi:check`. When this fails, run
		// `pnpm openapi:generate` and commit apps/server/openapi.json.
		const result = checkOpenApi();
		expect(result.message).toBe("");
		expect(result.ok).toBe(true);
	});

	it("describes GET /health, POST /api/event and GET /api/event", () => {
		const doc = buildOpenApiDocument() as {
			openapi: string;
			paths: Record<
				string,
				Record<string, { responses: Record<string, unknown> }>
			>;
			components: { schemas: Record<string, unknown> };
		};
		expect(doc.openapi).toBe("3.1.0");
		expect(Object.keys(doc.paths).sort()).toEqual([
			"/api/event",
			"/health",
			"/v1/auth/session",
			"/v1/auth/sign-in",
			"/v1/auth/sign-out",
			"/v1/claim",
			"/v1/doctor/one-address",
			"/v1/drops",
			"/v1/email/digest",
			"/v1/email/sales/{token}",
			"/v1/email/setup",
			"/v1/email/status",
			"/v1/events",
			"/v1/identify",
			"/v1/identify-secrets/check",
			"/v1/integrations/polar/{id}/{mode}",
			"/v1/integrations/stripe/{site}",
			"/v1/jobs",
			"/v1/keys",
			"/v1/keys/{id}",
			"/v1/migrations",
			"/v1/page-requests",
			"/v1/revenue",
			"/v1/search-console/oauth/callback",
			"/v1/sites",
			"/v1/sites/summary",
			"/v1/sites/{id}",
			"/v1/sites/{id}/actors/delete",
			"/v1/sites/{id}/actors/exclude",
			"/v1/sites/{id}/bots",
			"/v1/sites/{id}/daily-sales",
			"/v1/sites/{id}/drops",
			"/v1/sites/{id}/email/preview-sale",
			"/v1/sites/{id}/funnels",
			"/v1/sites/{id}/funnels/{slug}",
			"/v1/sites/{id}/history",
			"/v1/sites/{id}/history/{import_id}",
			"/v1/sites/{id}/history/{import_id}/activate",
			"/v1/sites/{id}/history/{import_id}/chunks",
			"/v1/sites/{id}/history/{import_id}/rollback",
			"/v1/sites/{id}/history/{import_id}/verify",
			"/v1/sites/{id}/hostnames",
			"/v1/sites/{id}/identify-secret",
			"/v1/sites/{id}/invariants",
			"/v1/sites/{id}/markers",
			"/v1/sites/{id}/markers/deliver",
			"/v1/sites/{id}/markers/{marker}",
			"/v1/sites/{id}/pin",
			"/v1/sites/{id}/polar",
			"/v1/sites/{id}/polar/{mode}",
			"/v1/sites/{id}/privacy-notice",
			"/v1/sites/{id}/privacy-review",
			"/v1/sites/{id}/query/actors",
			"/v1/sites/{id}/query/breakdown",
			"/v1/sites/{id}/query/buyer-paths",
			"/v1/sites/{id}/query/funnel",
			"/v1/sites/{id}/query/journey",
			"/v1/sites/{id}/query/live",
			"/v1/sites/{id}/query/marker-comparison",
			"/v1/sites/{id}/query/purchase-time",
			"/v1/sites/{id}/query/revenue/breakdown",
			"/v1/sites/{id}/query/revenue/reconcile",
			"/v1/sites/{id}/query/revenue/rows",
			"/v1/sites/{id}/query/revenue/timeseries",
			"/v1/sites/{id}/query/revenue/totals",
			"/v1/sites/{id}/query/search-console",
			"/v1/sites/{id}/query/timeseries",
			"/v1/sites/{id}/query/totals",
			"/v1/sites/{id}/query/traffic",
			"/v1/sites/{id}/revenue/recompute",
			"/v1/sites/{id}/revenue/states",
			"/v1/sites/{id}/search-console",
			"/v1/sites/{id}/search-console/backfill",
			"/v1/sites/{id}/search-console/oauth",
			"/v1/sites/{id}/search-console/oauth/cancel",
			"/v1/sites/{id}/search-console/oauth/confirm",
			"/v1/sites/{id}/search-console/oauth/start",
			"/v1/sites/{id}/search-console/preview",
			"/v1/sites/{id}/search-console/refresh",
			"/v1/sites/{id}/search-console/sync",
			"/v1/sites/{id}/search-console/terms",
			"/v1/sites/{id}/silence",
			"/v1/sites/{id}/stripe",
			"/v1/sites/{id}/stripe/{mode}",
			"/v1/sites/{id}/tracking-plan",
			"/v1/sites/{id}/traffic-override",
			"/v1/sites/{id}/traffic-override/decision",
			"/v1/sites/{id}/traffic-rules",
			"/v1/sites/{id}/traits/prune",
		]);
		expect(Object.keys(doc.paths["/api/event"] ?? {}).sort()).toEqual([
			"get",
			"options",
			"post",
		]);
		// The ids of a page (#54).
		expect(Object.keys(doc.paths["/api/event"]?.get?.responses ?? {})).toEqual([
			"200",
			"400",
			"403",
			"500",
		]);
		expect(Object.keys(doc.paths["/api/event"]?.post?.responses ?? {})).toEqual(
			["202"],
		);
		expect(
			Object.keys(doc.paths["/api/event"]?.options?.responses ?? {}),
		).toEqual(["204"]);
		// The one event schema from packages/core is the documented body.
		expect(Object.keys(doc.components.schemas)).toContain("Event");
		expect(
			JSON.stringify(
				(doc.paths["/api/event"]?.post as { requestBody?: unknown })
					?.requestBody,
			),
		).toContain("#/components/schemas/Event");
		// The walking skeleton's all-sites count went with the Sites page (#118).
		expect(doc.paths["/v1/query/totals"]).toBeUndefined();
		expect(Object.keys(doc.paths["/health"] ?? {})).toEqual(["get"]);
		expect(
			Object.keys(doc.paths["/health"]?.get?.responses ?? {}).sort(),
		).toEqual(["200", "500", "503"]);
		expect(Object.keys(doc.components.schemas)).toContain("ErrorResponse");
	});

	it("lists a route because it is defined, with no second place to add it", () => {
		const doc = buildOpenApiDocument((app) => {
			app.openapi(
				createRoute({
					method: "get",
					path: "/__test/added",
					responses: {
						200: {
							description: "ok",
							content: {
								"application/json": { schema: z.object({ ok: z.boolean() }) },
							},
						},
					},
				}),
				(c) => c.json({ ok: true }, 200),
			);
		}) as { paths: Record<string, unknown> };
		expect(Object.keys(doc.paths).sort()).toEqual([
			"/__test/added",
			"/api/event",
			"/health",
			"/v1/auth/session",
			"/v1/auth/sign-in",
			"/v1/auth/sign-out",
			"/v1/claim",
			"/v1/doctor/one-address",
			"/v1/drops",
			"/v1/email/digest",
			"/v1/email/sales/{token}",
			"/v1/email/setup",
			"/v1/email/status",
			"/v1/events",
			"/v1/identify",
			"/v1/identify-secrets/check",
			"/v1/integrations/polar/{id}/{mode}",
			"/v1/integrations/stripe/{site}",
			"/v1/jobs",
			"/v1/keys",
			"/v1/keys/{id}",
			"/v1/migrations",
			"/v1/page-requests",
			"/v1/revenue",
			"/v1/search-console/oauth/callback",
			"/v1/sites",
			"/v1/sites/summary",
			"/v1/sites/{id}",
			"/v1/sites/{id}/actors/delete",
			"/v1/sites/{id}/actors/exclude",
			"/v1/sites/{id}/bots",
			"/v1/sites/{id}/daily-sales",
			"/v1/sites/{id}/drops",
			"/v1/sites/{id}/email/preview-sale",
			"/v1/sites/{id}/funnels",
			"/v1/sites/{id}/funnels/{slug}",
			"/v1/sites/{id}/history",
			"/v1/sites/{id}/history/{import_id}",
			"/v1/sites/{id}/history/{import_id}/activate",
			"/v1/sites/{id}/history/{import_id}/chunks",
			"/v1/sites/{id}/history/{import_id}/rollback",
			"/v1/sites/{id}/history/{import_id}/verify",
			"/v1/sites/{id}/hostnames",
			"/v1/sites/{id}/identify-secret",
			"/v1/sites/{id}/invariants",
			"/v1/sites/{id}/markers",
			"/v1/sites/{id}/markers/deliver",
			"/v1/sites/{id}/markers/{marker}",
			"/v1/sites/{id}/pin",
			"/v1/sites/{id}/polar",
			"/v1/sites/{id}/polar/{mode}",
			"/v1/sites/{id}/privacy-notice",
			"/v1/sites/{id}/privacy-review",
			"/v1/sites/{id}/query/actors",
			"/v1/sites/{id}/query/breakdown",
			"/v1/sites/{id}/query/buyer-paths",
			"/v1/sites/{id}/query/funnel",
			"/v1/sites/{id}/query/journey",
			"/v1/sites/{id}/query/live",
			"/v1/sites/{id}/query/marker-comparison",
			"/v1/sites/{id}/query/purchase-time",
			"/v1/sites/{id}/query/revenue/breakdown",
			"/v1/sites/{id}/query/revenue/reconcile",
			"/v1/sites/{id}/query/revenue/rows",
			"/v1/sites/{id}/query/revenue/timeseries",
			"/v1/sites/{id}/query/revenue/totals",
			"/v1/sites/{id}/query/search-console",
			"/v1/sites/{id}/query/timeseries",
			"/v1/sites/{id}/query/totals",
			"/v1/sites/{id}/query/traffic",
			"/v1/sites/{id}/revenue/recompute",
			"/v1/sites/{id}/revenue/states",
			"/v1/sites/{id}/search-console",
			"/v1/sites/{id}/search-console/backfill",
			"/v1/sites/{id}/search-console/oauth",
			"/v1/sites/{id}/search-console/oauth/cancel",
			"/v1/sites/{id}/search-console/oauth/confirm",
			"/v1/sites/{id}/search-console/oauth/start",
			"/v1/sites/{id}/search-console/preview",
			"/v1/sites/{id}/search-console/refresh",
			"/v1/sites/{id}/search-console/sync",
			"/v1/sites/{id}/search-console/terms",
			"/v1/sites/{id}/silence",
			"/v1/sites/{id}/stripe",
			"/v1/sites/{id}/stripe/{mode}",
			"/v1/sites/{id}/tracking-plan",
			"/v1/sites/{id}/traffic-override",
			"/v1/sites/{id}/traffic-override/decision",
			"/v1/sites/{id}/traffic-rules",
			"/v1/sites/{id}/traits/prune",
		]);
	});

	it("describes the summary and the pin, with the access note and the reason there is no visitor total", () => {
		const doc = buildOpenApiDocument() as {
			paths: Record<
				string,
				Record<
					string,
					{ description: string; responses: Record<string, unknown> }
				>
			>;
			components: { schemas: Record<string, { properties?: object }> };
		};
		const summary = doc.paths["/v1/sites/summary"]?.get;
		expect(summary?.description).toContain("Needs the owner's session");
		expect(summary?.description).toContain("no visitor total across sites");
		expect(summary?.description).toContain("Pinned sites come first");
		expect(summary?.description).toContain("whole hours of the clock in UTC");
		expect(Object.keys(summary?.responses ?? {}).sort()).toEqual([
			"200",
			"400",
			"401",
			"403",
			"500",
			"503",
			"504",
		]);
		// The answer has no visitor total, and the schema says why.
		const totals = (
			doc.components.schemas.SitesSummary as {
				properties: { totals: { properties: object; description: string } };
			}
		).properties.totals;
		expect(Object.keys(totals.properties)).toEqual([
			"pageviews",
			"previous_pageviews",
		]);
		expect(totals.description).toContain("counted twice");
		for (const method of ["put", "delete"]) {
			const pin = doc.paths["/v1/sites/{id}/pin"]?.[method];
			expect(pin?.description).toContain("Needs the owner's session");
			expect(pin?.description).toContain("not a setting");
			expect(Object.keys(pin?.responses ?? {}).sort()).toEqual([
				"200",
				"400",
				"401",
				"403",
				"404",
				"500",
			]);
		}
		// The form of the Sites page (#147). The same path and rules, by the
		// method a form has, and a 303 back to the page for a form.
		const post = doc.paths["/v1/sites/{id}/pin"]?.post as
			| {
					description: string;
					responses: Record<string, unknown>;
					requestBody?: { content: Record<string, unknown> };
			  }
			| undefined;
		expect(post?.description).toContain("Needs the owner's session");
		expect(post?.description).toContain("not a setting");
		expect(post?.description).toContain("csrf_token");
		expect(Object.keys(post?.requestBody?.content ?? {}).sort()).toEqual([
			"application/json",
			"application/x-www-form-urlencoded",
		]);
		expect(Object.keys(post?.responses ?? {}).sort()).toEqual([
			"200",
			"303",
			"400",
			"401",
			"403",
			"404",
			"500",
		]);
	});

	it("describes the four site routes, with their errors and the plain statements about access", () => {
		const doc = buildOpenApiDocument() as {
			paths: Record<
				string,
				Record<
					string,
					{ description: string; responses: Record<string, unknown> }
				>
			>;
			components: { schemas: Record<string, unknown> };
		};
		const codes = (path: string, method: string) =>
			Object.keys(doc.paths[path]?.[method]?.responses ?? {}).sort();
		expect(Object.keys(doc.paths["/v1/sites"] ?? {}).sort()).toEqual([
			"get",
			"post",
		]);
		expect(Object.keys(doc.paths["/v1/sites/{id}"] ?? {}).sort()).toEqual([
			"get",
			"patch",
		]);
		expect(codes("/v1/sites", "post")).toEqual([
			"201",
			"400",
			"401",
			"403",
			"409",
			"500",
		]);
		expect(codes("/v1/sites", "get")).toEqual([
			"200",
			"400",
			"401",
			"403",
			"500",
		]);
		expect(codes("/v1/sites/{id}", "get")).toEqual([
			"200",
			"400",
			"401",
			"403",
			"404",
			"500",
		]);
		expect(codes("/v1/sites/{id}", "patch")).toEqual([
			"200",
			"400",
			"401",
			"403",
			"404",
			"409",
			"500",
		]);
		for (const [path, method] of [
			["/v1/sites", "post"],
			["/v1/sites", "get"],
			["/v1/sites/{id}", "get"],
			["/v1/sites/{id}", "patch"],
		] as const) {
			const text = doc.paths[path]?.[method]?.description ?? "";
			expect(text, `${method} ${path}`).toContain("Needs the owner's session");
			expect(text, `${method} ${path}`).toContain("CSRF token");
			expect(text, `${method} ${path}`).toContain(
				"is public and is not authentication",
			);
		}
		expect(Object.keys(doc.components.schemas)).toEqual(
			expect.arrayContaining(["Site", "CreateSite", "UpdateSite"]),
		);
		// The key is never a field a client can send.
		const create = JSON.stringify(doc.components.schemas.CreateSite);
		const update = JSON.stringify(doc.components.schemas.UpdateSite);
		expect(create).not.toContain("site_key");
		expect(update).not.toContain("site_key");
		expect(create).toContain('"additionalProperties":false');
	});
});

describe("the staleness check", () => {
	const generated = renderOpenApiDocument(buildOpenApiDocument());

	it("passes when the committed text is what the routes generate", () => {
		expect(checkOpenApi(generated, generated)).toEqual({
			ok: true,
			message: "",
		});
	});

	it("fails with a message that says what to run when the text differs", () => {
		const stale = generated.replace('"/health"', '"/healthz"');
		const result = checkOpenApi(stale, generated);
		expect(result.ok).toBe(false);
		expect(result.message).toBe(STALE_MESSAGE);
		expect(STALE_MESSAGE).toContain("pnpm openapi:generate");
	});

	it("fails when there is no committed file", () => {
		expect(checkOpenApi(null, generated).ok).toBe(false);
	});

	it("is not fooled by a file that differs only in its last newline", () => {
		expect(checkOpenApi(generated.trimEnd(), generated).ok).toBe(false);
	});
});

describe("rendering", () => {
	it("is the same for the same document whatever order its keys were made in", () => {
		const a = renderOpenApiDocument({
			b: 1,
			a: { d: [3, { y: 1, x: 2 }], c: 2 },
		});
		const b = renderOpenApiDocument({
			a: { c: 2, d: [3, { x: 2, y: 1 }] },
			b: 1,
		});
		expect(a).toBe(b);
		expect(a.endsWith("}\n")).toBe(true);
		expect(a.endsWith("\n\n")).toBe(false);
		expect(a.indexOf('"a"')).toBeLessThan(a.indexOf('"b"'));
	});

	it("generates the same text twice", () => {
		expect(renderOpenApiDocument(buildOpenApiDocument())).toBe(
			renderOpenApiDocument(buildOpenApiDocument()),
		);
	});

	it("is a committed file that exists", () => {
		expect(readCommittedDocument()).not.toBeNull();
	});

	it("describes the key routes, and the key's schema has no field for the key, its secret or its hash", () => {
		const doc = buildOpenApiDocument() as {
			paths: Record<string, Record<string, { description: string }>>;
			components: {
				schemas: Record<string, { properties?: Record<string, unknown> }>;
			};
		};
		expect(Object.keys(doc.paths["/v1/keys"] ?? {}).sort()).toEqual([
			"get",
			"post",
		]);
		expect(Object.keys(doc.paths["/v1/keys/{id}"] ?? {})).toEqual(["delete"]);
		expect(
			Object.keys(doc.paths["/v1/sites/{id}/identify-secret"] ?? {}),
		).toEqual(["post"]);
		expect(doc.paths["/v1/keys"]?.post?.description).toContain("No escalation");
		expect(doc.paths["/v1/keys"]?.get?.description).toContain(
			"never shows a key, its secret or its hash",
		);
		expect(
			Object.keys(doc.components.schemas.ApiKey?.properties ?? {}).sort(),
		).toEqual([
			"created_at",
			"created_by_key_id",
			"id",
			"last_used_at",
			"name",
			"revoked_at",
			"scopes",
			"site_id",
		]);
		expect(
			Object.keys(doc.components.schemas.CreatedApiKey?.properties ?? {}),
		).toContain("key");
	});
});
