"use client";

import { CircleQuestionMark } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/utils";

const OPEN_HELP = "folkstats:open-help";

type State = "closed" | "hover" | "focus" | "pinned";

/** Optional guidance only. Use inline text, with no links or other controls. */
export function Help({
	label,
	icon,
	children,
	className,
}: {
	label: string;
	icon?: React.ReactNode;
	children: React.ReactNode;
	className?: string;
}) {
	const id = useId();
	const [state, setState] = useState<State>("closed");
	const open = state !== "closed";
	const timer = useRef<number | undefined>(undefined);
	// Dismiss any earlier help, including a pinned preview, without moving focus.
	useEffect(() => {
		if (!open) return;
		const dismiss = () => setState("closed");
		document.dispatchEvent(new Event(OPEN_HELP));
		document.addEventListener(OPEN_HELP, dismiss);
		return () => {
			document.removeEventListener(OPEN_HELP, dismiss);
			window.clearTimeout(timer.current);
		};
	}, [open]);

	// Allow the pointer to cross the gap to the portalled text.
	function leave() {
		if (state !== "hover") return;
		window.clearTimeout(timer.current);
		timer.current = window.setTimeout(() => {
			setState((current) => (current === "hover" ? "closed" : current));
		}, 200);
	}

	// Keep focus on the trigger. At high zoom, let the same keys that scroll
	// a page reveal any help text that doesn't fit above or below the button.
	function scrollHelp(event: React.KeyboardEvent<HTMLButtonElement>) {
		if (
			!open ||
			event.altKey ||
			event.ctrlKey ||
			event.metaKey ||
			event.shiftKey
		)
			return;
		const box = document.getElementById(id);
		if (!box || box.scrollHeight <= box.clientHeight) return;
		const page = Math.max(1, box.clientHeight - 20);
		const destinations: Record<string, number> = {
			ArrowUp: box.scrollTop - 20,
			ArrowDown: box.scrollTop + 20,
			PageUp: box.scrollTop - page,
			PageDown: box.scrollTop + page,
			Home: 0,
			End: box.scrollHeight - box.clientHeight,
		};
		const to = destinations[event.key];
		if (to === undefined) return;
		event.preventDefault();
		box.scrollTop = to;
	}

	return (
		<Popover open={open} onOpenChange={() => setState("closed")}>
			<PopoverTrigger
				asChild
				aria-haspopup={false}
				aria-controls={open ? id : undefined}
				onPointerEnter={(event) => {
					if (event.pointerType === "touch") return;
					window.clearTimeout(timer.current);
					if (!open) setState("hover");
				}}
				onPointerLeave={leave}
				onKeyDown={scrollHelp}
				onFocus={() => {
					if (state !== "pinned") setState("focus");
				}}
				onClick={(event) => {
					// The first press keeps a preview open. A second dismisses it.
					event.preventDefault();
					setState(state === "pinned" ? "closed" : "pinned");
				}}
			>
				<Button
					type="button"
					variant="ghost"
					size="icon-xs"
					aria-label={`About ${label}`}
					aria-describedby={id}
					className={cn(
						"align-middle text-muted-foreground aria-expanded:text-foreground",
						className,
					)}
				>
					{icon ?? (
						<CircleQuestionMark aria-hidden="true" className="size-3.5" />
					)}
				</Button>
			</PopoverTrigger>
			{/* Keep the description available before focus, including during SSR. */}
			{!open && (
				<span id={id} hidden>
					{children}
				</span>
			)}
			<PopoverContent
				id={id}
				role="tooltip"
				side="top"
				collisionPadding={8}
				className="max-h-(--radix-popover-content-available-height) max-w-[calc(100vw-1rem)] overflow-y-auto p-3 text-sm wrap-anywhere"
				onOpenAutoFocus={(event) => event.preventDefault()}
				onCloseAutoFocus={(event) => event.preventDefault()}
				onPointerEnter={() => window.clearTimeout(timer.current)}
				onPointerLeave={leave}
			>
				{children}
			</PopoverContent>
		</Popover>
	);
}
