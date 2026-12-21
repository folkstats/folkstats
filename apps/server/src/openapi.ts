import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { type App, createApp } from "./app.js";
import { createLogger } from "./log.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgKeyStore } from "./store/pg-key-store.js";
import { PgOwnerStore } from "./store/pg-owner-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import { createVisitorResolver } from "./visitors.js";

/**
 * The OpenAPI document is generated from the routes, which are defined with
 * zod schemas, and the result is committed as `apps/server/openapi.json`.
 * Nobody edits that file by hand. `pnpm openapi:generate` writes it and
 * `pnpm openapi:check` fails when it is stale. The unit test in
 * openapi.test.ts makes the same comparison.
 *
 * Biome does not check the file. It is generated text, and its key order and
 * line breaks are decided here, not by a formatter.
 */

export const STALE_MESSAGE =
	"apps/server/openapi.json does not match the routes. Run `pnpm openapi:generate` and commit the result.";

/** `mount` is for tests, which add a route that exists only in the test. */
export function buildOpenApiDocument(mount?: (app: App) => void): unknown {
	const store = new PgEventStore(new pg.Pool());
	const app = createApp({
		dashboardOrigin: "http://127.0.0.1:1",
		probes: { database: async () => true, dashboard: async () => true },
		version: "0.0.0",
		commit: "unknown",
		startedAt: new Date(0),
		logger: createLogger(() => {}),
		// The document is built from the routes. These stores are never called.
		store,
		sink: { add: () => false },
		sites: new PgSiteStore(new pg.Pool()),
		visitors: createVisitorResolver({ store }),
		owners: new PgOwnerStore(new pg.Pool()),
		keys: new PgKeyStore(new pg.Pool()),
		migrations: { carried: [], applied: async () => [] },
		// Checked when the routes are made, and never used for the document.
		encryptionKey: randomBytes(32).toString("hex"),
		script: "",
		...(mount === undefined ? {} : { mount }),
	});
	return app.getOpenAPI31Document({
		openapi: "3.1.0",
		info: {
			title: "Folkstats API",
			version: "1",
			description:
				"Generated from the server's routes. Every error uses the shape in ErrorResponse. Every answer carries an x-request-id header made by the server.",
		},
	});
}

function sortKeys(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortKeys);
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value as Record<string, unknown>)
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
				.map(([key, inner]) => [key, sortKeys(inner)]),
		);
	}
	return value;
}

/** Sorted keys, two spaces and one trailing newline, so the text is stable. */
export function renderOpenApiDocument(document: unknown): string {
	return `${JSON.stringify(sortKeys(document), null, 2)}\n`;
}

const COMMITTED = new URL("../openapi.json", import.meta.url);

/** The text of the committed file, or null when there is none. */
export function readCommittedDocument(): string | null {
	try {
		return readFileSync(COMMITTED, "utf8");
	} catch {
		return null;
	}
}

export function committedPath(): URL {
	return COMMITTED;
}

export function checkOpenApi(
	committed: string | null = readCommittedDocument(),
	generated: string = renderOpenApiDocument(buildOpenApiDocument()),
): { ok: boolean; message: string } {
	return committed === generated
		? { ok: true, message: "" }
		: { ok: false, message: STALE_MESSAGE };
}
