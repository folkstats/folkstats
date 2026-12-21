import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { expect, it } from "vitest";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const readme = read("README.md");
const prompt = readme.match(
	/## Paste this prompt\n\n\x60{3}text\n([\s\S]*?)\n\x60{3}/,
)?.[1];
const email =
	"Reports and alerts are sent by email through Molted Email (https://molted.email). Email is optional. Every analytics feature works without it, and nothing is emailed until you set it up.";
const plain = readme.replace(/\s+/g, " ");

it("changes only the product name in the accepted #108 prompt at 96518fe9", () => {
	expect(prompt).toContain("the Folkstats checkout");
	const original = prompt.replace(
		"the Folkstats checkout",
		"the Molted Metrics checkout",
	);
	expect(createHash("sha256").update(original).digest("hex")).toBe(
		"5180680797f3627838e901a447f969debb58a8d95fa7374f3080f19b3330702a",
	);
});

it("uses the two consent sentences and avoids promises and forbidden punctuation", () => {
	const text = plain.replace(/[*_`]/g, "");
	expect(text).not.toMatch(
		/anonymous|compliant|GDPR[\s-]*ready|no consent needed|—/i,
	);
	expect(text.replace("https://molted.email", "")).not.toContain(":");
	expect(text).toContain(
		"The default mode sets no cookies and stores nothing on the device. Whether a banner is needed depends on the country and the configuration.",
	);
});

it("keeps the approved #39 service wording confined to Email", () => {
	expect(plain).toContain(`## Email ${email}`);
	// The provider credit belongs only in the Email paragraph.
	const other = readme.replace(/\s+/g, " ").replace(email, "");
	expect(other).not.toMatch(/molted/i);
});

// README uses only inline relative links, local images and one fixed
// provider URL in the Email paragraph. No network request in this suite.
function reachable(target) {
	const [file, fragment] = target.split("#");
	const path = new URL(file, root);
	if (
		!path.href.startsWith(root.href) ||
		!existsSync(path) ||
		!statSync(path).isFile()
	)
		return false;
	if (fragment === undefined) return true;
	const titles = read(file).matchAll(/^#{1,6} (.+)$/gm);
	return Array.from(titles, ([, title]) =>
		title
			.toLowerCase()
			.replace(/[^a-z0-9 -]/g, "")
			.replaceAll(" ", "-"),
	).includes(fragment);
}

it("resolves every local README file, image and heading reference", () => {
	const targets = Array.from(
		readme.matchAll(/\]\(([^)]*)\)/g),
		(match) => match[1],
	);
	expect(targets.length).toBeGreaterThan(0);
	expect(targets.filter((target) => !reachable(target))).toEqual([]);
	expect(readme.match(/https?:\/\/[^\s)]+/g)).toEqual(["https://molted.email"]);
});

it("includes demo screenshots for both themes", () => {
	for (const theme of ["light", "dark"]) {
		const path = `docs/screens/${theme}.png`;
		expect(readme).toMatch(new RegExp(`!\\[[^\\]]+\\]\\(${path}\\)`));
		const file = readFileSync(new URL(path, root));
		expect(file.toString("ascii", 1, 4)).toBe("PNG");
		expect(file.readUInt32BE(16)).toBe(1280);
	}
});
