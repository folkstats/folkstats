import { ArrowDown, ArrowUp, Equal } from "lucide-react";
import { CHANGE_SUFFIX, type Change } from "@/lib/format";

const ARROWS = { up: ArrowUp, down: ArrowDown, same: Equal } as const;

/** Show direction once and keep the full comparison for screen readers. */
export function ChangeIndicator({ change }: { change: Change }) {
	if (change.direction === "none") return <span>{change.text}</span>;
	const Arrow = ARROWS[change.direction];
	const compact = change.text
		.replace(CHANGE_SUFFIX, "")
		.replace(/^(Up|Down) /, "");
	return (
		<>
			<span aria-hidden="true" className="flex items-start gap-1">
				<Arrow className="mt-px size-3.5 shrink-0" />
				<span>{compact}</span>
			</span>
			<span className="sr-only">{change.text}</span>
		</>
	);
}
