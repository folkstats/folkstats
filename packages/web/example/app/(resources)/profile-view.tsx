"use client";
import { consent } from "@folkstats/web/browser";
import { PageView } from "@folkstats/web/react";
import { usePathname } from "next/navigation";
import { profiles } from "./profiles";

export function ProfileView() {
	const path = usePathname();
	const id = profiles.get(path.slice("/profiles/".length));
	return (
		<>
			<PageView path={path} properties={id ? { page_id: id } : undefined} />
			<button type="button" id="give" onClick={() => consent(true)}>
				Accept
			</button>
			<button type="button" id="withdraw" onClick={() => consent(false)}>
				Withdraw
			</button>
		</>
	);
}
