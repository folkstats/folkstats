"use client";

import { RefreshCw } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { Button } from "@/components/ui/button";

export function Recheck() {
	const router = useRouter();
	const [checking, start] = useTransition();
	const [finished, setFinished] = useState(false);
	const [until] = useState(() => Date.now() + 120_000);
	useEffect(() => {
		if (finished) return;
		const timer = setInterval(() => {
			if (Date.now() >= until) {
				clearInterval(timer);
				setFinished(true);
			} else if (!document.hidden && !checking) {
				start(() => router.refresh());
			}
		}, 10_000);
		return () => clearInterval(timer);
	}, [router, checking, finished, until]);
	return (
		<div className="flex items-center justify-between gap-2">
			<p className="text-xs text-muted-foreground">
				{finished
					? "Automatic checks finished"
					: "Checks every 10 seconds for two minutes"}
			</p>
			<Button
				size="sm"
				variant="outline"
				type="button"
				disabled={checking}
				onClick={() => start(() => router.refresh())}
			>
				<RefreshCw
					aria-hidden="true"
					className={checking ? "motion-safe:animate-spin" : undefined}
				/>
				Check again
			</Button>
		</div>
	);
}
