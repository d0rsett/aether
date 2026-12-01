# Section 2.2 verification

[Русский](server-stage-2-2.ru.md) · [Storage design](server-writes.md) · [Implementation plan](server-sync-implementation-plan.md)

Verified on Windows on 2026-12-01 in the working tree of `codex/dev-server-sync`, based on `9903f41`. This record covers local verification of section 2.2; it does not certify a release or a Unix runtime result.

## Implemented boundary

- Scoped exact-byte reads, destination preflight, flushed staging, exclusive publication, and checked removals in core.
- Serialized Rust storage use cases for create/update/rename/delete, current/history/journal reads, authorization, receipts, and restart recovery.
- SQLite migration 003 for intents, recovery BLOBs, persistent group bindings, and consistent epoch-scoped group/event keys; existing version-2 rows are preserved.
- Preparation before filesystem changes; immutable copies of previous/new contents; one metadata/history/event/result commit; cleanup after commit.
- Epoch-first receipt replay, terminal group binding, 90-day result retention from commit, expired-result refusal, and nonterminal upload/capacity errors.
- English/Russian reference, plan, architecture, and changelog updates; Unix CI coverage for the core durable primitives.

## Checks and observed results

| Check                                                                                   | Result                                                                                                                           |
| --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `cargo test --locked --offline -p aether-server -p aether-protocol`                     | 21 server unit tests, 12 server integration tests, and 3 protocol tests pass.                                                    |
| `cargo test --locked --offline --manifest-path src-tauri/crates/aether-core/Cargo.toml` | 72 existing unit tests and 4 durable-file integration tests pass.                                                                |
| Root/core `cargo fmt --check`                                                           | Pass.                                                                                                                            |
| Root workspace/core `cargo clippy --locked --offline --all-targets -- -D warnings`      | Pass. Root command includes `--workspace`.                                                                                       |
| `npm run format:check`                                                                  | Pass.                                                                                                                            |
| `npm run repo:check`                                                                    | Pass after recognizing versioned project skills while retaining nested generated/secret restrictions.                            |
| `git diff --check`                                                                      | Pass.                                                                                                                            |
| `npm run build:server -- --offline`                                                     | Release server executable builds.                                                                                                |
| Release CLI smoke                                                                       | Help, synthetic owner initialization, check, and recover pass in a unique temporary directory; no service is left running.       |
| Mutation check                                                                          | Inverting request-digest comparison makes the retry regression test fail; original source is restored and the full suite passes. |

Process tests kill real child processes at 12 boundaries: prepared, staged, history, three removals, three publications, filesystem application, SQLite commit, and cleanup. After each restart, bytes, IDs, revisions, historical content, event count, saved outcome, and removed intent are checked. Fault injectors and process-control fixtures compile only into tests; the ordinary server has no environment-controlled crash switch.

Other cases include simultaneous saves/retries, readers/auditors during a partial group, stale revisions, changed operation bodies, occupied destinations/cycles, revoked access, malformed/oversized requests, hash mismatch, unknown external edits, partial staging, SQLite preparation/commit failures, injected storage-full errors, actual Windows sharing denial, Unicode filesystem aliases, expired outcomes, delayed retention, populated schema upgrade, epoch group reuse, and byte-bounded fenced journal pages. The core hard-link regression verifies that rebuilding staging never truncates an already published inode.

Sandboxed runs cannot create junctions or access the loopback socket. The final relevant suites pass with those permissions available, using only isolated temporary data. Cargo sometimes reports an incremental-cache hard-link fallback to copying; it does not fail these checks.

## Remaining scope

HTTP note routes, credential issuance, vault provisioning, browser login, web editing, and client synchronization are not implemented. Frontend/native UI checks are not rerun because this change does not wire these use cases into desktop or browser UI. CI is configured for Unix checks; no local Linux/macOS runtime result is claimed.

Recovery is verified for process interruption. Physical full-disk/power-cut tests, Windows namespace power-loss persistence, hostile filesystem races, large-vault performance, and deployment certification remain unverified. Storage requires one local filesystem and uniform directory alias rules; full integrity scans serialize new operations and reads. These limits are part of the [storage reference](server-writes.md), not claims of complete server acceptance under section 2.4.
