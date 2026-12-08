# Dependency and Code Security Findings

These gates extend Gitleaks without weakening its config. Tooling-only rollout: no runtime source, product version or dependency version changes. Existing findings below are explicitly documented rather than represented as fixed. The gate accepts only their exact fingerprints; new/changed findings, expired exceptions and scanner/registry failures block commits/PRs/publishing. No broad baseline, directory waiver or inline nosemgrep suppression.

## Coverage

Offline ruleset v1 has 13 reviewed JavaScript/TypeScript and Python rules for dynamic code execution, shell-mode subprocesses, request-to-shell injection, disabled TLS, insecure hashes and unsafe deserialization/YAML. It is a high-signal starter set, not exhaustive security review or Semgrep Pro analysis. Tests and scripts are scanned; `.semgrepignore` excludes only generated output, caches and dependencies. Scan output contains rule/file/line, never source snippets.

## Dependency Findings

No production dependency advisories at rollout.


## Code Findings

- `sync/sync_from_nightscout.py:85`, `python-weak-password-hash`: Nightscout requires SHA-1(api-secret) on the API wire. This exact call implements that protocol, masks its digest in logs, or tests that behavior; it is not password storage. Keep TLS enabled and secrets outside git. Exact call fingerprint reviewed through 2027-10-11; unrelated hash calls still block.

- `sync/sync_from_nightscout.py:225`, `python-weak-password-hash`: Nightscout requires SHA-1(api-secret) on the API wire. This exact call implements that protocol, masks its digest in logs, or tests that behavior; it is not password storage. Keep TLS enabled and secrets outside git. Exact call fingerprint reviewed through 2027-10-11; unrelated hash calls still block.

- `tconnectsync/enrich_combos.py:35`, `python-weak-password-hash`: Nightscout requires SHA-1(api-secret) on the API wire. This exact call implements that protocol, masks its digest in logs, or tests that behavior; it is not password storage. Keep TLS enabled and secrets outside git. Exact call fingerprint reviewed through 2027-10-11; unrelated hash calls still block.

- `tests/sync.test.ts:16`, `javascript-weak-password-hash`: Nightscout requires SHA-1(api-secret) on the API wire. This exact call implements that protocol, masks its digest in logs, or tests that behavior; it is not password storage. Keep TLS enabled and secrets outside git. Exact call fingerprint reviewed through 2027-10-11; unrelated hash calls still block.


## Running and Reviewing

Enable `.githooks` for every clone. Install Semgrep using the pin in `.cursor/install-semgrep.sh` and Python 3.10+; Mini Codex/Claude Code share the installed hook/scanner. `python3 .security/scan.py all` runs `npm audit --omit=dev --audit-level=high --json` and `semgrep scan --config .security/semgrep.yml --error --strict --metrics off --disable-version-check --disable-nosem --json`. npm registry/network errors fail closed. Pre-commit scans index bytes and audits staged package files when those files or policy change. The local pre-PR/pre-deploy gate (`.security/local-gate.py`) and npm prepublishOnly run the full gate. Cursor installation uses `.cursor/install-security.sh`, which also runs the full gate.

Raw npm audit may exit 1 for the documented high findings above. The wrapper prints each finding and accepts only exact, unexpired fingerprints with a reason and remediation tracking. Never extend expiry or change a fingerprint without reviewing the finding; remove entries when remediated. The local gate (`.security/local-gate.py`) runs negative tests for new/changed high findings, outages, unsafe staged code hidden by unstaged edits, invalid rules and expired policy. Keep all scanner/agent setup files excluded from npm packages.

## Complete repository privacy and language gates

The privacy gate also checks raw Git author/committer headers and commit messages. New commits require GitHub noreply; history permits only GitHub noreply and the exact public tool identities documented by metadata.py. Mailmap cannot conceal private identities. Commit-msg scans messages for secrets; pre-push runs metadata and Gitleaks on the history of each pushed tip (the local gate: the history of the gated head), plus full dependency/code checks. Before merging, run `python3 .security/local-gate.py PR_NUMBER` from the reviewed PR checkout: it runs every gate plus this repository's tests (`.security/local-gate.json`) on the exact head in a clean worktree and records the result on that SHA as the `local-gate` commit status and a PR comment. Then `python3 .security/merge-pr.py PR_NUMBER` requires that recorded PASS from the owner on the exact head (GitHub Actions are not the merge gate), reruns full local gates, and merges with a matching-head condition. Public repositories also require the `local-gate` status in branch protection; private branch protection depends on the account plan, so there the command is an enforced agent workflow, not a GitHub-side access restriction.

The code gate includes checksum-pinned ShellCheck at warning/error threshold for shell files, including extensionless wrappers, and Clang Static Analyzer for C/Objective-C helpers on macOS. On macOS the local gate (`.security/local-gate.py`) runs the Clang analysis for native helpers; Linux reports the platform handoff explicitly. No source language is silently claimed as analyzed by Semgrep. Add language-appropriate checks before adding a new runtime language. All scanners run locally and report locations/rule names without source snippets. Runtime downloads and separately installed language environments require their own dependency audit; npm audit of the parent manifest alone does not cover them.

October 12 review: the two Nightscout SHA-1 protocol exceptions retain identical finding bytes, reason and expiry. Their exact source hashes and line locations were updated only after verifying that the writer file differs solely by owner-only umask initialization. No new finding was accepted.

October 24 review (pump profile history): the writer gained the profile mirror (new code adds only SHA-256 content hashing, which no rule flags). Both Nightscout SHA-1 protocol calls are byte-identical (same finding-block hashes, reason and expiry); only the file source hash and the second call's line (195 → 247) changed. The new profile test checks for a hashed header without computing SHA-1, so no new exception was added. Same review remediated new upstream advisories rather than excepting them: parent `@modelcontextprotocol/sdk` 1.32.2 (with body-parser 2.4.0, zod 4.6.7, fast-uri 3.1.9, ip-address 10.7.4), the Nightscout runtime profile (follow-redirects 1.16.1, fast-uri 3.1.9, undici 6.29.1 / apns2 undici 7.30.1, body-parser 1.20.9) and the Python lock (certifi 2026.10.19, setuptools 84.1.0).

October 31 review (stored sync_status counts, 1.2.2): the writer now stores the sgv and treatments counts in meta (three lines after line 984), and the sync test asserts them (two lines after line 145). The two writer SHA-1 calls (lines 99 and 247) and the test's SHA-1 call (line 22) are byte-identical at the same lines and columns (same finding-block hashes, reason and expiry); only the two files' source hashes changed. No new exception was added. Same review remediated new Nightscout runtime profile advisories rather than excepting them: follow-redirects 1.16.2 (GHSA-mrwp-f3q8-3g9p, reached through axios in nightscout-connect and minimed-connect-to-nightscout) and filelist's minimatch 11.0.1 (GHSA-g3hv-75wg-m249, reached only through the ejs CLI's jake; filelist calls `minimatch.match`, which 11.x still exports). Lock regenerated with npm 10.9.4.

November 13 review (GitHub Dependabot, 53 open alerts while every local gate passed): Dependabot reads each lockfile's whole tree, dev entries included, so it counts more than the gates do. Root `package-lock.json` runtime: hono 4.13.12 and @hono/node-server 2.1.3 (medium/low, under the high gate threshold) moved to 4.13.18 and 2.1.8, which are the versions the npm global install already resolves, because a published package does not ship this lock. The server loads only `getRequestListener` from @hono/node-server on a loopback bearer-auth port, with no WebSocket and no reverse proxy. Root dev: vitest 2.1.9 and its tinypool/vite/esbuild/@vitest/mocker (the three criticals) moved to vitest 4.1.12. The tests only run `vitest run`, never the UI or API server, and no runtime entry changed. Full `npm audit` is now 0, dev included. `nightscout/runtime-profile/package-lock.json`: every remaining alert hits a development entry of upstream Nightscout (brace-expansion, js-yaml, webpack-dev-middleware, dompurify, serialize-javascript, uuid, csv-parse, minimatch). The only runtime copies of any of these (brace-expansion 5.0.12, filelist's minimatch 11.0.1, uuid 11.1.1) are already past every alert's range. The installer and the local gate run `npm prune --omit=dev` and audit the pruned runtime at the low threshold, so the gates rightly exclude them and they never reach the installed runtime.

December 8 review (Main Scan Watch, cross-spawn critical): new advisories on cross-spawn (GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f; fixed in 7.1.2), ws and engine.io (socket.io's transport), minimatch and terser were remediated instead of excepted. Root and `.lint` locks move cross-spawn 7.0.6 to 7.1.2. The Nightscout runtime profile also moves cross-spawn to 7.1.2, ws 8.22.0 to 8.23.1, engine.io 6.6.11 to 6.6.13, socket.io-adapter 2.5.6 to 2.5.9, filelist's minimatch 11.0.1 to 11.0.11 and terser 5.47.1 to 5.51.4, with the matching `overrides` pins. No exception was added. Lock regenerated with npm 10.9.4.

## Separately installed Nightscout runtime

November 3 review (privacy-safe sync diagnostics, 1.2.3): the existing Nightscout
SHA-1 protocol calls remain byte-identical with the same finding-block hashes,
scope and expiry. Only the writer/test file source hashes and shifted writer
line locations were refreshed. No exception was added or broadened. Failure
diagnostics use fixed vocabulary and never stringify exceptions or payloads.

The checked-in nightscout/runtime-profile is audited independently of the parent npm package. Its complete production graph must have zero known advisories, including low/moderate findings, without exceptions. The installer applies verified source compatibility replacements, builds the upstream application, audits, then removes development dependencies before switching the managed runtime. See REVIEW.md and nightscout/RUNTIME.md for scope.

## Separately installed Python runtime

The tconnectsync installer uses a checksum-pinned managed Python 3.13 runtime and hash-locked PyPI artifacts. Only the verified upstream wheel's PyJWT dependency metadata changes; all application bytes and the tconnectsync 3.0.3 combo hook remain unchanged. Full and staged gates audit the locked Python graph through OSV; installation checks the actual graph, pip consistency, zero known advisories and the combo hook before switching the runtime. Missing, malformed, incomplete or failed advisory responses block activation. The Python runtime test (`scripts/tconnectsync-local-test.sh` in the local gate, and the release workflow) checks installation, repeat installation and offline Tandem JWT verification; publication requires it.
