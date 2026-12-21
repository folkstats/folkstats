import { describe, expect, it } from "vitest";
import { isOpenDashboardPath, SIGN_IN_PAGE } from "./dashboard-paths.js";

describe("the dashboard paths open without a session", () => {
	it("are the sign-in page, the built files under /_next/static/, /up.txt and the favicon", () => {
		expect(SIGN_IN_PAGE).toBe("/sign-in");
		for (const path of [
			"/sign-in",
			"/sign-in?error=claim",
			"/sign-in?_rsc=abc",
			"/_next/static/chunks/app/page-0a1b2c.js",
			"/_next/static/css/1234.css",
			"/_next/static/media/x.woff2?v=1",
			"/up.txt",
			"/favicon.ico",
		]) {
			expect(isOpenDashboardPath(path), path).toBe(true);
		}
	});

	it("are nothing else, and a path that could be read as another one is closed", () => {
		for (const path of [
			"/",
			"/?x=/sign-in",
			"/s/demo",
			"/kit",
			"/sign-in/",
			"/sign-in/x",
			"/sign-inx",
			"/SIGN-IN",
			"/sign-in#x",
			"/_next/static",
			"/_next/static/",
			"/_next/static/../../s/demo",
			"/_next/static/a/../../../s/demo",
			"/_next/static/./x.js",
			"/_next/static/%2e%2e/s/demo",
			"/_next/static/a%2fb.js",
			"/_next/static//x.js",
			"/_next/static/x;y.js",
			"/_next/image?url=x",
			"/_next/data/x.json",
			"/up.txt/x",
			"/up.txt.bak",
			"/favicon.ico/x",
			"/s/demo?/sign-in",
		]) {
			expect(isOpenDashboardPath(path), path).toBe(false);
		}
	});
});
