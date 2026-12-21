import { startApp } from "./app.mjs";

const env = process.env;
const app = await startApp({
	origin: env.METRICS_URL,
	siteId: env.METRICS_SITE_ID,
	key: env.METRICS_API_KEY,
	passwords: new Map([
		["fern", env.FERN_PASSWORD],
		["moss", env.MOSS_PASSWORD],
	]),
});
console.log("Fern report", `${app.origin}/reports/p_01`);
console.log("Moss report", `${app.origin}/reports/p_02`);
