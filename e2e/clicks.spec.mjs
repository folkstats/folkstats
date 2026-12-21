// Built modules on a real page, with the loopback collector standing in for ingest.
import { fileURLToPath } from "node:url";
import { expect, test } from "./fixtures.mjs";
import { shell, startServers } from "./lib.mjs";

let s;
test.beforeAll(async () => {
	s = await startServers({ delayMs: 100 });
	const button =
		'<button data-folkstats-event="open"><span>Open</span></button>';
	s.route("/app", shell(button));
	s.route(
		"/start",
		shell(
			`
		<a data-folkstats-event="leave" data-folkstats-event-detail="private-detail"
			href="${s.elsewhere}/private-path?secret=private-query#private-hash">
			<span>Private label</span>
		</a>
		<a data-folkstats-event="save" download="private-name.txt" href="/private-file">Save</a>
	`,
			`${s.tag('defer data-require-consent data-exclude="/private/*"')}
		<script type="module" src="/click-events.js"></script>`,
		),
	);
});
test.afterAll(async () => {
	await s?.close();
});
test.beforeEach(async ({ page }) => {
	s.clear();
	for (const file of ["clicks.js", "browser.js"]) {
		const path = fileURLToPath(
			new URL(`../packages/web/dist/${file}`, import.meta.url),
		);
		await page.route(`${s.pages}/${file}*`, (route) =>
			route.fulfill({ path, contentType: "text/javascript" }),
		);
	}
});

test("one approved name per trusted click, including nested and dynamic targets, until cleanup", async ({
	page,
}) => {
	await page.goto(`${s.pages}/app`);
	const open = page.getByText("Open", { exact: true });
	await page.evaluate(async () => {
		const { trackClicks } = await import("/clicks.js");
		window.calls = [];
		const track = (...args) => window.calls.push(args);
		const names = ["open", "save"];
		window.dispose = trackClicks(track, names);
		names.push("unapproved");
		trackClicks(track, ["open", "unapproved"])();
		const duplicate = await import("/clicks.js?duplicate");
		duplicate.trackClicks(track, ["open", "unapproved"]);
		const wrapper = document.createElement("div");
		wrapper.setAttribute("data-folkstats-event", "save");
		document.body.append(wrapper);
		for (const name of [
			"open",
			"unapproved",
			"",
			"Open",
			"constructor",
			"save",
		]) {
			const button = document.createElement("button");
			button.setAttribute("data-folkstats-event", name);
			button.textContent = `dynamic-${name}`;
			wrapper.append(button);
			button.onclick = () => {
				window.handled = true;
			};
		}
		document.querySelector("button").click();
	});
	await open.click();
	await page
		.getByRole("button", { name: "dynamic-open", exact: true })
		.press("Space");
	for (const index of [1, 2, 3, 4])
		await page.locator("div button").nth(index).click();
	expect(await page.evaluate(() => window.handled)).toBe(true);
	expect(await page.evaluate(() => window.calls)).toEqual([["open"], ["open"]]);
	await page.evaluate(() => window.dispose());
	await open.click();
	await page.evaluate(async () => {
		const { trackClicks } = await import("/clicks.js");
		trackClicks((name) => window.calls.push([name]), ["save"]);
		window.dispose();
	});
	await open.click();
	await page.getByText("dynamic-save", { exact: true }).click();
	expect(await page.evaluate(() => window.calls)).toEqual([
		["open"],
		["open"],
		["save"],
	]);
});

test("the tag sends only intent through the normal transport as download and navigation proceed", async ({
	page,
}) => {
	// Load the plain HTML recipe as written, alongside a deferred tracker.
	await page.route(`${s.pages}/click-events.js`, (route) =>
		route.fulfill({
			contentType: "text/javascript",
			body: `import { trackClicks } from "/clicks.js";
				const track = window.folkstats?.track;
				if (track) trackClicks(track, ["save", "leave"]);`,
		}),
	);
	await page.goto(`${s.pages}/start`);
	await page.evaluate(() => window.folkstats.consent(true));
	const download = page.waitForEvent("download");
	await page.getByText("Save").press("Enter");
	expect((await download).suggestedFilename()).toBe("private-name.txt");
	await page.getByText("Private label").click();
	await expect(page.locator("#elsewhere")).toBeVisible();
	await s.waitFor((e) => e.type === "event", 2, 3000);
	const events = s
		.events()
		.filter((e) => e.type === "event")
		.sort((a, b) => a.name.localeCompare(b.name));
	expect(events).toEqual(
		["leave", "save"].map((name) => ({
			name,
			type: "event",
			site: "mm_e2e_site",
			url: `${s.pages}/start`,
			consent: true,
		})),
	);
	expect(s.abandoned).toEqual([]);
});

test("the initialized browser module gates clicks on consent, GPC and the current path", async ({
	page,
}) => {
	await page.goto(`${s.pages}/app`);
	await page.evaluate(async (endpoint) => {
		const { trackClicks } = await import("/clicks.js");
		const { init, track, consent } = await import("/browser.js");
		window.seen = [];
		init({
			site: "mm_e2e_site",
			endpoint,
			requireConsent: true,
			manual: true,
			exclude: ["/private/*"],
			beforeSend(event) {
				window.seen.push(event.name);
				return event;
			},
		});
		window.consent = consent;
		trackClicks(track, ["open"]);
	}, s.endpoint);
	const open = async (expected) => {
		await page.getByText("Open", { exact: true }).click();
		expect(await page.evaluate(() => window.seen)).toEqual(expected);
	};
	await open([]);
	await page.evaluate(() => window.consent(true));
	await open(["open"]);
	await page.evaluate(() => window.consent(false));
	await open(["open"]);
	await page.evaluate(() => {
		window.consent(true);
		history.pushState(null, "", "/private/one");
	});
	await open(["open"]);
	await page.evaluate(() => {
		history.pushState(null, "", "/start");
		Object.defineProperty(navigator, "globalPrivacyControl", { value: true });
		window.consent(true);
	});
	await open(["open"]);
	await s.waitFor((e) => e.name === "open", 1, 3000);
	expect(s.events()).toHaveLength(1);
});

test("blocked listener APIs neither break the app nor leave an active registration", async ({
	page,
}) => {
	await page.goto(`${s.pages}/app`);
	await page.evaluate(async () => {
		const { trackClicks } = await import("/clicks.js");
		window.calls = [];
		const install = () =>
			trackClicks((name) => window.calls.push(name), ["open"]);
		const blocked = () => {
			throw new Error("blocked");
		};
		const key = Symbol.for("@folkstats/web/clicks");
		Object.defineProperty(document, key, { configurable: true, get: blocked });
		install()();
		delete document[key];
		const names = ["open"];
		names[Symbol.iterator] = blocked;
		trackClicks(() => {}, names)();
		const { addEventListener, removeEventListener } = document;
		document.addEventListener = blocked;
		install()();
		document.addEventListener = addEventListener;
		const stop = install();
		document.removeEventListener = blocked;
		stop();
		document.removeEventListener = removeEventListener;
		install();
	});
	await page.getByText("Open").click();
	expect(await page.evaluate(() => window.calls)).toEqual(["open"]);
});
