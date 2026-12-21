import { Folkstats } from "@folkstats/web/react";
import type { ReactNode } from "react";
import { Marker } from "./marker";

// The recipe's layout. The component starts the tracker once, sends a page
// view on load and on every change of the path, and renders nothing.
export default function Layout({ children }: { children: ReactNode }) {
	return (
		<html lang="en">
			<body>
				<Folkstats site="mm_e2e_site" exclude={["/private/*", "/consent/*"]} />
				{children}
				<Marker />
			</body>
		</html>
	);
}
