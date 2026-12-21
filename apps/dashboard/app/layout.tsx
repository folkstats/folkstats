import type { Metadata } from "next";
import { cookies } from "next/headers";
import type { ReactNode } from "react";
import { TopBar } from "@/components/shell/top-bar";
import { BillingNotice } from "@/edition/presentation";
import { ownerSession } from "@/lib/api/owner";
import { loadSites } from "@/lib/sites";
import { parseTheme, THEME_COOKIE, themeAttribute } from "@/lib/theme";
import "./globals.css";

export const metadata: Metadata = {
	title: "Folkstats",
	robots: { index: false, follow: false },
};

/**
 * The shell around every page. The theme comes from a cookie the server
 * reads, so the first paint has the right theme. With no cookie the CSS
 * follows the system. The dashboard serves its own fonts.
 * The server passes a page on only for the signed-in owner, except the
 * sign-in page (#47).
 */
export default async function RootLayout({
	children,
}: {
	children: ReactNode;
}) {
	const theme = parseTheme((await cookies()).get(THEME_COOKIE)?.value);
	// The owner's session, read once for the request. Without one (the sign-in
	// page) the bar has no switcher and no sign-out, and no list is asked for.
	const session = await ownerSession();

	const sites = session === null ? null : await loadSites();
	return (
		<html lang="en" data-theme={themeAttribute(theme)} suppressHydrationWarning>
			<body className="min-h-screen">
				<TopBar
					sites={sites}
					theme={theme}
					csrfToken={session?.csrf_token ?? null}
				>
					{session && <BillingNotice />}
					{children}
				</TopBar>
			</body>
		</html>
	);
}
