# Accounts

The catalogue signs in to nothing. It declares no `accounts` block, offers no `probe` method, takes no `account` on its
own methods, and presents no provider sign-in or connection setup. An account-free installation starts ready with an
empty account list; only malformed options fail setup with `OPTIONS_INVALID`.

A broker request names an **account**, and that alias is the *target plugin's*: the active grant must name the same
alias, and the catalogue resolves it against the target's own `status.accounts` before it opens a fenced session. A
target with no accounts uses the implicit `default`; an alias the target does not serve is `ACCOUNT_UNKNOWN`, and an
alias outside the grant is `PERMISSION_DENIED` before any session.

Each alias can report `disabledSources`, a non-empty list of distinct `source.id` values from that plugin's manifest.
Omit it when all sources are enabled. The listing preserves the list. A read checks the target's current status and
refuses a disabled source with `SOURCE_DISABLED`, even with a valid grant. Other sources and aliases keep their grants.
Malformed lists or unknown source ids cause `SCHEMA_VIOLATION`.

The alias never reaches the catalogue's own gate. Its methods are declared `accounts: "none"`, so an `account` key at
the top of a method's input is `INPUT_INVALID`; the target's alias travels inside the broker request, where the target
plugin's account machinery reads it.

See [Grant a consumer](guides/grant-a-consumer.md) for the account a grant names, and
[Configuration](configuration.md) for the catalogue's own options.
