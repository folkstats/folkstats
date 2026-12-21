import { formatNumber } from "@/lib/format";

const WIDTH = 240;
const HEIGHT = 40;
const PAD = 2;

/**
 * The line of a site's card, 24 hourly points, one grey line that stretches to the
 * width of the card with a stroke that does not stretch. It is plain SVG
 * made of attributes only and has no `style`, so the page's policy lets it
 * render on the server. The line is as strong as the text (`currentColor`), a
 * flat line sits on the floor, and the numbers are in the page as text too, for
 * a screen reader and for anyone who cannot see a line. The graph itself is
 * hidden from assistive technology, as the charts are.
 */
export function Sparkline({ values }: { values: readonly number[] }) {
	const max = Math.max(1, ...values);
	const step = values.length > 1 ? (WIDTH - 2 * PAD) / (values.length - 1) : 0;
	const points = values
		.map((value, i) => {
			const x = PAD + i * step;
			const y = HEIGHT - PAD - (value / max) * (HEIGHT - 2 * PAD);
			return `${x.toFixed(1)},${y.toFixed(1)}`;
		})
		.join(" ");
	return (
		<>
			<svg
				data-testid="card-graph"
				aria-hidden="true"
				focusable="false"
				viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
				preserveAspectRatio="none"
				className="block h-10 w-full text-muted-foreground"
			>
				<polyline
					points={points}
					fill="none"
					stroke="currentColor"
					strokeWidth="1.5"
					vectorEffect="non-scaling-stroke"
					strokeLinejoin="round"
					strokeLinecap="round"
				/>
			</svg>
			<span className="sr-only">
				Visitors each hour, oldest first. {values.map(formatNumber).join(", ")}
			</span>
		</>
	);
}
