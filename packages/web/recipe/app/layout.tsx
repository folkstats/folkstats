// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: this example runs outside turbo
import { Folkstats } from "@folkstats/web/react";
import type { ReactNode } from "react";
import { Choices } from "./choices";

// Next stamps its scripts with the per-request nonce from proxy.ts.
export const dynamic = "force-dynamic";
export default function Layout({ children }: { children: ReactNode }) {
	return (
		<html lang="en">
			<body>
				<Folkstats
					site={process.env.MM_EXAMPLE_SITE ?? ""}
					requireConsent
					exclude={["/private/*", "/text"]}
				/>
				<Choices />
				{children}
			</body>
		</html>
	);
}
