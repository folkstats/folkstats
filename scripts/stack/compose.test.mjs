// Check the effective Compose dependencies even when a missing gate would
// otherwise race an already-migrated database. No daemon or image needed.
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { compose, writeEnvFile } from "./harness.mjs";

const client = `${randomUUID()}.apps.googleusercontent.com`;
const secret = randomUUID();
let dir;
let services;
beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "mm-compose-"));
	const file = join(dir, "env");
	writeEnvFile(file, []);
	vi.stubEnv("METRICS_GOOGLE_CLIENT_ID", client);
	vi.stubEnv("METRICS_GOOGLE_CLIENT_SECRET", secret);
	const result = compose("mm-config-test", file, "config", "--format", "json");
	expect(result.status).toBe(0);
	// Never log the rendered config. Its environment contains credentials.
	services = JSON.parse(result.stdout).services;
});
afterAll(() => {
	vi.unstubAllEnvs();
	if (dir) rmSync(dir, { recursive: true, force: true });
});

it("requires a successful migration before the server starts", () => {
	const gate = services.server.depends_on?.migrate;
	expect(gate?.condition).toBe("service_completed_successfully");
	expect(gate.required).not.toBe(false);
	const database = services.migrate.depends_on?.postgres;
	expect(database?.condition).toBe("service_healthy");
	expect(database.required).not.toBe(false);
});

it("runs the same image once with only the database setting", () => {
	const job = services.migrate;
	expect(Boolean(job)).toBe(true);
	expect(job.image === services.server.image).toBe(true);
	expect(job.command).toEqual(["node", "dist/migrate.js"]);
	expect(Object.keys(job.environment)).toEqual(["METRICS_DATABASE_URL"]);
	expect(
		job.environment.METRICS_DATABASE_URL ===
			services.server.environment.METRICS_DATABASE_URL,
	).toBe(true);
	expect(job.restart).toBe("no");
	expect(job.healthcheck).toBeUndefined();
	expect(job.init).toBe(true);
	expect(job.cap_drop).toEqual(["ALL"]);
	expect(job.security_opt).toContain("no-new-privileges:true");
	expect(job.read_only).toBe(true);
});

it("supplies the Google web client only to the server (#508)", () => {
	const env = services.server.environment;
	expect(env.METRICS_GOOGLE_CLIENT_ID === client).toBe(true);
	expect(env.METRICS_GOOGLE_CLIENT_SECRET === secret).toBe(true);
	for (const [name, service] of Object.entries(services)) {
		if (name === "server") continue;
		const text = JSON.stringify(service);
		expect(text.includes(secret) || text.includes(client)).toBe(false);
	}
});
