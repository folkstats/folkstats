import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import NotFound from "./not-found";

describe("the not found page", () => {
	it("says so in plain words, links home and carries no style or script of its own", () => {
		const html = renderToStaticMarkup(<NotFound />);
		expect(html).toContain("Not found");
		expect(html).toContain("There is nothing at this address.");
		expect(html).toContain('href="/"');
		expect(html).not.toMatch(/<style|<script/);
	});
});
