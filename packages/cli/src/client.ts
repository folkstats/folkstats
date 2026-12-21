import { type ApiClient, createApiClient } from "@folkstats/api-client";

/**
 * The CLI's way to the API (#77). It uses the client generated from the
 * OpenAPI document, so a route that is not in the document is a type error.
 *
 * The key goes in `Authorization: Bearer`, added here by a middleware on the
 * client, and in no other place. The generated client's own options stay as
 * they are, cookie and CSRF token only, so the dashboard, which makes its
 * client in one module that a guard watches, has no option for a key.
 *
 * Every request has a time limit. A redirect is not followed, so the key is
 * never sent on to another address. A request that gets no answer at all
 * (the connection was refused, the name did not resolve, or the time ran
 * out) is an `UnreachableError`, which the CLI turns into exit 3.
 */

/** No answer from the server. Exit 3. */
export class UnreachableError extends Error {
	override name = "UnreachableError";
	constructor(
		readonly origin: string,
		readonly timedOut: boolean,
		readonly seconds: number,
	) {
		super("unreachable");
	}
}

/** The fields of the error body every server error has. */
export interface ApiErrorBody {
	code: string;
	message: string;
	request_id: string;
	fields?: string[];
}

/** An error answer from the server. Exit 1. */
export class ApiError extends Error {
	override name = "ApiError";
	constructor(
		readonly status: number,
		readonly body: ApiErrorBody | null,
	) {
		super("error answer");
	}
}

/** A failure the CLI found itself, such as a slug that no site has. Exit 1. */
export class Failure extends Error {
	override name = "Failure";
}

export const DEFAULT_TIMEOUT_MS = 10_000;

export interface ConnectOptions {
	url: URL;
	/** Sent as a bearer token. Null for a route that needs none, such as /health. */
	apiKey: string | null;
	fetch?: ((request: Request) => Promise<Response>) | undefined;
	timeoutMs?: number | undefined;
}

/** The base address for the client, without a trailing slash. */
function baseOf(url: URL): string {
	return url.href.replace(/\/+$/, "");
}

export function connect(options: ConnectOptions): ApiClient {
	const base = options.fetch ?? ((request: Request) => fetch(request));
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const origin = options.url.host;
	const guarded = async (request: Request): Promise<Response> => {
		const signal = AbortSignal.timeout(timeoutMs);
		try {
			return await base(new Request(request, { redirect: "manual", signal }));
		} catch {
			// The error's own text can name the address and the system's
			// resolver. Only whether time ran out is kept.
			throw new UnreachableError(
				origin,
				signal.aborted,
				Math.ceil(timeoutMs / 1000),
			);
		}
	};
	const api = createApiClient({ baseUrl: baseOf(options.url), fetch: guarded });
	const key = options.apiKey;
	if (key !== null) {
		api.use({
			onRequest({ request }) {
				request.headers.set("authorization", `Bearer ${key}`);
				return request;
			},
		});
	}
	return api;
}

/** The error body of an answer, or null when it does not have the shape. */
export function errorBodyOf(value: unknown): ApiErrorBody | null {
	if (typeof value !== "object" || value === null) return null;
	const inner = (value as { error?: unknown }).error;
	if (typeof inner !== "object" || inner === null) return null;
	const { code, message, request_id, fields } = inner as Record<
		string,
		unknown
	>;
	if (
		typeof code !== "string" ||
		typeof message !== "string" ||
		typeof request_id !== "string"
	) {
		return null;
	}
	const names =
		Array.isArray(fields) && fields.every((f) => typeof f === "string")
			? (fields as string[])
			: undefined;
	return { code, message, request_id, ...(names ? { fields: names } : {}) };
}

/**
 * The data of a successful answer, or an `ApiError` for any other. A body
 * the client could not read is thrown by the client itself, and the CLI
 * reports it as a failure.
 */
export async function answer<T>(
	call: Promise<{ data?: T; error?: unknown; response: Response }>,
): Promise<T> {
	const { data, error, response } = await call;
	if (!response.ok || data === undefined) {
		throw new ApiError(response.status, errorBodyOf(error));
	}
	return data;
}
