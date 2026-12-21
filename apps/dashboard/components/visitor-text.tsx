"use client";

import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { describeBlank, hasVisibleCharacter } from "@/lib/visible-text";

/**
 * The longest value, in characters, that is shown with no control. A longer
 * one is cut by the layout and is a button that opens the whole value. The
 * number is a guess at what fits a chip or a table cell, and a layout can cut
 * a shorter value on a narrow screen. The whole value of every such cell is
 * also in the table under its chart.
 */
export const INLINE_MAX = 20;

const SHAPE =
	"inline-block max-w-full truncate align-bottom [unicode-bidi:isolate]";

/**
 * The one way to show text that a stranger wrote. The value goes in as a React
 * text child and nowhere else, so the browser reads it as text whatever it
 * holds. It is never put in an `href`, `src`, `style` or `title` or in an event
 * handler, never made a link by this component and never given to anything
 * that makes markup. A value can be part of an `aria-label`, where it is text. A bidirectional override in
 * it is kept inside the box, so it cannot reorder the text around it.
 *
 * A site card can wrap its host name in full so pressing it opens the site.
 * Otherwise a long value is cut by CSS and is a button. A press, Enter or Space opens a
 * popover with the whole value as text, wrapped, and Escape or a second press
 * closes it. That works with a keyboard and on a touch screen, which a `title`
 * does not.
 */
export function VisitorText({
	value,
	className,
	wrap = false,
}: {
	value: string;
	wrap?: boolean;
	className?: string;
}) {
	if (!hasVisibleCharacter(value)) return <BlankValue value={value} />;
	if (wrap) {
		return (
			<span className={cn("wrap-anywhere [unicode-bidi:isolate]", className)}>
				{value}
			</span>
		);
	}
	if (value.length <= INLINE_MAX) {
		return <span className={cn(SHAPE, className)}>{value}</span>;
	}
	return (
		<Popover>
			<PopoverTrigger asChild>
				<button
					type="button"
					className={cn(
						SHAPE,
						"cursor-pointer text-left underline decoration-dotted underline-offset-4 outline-offset-2",
						className,
					)}
				>
					{value}
				</button>
			</PopoverTrigger>
			<PopoverContent
				align="start"
				className="max-h-80 w-80 max-w-[90vw] overflow-y-auto p-3"
			>
				<p
					data-slot="visitor-text-full"
					className="text-sm break-all whitespace-pre-wrap [unicode-bidi:isolate]"
				>
					{value}
				</p>
			</PopoverContent>
		</Popover>
	);
}

/**
 * A value with nothing visible in it, an empty one or one of white space or of
 * zero width characters. It would draw as an empty box, so a quiet marker
 * stands for it. The marker is a button whose popover names the length and the
 * code points. It is told apart from a real value that reads "(blank)" by its
 * look (italic, muted, a dashed border) and by its accessible name, which says
 * "Blank value", and a real value of that text is plain text with no control.
 */
function BlankValue({ value }: { value: string }) {
	return (
		<Popover>
			<PopoverTrigger asChild>
				<button
					type="button"
					data-slot="visitor-text-blank"
					aria-label="Blank value. Press to see what it holds."
					className="inline-block cursor-pointer rounded-sm border border-dashed px-1 align-bottom text-xs text-muted-foreground italic outline-offset-2"
				>
					(blank)
				</button>
			</PopoverTrigger>
			<PopoverContent align="start" className="w-72 max-w-[90vw] p-3">
				<p className="text-sm">{describeBlank(value)}</p>
			</PopoverContent>
		</Popover>
	);
}
