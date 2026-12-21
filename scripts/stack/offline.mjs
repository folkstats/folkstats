// The stack test owns the image tag. This separate project uses only
// local images. No service publishes a port or has an external route.
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { compose, sh, writeEnvFile } from "./harness.mjs";

export function offlineControl(dir, image) {
	const project = `mm-offline-${randomBytes(8).toString("hex")}`;
	const file = join(dir, "offline-env");
	const override = join(dir, "offline.yml");
	writeEnvFile(file, [`METRICS_IMAGE=${image}`, "METRICS_JOBS=off"]);
	writeFileSync(
		override,
		`
services:
  server:
    ports: !reset []
    volumes:
      - ./scripts/stack:/tmp/isolated:ro
networks:
  default:
    internal: true
`,
	);
	const run = (...args) =>
		compose(project, file, "-f", "docker-compose.yml", "-f", override, ...args);
	const check = (step, ...args) => {
		const result = run(...args);
		expect(result.status, step).toBe(0);
	};
	try {
		// Do not expose the rendered configuration on failure. It contains
		// generated credentials. Check all attachments before starting up.
		const config = run("config", "--format", "json");
		expect(config.status).toBe(0);
		const services = JSON.parse(config.stdout).services;
		for (const service of Object.values(services)) {
			expect(Object.keys(service.networks ?? {})).toEqual(["default"]);
			expect(service.ports?.length ?? 0).toBe(0);
		}
		const up = [
			"up",
			"--wait",
			"--wait-timeout",
			"45",
			"--no-build",
			"--pull",
			"never",
		];
		check("offline database", ...up, "postgres");
		const network = `${project}_default`;
		// Fail before exercising the app if an override accidentally permits egress.
		expect(
			sh("docker", [
				"network",
				"inspect",
				"--format",
				"{{.Internal}}",
				network,
			]).stdout.trim(),
		).toBe("true");
		check(
			"prepare populated 0066",
			"run",
			"--rm",
			"--no-deps",
			"--pull",
			"never",
			"-T",
			"server",
			"node",
			"/tmp/isolated/offline-steps.mjs",
			"prepare",
		);
		check("offline upgrade", ...up, "server", "dashboard");
		check(
			"offline migration rerun",
			"run",
			"--rm",
			"--no-deps",
			"--pull",
			"never",
			"-T",
			"migrate",
		);

		check(
			"offline claim, sign-in, site and analytics",
			"exec",
			"-T",
			"server",
			"node",
			"/tmp/isolated/offline-steps.mjs",
			"exercise",
		);
	} finally {
		check("offline cleanup", "down", "-v", "--remove-orphans");
	}
}
