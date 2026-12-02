# Section 2.4 verification

[Русский](server-stage-2-4.ru.md) · [Write reference](server-writes.md) · [Implementation plan](server-sync-implementation-plan.md)

Verified locally on 2026-12-02 in `codex/dev-server-sync`, based on `23a1234` plus the uncommitted sections 2.3–2.4 changes. Acceptance runs use actual authenticated loopback HTTP, owned child processes, and temporary synthetic vaults. No personal vault, application profile, or external deployment participates.

## Requirement evidence

| Requirement                     | Observed behavior                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Save, conflict, identical retry | A device credential saves exact BOM/CRLF and binary bytes. A stale base revision produces a persisted conflict; later valid writes do not change that rejection. Repeated identical operations return the same result without another journal event.                                                                                                                                                                                                            |
| Process interruption            | The parent kills the actual HTTP server after `Prepared`, `Staged`, `History`, each of three removals and three publications, `Applied`, `Committed`, and `Cleaned`. These are test-only pause hooks followed by real process termination, rather than injected I/O errors.                                                                                                                                                                                     |
| Restart consistency             | Startup recovery precedes readiness. HTTP checks compare exact current/history bytes, file IDs, paths, revisions, hashes, the complete committed group including the deletion, journal cursors, and replay identity. Database checks compare the tombstone, revision count, cleared intent, and integrity. The changed group contains a content-changing rename, an unchanged-content rename, creation, and deletion.                                           |
| Lost acknowledgement            | After commit, the client closes its real socket without reading the response. Retrying the same operation returns the committed result; the journal still has one event for that operation.                                                                                                                                                                                                                                                                     |
| File unavailable on Windows     | An actual handle opened with `share_mode(0)` denies server access after preparation. HTTP returns 503, original bytes remain, and the prepared intent survives. Releasing the handle and restarting recovers once. This is a sharing denial, not an NTFS ACL test.                                                                                                                                                                                              |
| Full filesystem                 | An unprivileged Linux server writes on a fresh private 32 MiB tmpfs. A separate filler writes until the OS returns `ENOSPC` (errno 28). Both staging after preparation and metadata commit after filesystem application return 503 with the prepared receipt and recovery bytes retained. The metadata case truncates the WAL before filling so the next commit needs real allocation. Freeing space and restarting restores exact state; retries add no event. |
| Scope and malformed input       | HTTP rejects traversal, absolute/Windows/backslash/internal/reserved paths, invalid UTF-8/JSON shapes, oversized bodies, a foreign vault/device identity, and a credential from an independent owner fixture. Files and journal remain unchanged.                                                                                                                                                                                                               |
| Directory links                 | A real Windows junction and Linux symbolic link point to a separate synthetic sentinel folder. Writes are blocked without touching that folder. After removing only the link and explicitly clearing the integrity block, the same operation succeeds within the vault.                                                                                                                                                                                         |
| Revocation                      | Owner login and CSRF-authorized device revocation prevent that device from reading current/history bytes, reading the journal, or replaying an already committed operation.                                                                                                                                                                                                                                                                                     |

## Reproduction

Run `npm run test:server`, `npm run test:protocol`, and `npm run build:server`. The ordinary suite includes process-kill HTTP acceptance. It requires local socket access; Windows also requires creating a temporary junction. Test pause hooks are compiled only under `cfg(test)` and are absent from the release executable.

Linux ENOSPC is deliberately ignored in an ordinary test run. Build the server library test binary with `cargo test --locked -p aether-server --lib --no-run --message-format=json`; select its single `compiler-artifact` record with target name `aether_server`, test profile, and an `executable`. Then run:

```sh
sudo bash scripts/test-server-enospc.sh /absolute/path/to/the/test-binary
```

The runner requires Linux, Python 3, tmpfs mount capability, and standard mount/stat tools. It creates its own `/tmp/aether-enospc.XXXXXX/volume`, mounts only 32 MiB with mode 0700, and drops groups/UID/GID for the test. `no_new_privs` prevents privilege gain on exec. The test verifies the private empty mount, capacity, ownership, and root-owned marker before filling. The runner validates that exactly one intended test exists and requires its completion sentinel; an unmatched filter cannot pass. A timeout stops the owned process group. Cleanup unmounts only the newly created mount; a failed unmount retains its path for inspection. No system user, group, package, or persistent mount configuration is modified.

The Ubuntu CI job includes this bounded ENOSPC runner. Its configuration is checked locally; a hosted CI run is not claimed here.

## Checks and boundaries

Checks pass:

- Windows: `npm run test:server` — 44 unit and 12 integration tests; `npm run test:protocol` — 3 tests.
- Linux/WSL: 43 server unit tests pass; the ordinary run skips the dedicated ENOSPC test. The separate bounded runner passes that test and verifies both real allocation-failure cases.
- `npm run build:server -- --offline`, `cargo fmt --all -- --check`, and `cargo clippy --locked --offline --workspace --all-targets -- -D warnings`.
- `npm run format:check`, `npm run repo:check`, and `git diff --check`.
- Runner guard checks reject zero UID (including `00`), zero GID, and a binary without the intended test. No acceptance mount remains after these runs.

The Windows sandbox's socket restriction (`WSAEACCES` 10013) requires running network tests with authorized loopback access; this is separate from the intentional file-sharing denial.

The full-filesystem evidence is real OS allocation failure on bounded Linux tmpfs under WSL. It does not certify physical disk exhaustion on Windows/NTFS, controller failures, abrupt power loss, Windows directory-entry persistence, or adversarial concurrent filesystem replacement. Injected fault tests from section 2.2 remain separate evidence. Consistent independent backups remain necessary.

Frontend, native UI, and core implementation are unchanged in this section; their suites are not rerun. No web editor, vault provisioning/import, uploads, subscriptions, desktop synchronization, public TLS deployment, or release is included. Acceptance establishes the stage-2 exit for the provided registered-vault API; subsequent product workflows remain in later stages. No commit or push accompanies this record.
