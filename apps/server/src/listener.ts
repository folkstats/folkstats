import { randomUUID } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { ERROR_STATUS, errorBody } from "@folkstats/core";
import { getRequestListener, RequestError } from "@hono/node-server";
import { RESPONSE_ALREADY_SENT } from "@hono/node-server/utils/response";
import type { App } from "./app.js";
import { MESSAGES } from "./errors.js";
import { describeError, type Logger } from "./log.js";

/**
 * The fetch function the adapter calls, with one rule added. When the answer
 * was already written to the socket (the forwarder does that, see forward.ts),
 * what goes back to the adapter is a response that says so and nothing else.
 *
 * Why this is needed. For a HEAD request Hono dispatches the route as a GET
 * and then builds `new Response(null, answer)` from the result. That copy
 * keeps the marker header of RESPONSE_ALREADY_SENT but the adapter reads it as
 * a plain response with headers. The adapter honours the marker only on the
 * path for a response with no cached parts, so for HEAD it called writeHead a
 * second time, threw ERR_HTTP_HEADERS_SENT and printed the error with
 * console.error. The clone of the marker response is a plain global Response,
 * and a plain global Response always takes the path that honours the marker,
 * for every method.
 */
export function answerOnce(app: App) {
	return async (
		request: Request,
		env: Parameters<App["fetch"]>[1],
	): Promise<Response> => {
		const answer = await app.fetch(request, env);
		const outgoing = (env as { outgoing?: ServerResponse } | undefined)
			?.outgoing;
		return outgoing?.headersSent ? RESPONSE_ALREADY_SENT.clone() : answer;
	};
}

/**
 * The Node request listener for the app.
 *
 * The adapter turns the raw request into a Request before the app runs, and
 * it refuses some of them itself, for example a path with a backslash or a
 * missing Host header. Those would otherwise get a bare 400 with no id and no
 * log line. This handler gives them the same error shape, a request id made
 * here and one log line. It reads nothing from the request, so no method and
 * no path is logged, only the fixed route name `(refused)`.
 */
export function createRequestListener(app: App, logger: Logger) {
	return getRequestListener(answerOnce(app), {
		errorHandler: (error) => {
			const requestId = randomUUID();
			const refused = error instanceof RequestError;
			const code = refused ? "bad_request" : "internal_error";
			const status = ERROR_STATUS[code];
			logger.log({
				level: refused ? "info" : "error",
				event: "request",
				request_id: requestId,
				route: refused ? "(refused)" : "(adapter)",
				status,
				...(refused ? {} : describeError(error)),
			});
			return new Response(
				JSON.stringify(errorBody(code, MESSAGES[code], requestId)),
				{
					status,
					headers: {
						"content-type": "application/json",
						"x-request-id": requestId,
						"x-content-type-options": "nosniff",
					},
				},
			);
		},
	});
}

/**
 * A request the HTTP parser refuses before any handler runs (no Host header,
 * an unknown method, garbage, a header that is too large). Node would write
 * its own bare 400 or 431 with no id. This writes the same error shape with a
 * server-made id, always status 400, and logs one line under the fixed route
 * `(malformed)`. Nothing is read from the broken request. The parser error
 * can quote raw bytes, so only its code is logged, through `describeError`.
 */
export function handleClientError(
	logger: Logger,
	inFlight: (socket: Duplex) => ServerResponse | undefined = () => undefined,
) {
	return (error: Error, socket: Duplex): void => {
		const requestId = randomUUID();
		const response = inFlight(socket);
		if (response !== undefined) {
			// A request on this socket is still being answered. Writing an error
			// now would land inside that answer, or in front of the answer to a
			// request that was accepted. So nothing is written. If the answer has
			// started, the socket is destroyed, as Node's own handler does. If not,
			// it is closed once the answer has been sent.
			logger.log({
				level: "info",
				event: "request",
				request_id: requestId,
				route: "(malformed)",
				status: ERROR_STATUS.bad_request,
				...describeError(error),
			});
			if (response.headersSent) socket.destroy();
			else response.once("finish", () => socket.end());
			return;
		}
		if (!socket.writable || socket.destroyed) {
			socket.destroy();
			return;
		}
		const body = JSON.stringify(
			errorBody("bad_request", MESSAGES.bad_request, requestId),
		);
		logger.log({
			level: "info",
			event: "request",
			request_id: requestId,
			route: "(malformed)",
			status: ERROR_STATUS.bad_request,
			...describeError(error),
		});
		socket.end(
			[
				"HTTP/1.1 400 Bad Request",
				"connection: close",
				"content-type: application/json",
				`content-length: ${Buffer.byteLength(body)}`,
				`x-request-id: ${requestId}`,
				"x-content-type-options: nosniff",
				"",
				body,
			].join("\r\n"),
		);
	};
}

/** The server as production runs it, and as the tests build it. */
export function createHttpServer(app: App, logger: Logger): Server {
	// Node answers a request with no Host header by itself, with a bare 400 and
	// no clientError event. With the check off the request reaches the adapter,
	// which refuses it and gets the error shape from the handler above.
	const server = createServer(
		{ requireHostHeader: false },
		createRequestListener(app, logger),
	);
	// The response being written on each socket, from the server's own request
	// event, so nothing leans on Node's private fields. It is dropped when the
	// response finishes or its connection closes.
	const inFlight = new WeakMap<Duplex, ServerResponse>();
	server.on("request", (req, res) => {
		inFlight.set(req.socket, res);
		const clear = () => {
			if (inFlight.get(req.socket) === res) inFlight.delete(req.socket);
		};
		res.once("finish", clear);
		res.once("close", clear);
	});
	server.on(
		"clientError",
		handleClientError(logger, (socket) => inFlight.get(socket)),
	);
	return server;
}
