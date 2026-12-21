import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A fake of the API on a loopback port, for the CLI's tests. It answers each
 * route it is given with a fixed status and body, and records every request
 * it gets. It never touches the network beyond 127.0.0.1.
 */
export interface Recorded {
	method: string;
	/** The route as the OpenAPI document writes it, such as `/v1/sites/{id}`, or the raw path when no route matched. */
	route: string;
	path: string;
	query: URLSearchParams;
	headers: IncomingHttpHeaders;
	body: string;
}

export interface Answer {
	status: number;
	body?: unknown;
	/** Sent as it is, in place of a JSON body. */
	raw?: string;
	headers?: Record<string, string>;
}

/** `"GET /v1/sites/{id}"` to its answer, or to a function of the request. */
export type Routes = Record<string, Answer | ((request: Recorded) => Answer)>;

export interface FakeApi {
	url: string;
	requests: Recorded[];
	close: () => Promise<void>;
}

function matcher(template: string): RegExp {
	const pattern = template
		.split(/\{[^}]+\}/)
		.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
		.join("[^/]+");
	return new RegExp(`^${pattern}$`);
}

const listening = (server: Server) =>
	new Promise<number>((resolve) => {
		server.listen(0, "127.0.0.1", () =>
			resolve((server.address() as AddressInfo).port),
		);
	});

export async function startFakeApi(routes: Routes): Promise<FakeApi> {
	const table = Object.entries(routes).map(([key, answer]) => {
		const [method, template] = key.split(" ") as [string, string];
		return { method, template, pattern: matcher(template), answer };
	});
	const requests: Recorded[] = [];
	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const url = new URL(req.url ?? "/", "http://fake.test");
			const method = req.method ?? "GET";
			const found = table.find(
				(row) => row.method === method && row.pattern.test(url.pathname),
			);
			const recorded: Recorded = {
				method,
				route: found?.template ?? url.pathname,
				path: url.pathname,
				query: url.searchParams,
				headers: req.headers,
				body: Buffer.concat(chunks).toString("utf8"),
			};
			requests.push(recorded);
			const answer: Answer = found
				? typeof found.answer === "function"
					? found.answer(recorded)
					: found.answer
				: {
						status: 404,
						body: {
							error: {
								code: "not_found",
								message: "Not found.",
								request_id: "fake",
							},
						},
					};
			const text =
				answer.raw ??
				(answer.body === undefined ? "" : JSON.stringify(answer.body));
			res.writeHead(answer.status, {
				...(answer.raw === undefined && answer.body !== undefined
					? { "content-type": "application/json" }
					: {}),
				"x-request-id": "fake-request",
				...answer.headers,
			});
			res.end(text);
		});
	});
	const port = await listening(server);
	return {
		url: `http://127.0.0.1:${port}`,
		requests,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

/** A loopback port that nothing listens on, found by opening and closing one. */
export async function closedPort(): Promise<number> {
	const server = createServer();
	const port = await listening(server);
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return port;
}

/** A loopback server that accepts a request and never answers it. */
export async function silentServer(): Promise<{
	url: string;
	close: () => Promise<void>;
}> {
	const server = createServer(() => {});
	const port = await listening(server);
	return {
		url: `http://127.0.0.1:${port}`,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}
