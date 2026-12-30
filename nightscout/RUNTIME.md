# Nightscout runtime profile

The Diabetes pipeline installs upstream Nightscout v15.0.8 at commit
`92d0834219aa771b5837dbcbf1baeb839a200cf6`. Its AGPL-3.0 source remains
available in the managed runtime checkout. `runtime-profile/` contains the
reviewed dependency manifest, integrity lock and upstream patch-target hashes.
`prepare-runtime.mjs` checks the exact commit and original source bytes before
applying the small source replacements in `compat/`.

The date-range API uses bounded brace-expansion instead of vulnerable braces.
APNs uses apns2 token authentication instead of node-forge-backed certificate
parsing; Nightscout's Loop sender already uses token authentication only.
Payloads and production/sandbox routing are preserved. Regression tests run
without sending any actual notification or remote therapy command.
The Swagger UI pages `/api-docs` and `/api3-docs` are not served: `swagger-ui-dist` ships its own copy of DOMPurify, which dependency audits cannot see and which had a high advisory even in the newest release. `/swagger.json` and `/swagger.yaml` stay. Upstream's static `/api-docs.html` still loads as an empty page: every script it asks for is a 404. `prove.sh` fails if `/api-docs` or `/api3-docs` is served.
Axios 0.36.0 preserves the legacy cookie-jar interface; nightscout-connect uses
Axios 1.23.0. Existing BRIDGE credentials are migrated by upstream v15.0.8 to
nightscout-connect's Dexcom Share reader. Only one live instance polls Share.

The parent dependency gate audits this separate production dependency graph in
full and staged scans. CI builds and runs the upstream suite on an isolated
Mongo database; the npm release waits for that job. Production audits have no
advisory exceptions. The complete production graph must have zero known advisories;
development-only lint/watch dependencies are pruned from the installed runtime.

`install-runtime.sh` builds a new directory identified by the profile hash,
audits it, prunes development dependencies, and switches the managed symlink
only after success. Existing runtime directories remain for rollback. Restore
the preceding symlink and restart the server if a cutover smoke check fails.
Credentials come from the environment (a secrets manager such as `infisical-run`)
or else the Keychain; keep configuration and data owner-only. `prove.sh` hands
itself to `infisical-run diabetes-nightscout` when neither has the API secret and
that command is installed. `install-runtime.sh` refuses a Node older than
`runtime-profile/package.json` `engines.node`. MongoDB,
tconnectsync, SQLite synchronization and MCP keep their existing data stores
and schedules; this repair does not migrate or delete clinical records.

To clear an advisory, raise the exact pin or `overrides` entry and change only
the affected entries in `runtime-profile/package-lock.json`: a whole-lock
`npm update --package-lock-only` moves unrelated packages. A plain
`npm install --package-lock-only` leaves the committed lock unchanged. Then run
`python3 .security/scan.py all`, which also fails on a lock that gives a package
a peer dependency of the wrong major version (it does not compare minor or patch
versions, or `>=` ranges).

To change upstream, update the commit, source hashes, dependency profile and
tests together. Never bypass a source mismatch or audit failure, and never
silently reuse an older installed dependency tree.

The v15.0.8 Dexcom connector previously logged validated credential configuration and diagnostic session/request objects. Its exact installed source hashes are checked before a module-local console replacement suppresses verbose dumps and emits only generic warning/error signals. The actor also receives the filtered logger explicitly: XState invokes its own logger for actions.log and passes that option to child actors. The patch is idempotent and reapplied after production pruning; the application console remains available.

The launch wrapper enables the connect settings namespace whenever the bridge is enabled and maps legacy US/EU enums to us/ous regions. This prevents US from being interpreted as a literal hostname during v15 migration. Explicit region configuration remains supported.

Each Dexcom Share authentication, session and data request has a 15-second cancellation deadline. A deadline rejection returns to the connector's retry state machine. Dexcom Share caps the inter-cycle retry backoff at 150 seconds after transport or data-read failures. HTTP sign-in refusals count separately and use exponential backoff capped at one hour between cycles. A successful session resets the refusal count. The diagnostic records only whether the failure was a deadline, an HTTP status or a transport error. It omits credentials, response bodies and glucose values.
