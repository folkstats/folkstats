// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { Help } from "./help";

it("keeps page scrolling unless the open explanation overflows", async () => {
	render(<Help label="sessions">Sessions on this site.</Help>);
	const button = screen.getByRole("button", { name: "About sessions" });
	const end = () => fireEvent.keyDown(button, { key: "End" });
	expect(end()).toBe(true);
	fireEvent.focus(button);
	const box = await screen.findByRole("tooltip");
	expect(end()).toBe(true);
	Object.defineProperties(box, {
		clientHeight: { value: 60 },
		scrollHeight: { value: 170 },
	});
	expect(fireEvent.keyDown(button, { key: "End", ctrlKey: true })).toBe(true);
	expect(end()).toBe(false);
	expect(box.scrollTop).toBe(110);
});
