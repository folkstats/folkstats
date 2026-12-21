import { compose, sh } from "../stack/harness.mjs";
export class CouldNotRun extends Error {}
export const SERVICES = ["postgres", "server", "dashboard"];
function containerId(project, envFile, service) {
	const id = compose(project, envFile, "ps", "-a", "-q", service)
		.stdout.trim()
		.split("\n")[0];
	if (!id) throw new CouldNotRun(`No container for ${service}.`);
	return id;
}

/** A statement of this script's own, run by psql inside the Postgres container over its local socket. */
export function psql(project, envFile, sql) {
	const run = compose(
		project,
		envFile,
		"exec",
		"-T",
		"postgres",
		"psql",
		"-X",
		"-U",
		"metrics",
		"-d",
		"metrics",
		"-v",
		"ON_ERROR_STOP=1",
		"-tA",
		"-F",
		"|",
		"-c",
		sql,
	);
	if (run.status !== 0) {
		throw new CouldNotRun(`psql failed\n${run.out.slice(-600)}`);
	}
	return run.stdout.trim();
}

export function setLimits(project, envFile, mark) {
	const read = {};
	for (const service of SERVICES) {
		const want = mark.limits[service];
		const id = containerId(project, envFile, service);
		const bytes = want.memory_mb * 1024 * 1024;
		const updated = sh("docker", [
			"update",
			"--memory",
			String(bytes),
			"--memory-swap",
			String(bytes),
			"--cpus",
			String(want.cpus),
			id,
		]);
		if (updated.status !== 0) {
			throw new CouldNotRun(
				`This machine could not apply the limit of ${service}.\n${updated.out.slice(-400)}`,
			);
		}
		const host = JSON.parse(
			sh("docker", ["inspect", "--format", "{{json .HostConfig}}", id]).stdout,
		);
		const cat = (...files) => {
			for (const file of files) {
				const read = sh("docker", ["exec", id, "cat", file]);
				if (read.status === 0 && read.stdout.trim() !== "")
					return read.stdout.trim();
			}
			return "unreadable";
		};
		const effective = {
			memory_max: cat(
				"/sys/fs/cgroup/memory.max",
				"/sys/fs/cgroup/memory/memory.limit_in_bytes",
			),
			swap_max: cat(
				"/sys/fs/cgroup/memory.swap.max",
				"/sys/fs/cgroup/memory/memory.memsw.limit_in_bytes",
			),
			cpu_max: cat(
				"/sys/fs/cgroup/cpu.max",
				"/sys/fs/cgroup/cpu/cpu.cfs_quota_us",
			),
		};
		read[service] = {
			memory: host.Memory,
			memory_swap: host.MemorySwap,
			nano_cpus: host.NanoCpus,
			effective,
		};
		if (
			host.Memory !== bytes ||
			host.MemorySwap !== bytes ||
			host.NanoCpus !== Math.round(want.cpus * 1e9)
		) {
			throw new CouldNotRun(
				`The limit of ${service} was not applied as asked. Read back ${JSON.stringify(read[service])}.`,
			);
		}
	}
	return read;
}

export function containerStats(project, envFile) {
	const ids = SERVICES.map((service) => containerId(project, envFile, service));
	const stats = sh("docker", [
		"stats",
		"--no-stream",
		"--format",
		"{{.Name}}|{{.MemUsage}}|{{.CPUPerc}}",
		...ids,
	]);
	return stats.stdout.trim().split("\n").filter(Boolean);
}
