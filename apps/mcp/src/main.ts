import {
	StdioServerTransport,
	serveStdio,
} from "@modelcontextprotocol/server/stdio";
import { connection } from "./access.js";
import { serverFor } from "./server.js";

try {
	if (process.argv.length !== 2) throw new Error();
	connection(process.env);
	serveStdio(() => serverFor(process.env), {
		transport: new StdioServerTransport(process.stdin, process.stdout, {
			maxBufferSize: 1024 * 1024,
		}),
	});
} catch {
	process.stderr.write(
		"Check METRICS_URL, METRICS_SITE_ID, private METRICS_API_KEY and optional METRICS_MCP_SETUP. Arguments are not accepted.\n",
	);
	process.exitCode = 1;
}
