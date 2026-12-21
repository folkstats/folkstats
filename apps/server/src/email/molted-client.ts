/** Wire contract and limits of the loopback tests in docs/molted-api-notes.md. */
const HOST = "https://mailbox.molted.email";

function checkedOrigin(input: string): string {
	const url = URL.parse(input);
	const testing =
		process.env.NODE_ENV === "test" ||
		process.env.VITEST ||
		process.env.NODE_TEST_CONTEXT;
	if (!testing && input === HOST) return HOST;
	if (
		!url ||
		!["http:", "https:"].includes(url.protocol) ||
		!["127.0.0.1", "[::1]"].includes(url.hostname) ||
		url.href !== `${url.origin}/`
	) {
		throw new Error("Invalid email origin");
	}
	return url.origin;
}

export interface ClientOptions {
	apiKey: string;
	baseUrl?: string;
	timeoutMs?: number;
}

/** Keep response text and transport errors inside the adapter. No automatic retries. */
export function moltedClient({
	apiKey,
	baseUrl = HOST,
	timeoutMs = 5000,
}: ClientOptions) {
	const origin = checkedOrigin(baseUrl);
	return async (
		path: "/v1/agent/budget" | "/v1/agent/request-send",
		body?: object,
	) => {
		try {
			const response = await fetch(origin + path, {
				method: body ? "POST" : "GET",
				headers: {
					authorization: `Bearer ${apiKey}`,
					...(body ? { "content-type": "application/json" } : {}),
				},
				body: JSON.stringify(body),
				redirect: "error",
				signal: AbortSignal.timeout(timeoutMs),
			});
			const { status } = response;
			if (status !== 200) {
				await response.body?.cancel();
				return { status, data: null };
			}
			return { status, data: await response.json() };
		} catch {
			return null;
		}
	};
}

/** Setup calls never accept URLs or paths from provider answers. */
export function setupClient(baseUrl = HOST) {
	const origin = checkedOrigin(baseUrl);
	return async (
		path:
			| "/v1/agent/budget"
			| "/api/auth/sign-up/email"
			| "/v1/me/keys"
			| "/v1/agent/setup"
			| "/v1/agent/login-token"
			| "/v1/agent/mailboxes"
			| "/v1/agent/keys",
		options: {
			apiKey?: string;
			cookie?: string;
			body?: object;
			mailboxId?: string;
		},
	) => {
		const url = new URL(path, origin);
		if (options.mailboxId) url.searchParams.set("mailboxId", options.mailboxId);
		const response = await fetch(url, {
			method: options.body ? "POST" : "GET",
			redirect: "error",
			signal: AbortSignal.timeout(5000),
			headers: {
				...(options.apiKey
					? { authorization: `Bearer ${options.apiKey}` }
					: {}),
				...(options.cookie ? { cookie: options.cookie } : {}),
				...(options.body ? { "content-type": "application/json" } : {}),
			},
			body: JSON.stringify(options.body),
		});
		if (!response.ok) {
			await response.body?.cancel();
			if (
				response.status >= 400 &&
				response.status < 500 &&
				![408, 429].includes(response.status)
			)
				throw new ProviderRefusal();
			throw new Error("Email service unavailable.");
		}
		if (path === "/api/auth/sign-up/email") {
			const cookie = response.headers
				.getSetCookie()
				.map((line) => line.split(";")[0])
				.join("; ");
			await response.body?.cancel();
			if (!cookie) throw new Error("No session.");
			return { cookie };
		}
		return response.json();
	};
}
export class ProviderRefusal extends Error {}
