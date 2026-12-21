// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: declared in turbo.json
import type { TestProject } from "vitest/node";
import {
	assertTestDatabaseName,
	dropScratchDatabase,
	listScratchDatabases,
	newRunPrefix,
} from "./harness.js";

/**
 * Runs once before the integration suite and once after it. Before, it
 * refuses to start without a test database. After, it fails the run if a
 * scratch database of this run is still there, and drops it so the next run
 * starts clean.
 */
export default async function setup(project: TestProject) {
	const adminUrl = process.env.TEST_DATABASE_URL;
	if (adminUrl === undefined || adminUrl === "") {
		throw new Error(
			"TEST_DATABASE_URL is not set. The integration tests need a Postgres 19 that is not a real database, and they create and drop scratch databases on it. See CLAUDE.md under Commands for a one-line way to start one.",
		);
	}
	assertTestDatabaseName(adminUrl);
	const prefix = newRunPrefix();
	project.provide("adminUrl", adminUrl);
	project.provide("scratchPrefix", prefix);

	return async () => {
		const left = await listScratchDatabases(adminUrl, prefix);
		for (const name of left) await dropScratchDatabase(adminUrl, name);
		if (left.length > 0) {
			throw new Error(
				`${left.length} scratch database(s) were left behind by this run and have been dropped (${left.join(", ")}). A test file did not dispose of its database.`,
			);
		}
	};
}

declare module "vitest" {
	export interface ProvidedContext {
		adminUrl: string;
		scratchPrefix: string;
	}
}
