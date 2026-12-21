import { expect } from "./fixtures.mjs";

// A fresh Overview starts collapsed. Client navigation can keep it open.
export const advanced = (page) =>
	page.getByRole("button", { name: /^Advanced/ });

export async function showAdvanced(page) {
	const toggle = advanced(page);
	await expect(toggle).toBeVisible();
	if ((await toggle.getAttribute("aria-expanded")) === "false") {
		await toggle.click();
	}
	await expect(toggle).toHaveAttribute("aria-expanded", "true");
}
