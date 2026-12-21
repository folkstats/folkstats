import { describe, expect, it } from "vitest";
import { createHostCheck, needsHostCheck } from "./host.js";

describe("the Host a request may name (#164)", () => {
	it("is a loopback name with any port", () => {
		const ok = createHostCheck(undefined);
		for (const host of [
			"localhost",
			"localhost:3210",
			"LOCALHOST:80",
			"127.0.0.1",
			"127.0.0.1:3491",
			"[::1]",
			"[::1]:3210",
		]) {
			expect(ok(host), host).toBe(true);
		}
	});

	it("is the compose service name the dashboard reaches the server by", () => {
		const ok = createHostCheck(undefined);
		expect(ok("server:3210")).toBe(true);
		expect(ok("server")).toBe(true);
	});

	it("is the host and port of METRICS_PUBLIC_URL when it is set, and nothing else", () => {
		const ok = createHostCheck("https://metrics.example.org");
		expect(ok("metrics.example.org")).toBe(true);
		expect(ok("Metrics.Example.Org")).toBe(true);
		expect(ok("metrics.example.org:443")).toBe(true);
		expect(ok("metrics.example.org:8443")).toBe(false);
		const withPort = createHostCheck("http://203.0.113.5:8080");
		expect(withPort("203.0.113.5:8080")).toBe(true);
		expect(withPort("203.0.113.5")).toBe(false);
		expect(withPort("203.0.113.5:80")).toBe(false);
	});

	it("is never another name, an address that is not loopback, or something malformed", () => {
		const ok = createHostCheck("https://metrics.example.org");
		for (const host of [
			undefined,
			"",
			"evil.example",
			"evil.example:3210",
			"localhost.evil.example",
			"127.0.0.1.evil.example",
			"metrics.example.org.evil.example",
			"10.0.0.8:3210",
			"[::2]:3210",
			"server.evil.example",
			"servers",
			"localhost:3210:1",
			"localhost:abc",
			"user@localhost",
			"localhost/x",
			"local host",
			"[::1",
		]) {
			expect(ok(host), String(host)).toBe(false);
		}
	});

	it("is checked on /v1 and every dashboard path, and not on ingest, the tracker and the health probe", () => {
		for (const path of [
			"/v1/sites",
			"/v1/claim",
			"/",
			"/sign-in",
			"/_next/static/a.js",
			"/up.txt",
			"/api",
			"/healthz",
			"/script.jsx",
		]) {
			expect(needsHostCheck(path), path).toBe(true);
		}
		for (const path of [
			"/api/event",
			"/api/event?x=1",
			"/api/event/x",
			"/script.js",
			"/health",
		]) {
			expect(needsHostCheck(path), path).toBe(false);
		}
		// The ids of a page check the Host in their route (#54, ids-route.test.ts).
	});
});
