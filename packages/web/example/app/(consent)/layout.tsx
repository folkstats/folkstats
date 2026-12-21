import { Folkstats } from "@folkstats/web/react";
import type { ReactNode } from "react";

// With consent required the tracker sends nothing until the page calls
// `consent(true)`, here from the button in `buttons.tsx`.
export default function Layout({ children }: { children: ReactNode }) {
	return (
		<html lang="en">
			<body>
				<Folkstats site="mm_e2e_site" exclude={["/private/*"]} requireConsent />
				{children}
			</body>
		</html>
	);
}
