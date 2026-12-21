import { headers } from "next/headers";
import { cache } from "react";
import { readSession, serverClient } from "./server";

async function incomingCookie(): Promise<string | undefined> {
	return (await headers()).get("cookie") ?? undefined;
}

// Request state belongs to server components. The same-origin browser
// controls never receive an incoming Cookie header or a server address.
export const ownerSession = cache(async () => {
	const cookie = await incomingCookie();
	return cookie === undefined ? null : readSession(cookie);
});
export async function serverApi() {
	const cookie = await incomingCookie();
	const session = cookie === undefined ? null : await ownerSession();
	return serverClient(cookie, session);
}
