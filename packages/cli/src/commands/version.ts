import { readFileSync } from "node:fs";
import { ApiError, errorBodyOf } from "../client.js";
import type { CommandContext } from "../command.js";
import { printJson, text } from "../output.js";

/** The CLI's version, from its package.json, one folder above `src` and `dist`. */
export function cliVersion(): string {
	const parsed = JSON.parse(
		readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
	) as { version?: unknown };
	return typeof parsed.version === "string" ? parsed.version : "0.0.0";
}

interface Health {
	status: string;
	version: string;
	commit: string;
}

/**
 * Prints the CLI's version, and the server's from `GET /health` when an
 * address is set. `/health` needs no key, so none is sent. A server that
 * answers 503 is up but degraded, and its version is still shown.
 */
export async function version(context: CommandContext): Promise<void> {
	const api = context.publicApi();
	let server: Health | null = null;
	if (api !== null) {
		const { data, error, response } = await api.GET("/health");
		const body = response.status === 503 ? error : data;
		if ((response.status !== 200 && response.status !== 503) || !body) {
			throw new ApiError(response.status, errorBodyOf(error));
		}
		server = body as Health;
	}
	if (context.json) {
		printJson(context.io, { cli: context.version, server });
		return;
	}
	context.io.out(`folkstats ${context.version}`);
	if (server !== null) {
		context.io.out(
			`server ${text(server.version)}, commit ${text(server.commit)}, ${text(server.status)}`,
		);
	}
}
