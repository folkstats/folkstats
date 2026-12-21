import { runOwnerReset } from "./owner/reset.js";

// The entry of the owner's password reset (#47), `node dist/owner-reset.js`
// in the server's container and `pnpm owner:reset` in a checkout. It reads
// METRICS_OWNER_PASSWORD and METRICS_DATABASE_URL from the environment.
process.exitCode = await runOwnerReset(process.argv.slice(2), process.env, {
	out: (line) => process.stdout.write(`${line}\n`),
	err: (line) => process.stderr.write(`${line}\n`),
});
