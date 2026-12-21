import { SlidersHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";

export function AdvancedButton({
	id,
	expanded,
	setExpanded,
	count,
}: {
	id: string;
	expanded: boolean;
	setExpanded: (open: boolean) => void;
	count: number;
}) {
	return (
		<Button
			type="button"
			variant={expanded ? "secondary" : "outline"}
			aria-controls={id}
			aria-expanded={expanded}
			className="max-sm:gap-1 max-sm:has-[>svg]:px-2"
			onClick={() => setExpanded(!expanded)}
		>
			<SlidersHorizontal aria-hidden="true" className="hidden sm:block" />
			Advanced
			{count ? (
				<span
					data-testid="advanced-count"
					className="rounded-full bg-foreground px-1.5 text-sm tabular-nums text-background"
				>
					{count}
				</span>
			) : null}
		</Button>
	);
}
