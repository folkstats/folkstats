# Run one Search Console command as the owner

Use this optional Bash example from the root of a trusted, built checkout
with Node 26. The [connection guide](../search-console.md) explains when
to run each command. You need the Metrics owner's email and password.
Google credentials play no part in signing in to Metrics.

Use a private terminal on a trusted machine. Keep tracing, session
recording and log capture off. Set `METRICS_URL` to the exact origin you
use for Metrics. Check the host and port yourself before entering your
password. Use HTTPS or HTTP on loopback. For example, for a local
development server on port 3210, run
`export METRICS_URL=http://127.0.0.1:3210`.

Paste this function into Bash once. It prompts privately on the
terminal each time. It keeps standard input available for the Google
key file, passes the Metrics session to just the CLI process and tries
to end that session even when the CLI reports a failure. No credentials
belong in the command line or in the function.

```bash
owner_search() (
  set +x
  set +a
  case "${1-}" in
    authorize|probe|preview|backfill|refresh|disconnect|remove) ;;
    *) echo "Choose an owner command. Use a read key for status and sync." >&2; exit 2 ;;
  esac
  if [[ "$1" == authorize && -t 0 ]]; then
    echo "Redirect the private JSON file into authorize." >&2
    exit 2
  fi
  node -e '
    const origin = process.env.METRICS_URL;
    const url = URL.parse(origin);
    const local = ["127.0.0.1", "localhost", "[::1]"];
    if (!url || url.origin !== origin ||
        !(url.protocol === "https:" ||
          (url.protocol === "http:" && local.includes(url.hostname)))) {
      console.error("Set METRICS_URL to an HTTPS or loopback origin without a trailing slash.");
      process.exit(2);
    }
    console.error("Check your Metrics origin:", origin);
  ' || exit 2
  saved_tty=$(stty -g </dev/tty) || exit 1
  trap 'stty "$saved_tty" </dev/tty' EXIT
  trap 'exit 1' HUP INT TERM
  stty -echo </dev/tty || exit 1
  unset owner_email owner_password
  IFS= read -rs -p "Owner email (hidden): " owner_email </dev/tty || exit 1
  echo >&2
  IFS= read -rs -p "Owner password (hidden): " owner_password </dev/tty || exit 1
  echo >&2
  stty "$saved_tty" </dev/tty || exit 1
  trap - EXIT HUP INT TERM
  exec 3<&0
  builtin printf '%s\n%s\n' "$owner_email" "$owner_password" |
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { spawnSync } from "node:child_process";
    const origin = process.env.METRICS_URL;
    const [email, password] = readFileSync(0, "utf8").split("\n");
    const post = (path, options) => fetch(origin + "/v1/auth/" + path, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(15000), ...options
    });
    try {
      const login = await post("sign-in", {
        headers: {"content-type": "application/json"},
        body: JSON.stringify({email, password})
      });
      if (login.status !== 200) throw Error();
      const cookie = login.headers.get("set-cookie")?.split(";")[0];
      const {csrf_token: csrf} = await login.json();
      if (!cookie || !/^mm_session=[\w-]+$/.test(cookie) ||
          typeof csrf !== "string" || !/^[\w-]+$/.test(csrf)) throw Error();
      try {
        const child = spawnSync(process.execPath, [
          "packages/cli/dist/main.js", "search-console", ...process.argv.slice(1)
        ], {
          stdio: [3, "inherit", "inherit"],
          env: {METRICS_URL: origin, METRICS_SESSION_COOKIE: cookie, METRICS_CSRF_TOKEN: csrf}
        });
        process.exitCode = child.status ?? 1;
      } finally {
        const logout = await post("sign-out", {
          headers: {cookie, "x-csrf-token": csrf}
        }).catch(() => null);
        if (logout?.status !== 204) {
          console.error("Sign-out unconfirmed. Check the connection before retrying.");
          process.exitCode = 1;
        }
      }
    } catch {
      console.error("Owner session failed. Check the origin and sign-in privately.");
      process.exitCode = 1;
    }
  ' -- "$@"
)
```

For example, replace the placeholders and supply the key by redirection
only after reviewing the property and all hosts.

```bash
owner_search authorize SITE_UUID --property https://shop.example/docs/ --host shop.example --confirm --json < /private/path/key.json
owner_search probe SITE_UUID --property https://shop.example/docs/ --host shop.example --revision GRANT_UUID --json
```

Keep the returned revision for the next command. Use a separate read
key for `search-console status` and `search-console sync`. The function
omits search terms. An interrupted process or a failed sign-out can
leave a session active until expiry. A command may already have taken
effect. Check status privately before repeating a write.

Close the private shell when done. Never share a terminal transcript,
sign-in response, session cookie, CSRF token or key file.
