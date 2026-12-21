import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
} from "node:fs";
import { join } from "node:path";

// No URLs, visitor IDs, properties or free text, even in a failure message.
function valid(data) {
	if (!data || Object.keys(data).sort().join() !== "automation,pages")
		return false;
	const { automation, pages } = data;
	return (
		Array.isArray(automation) &&
		new Set(automation).size === automation.length &&
		automation.every((flag) => flag === "webdriver" || flag === "headless") &&
		Array.isArray(pages) &&
		pages.length >= 1 &&
		pages.length <= 240 &&
		pages.every(
			(page, i) =>
				Array.isArray(page) &&
				page.length === 2 &&
				Number.isSafeInteger(page[0]) &&
				(i === 0 ? page[0] === 0 : page[0] >= pages[i - 1][0]) &&
				page[0] < 1800000 &&
				["/", "/pricing", "/tag"].includes(page[1]),
		)
	);
}

export function loadRecordings(dir) {
	try {
		if (!lstatSync(dir).isDirectory()) throw Error();
		const files = readdirSync(dir)
			.filter((name) => name !== "README.md")
			.sort();
		if (files.length > 30) throw Error();
		return files.map((name) => {
			if (!/^session-[0-9]{3}\.json$/.test(name)) throw Error();
			const file = join(dir, name);
			if (!lstatSync(file).isFile()) throw Error();
			const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
			try {
				if (fstatSync(fd).size > 16384) throw Error();
				const data = JSON.parse(readFileSync(fd, "utf8"));
				if (!valid(data)) throw Error();
				return data;
			} finally {
				closeSync(fd);
			}
		});
	} catch {
		throw new Error("Invalid recording");
	}
}

export function result(type, bot) {
	if (type === "scripted") return bot ? "caught" : "missed";
	return bot ? "wrongly flagged" : "clear";
}
