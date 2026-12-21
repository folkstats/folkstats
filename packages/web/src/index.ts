/**
 * Where the built tracker is. `tsc` writes `script.js` next to this file, and
 * the server serves it at `/script.js`. The image holds it because the server
 * depends on this package.
 */
export const scriptFile = new URL("./script.js", import.meta.url);
