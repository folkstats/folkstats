import { expect, it, vi } from "vitest";
import { startApi } from "./boot.mjs";

const env = {
	METRICS_DATABASE_URL: "fixture",
	METRICS_BOOTSTRAP_TOKEN: "private",
};

it("migrates the exercise database before starting the API and passes only its address", () => {
	const order = [];
	const run = vi.fn(() => {
		order.push("migrate");
		return { status: 0 };
	});
	const start = vi.fn(() => order.push("serve"));
	startApi(start, "server", env, run);
	expect(order).toEqual(["migrate", "serve"]);
	expect(run).toHaveBeenCalledWith(process.execPath, ["dist/migrate.js"], {
		cwd: "server",
		env: { METRICS_DATABASE_URL: "fixture" },
		stdio: "ignore",
	});
	expect(start).toHaveBeenCalledWith(["dist/main.js"], "server", env);
});

it.each([1, null])(
	"refuses to start the exercise when migration status is %s",
	(status) => {
		const start = vi.fn();
		const run = () => ({ status, stderr: "private detail" });
		expect(() => startApi(start, "server", env, run)).toThrow(
			/^Exercise migration failed\.$/,
		);
		expect(start).not.toHaveBeenCalled();
	},
);
