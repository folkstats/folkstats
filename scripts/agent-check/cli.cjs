// Copied beside the private exercise socket. It never has credentials.
const { createConnection } = require("node:net");
const client = createConnection(`${__dirname}/exercise.sock`);
client.setTimeout(75000, () => client.destroy(Error()));
client.on("error", () => {
	console.error("The exercise is unavailable.");
	process.exitCode = 1;
});
client.write(`${JSON.stringify(process.argv.slice(2))}\n`);
let result = "";
client.on("data", (chunk) => {
	result += chunk;
});
client.on("end", () => {
	const { code, out, err } = JSON.parse(result);
	if (out) console.log(out);
	if (err) console.error(err);
	process.exitCode = code;
});
