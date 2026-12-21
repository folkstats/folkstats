import type { CommandContext } from "../command.js";

export type Problem =
	| "budget"
	| "denied"
	| "throttled"
	| "redirect"
	| "unsupported"
	| "unobservable";
type Reply =
	| { data: Record<string, unknown> }
	| { problem: Problem; missing?: boolean };

export function object(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Cap decoded bytes too. A tiny compressed response can still be large.
const MAX_BYTES = 256 * 1024;
async function readJson(response: Response) {
	if (!response.body) return null;
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.length;
			if (size > MAX_BYTES) return null;
			chunks.push(value);
		}
		return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
	} finally {
		await reader.cancel();
	}
}

/** Only Stats queries use POST. Neither response text nor thrown errors
 * leave this boundary. Do not retry on a rate limit or follow any redirect. */
export function reader(
	origin: string,
	key: string,
	transport: CommandContext["provider"],
) {
	let stopped: Problem | undefined;
	async function read(path: string, query?: object): Promise<Reply> {
		if (stopped) return { problem: stopped };
		try {
			const request = new Request(origin + path, {
				...(query && { method: "POST", body: JSON.stringify(query) }),
				headers: {
					authorization: `Bearer ${key}`,
					...(query && { "content-type": "application/json" }),
				},
				redirect: "manual",
				signal: AbortSignal.timeout(transport.timeoutMs),
			});
			const res = await transport.fetch(request);
			if (res.status !== 200) {
				await res.body?.cancel();
				if (res.status === 429) stopped = "throttled";
				else if (res.status >= 300 && res.status < 400) stopped = "redirect";
				if (stopped) return { problem: stopped };
				if (res.status === 401 || res.status === 403)
					return { problem: "denied" };
				if (res.status === 404 || res.status === 405)
					return { problem: "unsupported", missing: true };
				if (res.status === 400 || res.status === 422)
					return { problem: "unsupported" };
				return { problem: "unobservable" };
			}
			const data = await readJson(res);
			if (object(data)) return { data };
		} catch {
			// A broken connection can otherwise cost a timeout for every report.
			stopped = "unobservable";
		}
		return { problem: "unobservable" };
	}
	return { read, stopped: () => stopped };
}
