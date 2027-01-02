# Errors

Every refusal has the contract's form: `CODE: What happened. Next step: What to do.` A broker answer carries `code`,
`message` and `next` in `ok: false`; a malformed `broker_read` request is that same `BrokerAnswer`, never a thrown
transport error. An act input or setup failure is refused before the handler runs. The catalogue declares no code of its
own: each one is the contract's, and a target's refusal passes through redacted.

## The catalogue's own refusals

| Code | What happened | What to do |
|---|---|---|
| `INPUT_INVALID` | The request is not the contract's `BrokerRequest`, an act request has an unknown key, or a commit carries an `input`. | Send the request inside `request`, with only the keys the method describes. A broker read returns this as `offered: true, ok: false`. |
| `PERMISSION_DENIED` | The request names another version or manifest hash, the consumer has no grant for this source or action, the grant is for another account or manifest, the scope is wider than the grant, or a commit carried no grant. | Re-read `tools.catalog.list`, then ask the person to grant the installed manifest for this consumer. Do not widen anything yourself. A broker read returns this as `offered: true, ok: false`. |
| `SOURCE_DISABLED` | The person turned this grant off. | Turn the grant on again, or use another consumer. A broker read returns this as `offered: true, ok: false`. |
| `ACCOUNT_REQUIRED` | The target serves several accounts and the request names none. | Pass `account` as one of the aliases the target's status lists. |
| `ACCOUNT_UNKNOWN` | The request names an alias the target does not serve. | Read the target's status and pass one of its aliases. |
| `UNAVAILABLE` | The named package is not installed, the target has no such method, the source or action identity is foreign to the target, or its status cannot be read. | Re-read `tools.catalog.list` and check that plugin's status. |
| `OPTIONS_INVALID` | The plugin's options do not match their schema, a grant record supplied by the trusted host authority provider is malformed, or a private host registration is duplicated. | Fix `opencode.json` for options, or fix the trusted host authority provider; a grant names exactly one of `source` and `action`, a `sha256:…` hash, an account, a principal and a tenant, and canonical UTC ISO expiry. |
| `BUDGET_EXCEEDED` | A target action has `effects` including `spend`, and the trusted host authority provider supplies no finite spending ceiling or approved bound, or the target preview bound or commit measured usage is missing, malformed, zero, or over the bound or ceiling. | Have the host supply the current spending ceiling and, for a commit, the approved plan bound; have the target return structured USD evidence; do not lower or invent a bound. A post-dispatch refusal says not to retry automatically and to reconcile the measured usage. |
| `SCHEMA_VIOLATION` | A paid commit has missing or invalid host ledger evidence, a mismatched call or plan, or an invalid optional target cost report. | Do not retry automatically; reconcile the measured usage with the target and provider before a new paid action commit. |

A denied `broker_read` is always the contract's `BrokerAnswer` with `offered: true, ok: false`, never a thrown transport
error: a consumer's `sourceReader` must not fall through to a more permissive embedded read. Broker refusal fields,
status failures and listing problems are redacted before they are returned. A stale or foreign identity is refused
before its grant is looked up or a target session is opened.

## Refusals from the target

A read or an action runs in the target plugin, so the target's own refusals reach the caller unchanged. The common ones:

| Code | What happened | What to do |
|---|---|---|
| `GRANT_INVALID` | The target refused the action grant: forged, signed by a revoked key, replayed, expired, for another plan, account or manifest. | Preview again and confirm a fresh grant. No write ran. |
| `PLAN_INVALID` | The plan is missing or belongs to another method. | Preview the action again and use the new `planId`. |
| `PLAN_USED` | The plan is in flight from an earlier commit, or that commit failed after starting. | Wait for the commit in flight, then preview again. A commit that finished answers its first result, so a retry is safe. |
| `SCHEMA_VIOLATION` | The target's answer does not keep the contract's shape. | Report it to the target plugin's maintainers. |
| `NEEDS_SIGN_IN`, `SCOPE_MISSING` | The target's own account is not signed in, or the person has not confirmed its scope. | Follow the target's `next`, then retry. |
| `CURSOR_INVALID`, `CURSOR_EXPIRED`, `RATE_LIMITED`, `BUDGET_EXCEEDED`, `TOO_LARGE`, `SOURCE_UNKNOWN`, `ACCOUNT_MISMATCH` | The target's read refused its input or its cost. | Follow the target's `next`, or read within its limits. |

## A plugin in the listing has `status.ok: false`

That plugin's own status failed; the rest of the listing is still valid. Its `nextStep` names what to do for that
plugin. The catalogue does not guess a status it could not read.

## Report a fault

A refusal that names no next step, or a code that is not in this list, is a fault in the catalogue or in the target. Open
an issue on [catalog-plugin](https://github.com/we-the-rebel-alliance/catalog-plugin/issues) with the code, the method
and the request without its grant or any credential.
