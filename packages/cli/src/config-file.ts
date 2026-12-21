import { randomUUID } from "node:crypto";
import {
	link,
	lstat,
	open,
	readFile,
	rename,
	stat,
	unlink,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { Failure } from "./client.js";

/** A path can become a link, a directory or another file while pull reads the API. */
export async function inspectDestination(path: string) {
	try {
		const stat = await lstat(path, { bigint: true });
		if (!stat.isFile())
			throw new Failure(
				"Pull can only replace a regular file. It never follows a link.",
			);
		return stat;
	} catch (error) {
		if (error instanceof Failure) throw error;
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new Failure("The destination could not be checked.");
	}
}

/** Stage the complete document privately beside the destination. Hard-link
 * an absent path so even a concurrent create cannot be overwritten. Rename
 * over an approved file after rechecking its identity and change time. */
export async function publishConfig(
	path: string,
	data: string,
	approved: Awaited<ReturnType<typeof inspectDestination>>,
) {
	const temp = join(dirname(path), `.metrics-${randomUUID()}.tmp`);
	let staged = false;
	try {
		const handle = await open(temp, "wx", 0o600);
		staged = true;
		try {
			await handle.writeFile(data, "utf8");
			await handle.sync();
		} finally {
			await handle.close();
		}
		if (approved) {
			const latest = await inspectDestination(path);
			if (
				!latest ||
				latest.dev !== approved.dev ||
				latest.ino !== approved.ino ||
				latest.ctimeNs !== approved.ctimeNs ||
				latest.size !== approved.size
			)
				throw new Failure(
					"The destination changed during pull. Review it and try again.",
				);
			await rename(temp, path);
			staged = false;
		} else {
			await link(temp, path);
		}
	} catch (error) {
		if (error instanceof Failure) throw error;
		throw new Failure(
			"Could not write the config file. Check the destination and permissions.",
		);
	} finally {
		if (staged) await unlink(temp);
	}
}

export const MAX_FILE_BYTES = 1024 * 1024;

/** The file's text. A failure names the path the person gave and nothing read. */
export async function readConfig(path: string): Promise<string> {
	let size: number;
	let isFile: boolean;
	try {
		const info = await stat(path);
		size = info.size;
		isFile = info.isFile();
	} catch {
		throw new Failure(`No file at ${path}.`);
	}
	if (!isFile) throw new Failure(`${path} is not a file.`);
	if (size > MAX_FILE_BYTES) {
		throw new Failure(
			`${path} is larger than 1 MiB, so it is not a config file.`,
		);
	}
	try {
		return await readFile(path, "utf8");
	} catch {
		throw new Failure(`${path} could not be read.`);
	}
}
