/**
 * The current user agents of the main browsers, for the tests of the
 * declared bots (#57) and of the traffic rules (#114). The list is runtime
 * data in `packages/core/src/browser-user-agents.ts`, because the schema of a
 * traffic rule refuses a token any of them holds, and this is the same list.
 */
export { MAINSTREAM_BROWSER_USER_AGENTS as BROWSERS } from "@folkstats/core";
