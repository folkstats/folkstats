// Operator-only terminal. No raw CLI arguments, sample contents, server
// responses, stack traces or credentials go into its event log.

import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { exercise } from "./exercise.mjs";
import { prepare } from "./sample.mjs";
import { dispose } from "./services.mjs";

const life = dispose();
const say = (record) => console.log(JSON.stringify(record));
const initial = process.cwd();
const root = mkdtempSync("/tmp/mm-agent-");
life.add(() => {
	process.chdir(initial);
	rmSync(root, { recursive: true, force: true });
});
let stopping = false;
async function stop() {
	stopping = true;
	await life.close();
	process.exit(process.exitCode ?? 0);
}
for (const event of ["SIGINT", "SIGTERM", "SIGHUP"])
	process.once(event, () => void stop());
const timer = setTimeout(() => void stop(), 3600_000);
timer.unref();
try {
	const sample = prepare(root);
	process.chdir(sample.app);
	const harness = await exercise(life, sample);
	const server = createServer((socket) => {
		let received = "",
			used = false;
		socket.on("error", () => {});
		socket.setTimeout(80000, () => socket.destroy());
		socket.on("data", async (data) => {
			if (used || data.length + received.length > 2048) return socket.destroy();
			received += data;
			if (!received.includes("\n")) return;
			used = true;
			try {
				if (busy || stopping) throw Error();
				busy = true;
				try {
					const answer = await harness.request(JSON.parse(received));
					socket.end(JSON.stringify(answer));
					say({ cliExit: answer.code });
				} finally {
					busy = false;
				}
			} catch {
				socket.end(
					JSON.stringify({ code: 1, err: "Exercise refused or unavailable." }),
				);
				say({ cliRefused: true });
			}
		});
	});
	let busy = false;
	server.listen(join(sample.bin, "exercise.sock"));
	await once(server, "listening");
	life.add(() => server.close());
	say({
		sample: sample.app,
		bin: sample.bin,
		command: sample.cli,
		...harness.ready,
	});
	say(await harness.operator("check"));
	const terminal = createInterface({ input: process.stdin, terminal: false });
	for await (const line of terminal) {
		if (line === "stop") break;
		if (busy) {
			say({ busy: true });
			continue;
		}
		busy = true;
		try {
			say(await harness.operator(line.trim()));
		} catch {
			say({ operatorRefused: true, stage: harness.stage() });
		} finally {
			busy = false;
		}
	}
} catch {
	say({ unavailable: true });
	process.exitCode = 1;
} finally {
	await stop();
}
