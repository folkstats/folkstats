"use client";

import { Monitor, Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
	nextTheme,
	type ThemeChoice,
	themeAttribute,
	themeCookie,
} from "@/lib/theme";

const LABEL: Record<ThemeChoice, string> = {
	system: "Theme follows the system. Change it.",
	light: "Theme is light. Change it.",
	dark: "Theme is dark. Change it.",
};

const ICON = { system: Monitor, light: Sun, dark: Moon } as const;

/** Cycles system, light and dark, and remembers the choice in a cookie. */
export function ThemeToggle({
	choice,
	onChange,
}: {
	choice: ThemeChoice;
	onChange: (next: ThemeChoice) => void;
}) {
	const Icon = ICON[choice];

	function change() {
		const next = nextTheme(choice);
		const attribute = themeAttribute(next);
		if (attribute)
			document.documentElement.setAttribute("data-theme", attribute);
		else document.documentElement.removeAttribute("data-theme");
		// biome-ignore lint/suspicious/noDocumentCookie: the Cookie Store API is not in every browser
		document.cookie = themeCookie(next);
		onChange(next);
	}

	return (
		<Button
			type="button"
			variant="ghost"
			size="icon"
			className="appearance"
			aria-label={LABEL[choice]}
			title={LABEL[choice]}
			onClick={change}
		>
			<Icon aria-hidden="true" />
			<span className="hidden">{choice}</span>
		</Button>
	);
}
