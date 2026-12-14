# Errors

Every refusal has the contract's form: `CODE: What happened. Next step: What to do.` A broker answer carries `code`,
`message` and `next` in `ok: false`; an input or setup failure is refused before the handler runs. The catalogue declares
no code of its own: each one is the contract's, and a target's refusal passes through unchanged.

## The catalogue's own refusals

| Code | What happened | What to do |
|---|---|---|
| `INPUT_INVALID` | The request is not the contract's `BrokerRequest`, an act request has an unknown key, or a commit carries an `input`. | Send the request inside `request`, with only the keys the method describes. |
| `PERMISSION_DENIED` | The request names another version or manifest hash, the consumer has no grant for this source or action, the grant is for another account or manifest, the scope is wider than the grant, or a commit carried no grant. | Re-read `catalog.list`, then ask the person to grant the installed manifest for this consumer. Do not widen anything yourself. |
| `SOURCE_DISABLED` | The person turned this grant off. | Turn the grant on again, or use another consumer. |
| `ACCOUNT_REQUIRED` | The target serves several accounts and the request names none. | Pass `account` as one of the aliases the target's status lists. |
| `ACCOUNT_UNKNOWN` | The request names an alias the target does not serve. | Read the target's status and pass one of its aliases. |
| `UNAVAILABLE` | The named package is not installed, the target has no such method, or its status cannot be read. | Re-read `catalog.list` and check that plugin's status. |
| `HOST_UNTESTED` | OpenCode is outside `>=2.4.5 <2.6.0`. | Install a tested release, or set `allowUntestedHost` for a test. It does not make the release tested. |
| `OPTIONS_INVALID` | The plugin's options do not match their schema, or a grant is malformed. | Fix `opencode.json`; a grant names exactly one of `source` and `action`, a `sha256:…` hash and an account. |

## Refusals from the target

A read or an action runs in the target plugin, so the target's own refusals reach the caller unchanged. The common ones:

| Code | What happened | What to do |
|---|---|---|
| `GRANT_INVALID` | The target refused the action grant: replayed, expired, for another plan, account or manifest. | Preview again and confirm a fresh grant. |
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
