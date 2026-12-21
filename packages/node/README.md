# @folkstats/node

New sites start in [Privacy mode](../../docs/privacy-mode.md) (`#405`).
Use only public page requests there. Server events, identity proof,
identify, checkout IDs and revenue require an Extended site. The server
enforces the choice even for a key with every scope.

Send server events to Folkstats from Node. A server event is something
your own backend knows happened with no browser behind it, such as a sign-up
through your API, a job that finished, or an AI agent that acted for a
customer. The SDK sends them to `POST /v1/events` (`#73`).

It also proves who a visitor is (`#83`). `identifyProof` makes the proof a
signed-in page hands to the tracker, and `client.identify` links the session
of a signed-in request from your backend. See [Identify](#identify).

And it reports money (`#14`). `client.revenue` sends one payment, renewal,
refund or dispute to `POST /v1/revenue`. See [Revenue](#revenue).

It uses Node's own `http`, `https` and `crypto` and has no runtime
dependency. It was tested on Node 26.14.0 only.

Nothing publishes this package yet. Build it in a checkout of Folkstats
with `pnpm build` and import `packages/node/dist/index.js`.

## Check permission on the backend

Follow the [consent and delayed-payment example](../../docs/recipes/consent.md).
`pageRequest` takes the site's consent decision and reads Sec-GPC.
Server events, identify and payment callbacks need separate permission
checks. Omit optional links after withdrawal even if a checkout started
before it. Continue necessary billing. A direct analytics webhook can
still receive data independently of this SDK.

## Use

```ts
import { createClient } from "@folkstats/node";

const metrics = createClient({
  url: process.env.METRICS_URL ?? "",
  apiKey: process.env.METRICS_API_KEY ?? "",
  site: process.env.METRICS_SITE_KEY ?? "",
});

metrics.track({
  name: "signup",
  userId: account.id,
  properties: { plan: "pro" },
});

// When the process is about to stop on its own terms.
await metrics.shutdown();
```

- `url` is the address of your Folkstats server.
- `apiKey` is an API key with the `ingest` scope. Make one restricted to the
  site, keep it in your backend's secret store and read it from the
  environment. Never write it in source or print it.
- `site` is the site's public key, the same one the tracker script uses.

`track` checks the event against every rule the server's schema has, puts it
in a queue and returns at once. It never throws and never waits for the
network. An event the server would refuse is dropped alone and reported as
`invalid_event`, because the server refuses a whole batch for one bad event.

## The event

| Field | Meaning |
|---|---|
| `name` | Required. What happened, such as `signup`. 1 to 120 characters, with no control character |
| `userId` | Required. Your own id for the account the event is about. 1 to 256 characters, with no control character. It is stored as you send it, so send an id and not an email address |
| `kind` | Optional. Set to `"agent"` for an agent action. Omit for a person |
| `properties` | Optional. A flat map of strings, finite numbers and booleans. At most 30 entries, keys up to 64 characters and strings up to 500. A key named `__proto__` is sent as a property, and the server removes it, stores the event without it and reports it as `properties_removed` with the cause `property_key_reserved` |
| `url` | Optional. The absolute `http` or `https` address of the page the event belongs to, up to 2000 characters. It is cleaned on the server as a page view's address is, and an event on a path the site excludes is dropped |
| `time` | Optional. A `Date`, or an ISO time with seconds and `Z` or an offset, such as `2026-12-09T10:00:00Z`. A string with no offset is refused, because it would be read in some machine's local zone. The server keeps a time up to 24 hours old and replaces an older time, or one ahead of its clock, with the time it received the event |
| `idempotencyKey` | Optional. Made for you with `randomUUID` unless given. 1 to 128 characters of letters, digits and `-`, `_`, `.` and `:`. Give your own, such as `signup:<account id>`, when your own code may call `track` twice for one thing |
| `site` | Optional. Another site's public key, in place of the client's `site` |

One event is at most 8192 bytes of JSON in UTF-8, counting each character
JSON writes as an escape as the escape. No text may hold a NUL or a lone
surrogate, which the database cannot store.

A server event has no visitor and no session. It counts in the events metric
and in the breakdown by event name, not in visitors, sessions or page views.
The freshness block of the reports shows when the last one arrived, as the
`server` kind.

## Sending

The queue is sent in batches of at most `batchSize` events and at most the
server's body cap of 1 MiB, when a batch is full, every `flushIntervalMs`,
when you call `flush()`, and when the process runs out of work
(`beforeExit`), unless `flushOnExit` is false.

A request sent in the background, and a wait before a retry, never keep the
process alive on their own, and neither does the interval timer. When the
process runs out of work, and when you call `shutdown()`, what is left is
sent under one deadline, `closeTimeoutMs`, 2 seconds by default. A request
in flight then keeps the process alive until the deadline. Once a batch gets
no answer in that time, the rest is dropped and reported as `timeout` or
`network` rather than tried in turn, so a server that does not answer holds
the exit of your process for about `closeTimeoutMs` and no longer.
`beforeExit` does not fire when the process is ended by a signal or by
`process.exit`, so call `shutdown()` first in that case. One listener serves
every client, and a client is held by it only while it has events to send.

Each request has a time limit of `timeoutMs`. A batch that times out, cannot
connect, or gets 408, 429 or a 5xx is sent again `retries` more times, after
`retryDelayMs`, doubled each time, with the same idempotency keys. The server
writes each key once, so a retry of a batch that was in fact stored writes
nothing new. Keys are kept on the server for 48 hours. Any other answer that
is not 2xx, such as 400, 401 or 403, is not retried. A redirect is never
followed, so the key is not sent on to another address. It is refused and
not retried.

A 202 from the server means the events are stored. Its body counts the events
the server dropped, for a site key that names no site, an archived site or a
path the site excludes, and the SDK reports those as `dropped`. A site in
strict mode holds server events to its tracking plan, and every site holds
them to its caps on names and keys (`#196`). The server stores the rest of the
batch, and the SDK reports each event it refused as `refused` and each event
it stored without some properties as `properties_removed`, with the server's
reason as `cause`. A body it cannot read changes nothing, because the events
were stored.

| Option | Default | Meaning |
|---|---|---|
| `batchSize` | 20 | Events in one request, 1 to 100 |
| `flushIntervalMs` | 5000 | How long an event may wait in the queue |
| `timeoutMs` | 5000 | The time limit of one request |
| `retries` | 2 | How many more times a failed batch is sent |
| `retryDelayMs` | 500 | The wait before the first retry, doubled for each one after |
| `maxQueue` | 1000 | The most events held in memory. An event past it is dropped |
| `flushOnExit` | true | Send what is queued when the process runs out of work |
| `closeTimeoutMs` | 2000 | How long the flush when the process runs out of work, and `shutdown()`, may take in all, 1 to 600000 ms |
| `onError` | none | Told about dropped events, and about properties the server removed |

## Errors

The SDK never throws into your application, never rejects a promise, and
never prints or logs anything. Events it drops are reported to `onError`, if
you give one, as `{ reason, dropped, status?, cause?, events? }`. The problem
never holds the key, the address or an event. `cause` is a fixed word the
server chose, never text from an event. An error thrown by `onError`, and a promise
it returns that rejects, are ignored.

| Reason | When |
|---|---|
| `invalid_options` | The options are not usable. The client then sends nothing |
| `invalid_event` | An event breaks a rule of the server's schema. It was not sent |
| `queue_full` | The queue already held `maxQueue` events |
| `closed` | `track` was called after `shutdown` |
| `timeout` | Every try ran past `timeoutMs`, or the close deadline ran out |
| `network` | No answer, because the connection was refused or reset or the answer was not HTTP |
| `server_error` | The server answered 5xx, 408 or 429 on every try |
| `refused` | With `status`, the server refused the batch, such as with 400, 401, 403 or a redirect. With `cause`, it took the batch and refused `dropped` of its events, for `undeclared_event` (the site is in strict mode and its tracking plan does not declare the name) or `event_name_cap` (a new name at the site's `max_event_names`). Those keep no idempotency key, so a retry is judged again |
| `dropped` | The server took the batch and dropped some of its events, for a site key that names no site, an archived site or an excluded path |
| `properties_removed` | The server stored `events` events without some of their properties, for `undeclared_property` or `property_type` (strict mode) or `property_key_cap` (a new key at the site's `max_property_keys`), or `property_key_reserved` (a property named `__proto__`, removed on every site). `dropped` is 0 |

`status` is the status of the last answer, for `server_error` and `refused`.

The rules the SDK checks are a copy of the server's schema in
`packages/core`, and a unit test holds the copy against the schema. A server
of another version may still refuse a batch with 400, which is reported as
`refused` with every event of that batch dropped.

## Agent activity

When your backend knows an agent signed up through your API, mark the
signup even if the agent never visited a page. If it read pages that
your server reported, mark the open session on the same request too.

```ts
metrics.track({
  name: "signup",
  userId: account.id,
  idempotencyKey: signupEventId,
  kind: "agent",
});
const link = await metrics.identify(request, account.id, { kind: "agent" });
```

Only an `ingest` key can mark activity. Decide on your backend and never
forward a caller's claim. Each event sent with `track` needs its own mark.
A retry with the same idempotency key cannot change an event. A successful
identify marks the session linked to this account, even on an
`already_linked` answer. It includes earlier pages and later events in that
session. With `no_session` there is nothing to mark. Use the same verified
client address and user agent as for `pageRequest`.

An unmarked new session or server event counts as a person. Reports default
to people. Use `actors list <site> --kind agent` to see the account's agent
activity. Its journey includes both kinds.

## Identify

An identify links the visitor's open session to your own id for the account
a person signed in to. The server takes it from two places only, because a
browser can call anything.

**From the page, with a proof.** Your backend makes a proof for the signed-in
user each time it renders a page for them, and the page passes it to the
tracker.

```ts
import { identifyProof } from "@folkstats/node";

const proof = identifyProof(account.id, {
  secret: process.env.METRICS_IDENTIFY_SECRET ?? "",
  siteKey: process.env.METRICS_SITE_KEY ?? "",
});
```

Put the user id and the proof in the page safely. A user id can be an email
address or a user name, which a person chose, and `JSON.stringify` does not
escape `</script>`, so JSON written as it is into an inline script lets a user
id that holds `</script><script>...` run its own script in the page. Either
escape the JSON for a script element:

```ts
// JSON that is safe inside <script>: no <, > or & and no line separators.
const inScript = (value: string) =>
  JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");

const html = `<script>folkstats("identify", ${inScript(account.id)}, ${inScript(proof ?? "")});</script>`;
```

or, simpler, put both in data attributes through your template engine, which
escapes attribute values, and read them in a script of your own:

```html
<meta name="mm-identify" data-user="{{ account.id }}" data-proof="{{ proof }}">
<script>
  const tag = document.querySelector('meta[name="mm-identify"]');
  if (tag) folkstats("identify", tag.dataset.user, tag.dataset.proof);
</script>
```

- `secret` is the site's identify secret, from
  `POST /v1/sites/{id}/identify-secret`. Keep it in your backend's secret
  store and never put it in a page. Only the proof goes in the page.
- The proof is `v1.<seconds>.<digest>`, an HMAC-SHA-256 of the site's public
  key, the user id and the time, keyed with the secret. It is valid for 10
  minutes after it was made, and refused when its time is more than 5
  minutes ahead of the server's clock, so make a new one for each page.
- A proof is in the HTML of the page, where scripts of other parties on the
  page, shared caches, saved pages and HAR files can read it, and it is bound
  to nothing about the browser. Whoever holds one can link any number of
  their own sessions to that user for those 10 minutes. Do not let a shared
  cache store a signed-in page.
- After a rotation of the secret, a proof made with the previous secret still
  checks for 24 hours, unless the rotation was made with `?previous=drop`
  for a secret that leaked, which stops the previous one at once.
- `identifyProof` returns null, and never throws, when the user id would be
  refused or the options are not usable.

The tracker sends it to `/api/event` after the page's page view, and the
endpoint answers 202 whatever happened. An identify without a proof, or with
one that does not check, links nothing and the server counts it. No route
reads those counts yet (`#66`), so a backend that signs with a wrong secret is
not told. The backend path below needs no secret, and its answer says what
it did.

**From your backend.** `client.identify` takes the incoming request of a
person your backend has signed in, reads the browser's address and user
agent from it, and sends them with the user id to `POST /v1/identify`. The
server finds the visitor's open session from them, hashes the address and
drops it. The `apiKey` of the client must hold `ingest`.

```ts
const { outcome } = await metrics.identify(request, account.id);
```

- `request` is Node's `IncomingMessage` or a Fetch `Request`. By default the
  address is the socket's. When your own proxies put the address in a header,
  name it with `{ addressHeader: "x-forwarded-for" }`. Each proxy adds an
  entry on the right, and a browser can write anything to the left of them,
  so the entry read is the one `proxies` from the right, 1 unless given. Behind
  two proxies of your own, pass `{ addressHeader: "x-forwarded-for",
  proxies: 2 }`. A count the header does not hold gives `no_address`. A Fetch
  `Request` has no socket, so it needs `addressHeader`.
- The key is the proof, so a key with `ingest` can link the open session of
  any visitor whose address and user agent it has to any user id. Keep it in
  your backend only.
- It sends one request with the time limit `timeoutMs` and no retry. It never
  throws and never rejects, and logs nothing.
- Identify on a request after the first page of a visit, or from the page.
  On the request that renders the first page the browser has sent nothing
  yet, so there is no session and the outcome is `no_session`.
- `traits` sends facts about the account, such as its plan (`#178`). It is a
  flat object of strings, numbers and booleans, at most 20, with keys up to
  64 characters and strings up to 200. The server keeps only the keys the
  site names in its `trait_keys` setting, drops a value that holds an email
  address unless the site's `traits_allow_email` is true, and stores the rest
  as text, the latest value for the user. A dropped trait never drops the
  identify. The result's `traits` says how many were stored and how many were
  dropped for each reason. Traits the server would refuse, such as a nested
  object or a string that is too long, are not sent, the identify goes
  without them and the result carries `traitsLeftOut: true`.

```ts
const { outcome, traits } = await metrics.identify(request, account.id, {
  traits: { plan: account.plan, seats: account.seats },
});
```

The tracker takes traits too, as the third argument of `identify`, but the
visitor can write anything there, so a trait sent from the backend is never
replaced by one from the browser.

The outcome is what the server answered.

| Outcome | Meaning |
|---|---|
| `linked` | The session is now linked to the user id |
| `already_linked` | It was linked to this user id already |
| `shared` | The visitor id already had a link to another user, so it is now marked as shared and the session is ended. When this session had no link of its own, it was linked to this user id first. Nothing about the other user is said |
| `no_session` | The visitor has no open session |
| `session_ended` | The session is no longer the visitor's open one |
| `session_not_stored` | The session could not be stored yet, so nothing was linked |
| `shared_visitor` | The visitor id is shared, so nothing is linked on it |
| `invalid_user_id` | The user id would be refused. Nothing was sent |

Or why there was no answer, with `status` for `server_error` and `refused`.

| Outcome | When |
|---|---|
| `invalid_options` | The client's options are not usable. Nothing was sent |
| `no_address` | The request held no address to send. Nothing was sent |
| `timeout` | The request ran past `timeoutMs` |
| `network` | No answer, because the connection was refused or reset or the answer was not HTTP |
| `server_error` | The server answered 5xx, 408 or 429 |
| `refused` | The server refused it, such as with 400, 401, 403, 404 or a redirect |
| `bad_answer` | A 2xx answer without an outcome the SDK knows |

## Revenue

`client.revenue` reports one movement of money (`#14`) in a shape no payment
provider owns, so a billing system of your own can report money before or
without the Stripe adapter. The `apiKey` of the client must hold the
`revenue` scope. A key with only `ingest` is refused, so give revenue its own
key, and a client of its own if your events use another.

```ts
const result = await metrics.revenue({
  provider: "own_billing",
  providerObjectId: invoice.id,
  type: "payment",
  occurredAt: invoice.paidAt,
  amountMinor: 4900,
  currency: "EUR",
  livemode: true,
  customerRef: invoice.customerId,
  userId: account.id,
});
```

- `amountMinor` is a whole number in the currency's minor unit, such as
  cents, excluding tax, and never negative. The `type` says which way the
  money went: `payment`, `renewal`, `refund`, `refund_reversed`, `dispute` or
  `dispute_reversed`.
- A refund, a dispute and either reversal name the payment they are about
  in `paymentObjectId`. A payment that is not stored yet is accepted, and
  `paymentKnown` is then false. True only confirms existence. Check
  `payment_issues` on the revenue rows for currency, amount and attribution
  differences, including after a late payment (`#204`). To reverse a refund your backend reported,
  send `refund_reversed` with the same refund id, payment, amount, currency
  and time. The two movements are distinct. Leave both to the webhook
  when it handles your Stripe refunds.
- `livemode` is required. Live and test money are stored apart.
- `occurredAt` is from 2000-01-01 up to five minutes ahead of the server's
  clock. Any other time is refused.
- The server writes one row for a money object and kind of movement, where a
  payment and a renewal are one kind. A repeat may add what the row lacks and
  never changes what it holds. So a retry of your own is always safe, and it
  is answered `duplicate`, or `updated` when it filled a settled amount or a
  ref the row lacked. A repeat with another type, amount, currency, payment,
  settled pair, `userId`, `customerRef` or `subscriptionRef` is `conflict`,
  and nothing is written. Give one invoice one type every time.
- The money is joined to an account when it is stored (`#18`), and the
  result's `attribution` says how. It holds the `state` (`attributed`, or
  one of the three kinds of unexplained money of `#24`, `before_install`,
  `no_web_session` and `unattributed`) and the `basis`, and never a touch,
  source or session. Unexplained money is resolved again later, when a link
  for its user arrives, by an hourly pass and by a recompute.
  A key that names a user id still learns whether that user has a labelled
  session at or before the `occurredAt` it chose.
  `userId` is all a product with accounts needs. `visitorId` and
  `sessionId`, both or neither, name the checkout's session for a purchase
  with no account, and count however old the session is. For live money
  they also link that session to `userId`, when it started inside the
  site's lookback window before the server received the money.
- The SDK checks that each amount is a whole number and leaves the other
  checks to the server. It sends one request with the time limit
  `timeoutMs` and no retry. It never throws and never rejects, and logs
  nothing.

| Outcome | Meaning |
|---|---|
| `stored` | The row was written |
| `duplicate` | The server holds this money object already, and the event adds nothing to it. Nothing was written |
| `updated` | The server held this money object, and the event filled fields it lacked, such as a settled amount. Nothing it held was changed |
| `conflict` | The server holds this money object and the event says something else about it, such as another type or amount. Nothing was written. `status` is 409 |
| `invalid_options` | The client's options are not usable. Nothing was sent |
| `invalid_event` | The event was not an object, its time was not a time, an amount was not a whole number, or it could not be written as JSON. Nothing was sent, and sending it again cannot help |
| `timeout` | The request ran past `timeoutMs`. It may have been stored, so send it again |
| `network` | No answer, because the connection was refused or reset or the answer was not HTTP |
| `server_error` | The server answered 5xx, 408 or 429. Send it again |
| `refused` | The server refused it, such as with 400 for a fractional or negative amount, 403 for a key without `revenue`, or 404 for a site key that names no site |
| `bad_answer` | A 2xx answer without an outcome the SDK knows |

## Checkout

For a purchase with no account (`#54`). The page gets its ids from the
tracker's `ids()` and sends the `ref` it gave in the `mm-ids` header of its
request to your backend. The recipes for Checkout Sessions and Payment Links
are in `docs/checkout.md`. A product with its own accounts needs none of this
and sends `userId`.

```ts
import { checkoutMetadata, idsForRevenue } from "@folkstats/node";

// In the handler that creates the Checkout Session.
const metadata = checkoutMetadata(req, { site: process.env.METRICS_SITE_KEY });
// { mm_visitor_id: "...", mm_session_id: "...", mm_site: "mm_..." }
// Without ids in the request it has no ids, and without a site key no tag.

// Later, when you post the money yourself.
await metrics.revenue({ ...event, ...idsForRevenue(metadata) });
```

- `checkoutIds(source)` takes a Fetch `Request`, Node's `IncomingMessage`, a
  `Headers`, or the ref itself, such as from a form field. It reads the
  `mm-ids` header (`CHECKOUT_IDS_HEADER`) and gives `mm_visitor_id` and
  `mm_session_id`, the metadata keys the Stripe adapter (`#36`) reads, or
  `null` when the request carries no ref in the form the tracker makes. A
  repeated header is not a ref. It never throws.
- `checkoutMetadata(source, { site })` takes the same sources and always
  gives a new object, never `null` (`#266`). It holds the ids of
  `checkoutIds` when the request carries them, and the site tag `mm_site`
  when `site` is the site's public key, the one the script tag and
  `createClient` take. Put it in the Checkout Session's `metadata`, and in
  `subscription_data.metadata` for a subscription or
  `payment_intent_data.metadata` for a one-off payment, after adding your
  own keys such as the account id. The tag is needed only when one Stripe
  account serves several sites (see "The site tag" in `docs/checkout.md`).
  It is added only when `site` has the form the server makes a site key,
  `mm_` and 32 lower case hex characters, and is passed on exactly as given.
  A missing or empty `site`, or any other value, adds no tag, because an
  empty or wrong tag makes the money another site's and Stripe's metadata
  can be read by anyone with access to the Stripe dashboard. So an API key
  in the wrong variable is never put there. It never throws.
- `idsForRevenue(metadata)` gives `{ visitorId, sessionId }` for
  `client.revenue` when the metadata holds both in the server's form, and an
  empty object otherwise, so the event carries both or neither.
- The ref and the metadata keys are a copy of the ones in `packages/core`,
  since the SDK has no runtime dependency, and a test holds the two equal.
  The form of a site key is held against the server's in its tests.
- The ids are not secret and prove nothing. They come from the visitor's
  browser, which can send any ids it holds. The server counts them only when
  they name a stored session of the site under that visitor id whose visitor
  id is not shared (`#18`), so a made-up pair attributes nothing, but a real
  pair can count for attribution at any age. With `userId` and live money,
  a paying user can link another person's session on a shared network
  using ids they hold, even after the session closes. The session must
  have started inside the site's lookback window before the server
  received the payment. Test money never links sessions. The owner
  accepted this risk and kept the link without extra proof (`#259`).
  For signed-in customers send only your backend's `userId` and use a
  proven identify. Omit `visitorId` and `sessionId`.

## Page requests

`client.pageRequest(request, options)` reports a page request your server
served to `POST /v1/page-requests` (`#89`), so visits are counted with no
tracker script. An AI agent that reads your pages and signs up through your
API never runs a script, and this is how its path is seen. The client's key
needs the `ingest` scope.

```ts
const result = await metrics.pageRequest(request, {
  addressHeader: "x-forwarded-for", // only when your own proxy sets it
  consent: visitorConsented,         // your own record of the visitor's choice
});
```

It reads the incoming request, Node's own or a Fetch `Request`. That is the
full address of the page (a Fetch `Request`'s own, or for Node's request the
`Host` header and the path, with `https` when the socket is encrypted, or
`options.url` when you give it), the `Referer` header, the browser's address
and user agent as `identify` reads them, and `Sec-GPC`. It sends nothing for
a method other than GET (a HEAD request is mostly an uptime monitor or a
link checker), or for a prefetch (`Purpose` or `Sec-Purpose` saying
`prefetch`, or `Next-Router-Prefetch`). Call it after
your answer is sent, so the page never waits for it. One request with the
time limit `timeoutMs` and no retry. It never rejects and never throws.

The server handles it as the page view the script would send. The address
is cleaned for the site, the host name, the excluded paths, the declared bot
setting, the consent choices and the limits apply, and the visitor id is
made from the address and the user agent as for a browser event, then both
are dropped. So the same browser on the same day is one visitor, and a page
that the script also sent within a minute in the same session counts once.
A pair that reaches two metrics server processes, or one across a restart of
it, is not matched and counts twice.

**The marker of your own traffic** (`#114`). When the page you serve carries a
`data-marker` on its tracker tag, and the site has a traffic rule on that
marker, pass the same marker on, so the report is counted under the rule as
the script's page view is, and the page is counted once and stored nowhere.

```ts
await metrics.pageRequest(request, {
  marker: isTeamBuild ? "team" : undefined, // the same value as data-marker
});
```

Without it, the report, which usually arrives before the script's page view,
is stored as a visit, and the rule counts nothing for the page. The marker is
compared with the site's rules, and never stored or logged. A report that a
rule matches answers `internal`.

On a site that runs the script too, each page is one row, and it is the
script's. Your report usually arrives first and is stored, and when the
script's page view of the same page arrives it takes that row's place, so
the freshness of the script and the `doctor` check of your host names see
the script working. When the script's arrives first, your report is answered
`duplicate`. A page sent by both spends one token of the site's limit and of
the visitor's, as a page sent by one of them does.

That needs the address your backend sees to be the address the metrics
server sees for the browser, so both need their proxies right. Every client
that asks your server for a page is seen, not only browsers that run a
script, so automation that does not say what it is counts as a visitor until
bot scoring exists. Exclude assets, API routes and prefetches before you
call it.

| `outcome` | Meaning |
|---|---|
| `stored` | Accepted as a page view and taken by the server's write buffer, which writes it about a second later. A row the database then refuses is counted as `unstorable` under the site's drops, and the answer cannot say so |
| `duplicate` | The script sent this page first, and its row is kept. `reason` is `duplicate_page_view` |
| `bot` | The user agent names a declared bot, counted by bot and path and not stored as a visit |
| `internal` | A traffic rule of the site matched the address, the user agent or the marker passed on, so it is counted under the rule and not stored (`#114`) |
| `dropped` | A check refused it. `reason` says which, from the list of `GET /v1/sites/{id}/drops`. `buffer_full` means the server's write buffer was full and the page was not stored. The SDK does not send it again |
| `skipped` | Not a page view (a method other than GET, or a prefetch). Nothing was sent |
| `no_address`, `no_url` | The request held no address, or no page address that can be read. Nothing was sent |
| `invalid_options`, `timeout`, `network`, `server_error`, `refused`, `bad_answer` | As for `identify` |

## Next.js page requests

Put `proxy.ts` beside `app/`. This example is for one public origin, no base
path, and a reverse proxy that **overwrites X-Real-IP** with the address of
the visitor it saw. Only that proxy may reach Next.js. Keep the site's
`ingest` key in the server environment. Use the same public site key as the
tracker. Set `MM_EXAMPLE_ORIGIN` to the site's public origin, for example
`https://shop.example` with no trailing slash, and `MM_EXAMPLE_METRICS_URL`
to the metrics server. Adapt the file names in the matcher to your site.

```ts
import { after, type NextFetchEvent, type NextRequest } from "next/server.js";
import { createClient } from "@folkstats/node";

const metrics = createClient({
  url: process.env.MM_EXAMPLE_METRICS_URL ?? "",
  apiKey: process.env.MM_EXAMPLE_INGEST_KEY ?? "",
  site: process.env.MM_EXAMPLE_SITE ?? "",
});

// The matcher sees the raw path. Check escaped names and separators too.
function excluded(url: string) {
  try {
    const path = new URL(url).pathname.replace(/;[^/]*/g, "");
    const clean = new URL(`https://example.test${path}`).pathname;
    return /^\/+(?:private|consent)(?:\/|$)/.test(decodeURIComponent(clean));
  } catch {
    return true;
  }
}

// A public page can still name an excluded page as its referrer.
function withoutPrivateReferrer(request: NextRequest): Request {
  const referrer = request.headers.get("referer");
  if (!referrer || !excluded(referrer)) return request;
  const headers = new Headers(request.headers);
  headers.delete("referer");
  return new Request(request.url, { headers });
}

export function proxy(request: NextRequest, event: NextFetchEvent) {
  if (request.method !== "GET" || excluded(request.url)) return;
  // Wait for Next to close the proxy response. The page need not wait for us.
  const closed = new Promise<void>((resolve) => after(resolve));
  event.waitUntil(
    closed.then(() =>
      metrics.pageRequest(withoutPrivateReferrer(request), {
        addressHeader: "x-real-ip",
        url:
          process.env.MM_EXAMPLE_ORIGIN +
          request.nextUrl.pathname +
          request.nextUrl.search,
      }),
    ),
  );
}

export const config = {
  matcher: [
    {
      source:
        "/((?!(?:api|private|consent)(?:/|$)|_next/static(?:/|$)|_next/image(?:/|$)|sample\\.txt$|script\\.js$|favicon\\.ico$).*)",
      missing: [
        { type: "header", key: "sec-gpc", value: "1" },
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
        { type: "header", key: "sec-purpose", value: "prefetch" },
      ],
    },
  ],
};
```

- Match your site's browser exclusions in the proxy, including the
  referrer on the next page. The example excludes `/private`, `/consent`
  and their children. The consent button changes only the browser's
  state, so the proxy never reports that section. On pages eligible for
  reports, use `exclude={["/private/*", "/consent/*"]}` on the component
  or `data-exclude="/private/*,/consent/*"` on the script so a browser
  event also leaves out those referrers. Adapt the matcher and `excluded`
  together. The latter checks escaped paths that the matcher misses.
- Keep `Sec-GPC` intact. The example honors Global Privacy Control by
  skipping reports when that header is `1`. The proxy can only act on
  signals the browser actually sends in the request.
- `_next/static` and `_next/image` serve app assets and images. A single
  page can request many. List files from `public/` by their URL, such as
  `/sample.txt` and `/favicon.ico`, including files without extensions, or
  exclude a directory that holds only assets. The example also rewrites
  `/script.js` to the tracker. None of these is a visit.
- `/api` and its children are data requests, including the tracker's own
  `/api/event`. Add any API paths you serve elsewhere. The method check
  leaves only GET. A HEAD probe reads no page and a form POST is an action.
- A link prefetch can fetch a page nobody opens. Skip `Next-Router-Prefetch`
  and a `Purpose` or `Sec-Purpose` of `prefetch` before the proxy runs.
  The SDK also checks the headers it receives. The proxy sees requests,
  so it cannot see a navigation served entirely from a browser cache,
  or tell whether the app will return a redirect or a 404.

**Check the address first.** NextRequest has no `ip` since Next.js 15.
With no X-Real-IP the helper sends nothing. If your front proxy writes its own address,
everyone with the same user agent shares one visitor id for the day.
If it passes on a header the visitor wrote, the visitor chooses their own
address. On a hosting platform use only a header you have verified it
overwrites. Pass `User-Agent` unchanged. With no user agent the default
counts everyone as the declared bot `(empty user agent)`. If you report a page
that requires consent, check your own record of the visitor's choice
before sending and pass `consent` to the helper. The example sends no
consent mark.

If the script also runs, the metrics server must see the **same address**
on that path. For the example's rewrite, follow the
[web package's proxy recipe](../web/README.md) for `X-Forwarded-For` and
`METRICS_TRUSTED_PROXIES`. Test both paths before relying on the count.

**Checked 2026-12-12 with Next.js 16.5.0** in `packages/web/example` and
`e2e/next-app.spec.mjs`. The version histories in the installed
`next/dist/docs/app/api-reference/functions/next-request.md` and
`file-conventions/proxy.md` date the removal of `ip` to 15 and the rename
of middleware to proxy to 16. The latter also explains why the prefetch
matcher matters. Next strips `next-router-prefetch` before the handler
can read it. Under `next/dist/server/`,
`web/spec-extension/request.d.ts` declares NextRequest, and
`web/next-url.js` turns loopback addresses into localhost, hence the explicit
public origin. In `web/adapter.js` the proxy response closes after the
handler returns. `after` runs the callback on that close
(`after/after-context.js`). `event.waitUntil` registers the report's promise
(`web/spec-extension/fetch-event.js`). The page never waits for the
collector. This is the close of the proxy response and the page itself
may still be rendering. The matcher is tested with Next's
`dist/experimental/testing/server/middleware-testing-utils.js`.

### Backend traffic markers (`#255`)

With an ingest key, `client.track({userId, name:"signup", marker:"worker"})`
matches the first `server_marker: "worker"` rule on that site. A rule can
select person, agent, bot or crawler for that event. An explicit agent
kind wins over a kind rule. An internal rule writes nothing and reports
`cause: "internal"` to the error callback. Choose the value in your backend.
Never copy it from a visitor. The `pageRequest` marker is public and uses
the separate browser rules.
