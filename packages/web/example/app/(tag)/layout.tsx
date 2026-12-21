import type { ReactNode } from "react";

// The script tag on a site that proxies the script and the endpoint. The
// script is loaded from the site's own origin, so it sends to /api/event there.
export default function Layout({ children }: { children: ReactNode }) {
	return (
		<html lang="en">
			<body>
				<script
					src="/script.js"
					data-site="mm_e2e_site"
					data-exclude="/private/*,/consent/*"
				/>
				{children}
			</body>
		</html>
	);
}
