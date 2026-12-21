import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { files, localStack } from "./setup-files.js";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawnSync: spawn }));

it("waits for migrations without a Compose or child deadline on first setup and retry", async () => {
	const dir = await mkdtemp(join(tmpdir(), "mm-setup-wait-"));
	try {
		const storage = await files(dir, {});
		for (const first of [true, false]) {
			spawn.mockReset();
			spawn.mockReturnValueOnce({ status: 0, stdout: "unix:///fixture" });
			spawn.mockReturnValueOnce({ status: 0 });
			await localStack(storage, "3210", {});
			const [cmd, args, options] = spawn.mock.calls[1] ?? [];
			expect(cmd).toBe("docker");
			expect(args).toContain("--wait");
			expect(args).toContain("--no-recreate");
			expect(args.includes("--build")).toBe(first);
			expect.soft(args).not.toContain("--wait-timeout");
			expect.soft(options.timeout).toBeUndefined();
		}
		spawn.mockReset();
		spawn.mockReturnValueOnce({ status: 0, stdout: "unix:///fixture" });
		spawn.mockReturnValueOnce({ status: 1, stderr: "private" });
		await expect(localStack(storage, "3210", {})).rejects.toThrow(
			/Check the migrate service/,
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
