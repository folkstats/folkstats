import { z } from "zod";
import { parseProxyEntry, parseTranslationPrefix } from "./address.js";

/**
 * The environment the server reads at boot. Every variable is validated here
 * so that a bad one stops the process with a message that names it. The
 * message never carries the value, because several of these are secrets.
 */

const POSTGRES_URL_HINT =
	"expected a postgres:// or postgresql:// connection string";
const ORIGIN_HINT =
	"an http:// or https:// address with no user, path, query or fragment";

function isPostgresUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return (
			(url.protocol === "postgres:" || url.protocol === "postgresql:") &&
			url.hostname !== ""
		);
	} catch {
		return false;
	}
}

function toOrigin(value: string): string | null {
	try {
		const url = new URL(value);
		if (url.protocol !== "http:" && url.protocol !== "https:") return null;
		if (url.username !== "" || url.password !== "") return null;
		if (url.search !== "" || url.hash !== "") return null;
		if (url.pathname !== "/") return null;
		return url.origin;
	} catch {
		return null;
	}
}

const origin = z.string().transform((value, ctx) => {
	const result = toOrigin(value);
	if (result === null) {
		ctx.addIssue({ code: "custom", message: "malformed" });
		return z.NEVER;
	}
	return result;
});

/** A comma separated list of addresses and ranges, as the normalised entries. */
const proxyList = z.string().transform((value, ctx) => {
	const entries: string[] = [];
	for (const part of value.split(",")) {
		const entry = parseProxyEntry(part);
		if (entry === null) {
			ctx.addIssue({ code: "custom", message: "malformed" });
			return z.NEVER;
		}
		entries.push(entry.text);
	}
	return entries;
});

const translationList = z.string().transform((value, ctx) => {
	const prefixes: string[] = [];
	for (const raw of value.split(",")) {
		const prefix = parseTranslationPrefix(raw);
		if (prefix === null) {
			ctx.addIssue({ code: "custom", message: "malformed" });
			return z.NEVER;
		}
		prefixes.push(prefix);
	}
	return prefixes;
});

export const envSchema = z
	.object({
		METRICS_DATABASE_URL: z.string().refine(isPostgresUrl),
		METRICS_ENCRYPTION_KEY: z.string().regex(/^[0-9a-f]{64}$/),
		METRICS_BOOTSTRAP_TOKEN: z.string().regex(/^[A-Za-z0-9_-]{32,}$/),
		METRICS_LISTEN_HOST: z
			.string()
			.regex(/^[A-Za-z0-9.:_-]+$/)
			.default("127.0.0.1"),
		METRICS_LISTEN_PORT: z
			.string()
			.regex(/^[0-9]{1,5}$/)
			.transform(Number)
			.refine((port) => port >= 1 && port <= 65535)
			.default(3210),
		METRICS_PUBLIC_URL: origin.default("http://127.0.0.1:3210"),
		// Only a web client id may reach the owner browser. Refuse a misplaced secret.
		METRICS_GOOGLE_CLIENT_ID: z
			.string()
			.max(512)
			.regex(/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/)
			.optional(),
		METRICS_GOOGLE_CLIENT_SECRET: z
			.string()
			.min(1)
			.max(2048)
			.regex(/^[!-~]+$/)
			.optional(),
		METRICS_DASHBOARD_URL: origin.default("http://dashboard:3000"),
		METRICS_COMMIT: z
			.string()
			.regex(/^([0-9a-f]{7,40}|unknown)$/)
			.default("unknown"),
		// Empty by default. Only a peer on this list may set the forwarded header
		// the client address is read from.
		METRICS_TRUSTED_PROXIES: proxyList.default([]),
		METRICS_TRANSLATION_PREFIXES: translationList.default([]),
		METRICS_COUNTRY_FILE: z
			.string()
			.startsWith("/")
			.max(4096)
			.refine((path) => !/\p{Cc}/u.test(path))
			.optional(),
		// Whether this process runs the background jobs (#63). A second instance
		// of the server sets off, and at least one must leave it on.
		METRICS_JOBS: z.enum(["on", "off"]).default("on"),
	})
	.superRefine((env, ctx) => {
		const id = env.METRICS_GOOGLE_CLIENT_ID;
		const secret = env.METRICS_GOOGLE_CLIENT_SECRET;
		if (id === undefined && secret === undefined) return;
		if (id === undefined || secret === undefined) {
			ctx.addIssue({
				code: "custom",
				path: [
					id === undefined
						? "METRICS_GOOGLE_CLIENT_ID"
						: "METRICS_GOOGLE_CLIENT_SECRET",
				],
				message: "incomplete Google OAuth client",
			});
		}
		const address = new URL(env.METRICS_PUBLIC_URL);
		if (
			address.protocol !== "https:" &&
			!["localhost", "127.0.0.1", "[::1]"].includes(address.hostname)
		) {
			ctx.addIssue({
				code: "custom",
				path: ["METRICS_PUBLIC_URL"],
				message: "Google OAuth requires HTTPS outside loopback",
			});
		}
	});

export type Env = z.infer<typeof envSchema>;

/** What a person should fix. Written here, never taken from the value. */
const HINTS: Record<string, string> = {
	METRICS_DATABASE_URL: POSTGRES_URL_HINT,
	METRICS_ENCRYPTION_KEY: "expected 64 lowercase hexadecimal characters",
	METRICS_BOOTSTRAP_TOKEN:
		"expected at least 32 characters from A-Z, a-z, 0-9, dash and underscore",
	METRICS_LISTEN_HOST: "expected a host name or an address",
	METRICS_LISTEN_PORT: "expected a whole number from 1 to 65535",
	METRICS_PUBLIC_URL: `expected ${ORIGIN_HINT}. Google OAuth requires HTTPS outside loopback`,
	METRICS_GOOGLE_CLIENT_ID:
		"expected a Google web client id ending in .apps.googleusercontent.com",
	METRICS_GOOGLE_CLIENT_SECRET:
		"expected the OAuth web client secret without spaces or line breaks",
	METRICS_DASHBOARD_URL: `expected ${ORIGIN_HINT}`,
	METRICS_COMMIT: "expected a git commit hash of 7 to 40 hex characters",
	METRICS_TRANSLATION_PREFIXES:
		"expected a comma separated list of IPv6 /96 translation networks",
	METRICS_TRUSTED_PROXIES:
		"expected a comma separated list of IP addresses and CIDR ranges",
	METRICS_JOBS: "expected on or off",
	METRICS_COUNTRY_FILE: "expected an absolute path to the country CSV",
};

export class EnvError extends Error {
	override name = "EnvError";
}

/**
 * Validates an environment. On failure it throws an EnvError whose message
 * lists each bad variable by name and says whether it is missing or
 * malformed. The value of a variable is never part of the message.
 */
export function parseEnv(source: Record<string, string | undefined>): Env {
	// An empty variable counts as unset, so a compose file can pass one through.
	const cleaned: Record<string, string> = {};
	for (const [key, value] of Object.entries(source)) {
		if (value !== undefined && value !== "") cleaned[key] = value;
	}
	const result = envSchema.safeParse(cleaned);
	if (result.success) return result.data;

	const lines: string[] = [];
	const seen = new Set<string>();
	for (const issue of result.error.issues) {
		const name = String(issue.path[0] ?? "environment");
		if (seen.has(name)) continue;
		seen.add(name);
		if (cleaned[name] === undefined) {
			lines.push(`${name} is missing`);
		} else {
			lines.push(`${name} is malformed (${HINTS[name] ?? "see .env.example"})`);
		}
	}
	throw new EnvError(
		`Invalid environment. ${lines.join("; ")}. See .env.example.`,
	);
}
