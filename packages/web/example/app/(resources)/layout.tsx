import { Folkstats } from "@folkstats/web/react";
import type { ReactNode } from "react";
import { Marker } from "../(component)/marker";
import { ProfileView } from "./profile-view";

export default function Layout({ children }: { children: ReactNode }) {
	return (
		<html lang="en">
			<body>
				<Folkstats
					site="mm_e2e_site"
					manual
					requireConsent
					exclude={["/profiles/preview"]}
				/>
				<ProfileView />
				{children}
				<Marker />
			</body>
		</html>
	);
}
