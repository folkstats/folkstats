/**
 * The last step of the build. It bundles the tracker's two ways to load, and
 * minifies the one that is served (#86).
 *
 * - The served script. `src/script.ts` and the core it imports
 *   (`src/tracker.ts`) are bundled into one classic script,
 *   `dist/raw/script.js`, and minified to `dist/script.js`, the file the
 *   server serves.
 * - The npm module. `src/browser.ts` (with the same core) and `src/react.ts`
 *   are bundled as ES modules to `dist/browser.js` and `dist/react.js`. The
 *   component imports `./browser.js` and `react`, so there is one tracker per
 *   page and React is the site's own. Their types come from `tsc`.
 * - The opt-in helper `dist/clicks.js` has no tracker of its own.
 *
 * `MM_MODULE` is false in the script and true in the module. What it guards
 * is module-only (`beforeSend`), and the minifier drops it from the script.
 * The entry of the package for the server (`dist/index.js`) is not touched.
 *
 * The minifier's settings, and why:
 * - Property names are never mangled. The global, its methods, the `data-`
 *   attribute names and the field names of the event are the public surface.
 * - Local names are shortened and comments are dropped. Nothing else about
 *   what the script does may change, so no unsafe compressions are on.
 * - The output language is ES2020, the same as the source, so a newer
 *   operator never appears where the source had none.
 * - Non-ASCII characters are escaped, so the file is the same whatever
 *   charset a page reads it in.
 * - No source map is made or served.
 *
 * `rolldown` is pinned exactly in `package.json` and runs only here. It is a
 * development dependency, so the image's runtime stage does not hold it.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "rolldown";
import { minifySync } from "rolldown/utils";

const path = (name) => fileURLToPath(new URL(name, import.meta.url));
const rawFile = path("dist/raw/script.js");
const servedFile = path("dist/script.js");

/** The bundled files, by name. Nothing is written by rolldown itself. */
async function bundle(options, module) {
	const result = await build({
		...options,
		write: false,
		logLevel: "warn",
		transform: {
			target: "es2020",
			define: { MM_MODULE: module ? "true" : "false" },
		},
	});
	return Object.fromEntries(
		result.output
			.filter((file) => file.type === "chunk")
			.map((file) => [file.fileName, file.code]),
	);
}

/** The minified text of the tracker, the same bytes for the same source. */
export function minifyScript(source) {
	const result = minifySync("script.js", source, {
		module: false,
		sourcemap: false,
		compress: { target: "es2020" },
		codegen: { asciiOnly: true, legalComments: "none" },
	});
	if (result.errors.length > 0) {
		throw new Error(
			`The tracker could not be minified (${result.errors.length} errors).`,
		);
	}
	return result.code;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	mkdirSync(path("dist/raw/"), { recursive: true });
	const script = await bundle(
		{ input: path("src/script.ts"), output: { format: "iife" } },
		false,
	);
	writeFileSync(rawFile, script["script.js"]);
	writeFileSync(servedFile, minifyScript(readFileSync(rawFile, "utf8")));

	// Separate builds, so the component's file imports `./browser.js` as it is and
	// no shared chunk is made. The component keeps its own "use client".
	const modules = {
		...(await bundle(
			{
				input: [path("src/browser.ts"), path("src/clicks.ts")],
				output: { format: "esm", entryFileNames: "[name].js" },
			},
			true,
		)),
		...(await bundle(
			{
				input: path("src/react.ts"),
				external: ["react", "./browser.js"],
				// The directive is kept on the first line, and a test holds that.
				onLog: (level, log, handler) => {
					if (log.code !== "MODULE_LEVEL_DIRECTIVE") handler(level, log);
				},
				output: { format: "esm", entryFileNames: "react.js" },
			},
			true,
		)),
	};
	for (const name of ["browser.js", "clicks.js", "react.js"]) {
		if (typeof modules[name] !== "string") {
			throw new Error(`The module build made no ${name}.`);
		}
	}
	if (Object.keys(modules).length !== 3) {
		throw new Error("The module build made more files than three.");
	}
	for (const [name, code] of Object.entries(modules)) {
		writeFileSync(path(`dist/${name}`), code);
	}
}
