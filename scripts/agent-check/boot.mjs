import { spawnSync } from "node:child_process";

// This exercise starts Node directly, without the Compose dependency.
export function startApi(start, cwd, env, run = spawnSync) {
	const result = run(process.execPath, ["dist/migrate.js"], {
		cwd,
		env: { METRICS_DATABASE_URL: env.METRICS_DATABASE_URL },
		stdio: "ignore",
	});
	if (result.status !== 0) throw Error("Exercise migration failed.");
	start(["dist/main.js"], cwd, env);
}
