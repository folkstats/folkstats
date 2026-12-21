import { runCli } from "./cli.js";

// The entry of `pnpm demo:seed` and `pnpm demo:reset`.
process.exitCode = await runCli(process.argv.slice(2), process.env, {
	out: (line) => process.stdout.write(`${line}\n`),
	err: (line) => process.stderr.write(`${line}\n`),
});
