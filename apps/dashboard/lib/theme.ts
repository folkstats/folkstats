/**
 * The theme choice. With no cookie the system preference decides, in CSS. A
 * choice of light or dark is kept in a cookie that the server reads, so the
 * first paint has the right theme and no script has to run before it.
 */
export const THEME_COOKIE = "mm_theme";
export type ThemeChoice = "system" | "light" | "dark";

const ONE_YEAR_SECONDS = 365 * 24 * 60 * 60;

/** The stored choice, or "system" for a missing or unknown value. */
export function parseTheme(value: string | undefined | null): ThemeChoice {
	return value === "light" || value === "dark" ? value : "system";
}

/** The order the toggle goes through. */
export function nextTheme(current: ThemeChoice): ThemeChoice {
	if (current === "system") return "light";
	if (current === "light") return "dark";
	return "system";
}

/** The value of the data-theme attribute, or undefined to follow the system. */
export function themeAttribute(
	choice: ThemeChoice,
): "light" | "dark" | undefined {
	return choice === "system" ? undefined : choice;
}

/** The Set-Cookie text, for the document, that stores or clears the choice. */
export function themeCookie(choice: ThemeChoice): string {
	const base = `${THEME_COOKIE}=${choice === "system" ? "" : choice}; Path=/; SameSite=Lax`;
	return choice === "system"
		? `${base}; Max-Age=0`
		: `${base}; Max-Age=${ONE_YEAR_SECONDS}`;
}
