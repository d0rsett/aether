# Complete-vault synchronization: validation

[Русский](server-sync-validation.ru.md) · [Implementation plan](server-sync-implementation-plan.md)

## Scope and evidence

Stage 7.4 validates the file exchange implemented through stage 7.3. Production code remains at `626f80d79146f4d25a21ca88f2e9fd884c5bfae1`; the additional changes are tests and this reference. All scenarios use synthetic temporary vaults, separate databases, and test-owned processes.

| Requirement                                    | Executable evidence                                                                                                                                                           | Result                                                                                                                                                 |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Interrupted upload, duplicate upload, bad hash | `server/src/http/tests/attachments.rs`: authenticated real HTTP, truncated TCP request, identical PUT replay, incorrect SHA-256                                               | Incomplete/bad bytes remain unpublished; duplicate upload remains usable by one atomic note/attachment group                                           |
| Oversized file                                 | `server/src/writes/tests.rs`: `oversized_initial_blob_never_creates_staging_or_visible_files`                                                                                 | A correctly hashed 64 MiB + 1 byte object is rejected before staging or visible-file creation                                                          |
| Revocation during download                     | `server/src/http/attachments.rs`: `revoked_actor_cannot_read_the_next_buffered_chunk`                                                                                         | After the first 64 KiB chunk, actual device revocation makes the next body poll fail and ends the body                                                 |
| Concurrent rename/delete/edit                  | `server/src/writes/tests.rs`: `concurrent_rename_delete_edit_commit_only_one_base_and_retry_exact_receipts`                                                                   | Three threads share one starting revision; exactly one commits, retries reproduce receipts, one additional journal event, integrity remains consistent |
| Occupied paths                                 | `occupied_destinations_are_rejected_including_delete_create_and_swaps`; `initial/namespace.rs` occupied destination and directory-tombstone scenarios                         | Existing destination bytes and untracked children remain protected                                                                                     |
| Interrupted group application                  | `initial/namespace.rs`: `one_local_edit_blocks_every_member_then_explicit_retry_recovers_a_killed_apply`; server `process_kills_at_every_write_boundary_recover_exactly_once` | Local edits block the group; reopening and explicit retry recover an interrupted apply; actual child-process kills cover server commit boundaries      |
| Portable directory/file exchange               | `initial/namespace.rs`: `folder_rename_links_empty_folders_and_binary_preserve_ids_after_lost_reply_and_restart`; initial transfer/restart tests                              | Empty folders, binary files, Markdown links, stable file IDs, exact bytes, BOM/CRLF, replay and restart converge                                       |

The body-revocation test operates directly on the real authenticated response body rather than a timing-sensitive slow socket. It cannot retract bytes already delivered to the client or buffered by the transport. The storage oversize test checks the store boundary; HTTP separately limits body collection to `MAX_FILE_BYTES` and maps that rejection to HTTP 413.

Windows native verification uses the matching stage-7.3 e2e application build:

```powershell
npm run test:e2e -- --grep 'filesystem groups preserve|attachment exchange preserves'
```

Both scenarios pass. They cover attachments, replay/restart, browser imports, folder operations, repaired links, open tabs, and browser exchange. No application behavior changes require a replacement native build in 7.4.

## Platform evidence

[Checks run 48136445012](https://github.com/d0rsett/aether/actions/runs/48136445012) runs the exact production commit above. The successful [macOS job](https://github.com/d0rsett/aether/actions/runs/48136445012/job/147726119847) uses macOS 26.7.2, ARM64; the successful [Linux job](https://github.com/d0rsett/aether/actions/runs/48136445012/job/147726119895) uses Ubuntu 26.04.1. Both execute real filesystem tests, not cross-compilation alone:

```text
cargo test --locked -p aether-protocol -p aether-sync -p aether-server
cargo test --locked --manifest-path src-tauri/crates/aether-core/Cargo.toml inventory
cargo test --locked --manifest-path src-tauri/crates/aether-core/Cargo.toml --test durable
```

Both pass the 42 initial-transfer tests, including namespace recovery and attachment exchange, five inventory tests and five durable-filesystem tests. The Linux job also passes the real private-tmpfs ENOSPC scenario. macOS resolves its temporary-directory alias to a physical path before tests; symlink protections remain enabled.

Windows verification uses Windows 11 Pro 10.0.26200, x86-64, NTFS and the same production sources, plus the new 7.4 regressions. macOS/Linux evidence covers storage, protocol and synchronization; it does not certify their desktop UI, every filesystem, Intel macOS, or an end-to-end live session between three operating systems. New 7.4 tests and the large fixture are executed locally on Windows; the linked CI predates these test-only additions.

## Reproducible large fixture

The opt-in integration test [`large_vault.rs`](../crates/aether-sync/tests/initial/large_vault.rs) defines `stage-7.4-v1`. It creates and removes its own temporary directory; it never opens a personal vault.

- 2,048 Markdown notes: `Notes00`–`Notes63`, 32 notes per folder; `Note0000.md`–`Note2047.md`; each exactly 1,024 bytes. UTF-8 BOM, heading, wiki link and CRLF precede `x` padding.
- 512 attachments: `Assets00`–`Assets15`, 32 per folder; `Asset0000.bin`–`Asset0511.bin`; each exactly 16,384 bytes. Byte `i` of attachment `n` is `(i+n) % 251`.
- `Пустая/Empty` preserves Unicode and an empty directory; 82 non-root directories in total.
- `Board.canvas` contains `{"nodes":[],"edges":[]}`. `aether.settings.json` contains schema 1 with `attachmentFolderPath: "Assets00"`, `newLinkFormat: "shortest"`, `useMarkdownLinks: false`.
- 2,562 files total; note and binary payloads total 10 MiB, plus the two small JSON files. No images are decoded: opaque binary transfer is measured.

Run without concurrent test/build workloads, from the repository root:

```powershell
cargo test --locked -p aether-sync --test initial large_vault_transfer_and_queue_baseline -- --ignored --nocapture --test-threads=1
```

The final `STAGE_7_4_RESULT` line is machine-readable JSON. The test uses the real sync database, real server database and durable files through the existing in-process `Remote` harness. It verifies source/destination inventory equality, unchanged source files, portable-setting decoding, eight confirmed subsequent edits and server integrity. This measures storage/sync behavior; HTTP, TLS, rate limits, WAN latency, browser rendering and desktop indexing are outside the timed path. The default unoptimized Cargo test profile is deliberate; results are not release-build throughput claims.

### Windows baseline, 2026-12-08

Environment: Intel Core Ultra 7 265KF, approximately 32 GiB RAM, NTFS, Rust 1.93.1. The table reports the final verification run as one sample; no statistical throughput or latency guarantee is inferred.

| Metric                                                | Observed value                                                        |
| ----------------------------------------------------- | --------------------------------------------------------------------- |
| Capture local snapshot                                | 1,022 ms                                                              |
| Initial upload, 2,562 files / 34 journal groups       | 47,262 ms                                                             |
| Receive initial snapshot                              | 8,848 ms                                                              |
| Publish destination folder                            | 3,284 ms                                                              |
| Saved-to-confirmed latency, eight saves in order      | 3,045 / 5,782 / 8,337 / 10,948 / 13,678 / 16,151 / 19,171 / 22,396 ms |
| Peak working set, combined client/server test process | 80,240,640 bytes (76.52 MiB)                                          |
| Working set / private committed bytes at final query  | 32,833,536 / 18,317,312 bytes                                         |
| Server journal, after initial upload + eight edits    | 42 events; 535,215 JSON bytes                                         |
| Server SQLite including sidecars                      | 30,530,776 bytes                                                      |
| Client SQLite including sidecars                      | 40,857,600 bytes                                                      |

Initial capture + upload totals 48.284 s; receive + publication totals 12.132 s. These are sequential phases against an in-process server, not a network bandwidth measurement.

Capture, upload, receive and publication timers surround their respective sync calls; fixture generation, owner setup and assertions are outside those timers. Queue measurements start after each of eight explicit saves has returned, then include waiting behind the remaining saves, enqueue, server commit and durable local receipt. There is no artificial sleep or network delay.

Memory comes from Windows `Get-Process` for the Rust test PID: working set, kernel-recorded peak working set and private committed bytes. The process contains both server and client; peak includes setup, transfer and validation. It excludes Cargo/compiler, PowerShell and application renderers. Other platforms emit `memory: null` rather than an invented measurement.

Journal JSON bytes are `sum(length(CAST(event_json AS BLOB)))` over server `journal_events`, after initial transfer and eight edits. SQLite sizes separately include the main file and existing `-wal`/`-shm` sidecars while stores are open. They include more than journal rows and are not post-cleanup sizes or history-retention forecasts.

Local verification passes 202 regular protocol/server/sync tests, the separately invoked large fixture and both native scenarios. The large fixture is ignored by default to keep ordinary CI independent of machine performance. Workspace Clippy, Rust formatting, documentation formatting and the publication-candidate audit also pass; the audit excludes pre-existing untracked private vault material.

## Limits and follow-up

The baseline establishes convergence for this file count and payload, not the snapshot maximum of 16,384 files / 512 MiB or 64 MiB per file. It excludes network filesystems, abrupt power loss, sustained multi-device load, concurrent full-vault mutation and long-term retention growth. Platform tests use supported portable paths; they do not make platform-specific invalid names portable.

The measured save queue takes seconds per item on this large fixture. Investigating that cost and measuring release builds over HTTPS are separate performance tasks; neither is hidden by a pass/fail latency threshold. Deployment, backups, quotas, retention policy and release readiness remain stage 8.
