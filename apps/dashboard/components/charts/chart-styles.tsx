/**
 * How a series looks. Series are told apart by the weight of the line, the
 * dash pattern and the fill under it, and never by hue, so a chart stays
 * readable in a greyscale screenshot. At most three series, so no style is
 * ever used twice. The values are in docs/design.md.
 */
export const SERIES_STYLES = [
	{
		name: "solid",
		width: 2.5,
		dash: undefined,
		stroke: "var(--chart-line)",
		fill: "tint",
	},
	{
		name: "dashed",
		width: 1.75,
		dash: "7 4",
		stroke: "var(--chart-line)",
		fill: "hatch",
	},
	{
		name: "dotted",
		width: 1.5,
		dash: "1.5 4",
		stroke: "var(--chart-line-muted)",
		fill: "none",
	},
] as const;

export const MAX_SERIES = SERIES_STYLES.length;

/** A pattern id that is safe in `url(#...)`. React ids hold colons. */
export function patternId(reactId: string, name: string): string {
	return `mm-${name}-${reactId.replace(/[^a-zA-Z0-9]/g, "")}`;
}

/** The diagonal hatch used as a second fill. It must sit inside an svg. */
export function HatchPattern({ id }: { id: string }) {
	return (
		<pattern
			id={id}
			width="6"
			height="6"
			patternUnits="userSpaceOnUse"
			patternTransform="rotate(45)"
		>
			<line
				x1="0"
				y1="0"
				x2="0"
				y2="6"
				stroke="var(--chart-line)"
				strokeWidth="1.5"
				strokeOpacity="0.45"
			/>
		</pattern>
	);
}

/** A short sample of a series' line, for a legend. */
export function LineSample({ index }: { index: number }) {
	const style = SERIES_STYLES[index % MAX_SERIES] ?? SERIES_STYLES[0];
	return (
		<svg width="28" height="8" aria-hidden="true" className="shrink-0">
			<line
				x1="1"
				y1="4"
				x2="27"
				y2="4"
				stroke={style.stroke}
				strokeWidth={style.width}
				strokeDasharray={style.dash}
				strokeLinecap={style.dash === "1.5 4" ? "round" : "butt"}
			/>
		</svg>
	);
}
