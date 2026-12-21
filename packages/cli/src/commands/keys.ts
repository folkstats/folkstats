import type { components } from "@folkstats/api-client";
import { answer } from "../client.js";
import { type CommandContext, UsageError } from "../command.js";
import { fields, list, printJson, table } from "../output.js";
import { findSite } from "./sites.js";

/** The `keys` commands (#77), clients of the routes under `/v1/keys`. */

type Scope = components["schemas"]["ApiKey"]["scopes"][number];

/** Every scope the server knows. The type check below fails when one is missing. */
export const SCOPES = [
	"ingest",
	"revenue",
	"read",
	"manage",
	"markers",
] as const;
type MissingScope = Exclude<Scope, (typeof SCOPES)[number]>;
const allScopesListed: MissingScope extends never ? true : false = true;
void allScopesListed;

const isScope = (value: string): value is Scope =>
	(SCOPES as readonly string[]).includes(value);

export async function keysList(context: CommandContext): Promise<void> {
	const data = await answer(context.api().GET("/v1/keys"));
	if (context.json) {
		printJson(context.io, data);
		return;
	}
	if (data.keys.length === 0) {
		context.io.out("No keys.");
		return;
	}
	context.io.out(
		table(
			["ID", "NAME", "SCOPES", "SITE", "LAST USED", "STATE"],
			data.keys.map((key) => [
				key.id,
				key.name,
				list(key.scopes),
				key.site_id ?? "every site",
				key.last_used_at ?? "never",
				key.revoked_at === null ? "live" : "revoked",
			]),
		),
	);
}

/**
 * Makes a key and prints it once, on standard output, in human output and in
 * `--json` alike. The note that it is shown once goes to standard error and
 * holds no part of the key.
 */
export async function keysCreate(context: CommandContext): Promise<void> {
	const name =
		typeof context.values.name === "string" ? context.values.name : undefined;
	const scopes = Array.isArray(context.values.scope)
		? context.values.scope.map(String)
		: [];
	if (name === undefined || scopes.length === 0) {
		throw new UsageError("A new key needs --name and at least one --scope.");
	}
	const unknown = scopes.filter((scope) => !isScope(scope));
	if (unknown.length > 0) {
		throw new UsageError(`A scope is one of ${SCOPES.join(", ")}.`);
	}
	const api = context.api();
	const siteRef =
		typeof context.values.site === "string" ? context.values.site : undefined;
	const siteId =
		siteRef === undefined ? null : (await findSite(api, siteRef, "--site")).id;
	const created = await answer(
		api.POST("/v1/keys", {
			body: { name, scopes: scopes.filter(isScope), site_id: siteId },
		}),
	);
	context.io.err(
		"The key is shown once and cannot be shown again. Save it in a file with mode 0600 and never paste it into a chat.",
	);
	if (context.json) {
		printJson(context.io, created);
		return;
	}
	context.io.out(
		fields([
			["id", created.id],
			["name", created.name],
			["scopes", list(created.scopes)],
			["site", created.site_id ?? "every site"],
			["created", created.created_at],
			["key", created.key],
		]),
	);
}

/** Revokes a key and every key it made. Destructive, so it needs `--confirm`. */
export async function keysRevoke(context: CommandContext): Promise<void> {
	const id = context.positionals[0] ?? "";
	const revoked = await answer(
		context.api().DELETE("/v1/keys/{id}", { params: { path: { id } } }),
	);
	if (context.json) {
		printJson(context.io, revoked);
		return;
	}
	const count = revoked.revoked_count;
	context.io.out(
		fields([
			["revoked", revoked.id],
			["name", revoked.name],
			[
				"this call",
				`${count} ${count === 1 ? "key" : "keys"} revoked, the keys it made included`,
			],
		]),
	);
}
