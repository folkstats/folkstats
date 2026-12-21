// Manual #85 check. Use only a cached Caddy Alpine image. The test
// container has just loopback, no mounts, no published ports or credentials.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const docs = readFileSync(
	new URL("../docs/operations.md", import.meta.url),
	"utf8",
);
const files = Array.from(
	docs.matchAll(/```caddyfile\n([\s\S]*?)\n```/g),
	(match) => match[1],
);
if (files.length !== 2) throw new Error("Expected both Caddyfiles.");
const image = process.argv[2] ?? "caddy:2.11.9-alpine";
if (!/^caddy:\d+\.\d+\.\d+-alpine$/.test(image))
	throw new Error("Use a versioned Caddy Alpine image.");

for (const [i, file] of files.entries()) {
	const direct = i === 0;
	const name = direct ? "direct" : "tunnel";
	const controls =
		"admin off\n auto_https disable_redirects\n skip_install_trust";
	let conf = file.startsWith("{\n")
		? file.replace("{\n", `{\n ${controls}\n`)
		: `{\n ${controls}\n}\n${file}`;
	conf = conf.replaceAll(/172\.30\.8[56]\.[23]/g, "127.0.0.1");
	if (direct)
		conf = conf.replace(
			"stats.example.com {",
			"https://stats.example.com:8443 {\n bind 127.0.0.1\n tls internal",
		);
	const url = direct
		? "https://stats.example.com:8443"
		: "http://stats.example.com:8080";
	// Leave port 3210 closed so both requests must reach the proxy error
	// handler. Check the process output directly, before any Docker log driver.
	const input = `set -eu
cat >/tmp/Caddyfile <<'END'
${conf}
END
caddy run --config /tmp/Caddyfile --adapter caddyfile >/tmp/runtime 2>&1 &
sleep 1
wget --no-check-certificate -T 3 -Y off --header "X-Forwarded-For: 192.0.2.90" \\
  --header "CF-Connecting-IP: 198.51.100.91" --header "X-Check: plantedheader" \\
  -U plantedagent -O /dev/null "${url}/health?probe=planteduri" 2>&1 | grep -q '502 Bad Gateway'
sleep 1
if grep -Eq '192[.]0[.]2[.]90|198[.]51[.]100[.]91|planted|remote_ip' /tmp/runtime; then exit 42; else test "$?" -eq 1; fi
`;
	const result = spawnSync(
		"docker",
		[
			"run",
			"--rm",
			"--network",
			"none",
			"--pull=never",
			"--add-host",
			"stats.example.com:127.0.0.1",
			"-i",
			image,
			"sh",
		],
		{ input, timeout: 15000 },
	);
	if (result.status === 0)
		console.log(`${name} 502, no request markers in Caddy output`);
	else {
		console.error(
			`${name} ${result.status === 42 ? "request data reached the runtime log" : "could not verify the 502 path"}`,
		);
		process.exitCode = 1;
	}
}
