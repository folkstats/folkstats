// Shared by the stack test and the browser test. Both build the image and
// start the compose stack under their own project name and port.
//
// Nothing here passes -f to compose, so COMPOSE_FILE keeps working. The
// secrets come from scripts/init-env.mjs, are written to a temporary file
// with mode 0600, and are never printed.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

export const root = new URL("../../", import.meta.url).pathname;

const PROJECT_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/**
 * The image tag of a run. It is made from the project name, so two runs with
 * different project names never share a tag and one cannot rebuild the image
 * under the other's running containers. The name is checked before it goes
 * into a tag or a command.
 */
export function imageTag(project) {
	if (!PROJECT_NAME.test(project)) {
		throw new Error(
			"The project name must be 1 to 40 characters of a-z, 0-9, dash and underscore, and start with a letter or digit.",
		);
	}
	return `folkstats:${project}`;
}

export function sh(command, args, options = {}) {
	const result = spawnSync(command, args, {
		cwd: root,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		...options,
	});
	return {
		status: result.status,
		out: `${result.stdout ?? ""}${result.stderr ?? ""}`,
		stdout: result.stdout ?? "",
	};
}

export function compose(project, envFile, ...args) {
	return sh("docker", [
		"compose",
		"-p",
		project,
		"--env-file",
		envFile,
		...args,
	]);
}

/**
 * Writes an env file with fresh secrets, then the extra lines. Returns the
 * secrets, so a test can check that none of them leaks.
 */
export function writeEnvFile(file, extraLines) {
	const made = sh(process.execPath, ["scripts/init-env.mjs", file]);
	if (made.status !== 0) throw new Error("scripts/init-env.mjs failed");
	const text = readFileSync(file, "utf8");
	const secrets = Object.fromEntries(
		text
			.split("\n")
			.map((line) => /^([A-Z_]+)=(.+)$/.exec(line))
			.filter(Boolean)
			.map((match) => [match[1], match[2]]),
	);
	writeFileSync(file, `${text}${extraLines.join("\n")}\n`, { mode: 0o600 });
	return secrets;
}

/** Waits for the one-off migration to succeed and the three services to be healthy. */
export function buildAndStart(project, envFile) {
	const built = compose(project, envFile, "build");
	if (built.status !== 0) {
		throw new Error(`docker compose build failed\n${built.out.slice(-2000)}`);
	}
	const up = compose(
		project,
		envFile,
		"up",
		"-d",
		"--wait",
		"--wait-timeout",
		"240",
	);
	if (up.status !== 0) {
		throw new Error(`docker compose up failed\n${up.out.slice(-2000)}`);
	}
}

/** Removes the stack and then the image this run's tag names, and nothing else. */
export function tearDown(project, envFile) {
	compose(project, envFile, "down", "-v", "--remove-orphans");
	sh("docker", ["image", "rm", imageTag(project)]);
}
