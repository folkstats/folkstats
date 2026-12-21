import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../../..");
export default {
	poweredByHeader: false,
	outputFileTracingRoot: root,
	turbopack: { root },
};
