// @vitest-environment jsdom
import { expect, it } from "vitest";
import { siteDefaults } from "./domain";

it("normalises one domain and suggests an editable name and slug", () => {
	expect(siteDefaults("  My--Shop.STUDIO.Test. ")).toEqual({
		hostname: "my--shop.studio.test",
		name: "my--shop.studio.test",
		slug: "my-shop-studio-test",
	});
	expect(siteDefaults("Bücher.test")?.hostname).toBe("xn--bcher-kva.test");
	expect(siteDefaults("localhost")?.slug).toBe("localhost");
});
it("fits long valid domains into both fields without a trailing dash", () => {
	const label = "a".repeat(62);
	const defaults = siteDefaults(`${label}.${label}.test`);
	expect(defaults?.slug).toBe(label);
	expect(defaults?.name).toHaveLength(100);
});
it.each([
	"",
	"a..b",
	"203.0.113.1",
	"127.1",
	"localhost:3333",
	"https://shop.test",
	"x.example/path",
	"example.test?x",
	"*.test",
	"owner@test.example",
	"a%2etest",
	"-a.test",
	"a-.test",
	"two words",
	`${"a".repeat(64)}.test`,
])("rejects non-host input %#", (value) => {
	expect(siteDefaults(value)).toBeNull();
});
