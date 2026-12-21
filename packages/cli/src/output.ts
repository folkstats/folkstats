import { escapeText } from "./escape.js";

/**
 * Printing (#77). Human output is lines and short tables, and every value
 * that came from the server goes through `escapeText` here, so a command
 * never prints one any other way. `--json` prints the API's answer and
 * nothing else on standard output, less the free text from visitors that a
 * command leaves out without `--include-untrusted` (`actors list`).
 */
export interface Io {
	out: (text: string) => void;
	err: (text: string) => void;
}

/** A value from the server, ready for a terminal. */
export const text = (value: string): string => escapeText(value);

/** The API's answer as JSON, with the characters a terminal acts on escaped. */
export function printJson(io: Io, value: unknown): void {
	io.out(escapeText(JSON.stringify(value, null, 2), "json"));
}

/**
 * A table with a header row. Cells are escaped. Columns are as wide as their
 * widest cell, counted in UTF-16 units, which is close enough for names.
 */
export function table(headers: string[], rows: string[][]): string {
	const cells = rows.map((row) => row.map(text));
	const widths = headers.map((header, i) =>
		Math.max(header.length, ...cells.map((row) => row[i]?.length ?? 0)),
	);
	const line = (row: string[]) =>
		row
			.map((cell, i) =>
				i === row.length - 1 ? cell : cell.padEnd(widths[i] ?? 0),
			)
			.join("  ")
			.trimEnd();
	return [line(headers), ...cells.map(line)].join("\n");
}

/** Label and value lines. Values are escaped. */
export function fields(pairs: [string, string][]): string {
	const width = Math.max(...pairs.map(([label]) => label.length));
	return pairs
		.map(([label, value]) => `${label.padEnd(width)}  ${text(value)}`)
		.join("\n");
}

/** A list from the server as one cell. */
export const list = (values: readonly string[], empty = "none"): string =>
	values.length === 0 ? empty : values.join(", ");
