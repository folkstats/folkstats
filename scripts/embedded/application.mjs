// A separate process for each phase. Neither the driver's heap nor its
// serial answers enter the peak RSS. Credentials travel only through IPC.
import { startApp } from "../../examples/page-report/app.mjs";
import { pages } from "./workload.mjs";

process.once("disconnect", () => process.exit());
process.once("message", async ({ logins, ...options }) => {
	let calls = 0;
	const statuses = {};
	const app = await startApp({
		...options,
		pages: pages(),
		passwords: new Map(logins),
		async send(url, init) {
			calls++;
			try {
				const response = await fetch(url, init);
				statuses[response.status] = (statuses[response.status] ?? 0) + 1;
				return response;
			} catch (error) {
				const reason = error.name === "TimeoutError" ? "timeout" : "error";
				statuses[reason] = (statuses[reason] ?? 0) + 1;
				throw error;
			}
		},
	});
	process.send({ origin: app.origin });
	process.once("message", async () => {
		await app.close();
		process.send(
			{ calls, statuses, peakMiB: process.resourceUsage().maxRSS / 1024 },
			() => process.disconnect(),
		);
	});
});
