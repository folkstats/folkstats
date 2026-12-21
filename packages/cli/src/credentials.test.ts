import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	CredentialsError,
	credentialsPath,
	loadCredentials,
} from "./credentials.js";
import { fakeApiKey } from "./testing/secrets.js";

let home = "";

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "mm-cli-creds-"));
});
afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

const NEED_ALL = { key: true, required: true };

function writeFile(path: string, text: string, mode: number) {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, text);
	chmodSync(path, mode);
}

/** The error a load throws, so a test can read its message. */
function refusal(load: () => unknown): CredentialsError {
	try {
		load();
	} catch (error) {
		if (error instanceof CredentialsError) return error;
		throw error;
	}
	throw new Error("expected a refusal");
}

describe("where the credentials file is", () => {
	it("is under XDG_CONFIG_HOME when that is an absolute path", () => {
		expect(credentialsPath({ HOME: home, XDG_CONFIG_HOME: "/x/conf" })).toBe(
			"/x/conf/molted-metrics/credentials.json",
		);
	});

	it("is under ~/.config when XDG_CONFIG_HOME is unset, empty or relative", () => {
		const fallback = join(home, ".config/molted-metrics/credentials.json");
		expect(credentialsPath({ HOME: home })).toBe(fallback);
		expect(credentialsPath({ HOME: home, XDG_CONFIG_HOME: "" })).toBe(fallback);
		expect(credentialsPath({ HOME: home, XDG_CONFIG_HOME: "conf" })).toBe(
			fallback,
		);
	});
});

describe("loadCredentials", () => {
	it("takes both values from the environment and never opens the file", () => {
		const key = fakeApiKey();
		// A file that would be refused proves it is not read.
		writeFile(
			credentialsPath({ HOME: home }),
			JSON.stringify({ url: "http://other.test", api_key: fakeApiKey() }),
			0o644,
		);
		const creds = loadCredentials(
			{
				HOME: home,
				METRICS_URL: "http://127.0.0.1:3210",
				METRICS_API_KEY: key,
			},
			NEED_ALL,
		);
		expect(creds.url?.href).toBe("http://127.0.0.1:3210/");
		expect(creds.apiKey).toBe(key);
	});

	it("reads a mode 0600 file, and the environment wins for a value it holds", () => {
		const key = fakeApiKey();
		writeFile(
			join(home, "xdg/molted-metrics/credentials.json"),
			JSON.stringify({ url: "http://file.test:1", api_key: key }),
			0o600,
		);
		const env = { HOME: home, XDG_CONFIG_HOME: join(home, "xdg") };
		const fromFile = loadCredentials(env, NEED_ALL);
		expect(fromFile.url?.href).toBe("http://file.test:1/");
		expect(fromFile.apiKey).toBe(key);
		const mixed = loadCredentials(
			{ ...env, METRICS_URL: "http://env.test:2" },
			NEED_ALL,
		);
		expect(mixed.url?.href).toBe("http://env.test:2/");
		expect(mixed.apiKey).toBe(key);
	});

	it("accepts a file readable by its owner only, 0400 included", () => {
		const path = credentialsPath({ HOME: home });
		writeFile(
			path,
			JSON.stringify({ url: "http://a.test", api_key: fakeApiKey() }),
			0o400,
		);
		expect(loadCredentials({ HOME: home }, NEED_ALL).url?.host).toBe("a.test");
	});

	it("refuses a file that its group or others may read or write, naming the path and the mode and never the contents", () => {
		const path = credentialsPath({ HOME: home });
		for (const mode of [0o644, 0o640, 0o604, 0o620, 0o602, 0o666, 0o700]) {
			const key = fakeApiKey();
			const url = `http://${key.slice(4, 16)}.test`;
			writeFile(path, JSON.stringify({ url, api_key: key }), mode);
			if (mode === 0o700) {
				// Execute for the owner alone is no wider access.
				expect(loadCredentials({ HOME: home }, NEED_ALL).apiKey).toBe(key);
				continue;
			}
			const error = refusal(() => loadCredentials({ HOME: home }, NEED_ALL));
			const octal = mode.toString(8).padStart(4, "0");
			expect(error.message, octal).toContain(path);
			expect(error.message, octal).toContain(octal);
			expect(error.message, octal).toContain("chmod 600");
			expect(error.message, octal).not.toContain(key);
			expect(error.message, octal).not.toContain(key.slice(4, 16));
		}
	});

	it("refuses a file that is not JSON, without the parser's text, which quotes the contents", () => {
		const key = fakeApiKey();
		const path = credentialsPath({ HOME: home });
		for (const text of [
			`METRICS_API_KEY=${key}`,
			`{"url": "http://a.test", "api_key": "${key}"`,
			JSON.stringify([key]),
			JSON.stringify({ url: 3, api_key: key }),
			JSON.stringify({ url: "http://a.test", api_key: [key] }),
		]) {
			writeFile(path, text, 0o600);
			const error = refusal(() => loadCredentials({ HOME: home }, NEED_ALL));
			expect(error.message).toContain(path);
			expect(error.message).not.toContain(key);
			expect(error.message).not.toContain("METRICS_API_KEY=");
		}
	});

	it("refuses a directory where the file should be", () => {
		mkdirSync(credentialsPath({ HOME: home }), { recursive: true });
		const error = refusal(() => loadCredentials({ HOME: home }, NEED_ALL));
		expect(error.message).toContain("not a file");
	});

	it("says what is missing when neither the environment nor a file has it", () => {
		const both = refusal(() => loadCredentials({ HOME: home }, NEED_ALL));
		expect(both.message).toContain("METRICS_URL");
		const key = refusal(() =>
			loadCredentials({ HOME: home, METRICS_URL: "http://a.test" }, NEED_ALL),
		);
		expect(key.message).toContain("METRICS_API_KEY");
		expect(key.message).not.toContain("METRICS_URL");
	});

	it("gives nothing and refuses nothing when the values are optional and absent", () => {
		expect(
			loadCredentials({ HOME: home }, { key: false, required: false }),
		).toEqual({ url: null, apiKey: null });
	});

	it("refuses an address with a user, a password, a query, a fragment or another scheme, without printing it", () => {
		const secret = fakeApiKey().slice(17);
		for (const url of [
			`http://user:${secret}@a.test`,
			`http://${secret}@a.test`,
			`http://a.test/?k=${secret}`,
			`http://a.test/#${secret}`,
			`ftp://a.test/${secret}`,
			`not a url ${secret}`,
		]) {
			const error = refusal(() =>
				loadCredentials(
					{ HOME: home, METRICS_URL: url, METRICS_API_KEY: fakeApiKey() },
					NEED_ALL,
				),
			);
			expect(error.message, url).toContain("METRICS_URL");
			expect(error.message, url).not.toContain(secret);
		}
	});

	it("refuses a key of another shape, a line break or a header in it included, without printing it", () => {
		const real = fakeApiKey();
		for (const key of [
			real.slice(4),
			`Bearer ${real}`,
			`${real}\r\nx-other: 1`,
			`${real} `,
			"",
		]) {
			const error = refusal(() =>
				loadCredentials(
					{ HOME: home, METRICS_URL: "http://a.test", METRICS_API_KEY: key },
					NEED_ALL,
				),
			);
			expect(error.message).toContain("METRICS_API_KEY");
			expect(error.message).not.toContain(real.slice(17));
		}
	});
});
