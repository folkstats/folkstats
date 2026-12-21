import type { ReactNode } from "react";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { VisitorText } from "@/components/visitor-text";
import { formatNumber } from "@/lib/format";
import { describeBlank, hasVisibleCharacter } from "@/lib/visible-text";

export type ChartTable = {
	columns: string[];
	/** A null cell is a value that was never read. It is shown as missing, never as zero. */
	rows: (string | number | null)[][];
};

/**
 * Every chart sits in this frame. Each chart has a name, and
 * the same numbers are always in a table under it. The table is real
 * markup. Overview and funnel results keep it available without a disclosure.
 */
export function ChartFrame({
	title,
	table,
	children,
	screenReaderTableOnly = false,
	format = formatNumber,
}: {
	title: string;
	table: ChartTable;
	children: ReactNode;
	screenReaderTableOnly?: boolean;
	/** How a number in the table is printed. A count unless the chart holds money. */
	format?: (value: number) => string;
}) {
	// Scroll containers and VisitorText popovers can take keyboard focus.
	// Keep the full label as isolated text in the noninteractive version.
	const TableRoot = screenReaderTableOnly ? "table" : Table;
	const renderText = (value: string) =>
		screenReaderTableOnly ? (
			<VisitorText
				value={hasVisibleCharacter(value) ? value : describeBlank(value)}
				wrap
			/>
		) : (
			<VisitorText value={value} />
		);
	const values = (
		<TableRoot aria-label={screenReaderTableOnly ? title : undefined}>
			<TableHeader>
				<TableRow>
					{table.columns.map((column, i) => (
						<TableHead
							// biome-ignore lint/suspicious/noArrayIndexKey: a column is its place
							key={i}
							className={i === 0 ? undefined : "text-right"}
						>
							{renderText(column)}
						</TableHead>
					))}
				</TableRow>
			</TableHeader>
			<TableBody>
				{table.rows.map((row, r) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: rows have no id
					<TableRow key={r}>
						{row.map((cell, c) => (
							<TableCell
								// biome-ignore lint/suspicious/noArrayIndexKey: a cell is its place
								key={c}
								className={c === 0 ? "max-w-64" : "text-right tabular-nums"}
							>
								{cell === null ? (
									<>
										<span aria-hidden="true">–</span>
										<span className="sr-only">No value</span>
									</>
								) : typeof cell === "number" ? (
									format(cell)
								) : (
									renderText(cell)
								)}
							</TableCell>
						))}
					</TableRow>
				))}
			</TableBody>
		</TableRoot>
	);
	return (
		<figure className={screenReaderTableOnly ? undefined : "space-y-3"}>
			<figcaption className="sr-only">{title}</figcaption>
			{screenReaderTableOnly ? (
				children
			) : (
				<div
					role="img"
					aria-label={`${title}. The same numbers are in the table below.`}
				>
					{children}
				</div>
			)}
			{screenReaderTableOnly ? (
				<div className="sr-only">{values}</div>
			) : (
				<details className="group text-sm">
					<summary className="cursor-pointer text-muted-foreground select-none hover:text-foreground">
						Show as a table
					</summary>
					<div className="mt-2">{values}</div>
				</details>
			)}
		</figure>
	);
}
