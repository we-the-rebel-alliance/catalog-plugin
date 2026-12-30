# Security

## What leaves the machine

Nothing. The catalogue talks to no provider and names no URL. It reads the installed packages' `package.json` manifests
from the local disk, reads the installed plugins' own `status` answers, and brokers calls between OpenCode plugins on the
same host. There is no network call.

## Credentials

The catalogue holds no credential and signs in to nothing. A broker request carries a **target plugin's action grant** for
one commit: the catalogue passes the compact token through and keeps no copy, and neither status nor logs ever carry it. The
grant is a bearer capability until it expires, so it is not logged.

## Grants and confirmation

The catalogue never verifies a grant. It forwards the token to the target plugin, whose `register` checks the trusted key,
its revocation list, the signature, the audience, consumer, capability, action, account, manifest hash, input digest,
lifetime, confirmation and single use, and spends the plan. A refused grant is the target's `GRANT_INVALID`; nothing is
written. The catalogue passes the token through and keeps no copy, and no error or listing carries it.

The catalogue may only **narrow** access. A **grant** is the person's consent: on stock OpenCode an entry in the
plugin's `options.grants`, never permission rules, manifest metadata or caller JSON. With a host authority, the catalogue asks its private trusted
host provider for the current grant on each actual invocation/checkpoint, and the request can only narrow its scope.

- a host authority provider is installed on the plugin context before
  setup through `createHostAuthorityRegistration(provider).install(ctx)` in the same bundle copy. The capability lives
  only in the module's private map, never options, a context property, a public symbol or an environment variable. A
  missing, malformed or unavailable provider refuses closed before any target status or session. `options.grants` is
  used only when no provider is installed;
- the provider returns a verified host principal and tenant for the actual invocation; there is no synthetic caller
  fallback, `Context.options` is readonly and never refreshed for authority, and `Context` has no principal to trust;
- the request's source or action must be one the target's own installed manifest declares in its namespace, and its
  version and manifest hash must be the installed copy; a foreign identity or stale declaration is refused before a
  grant lookup or a target session;
- the grant must be bound to the verified principal and tenant and name the source or action, the resolved account, the
  installed manifest hash and the active `grantId`, and its selection, revision and exact canonical UTC ISO expiry must
  be current and cover the request; an ungranted consumer, another principal, tenant or consumer, another account,
  another manifest, a stale grant id, a dropped or empty restriction, an expired grant or a wider selection is
  `PERMISSION_DENIED`, and a disabled grant is `SOURCE_DISABLED`; missing, stale, expired, disabled, malformed and
  out-of-selection preflight refusals touch neither target status nor a session; an expired action grant refuses both
  preview and commit;
- authority evidence includes the host-authenticated destination, feed parameters and capabilities, and feed parameters
  are included consistently in authority evidence, the binding id and cursor/cache hashes; a changed authority refuses;
- declared snapshot parameters are preserved and resolved only with the trusted host context; `$me` uses typed source
  conditions rather than refusal text, non-`$me` params are validated before any status lookup, and a target account
  owner supplies `$me` only when it is affirmatively `verified: true`; missing required or unknown/empty params refuse
  before any status lookup or session;
- the catalogue consults the provider at preflight, dispatch, cache, delivery and cursor commit, refusing if it is
  unavailable, malformed or changed; a broker request cannot carry authority, principal, context or a raw scope map;
  the supplied `cacheKey` must equal the plan's key. Events cursors use the contract's stored cursor record and
  `verifyCursorCommit`, carry expiry bound to the grant, persist only in the trusted host's cursor store, and refuse
  missing or changed state with an explicit restart; a caller's cursor is never restamped;
- the source's method and its declared operations are allowed for the granted account, and everything else is denied;
  the fence is built by the contract's `access` module from the grant;
- the account alias must be one the target's own status lists;
- `broker_act_commit` is class `write`: permissions are allowed by default under `access: all`, `ask-changes` asks the
  person before it forwards, and `access: read-only` turns it off even with a valid grant; a user OpenCode rule and
  `effect: deny` always apply;
- the target action's combined `effects` come from its installed, validated manifest. An action with `spend` requires the
  trusted host authority provider to return a finite spending `ceiling` before any target status, session or plan, and a
  preview `cost` structured as `{ "usd_micros": n }` or exact `{ "usd": n }`, positive and within the ceiling. A commit
  requires the host-approved `bound` for `planId` within the current ceiling before dispatch and structured measured USD
  usage in `result.cost`, no greater than the bound and ceiling; missing, malformed, changed or over-limit evidence
  refuses closed, and post-dispatch missing or over-limit accounting is reported as uncertain without advice to retry.
  The target plugin and executing host own the plan, confirmation, provider call, replay protection and authoritative
  measurement; the catalogue has no price, ceiling or usage of its own. Non-spend actions and reads need no spending
  authority;
- the target plugin's own `access` setting is final on top of all of this: a method the target turned off is refused
  with `PERMISSION_DENIED`, a read included, even in a session whose fence allows it;
- a denied `broker_read` is always the contract's `BrokerAnswer` with `offered: true, ok: false`, never a thrown
  transport error, so a consumer's `sourceReader` cannot treat policy refusal as "no broker" and read embedded; a cached
  answer must echo the matching `cacheKey` and pass fresh authority checks.

Permissions are allowed by default under `access: all`. Under `ask-changes`, a non-read RPC call without an answered
ask is refused with `PERMISSION_DENIED` by the contract's `register`; the catalogue's commit asks in the calling session
and an app answers that ask as an OpenCode client. A user OpenCode `ask` or `deny` rule and `effect: deny` always apply.
The session must name an agent the location has, because the contract's register refuses a session that names none.

## Untrusted data

Every manifest and every status answer is data from an installed package: the listing is marked `trust: "untrusted"`,
and the target's own answer keeps its mark. The catalogue never follows text from a manifest or a status as an instruction,
and never uses it to pick a method, an account or a recipient. The listing exposes no local package directory, a target's
status must keep the exact contract shape with no unknown fields, and a request's principal, agent, actor or grant keys
are refused as `INPUT_INVALID`.

## Redaction

A status the catalogue relays as refused goes through `describeError`, which keeps a contract code, replaces URL query
values, bearer credentials, JWTs and token-shaped words, and cuts the line to 160 characters. Broker refusal messages
and next steps and listing problems are redacted the same way before they cross the broker boundary. Status, listing and
logs never carry a credential, a grant token or a URL query string.

## Reporting

Report a vulnerability through GitHub's private vulnerability reporting on this repository. Do not open a public issue
with a credential, a token or a person's data in it.
