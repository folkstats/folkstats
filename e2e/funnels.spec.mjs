import { randomUUID } from "node:crypto";
import { expect, test } from "./fixtures.mjs";
import { advanced, showAdvanced } from "./overview-controls.mjs";
import { watchPolicy } from "./policy.mjs";

// A manage key seeds a config-owned definition. The dashboard reads it
// only through the owner's browser session.
test("opens a config funnel, compares entry groups and retains the range and filters (#91)", async ({
	stack,
	page,
	screenshots,
}) => {
	const { origin } = stack;
	await stack.signIn(page.context());
	const auth = await stack.headers();
	const post = async (path, body, headers = auth) => {
		const res = await fetch(origin + path, {
			method: "POST",
			headers: { ...headers, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		expect(res.ok, path).toBe(true);
		return res.json();
	};
	const range = { from: "2026-11-02", to: "2026-11-29" };
	const { sites } = await (
		await fetch(origin + "/v1/sites?limit=500", { headers: auth })
	).json();
	const demo = [];
	for (const site of sites.filter((s) => s.demo)) {
		const counts = await post(`/v1/sites/${site.id}/query/totals`, {
			range,
			metrics: ["visitors"],
		});
		demo.push({ ...site, count: counts.metrics.visitors });
	}
	demo.sort((a, b) => b.count - a.count);
	const site = demo[0],
		blank = demo.at(-1);
	const id = site.id;
	const slug = "signup-" + randomUUID().slice(0, 8);
	const hostile = "<script>alert(1)</script>";
	const path = `/v1/sites/${id}`;
	const credential = await post("/v1/keys", {
		site_id: id,
		name: "Funnel fixture",
		scopes: ["manage"],
	});
	const api = { authorization: "Bearer " + credential.key };
	const watch = await watchPolicy(page);
	try {
		const def = {
			slug,
			name: "Signup",
			managed_by: "config",
			steps: [
				{ path: "/" },
				{ path: "/pricing" },
				{ event: "signup_started" },
				{ event: "signup_completed" },
			],
		};
		await post(path + "/funnels", def, api);
		await post(
			path + "/funnels",
			{
				...def,
				name: "Unsafe text",
				slug: "text-" + slug,
				steps: [{ path: "/" }, { event: hostile }],
			},
			api,
		);
		const result = (extra = {}) =>
			post(path + "/query/funnel", {
				slug,
				range,
				filters: [{ dimension: "channel", operator: "eq", value: "search" }],
				...extra,
			});
		const all = await result();
		expect(all.steps[0].actors).toBeGreaterThan(all.steps.at(-1).actors);
		const url = `${origin}/s/${site.slug}`;
		await page.goto(
			`${url}?from=${range.from}&to=${range.to}&filter=channel:eq:search`,
		);
		const nav = page.getByRole("navigation", { name: "Pages" });
		const link = nav.getByRole("link", { name: "Funnels" });
		await expect(link).toBeVisible();
		await link.click();
		await expect(page.getByRole("heading", { level: 1 })).toContainText(
			site.hostnames[0],
		);
		await page.getByRole("link", { name: "Signup", exact: true }).click();
		await expect(page).toHaveURL(new RegExp("funnel=" + slug));
		await expect(
			page.getByText("Managed by metrics.config.json · Read-only"),
		).toBeVisible();
		await expect(advanced(page)).toHaveAttribute("aria-expanded", "false");
		await expect(page.getByTestId("advanced-count")).toHaveText("1");
		await expect(page.locator('nav[aria-label="Breakdown"]')).toBeHidden();
		await showAdvanced(page);
		await expect(page.getByRole("list", { name: "Filters" })).toContainText(
			"search",
		);
		await expect(
			page.locator("main").getByRole("button", { name: /Edit|Delete|Create/ }),
		).toHaveCount(0);
		await expect(page.getByRole("link", { name: /Edit|Delete/ })).toHaveCount(
			0,
		);
		await advanced(page).click();
		const help = page.getByRole("button", { name: "About Funnel progress" });
		await help.focus();
		await expect(page.getByRole("tooltip")).toContainText(
			"an unlinked visitor ID",
		);
		await expect(page.getByRole("tooltip")).toContainText(
			"Conversion and drop",
		);
		await page.keyboard.press("Escape");
		const panels = page.getByTestId("funnel-progress");
		const check = async (panel, answer) => {
			const steps = panel.getByTestId("funnel-step");
			await expect(steps).toHaveCount(answer.steps.length);
			for (const [i, step] of answer.steps.entries()) {
				await expect(steps.nth(i).getByTestId("reached")).toHaveText(
					step.actors.toLocaleString("en-US"),
				);
				if (step.conversion !== null) {
					const text =
						step.conversion > 0 && step.conversion < 0.0005
							? "less than 0.1%"
							: step.conversion.toLocaleString("en-US", {
									style: "percent",
									minimumFractionDigits: 1,
									maximumFractionDigits: 1,
								});
					await expect(steps.nth(i).getByTestId("conversion")).toHaveText(text);
				}
				if (i > 0)
					await expect(steps.nth(i).getByTestId("drop")).toContainText(
						step.drop_off.toLocaleString("en-US"),
					);
			}
		};
		await check(panels.first(), all);
		await expect(
			panels.first().locator("svg.recharts-surface").first(),
		).toBeVisible();
		await screenshots(page, "funnels");
		expect(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
		).toBe(true);
		await showAdvanced(page);
		const by = page.getByRole("navigation", { name: "Breakdown" });
		await by.getByRole("link", { name: "Device", exact: true }).click();
		await expect(page).toHaveURL(/by=device/);
		const split = await result({ dimension: "device" });
		expect(split.rows.length).toBeGreaterThan(0);
		await expect(panels).toHaveCount(split.rows.length);
		await check(panels.first(), split.rows[0]);
		await page.reload();
		await expect(page.getByTestId("advanced-count")).toHaveText("2");
		await expect(page.getByText(/Grouped by Device/)).toBeVisible();
		await showAdvanced(page);
		await expect(by.getByRole("link", { name: "Device" })).toHaveAttribute(
			"aria-current",
			"true",
		);
		await check(panels.first(), split.rows[0]);
		await page.getByRole("button", { name: "Date range" }).click();
		await page.getByRole("link", { name: "Last 7 days" }).click();
		await expect(page).toHaveURL(/range=7d/);
		await expect(page).toHaveURL(/by=device/);
		await expect(page).toHaveURL(new RegExp("funnel=" + slug));
		await showAdvanced(page);
		await expect(page.getByRole("list", { name: "Filters" })).toContainText(
			"search",
		);
		const week = await result({ range: { preset: "7d" }, dimension: "device" });
		if (week.rows.length) await check(panels.first(), week.rows[0]);
		else
			await expect(page.getByText("No entries in this range.")).toBeVisible();
		await page.getByRole("link", { name: /Remove the filter/ }).click();
		await expect(page).not.toHaveURL(/filter=/);
		await expect(page.getByTestId("advanced-count")).toHaveText("1");
		await page.goBack();
		await expect(page.getByTestId("advanced-count")).toHaveText("2");
		await page.getByRole("link", { name: "All funnels" }).click();
		await page.getByRole("link", { name: "Unsafe text", exact: true }).click();
		await expect(page.locator("main")).toContainText(hostile);
		await expect(page.locator("main iframe,main img")).toHaveCount(0);
		await page.goto(`${origin}/s/${blank.slug}/funnels`);
		await expect(page.getByRole("link", { name: "New funnel" })).toBeVisible();
		const instructions = page.getByText(
			/metrics\.config\.json.*folkstats apply/,
		);
		await expect(instructions).toBeHidden();
		const setup = page.getByText("Set up from a file");
		await setup.press("Enter");
		await expect(instructions).toBeVisible();
		await setup.click();
		await expect(instructions).toBeHidden();
		await screenshots(page, "funnels-empty");
		await expect(
			page.getByRole("button", { name: /Create|Add|Edit/ }),
		).toHaveCount(0);
		watch.expectClean(expect);
	} finally {
		for (const name of [slug, "text-" + slug])
			await fetch(
				`${origin}${path}/funnels/${name}?managed_by=config&confirm=true`,
				{ method: "DELETE", headers: api },
			);
		await fetch(`${origin}/v1/keys/${credential.id}`, {
			method: "DELETE",
			headers: auth,
		});
	}
});

test("shows Privacy sessions and credits countries without dropping missing labels", async ({
	page,
	stack,
}) => {
	await stack.signIn(page.context());
	const auth = await stack.headers();
	const slug = "studio-" + randomUUID().slice(0, 8);
	const post = async (path, body) => {
		const response = await fetch(stack.origin + path, {
			method: "POST",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		expect(response.ok, path).toBe(true);
		return response.json();
	};
	const site = await post("/v1/sites", {
		slug,
		name: "Studio",
		hostnames: [slug + ".test"],
	});
	const path = "/v1/sites/" + site.id;
	try {
		await post(path + "/funnels", {
			slug: "visit",
			name: "Visit",
			steps: [{ path: "/" }, { path: "/thanks" }],
		});
		const range = { preset: "7d" };
		for (const [index, suffix] of ["/", "/thanks"].entries()) {
			const response = await fetch(stack.origin + "/api/event", {
				method: "POST",
				headers: { "content-type": "text/plain", "user-agent": "Example/1" },
				body: JSON.stringify({
					site: site.site_key,
					url: `https://${slug}.test${suffix}`,
					type: "pageview",
				}),
			});
			expect(response.status).toBe(202);
			await expect
				.poll(
					async () =>
						(
							await post(path + "/query/totals", {
								range,
								metrics: ["pageviews"],
							})
						).metrics.pageviews,
					{ timeout: 30000 },
				)
				.toBe(index + 1);
		}
		await page.goto(
			`${stack.origin}/s/${slug}/funnels?funnel=visit&by=country`,
		);
		const report = page.getByTestId("funnel-progress");
		await expect(report).toContainText("Sessions");
		await page.getByRole("button", { name: "About Funnel progress" }).click();
		await expect(page.getByRole("tooltip")).toContainText(
			"Each session starts a separate funnel.",
		);
		await page.keyboard.press("Escape");
		await expect(report).toContainText("1 of 1 finished");
		await expect(report).toContainText("No country recorded");
		await expect(
			page.getByRole("link", { name: "IP Geolocation by DB-IP" }),
		).toHaveAttribute("href", "https://db-ip.com");
		await showAdvanced(page);
		await expect(page.getByRole("link", { name: "Campaign" })).toHaveCount(0);
		await page.goto(`${stack.origin}/s/${slug}/conversion?range=7d`);
		await expect(page.locator("main")).toContainText("sessions");
		const steps = page.getByTestId("conversion-step");
		await expect(steps).toHaveCount(2);
		await expect(steps.last()).toContainText("100% through");
		await steps.first().click();
		await expect(steps.first()).toHaveAttribute("aria-current", "true");
		await expect(page.locator("main")).not.toContainText("Net revenue");
	} finally {
		await fetch(stack.origin + path, {
			method: "PATCH",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({ archived: true }),
		});
	}
});
