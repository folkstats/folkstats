// Release tags use the stable subset of SemVer, also valid Docker tags.
export function versionOf(tag) {
	if (
		typeof tag !== "string" ||
		!/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(tag) ||
		tag.length > 129
	)
		throw new Error("Expected a release tag of the form v1.2.3.");
	return tag.slice(1);
}
export function checkPackages(version, packages) {
	if (packages.length !== 3 || !packages.every((value) => value === version))
		throw new Error("Three package versions must match the release.");
}
export function checkVersions({ tag, image, packages, cli, commit, health }) {
	const version = versionOf(tag);
	checkPackages(version, packages);
	if (
		!image.endsWith(`:${version}`) ||
		cli !== version ||
		health?.status !== "ok" ||
		health?.version !== version ||
		!/^[a-f0-9]{40}$/.test(commit) ||
		health.commit !== commit
	)
		throw new Error(
			"Release, image, installed CLI and running server must agree.",
		);
}
export function checkNotes(version, markdown) {
	const entries = markdown
		.replaceAll("\r\n", "\n")
		.split(/^## /m)
		.slice(1)
		.filter((entry) => entry.startsWith(`${version}\n`));
	if (entries.length !== 1)
		throw new Error("Expected one changelog entry for the release.");
	const instructions = entries[0]
		.split(/^### If you installed an earlier version\n/m)[1]
		?.split(/^### /m)[0]
		.trim();
	if (!instructions || /^(?:todo|tbd|\[.*\])\.?$/i.test(instructions))
		throw new Error("Fill in the upgrade instructions for existing installs.");
}
// Inventory the built output. A newly generated file needs review before
// it can enter any tarball, even if its extension looks like JavaScript.
const base = ["package.json", "README.md", "LICENSE"];
const compiled = (...modules) =>
	modules.flatMap((name) => [`dist/${name}.js`, `dist/${name}.d.ts`]);
const inventories = {
	cli: [...base, "THIRD_PARTY_NOTICES.md", "dist/bin/main.js"],
	node: [
		...base,
		...compiled(
			"index",
			"check",
			"checkout",
			"identify",
			"page-request",
			"revenue",
		),
	],
	web: [
		...base,
		...compiled("index", "browser", "clicks", "react", "script"),
		"dist/tracker.d.ts",
	],
};
export function checkContents(files, name) {
	const expected = inventories[name];
	if (
		!expected ||
		expected.length !== files.length ||
		expected.some((path) => !files.includes(path))
	)
		throw new Error("Missing or unexpected file in a release package.");
}
