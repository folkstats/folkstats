// The first run and the owner's sign-in (#47), on the seeded stack. The stack
// was claimed when it started, so the flow first removes the owner with a
// test-only step inside the server container. The install then reads as new:
// every dashboard page sends a stranger to /sign-in, which shows the claim
// form. The flow claims it through the form with the stack's own bootstrap
// token and the same owner as before, signs in through the form, reaches the
// Sites page, signs out with the button, and sees the old cookie refused by
// the page gate and by the API.
//
// Screenshots: the claim form (sign-in-claim), the sign-in form (sign-in), a
// signed-in page (signed-in) and the sign-in form over the attempt limit
// (sign-in-busy).
import { randomBytes } from "node:crypto";
import { browserCookie } from "../scripts/stack/owner.mjs";
import { expect, test } from "./fixtures.mjs";
import { watchPolicy } from "./policy.mjs";
import { bootstrapToken, storedOwner, unclaim } from "./stack.mjs";

test("a new install shows the claim form, the owner claims it and signs in, and signing out ends the session", async ({
	browser,
	stack,
	screenshots,
}) => {
	test.setTimeout(600_000);
	const origin = stack.origin;
	const owner = storedOwner();
	// A context with no cookie, as a stranger arrives.
	const context = await browser.newContext();
	const page = await context.newPage();
	const watch = await watchPolicy(page);

	expect(unclaim().removed).toBe(1);

	// Every page sends a stranger to the sign-in page, which shows the claim.
	for (const path of ["/", "/s/no-such-site", "/kit"]) {
		await page.goto(`${origin}${path}`);
		await expect(page).toHaveURL(`${origin}/sign-in`);
	}
	await expect(
		page.getByRole("heading", { name: "Claim this install" }),
	).toBeVisible();
	await expect(page).toHaveTitle("Folkstats");
	const wordmark = page.getByRole("banner").getByRole("link", {
		name: "Folkstats",
		exact: true,
	});
	await expect(wordmark).toBeVisible();
	await expect(wordmark.locator("svg")).toBeVisible();
	await expect(wordmark).toHaveAttribute("href", "/");
	await expect(page.getByRole("button", { name: "Sign out" })).toHaveCount(0);
	await screenshots(page, "sign-in-claim");

	// A wrong token is refused and said so, and the form stays.
	const claimWith = async (token) => {
		await page.getByLabel("Bootstrap token").fill(token);
		await page.getByLabel("Email").fill(owner.email);
		await page.getByLabel("Password", { exact: true }).fill(owner.password);
		await page.getByRole("button", { name: "Claim" }).click();
	};
	await claimWith(randomBytes(24).toString("base64url"));
	await expect(page).toHaveURL(`${origin}/sign-in?error=claim`);
	await expect(page.getByRole("alert")).toHaveText(
		"The bootstrap token was not accepted.",
	);
	await expect(
		page.getByRole("heading", { name: "Claim this install" }),
	).toBeVisible();

	// The right token claims the install, and the page then asks to sign in.
	await claimWith(bootstrapToken());
	await expect(page).toHaveURL(`${origin}/sign-in`);
	await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
	await expect(page.getByLabel("Bootstrap token")).toHaveCount(0);
	await screenshots(page, "sign-in");

	// A wrong password is refused with the same words as a wrong email.
	const signInWith = async (email, password) => {
		await page.getByLabel("Email").fill(email);
		await page.getByLabel("Password", { exact: true }).fill(password);
		await page.getByRole("button", { name: "Sign in" }).click();
	};
	await signInWith(owner.email, randomBytes(16).toString("base64url"));
	await expect(page).toHaveURL(`${origin}/sign-in?error=sign-in`);
	await expect(page.getByRole("alert")).toHaveText(
		"The email or the password was not accepted.",
	);
	await expect((await context.cookies()).map((c) => c.name)).not.toContain(
		"mm_session",
	);

	// The right one signs in and lands on the Sites page.
	await signInWith(owner.email, owner.password);
	await expect(page).toHaveURL(`${origin}/`);
	await expect(page.getByRole("heading", { name: "Sites" })).toBeVisible();
	await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
	const session = (await context.cookies()).find(
		(c) => c.name === "mm_session",
	);
	expect(session).toMatchObject({
		httpOnly: true,
		secure: true,
		sameSite: "Lax",
		path: "/",
	});
	// The page cannot read the cookie.
	expect(await page.evaluate(() => document.cookie)).not.toContain(
		"mm_session",
	);
	await screenshots(page, "signed-in");

	// Signing out ends the session and goes back to the sign-in page.
	await page.getByRole("button", { name: "Sign out" }).click();
	await expect(page).toHaveURL(`${origin}/sign-in`);
	await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();

	// Over the attempt limit, the page says so in words that hold for the
	// minute and for the day (#341), and names neither. The state is reached
	// by its address, so the flow does not use up the stack's limit.
	// A page loaded whole also has Next's empty route announcer as an alert,
	// so the page's own sentence is found by its element.
	await page.goto(`${origin}/sign-in?error=busy`);
	await expect(page.locator("p[role=alert]")).toHaveText(
		"Too many attempts. Try again later. The person who runs the server can clear this with a restart.",
	);
	await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
	await screenshots(page, "sign-in-busy");
	await page.goto(`${origin}/`);
	await expect(page).toHaveURL(`${origin}/sign-in`);

	// The old cookie, replayed in a fresh context and to the API, is refused.
	const replay = await browser.newContext();
	await replay.addCookies([browserCookie(origin, session.value)]);
	const again = await replay.newPage();
	await again.goto(`${origin}/`);
	await expect(again).toHaveURL(`${origin}/sign-in`);
	const api = await fetch(`${origin}/v1/sites`, {
		headers: { cookie: `mm_session=${session.value}` },
	});
	expect(api.status).toBe(401);

	// Nothing the policy stops was tried on any of these pages, and every page
	// came with the policy. The gate's own 303 has no body and no policy.
	expect(watch.violations).toEqual([]);
	expect(watch.executed).toEqual([]);
	const pages = watch.documents.filter((doc) => doc.status === 200);
	expect(pages.length).toBeGreaterThan(5);
	for (const doc of pages) {
		expect(doc.policy, doc.url).toMatch(/^default-src 'self'/);
	}
	await replay.close();
	await context.close();
});
