# Molted Email contract

All provider facts below come from the [public agent reference](https://molted.email/skill.md)
read on **2026-12-13**. The section names and dates identify the source
of each group. No account, production API, inbox or live send was tested.

## Sender and fake (`#11`)

**Host and authentication.** Public reference, introduction and Create
your API key, 2026-12-13. Use `https://mailbox.molted.email` with
`Authorization: Bearer <key>`. This host infers the tenant from the key.
The separate API host needs a tenant ID. The client never uses it.

**One message.** Public reference, Core Workflow and Email Humanizer,
2026-12-13. Send JSON by `POST /v1/agent/request-send`. Pass
`recipientEmail`, an explicit `mailboxId`, `dedupeKey` and a `payload`
with `subject` and `text`, plus `html` when supplied (`#16`). Omitting `templateId` selects `_default`
and uses the inline content. Set `humanize` to false to prevent rewriting.

**Results.** Public reference, Core Workflow and Getting Started,
2026-12-13. Inspect the JSON even on HTTP 200.

- `queued` and `scheduled` include a `requestId`. The latter also
  includes `scheduledAt`. Neither establishes delivery.
- `pending_approval` needs a human decision. It includes a reason and
  message. A policy refusal returns `blocked` with a reason such as
  `cooldown`. A lease conflict can have a null request ID.
- A repeated key returns `blocked` with reason `duplicate`,
  `duplicate: true` and the original `requestId`. It tells us the key
  was used. The original outcome still matters.

**Retries.** Public reference, Idempotency and Rate Limits, 2026-12-13.
Keep one stable key per logical message, at most 255 characters. Omission
or blanks give HTTP 400 with `dedupe_key_required`. Excess length fails
validation with HTTP 400. A duplicate consumes no additional quota.
The reference gives no expiry or safe replay window. Never infer
indefinite protection or use a fresh key to resolve a lost reply.

**Budget.** Public reference, Check Budget and Rate Limits,
2026-12-13. `GET /v1/agent/budget` reports `used`, `limit` and
`remaining` under `hourly`, `daily` and `monthly`. The separate
`negativeSignals` object gives `count`, `budget` and `remaining` for
bounces and complaints (50 per 24 hours). Inbound allowance is separate.
Queued and scheduled mail use quota, as does approved mail once queued.
Policy blocks do not. Verified team addresses use only the hourly quota.

**Errors.** Public reference, Error Handling, 2026-12-13. Invalid
credentials give 401. A scope or role denial gives 403. A
`role_required` response can include `message` and `how_to_fix`.
An HTTP 429 can include `error` set to `rate_limited`,
`retryAfterSeconds` and a `Retry-After` header. HTTP 503 can signal
`suppression_check_unavailable`. There is no single assumed error
envelope. A trace ID identifies an HTTP exchange separately from a
send request.

### Client decisions and fake assumptions

- The client accepts only the fixed host outside tests or a loopback
  origin at `127.0.0.1` or `[::1]`. In tests even the default host
  throws. Redirects fail, the default timeout is five seconds and one
  call makes one attempt. A key and mailbox are both required.
- The adapter reports 4xx responses as rejected except 408 and 429.
  These, transport failures, unexpected statuses and unreadable send
  results are unavailable. It discards raw bodies, reasons and IDs.
  For budgets we require four nonnegative safe integer counts.
  Missing, null, malformed or unreadable counts return no budget.
  Unlimited quota representation is unverified.
- The [loopback fake](../apps/server/src/testing/fake-molted.ts)
  models these two endpoints for one key, one mailbox and ordinary
  recipients. It remembers requests for its lifetime, starts at the
  full Free limits after ramp-up and has no window reset. Tests can
  set the hourly balance, choose a policy outcome, deny budget access,
  lose the next accepted reply or inject an HTTP fault. It never
  delivers mail or simulates a human decision.
- For tests we assume an `error` field for validation and access
  failures, including `unauthorized` for a bad key, `validation_error`
  for a malformed request and `not_found` on an unknown route. These
  names and the example message strings are fixtures. The client
  ignores error bodies. A denied budget uses the role example above.
  The fake checks the required fields used here and refuses other
  mailboxes. It does not model all valid templates, plans or scopes.

## Setup research for `#22`

These account operations are separate from routine sends. See the setup implementation below for the fake's scope.

**Sign-up.** Public reference, Getting Started, Sign up and Create your
API key, 2026-12-13. An agent can submit the developer's real address
with `name`, `email` and `password` as JSON to
`POST /api/auth/sign-up/email`. The session cookie authorizes
`POST /v1/me/keys` with a JSON `label`. Save `rawKey` privately at
that point. It appears once, before the human takes over. A paused
signup can return 403 with `code` set to `SIGNUPS_CLOSED`. Three
signup attempts per hour per client address include refusals.
An address supplied at signup has no established proof of delivery.

**Human handoff.** Public reference, Give your human a link and Activate
billing, 2026-12-13. An owner admin key covering all mailboxes can
call `POST /v1/agent/login-token` with JSON `{}`. For an eligible
outside inbox on an agent-owned account, `kind` is `takeover`,
`url` is null and Molted emails the link. The person opens it within
24 hours and sets a password. Sessions end and API keys survive.
Repeats inside 15 minutes report `alreadySent` and reuse the expiry.
Reserved addresses can start a different claim flow. Never invent
an address. Trial sends start blocked. Free requires a verified
person with a non-disposable address and plan activation
(`POST /v1/billing/activate-free`). A click alone cannot prove readiness.

**Mailboxes.** Public reference, Getting Started and Mailboxes,
2026-12-13. `GET /v1/agent/mailboxes` lists them.
`GET /v1/agent/setup` shows available IDs, addresses and statuses in
the credentials step's `details.mailboxes`. Use the optional
`mailboxId` query to check a candidate and inspect `readyToSend`.
A human approval can still be required. The signup mailbox starts as
default. Without an explicit ID a scoped key uses its first active
mailbox. Choose an active, authorized ID explicitly. A JSON
`POST /v1/agent/mailboxes` with `address` and `displayName` creates
a mailbox. Shared or verified domains can activate immediately.
Shared addresses are globally unique and restricted. Never modify a
foreign mailbox. The list response envelope is unverified.

**Initial limits.** Public reference, Rate Limits and Check
Budget, 2026-12-13. Free allows 3,000 monthly and 40 hourly. Its
daily cap rises from 20 in week one to 50 in week two and then 100.
Poor reputation or a paused mailbox can hold the ramp. Read the
effective `daily.limit`. A paid plan's three-day trial has 100 total,
50 daily and 20 hourly. These figures cannot replace a budget read.

## Setup implementation and test limits (`#22`)

**Checked again on 2026-12-13.** See the public reference above,
sections Getting Started, Authentication, Workspace roles, Mailboxes
and Check Budget. The setup route reads the credentials step's
`details.tenantId` and `details.mailboxes`, including each mailbox
`id`, `address` and `status`. It expects a completed `plan` step
and checks `readyToSend` with the chosen mailbox. These fields come
from the setup example. A rejected or malformed response stops
setup. The client never follows a URL or suggestion from a response.

**Ownership and keys.** A label-only signup key grants admin access
to all mailboxes. It survives account takeover. The reference gives
no automatic expiration for this key. Treat it as live until revoked.
With the signup key the server requests a narrower key through
`POST /v1/agent/keys`. It sends `label` and one entry in
`mailboxScopes` containing the selected `mailboxId` and permissions
`read` and `send`. Save `rawKey` from that response once. A successful
setup replaces the encrypted admin key locally. It cannot revoke
remote keys on the owner's behalf.

After verifying the sender, the owner should inspect API keys in
Molted, identify **Metrics setup** by ID, creation time and scope,
check the **Metrics sender** key and revoke the setup key. The public
key API lists keys with `GET /v1/agent/keys` and revokes a specific
one with `DELETE /v1/agent/keys/:id`. Inspect any other grants,
including children via `createdByKeyId`. Check the sender again after
revocation. A caller-supplied key is used as supplied. Prefer a key
limited to one mailbox with read and send rights.

**Mailbox creation.** The server selects a single active mailbox.
With no listed mailboxes it records the intended tenant and unique
shared sender address before requesting creation. It expects
`tenantId`, `id`, `address` and active `status` as in the example.
After a lost reply only that same tenant and exact address may resume
the setup. An empty or stale list then stops without another create.
The human's inbox is a separate input and must never be invented.
There is no update, activation, policy change or billing call.

**What is simulated.** The loopback fake now additionally models the
signup session cookie, one-time key shapes, human handoff and an
activation switch, the setup checklist, a missing or inactive mailbox,
a lost create reply, and creation of a restricted key. The fake permits
the setup and budget reads with that key. The reference lists mailbox
permissions and certain workspace-only routes but does not guarantee
this combination works under every account policy. Denied budget
access blocks the sender. Do not broaden a key to hide a failure.
Only the fake was exercised. Real session issuance, exact response
shapes, takeover, plan activation, key revocation, inbox ownership and
delivery are unverified. Syntax and reserved domains can be screened
offline. A plausible external address can still bounce or belong to
someone else.
