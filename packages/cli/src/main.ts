#!/usr/bin/env node
import { run } from "./run.js";

// The `folkstats` command. Everything it does is in run.ts, which the
// tests drive directly. This file only joins it to the process.

/** The most of standard input a command reads. */
const MAX_INPUT_BYTES =
	process.argv.includes("--mapping") ||
	process.argv.includes("--statement") ||
	process.argv[2] === "funnels"
		? 2097153
		: 8192;

/**
 * Standard input as text, at most `MAX_INPUT_BYTES`. Empty when it is a
 * terminal, so a command never waits for someone to type.
 */
async function readInput(): Promise<string> {
	if (process.stdin.isTTY) return "";
	const parts: Buffer[] = [];
	let size = 0;
	for await (const chunk of process.stdin) {
		const bytes = chunk as Buffer;
		parts.push(bytes);
		size += bytes.length;
		if (size >= MAX_INPUT_BYTES) break;
	}
	return Buffer.concat(parts).subarray(0, MAX_INPUT_BYTES).toString("utf8");
}
const code = await run(process.argv.slice(2), {
	env: process.env,
	input: readInput,
	out: (text) => process.stdout.write(`${text}\n`),
	err: (text) => process.stderr.write(`${text}\n`),
});
process.exitCode = code;
