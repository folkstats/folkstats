import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/**
 * Where the CLI finds the server and its key (#77).
 *
 * `METRICS_URL` and `METRICS_API_KEY` in the environment win. A value the
 * environment does not hold is read from the credentials file, a JSON object
 * with `url` and `api_key` at `$XDG_CONFIG_HOME/molted-metrics/credentials.json`,
 * or `~/.config/molted-metrics/credentials.json` when that variable is unset,
 * empty or not an absolute path. The file is opened only when a value is
 * missing from the environment.
 *
 * No flag takes either value, so neither is ever in a process's argument
 * list. No message here holds the key, the address or the file's contents.
 * A file that its group or others may read or write is refused, and so is a
 * file the CLI cannot parse, with the path and the mode and nothing else.
 */
export interface Credentials {
	url: URL | null;
	apiKey: string | null;
}

/** A refused or missing credential. The CLI exits 2 for it. */
export class CredentialsError extends Error {
	override name = "CredentialsError";
}

type Env = Record<string, string | undefined>;

/** The shape of a key. A line break or a space can never reach a header. */
const KEY_SHAPE = /^mmk_[a-z0-9]{12}_[A-Za-z0-9_-]+$/;

const present = (value: string | undefined): value is string =>
	value !== undefined && value !== "";

export function credentialsPath(env: Env): string {
	const xdg = env.XDG_CONFIG_HOME;
	const base =
		present(xdg) && isAbsolute(xdg)
			? xdg
			: join(present(env.HOME) ? env.HOME : homedir(), ".config");
	return join(base, "molted-metrics", "credentials.json");
}

interface FileValues {
	url?: string;
	api_key?: string;
}

function readFile(path: string): FileValues | null {
	let mode: number;
	try {
		const stat = statSync(path);
		if (!stat.isFile()) {
			throw new CredentialsError(
				`The credentials file ${path} is not a file. Remove it, or set METRICS_URL and METRICS_API_KEY.`,
			);
		}
		mode = stat.mode & 0o777;
	} catch (error) {
		if (error instanceof CredentialsError) throw error;
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new CredentialsError(
			`The credentials file ${path} could not be read.`,
		);
	}
	if ((mode & 0o077) !== 0) {
		throw new CredentialsError(
			`The credentials file ${path} has mode ${mode.toString(8).padStart(4, "0")}, so other users may read or change it. Make it readable by its owner only with chmod 600, and replace the key in it if others could have read it.`,
		);
	}
	const unreadable = new CredentialsError(
		`The credentials file ${path} is not a JSON object with url and api_key as strings.`,
	);
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		// The parser's message quotes the text it read, which can hold the key.
		throw unreadable;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw unreadable;
	}
	const { url, api_key } = parsed as Record<string, unknown>;
	if (
		(url !== undefined && typeof url !== "string") ||
		(api_key !== undefined && typeof api_key !== "string")
	) {
		throw unreadable;
	}
	return {
		...(url === undefined ? {} : { url }),
		...(api_key === undefined ? {} : { api_key }),
	};
}

/** The server's address, or a refusal that does not repeat it. */
function parseUrl(text: string, where: string): URL {
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		throw new CredentialsError(`${where} is not an address.`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new CredentialsError(`${where} must start with http:// or https://.`);
	}
	if (url.username !== "" || url.password !== "") {
		throw new CredentialsError(
			`${where} holds a user or a password. Give the address alone. The key goes in METRICS_API_KEY.`,
		);
	}
	if (url.search !== "" || url.hash !== "") {
		throw new CredentialsError(
			`${where} holds a query or a fragment. Give the address alone.`,
		);
	}
	return url;
}

function checkKey(key: string, where: string): string {
	if (!KEY_SHAPE.test(key)) {
		throw new CredentialsError(
			`${where} is not an API key. A key starts with mmk_ and holds letters, digits, dashes and underscores only.`,
		);
	}
	return key;
}

/**
 * The address and, when asked, the key. With `required`, a missing value is
 * a refusal that names where to put it. Without it, a missing value is null.
 */
export function loadCredentials(
	env: Env,
	need: { key: boolean; required: boolean },
): Credentials {
	const envUrl = env.METRICS_URL;
	const envKey = env.METRICS_API_KEY;
	const missingFromEnv = !present(envUrl) || (need.key && !present(envKey));
	const path = credentialsPath(env);
	const file = missingFromEnv ? readFile(path) : null;

	const urlText = present(envUrl) ? envUrl : file?.url;
	const url = present(urlText)
		? parseUrl(
				urlText,
				present(envUrl) ? "METRICS_URL" : `url in the credentials file ${path}`,
			)
		: null;

	let apiKey: string | null = null;
	if (need.key) {
		const keyText = present(envKey) ? envKey : file?.api_key;
		apiKey = present(keyText)
			? checkKey(
					keyText,
					present(envKey)
						? "METRICS_API_KEY"
						: `api_key in the credentials file ${path}`,
				)
			: null;
	}

	if (need.required) {
		const missing = [
			...(url === null ? ["METRICS_URL"] : []),
			...(need.key && apiKey === null ? ["METRICS_API_KEY"] : []),
		];
		if (missing.length > 0) {
			throw new CredentialsError(
				`No ${missing.join(" or ")}. Set ${missing.length > 1 ? "them" : "it"} in the environment, or write url and api_key in ${path} with mode 0600.`,
			);
		}
	}
	return { url, apiKey };
}
