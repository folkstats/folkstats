export class MigrationFolderError extends Error {
	override name = "MigrationFolderError";
}

/** `0001_events.sql`. Four digits, then lowercase words joined by underscores. */
export const MIGRATION_NAME = /^(\d{4})_([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/;

export function formatNumber(number: number): string {
	return String(number).padStart(4, "0");
}

/**
 * Checks the file names of a migration folder. Every name must fit the
 * pattern, and the numbers must start at 1 and run without a repeat or a gap.
 * The README is not a migration and is left out by the caller.
 */
export function checkMigrationNames(names: string[]): void {
	const bad = names.filter((name) => !MIGRATION_NAME.test(name));
	if (bad.length > 0) {
		throw new MigrationFolderError(
			`Badly named migration file(s) ${bad.join(", ")}. A name looks like 0001_short_name.sql, with lowercase words joined by underscores.`,
		);
	}
	const numbers = names
		.map((name) => Number((MIGRATION_NAME.exec(name) as RegExpExecArray)[1]))
		.sort((a, b) => a - b);
	for (let i = 0; i < numbers.length; i++) {
		const number = numbers[i] as number;
		if (i > 0 && number === numbers[i - 1]) {
			throw new MigrationFolderError(
				`Migration number ${formatNumber(number)} is used twice (duplicate). Renumber the later file.`,
			);
		}
		if (number !== i + 1) {
			throw new MigrationFolderError(
				`Migration numbers have a gap. Expected ${formatNumber(i + 1)} and found ${formatNumber(number)}.`,
			);
		}
	}
}
