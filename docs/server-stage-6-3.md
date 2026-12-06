# Three-client synchronization acceptance

[Русский](server-stage-6-3.ru.md) · [Resolution interface](server-stage-6-2.md) · [Implementation plan](server-sync-implementation-plan.md#63-verification-and-exit)

## Topology and scope

Acceptance uses two real Tauri/WebView2 child processes, A and B, with distinct application data directories, WebView2 profiles, local vaults and registered device IDs. A uploads a synthetic vault; B connects as another device and downloads it through the desktop transfer workflow. A real Chrome browser signs in to the same owner and vault. All three use one real server fixture through independently controlled loopback network boundaries.

The fixture contains mapped Markdown files `Main.md` and `Other.md`. The latter stays unchanged and participates in every manifest comparison. Only owned processes, temporary vaults, test credentials and loopback listeners are used. The validated platform is Windows with Node 24.13.1. This is separate-process acceptance on one host, not cross-machine or macOS/Linux runtime certification.

Stage 6.3 changes tests and contributor documentation. Application, protocol and server behavior remains the validated 6.2 source. The existing matching desktop test build is reused.

## Requirements and evidence

| Requirement                                                | Executed evidence                                                                                                                                                                                                                                                                    | Result |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------ |
| Sequential changes across two desktops and browser         | A writes, B and browser receive; A goes offline, A saves locally, B commits another version, browser commits again, A restarts and returns. Its explicit choice reaches B and browser.                                                                                               | Passed |
| Concurrent changes on one note                             | All three operation requests are held before reaching the server. They name the same expected revision and three different device IDs. A is released first; B and browser receive actual conflicts. Explicit resolution converges all clients.                                       | Passed |
| Conflict after restart and another change during selection | B changes the server while A's saved manual-merge buffer remains open. A explicitly applies that buffer; sending encounters the newer server head. After restart the prepared text and latest server comparison are still available, and a new explicit result converges.            | Passed |
| Revocation during exchange                                 | A's request is held while its queue reports sending. The authenticated browser owner revokes A through the real cookie/CSRF API. Releasing the request yields authentication denial; A pauses, retains its original/pending body and unsaved draft, and restores them after restart. | Passed |
| Every relevant variant remains recoverable                 | Committed revisions are downloaded and checked against receipt hashes and lengths. Every never-committed candidate is located in retained native history and exported through the UI. The revoked device's final saved candidate and unsaved draft remain local.                     | Passed |
| Different reconnect orders and quiescence                  | All six permutations below complete. A browser turn requires a newly observed successful journal response. Manifests match and three further exchange cycles produce no new operation requests or pending/prepared/held work.                                                        | Passed |

## Reconnection matrix

Each row first executes the A-offline → A/B edits → web edit → A restart/return flow. It then disconnects both desktop API boundaries, saves independent local candidates, commits a newer web version and disconnects the browser API boundary. Clients reconnect in the specified order. A successful browser poll is observed at its turn before the next client reconnects.

The A/B policy columns describe the respective client's choice, regardless of which reconnects first.

| Reconnect order | A choice     | B choice     | Result |
| --------------- | ------------ | ------------ | ------ |
| A → B → web     | Local        | Server       | Passed |
| A → web → B     | Server       | Local        | Passed |
| B → A → web     | Both         | Manual merge | Passed |
| B → web → A     | Manual merge | Both         | Passed |
| web → A → B     | Local        | Manual merge | Passed |
| web → B → A     | Manual merge | Server       | Passed |

The first row also exercises the three-way request race, repeated merge conflict and device revocation. Lost-reply replay is interleaved with other clients receiving the committed revision; the operation ID and serialized request remain identical.

## Manifest and recovery checks

The server catalog is validated, every shared file's actual bytes are read, and length/hash are checked against its state. Each desktop's persisted base supplies file identity, epoch and revision; its actual ordinary files supply bytes. The browser independently reads the catalog and contents through its authenticated session. Both desktops and the browser UI also show the chosen current text.

Local inventories are exhaustive. Explicit keep-both copies and recovery exports are recorded by name and hash and checked separately; no unknown extra paths are ignored. These intentionally local copies do not become server notes automatically. Shared mapped files converge, while all deliberate recovery copies remain intact. General new-file synchronization remains stage 7 work.

Historical downloads are checked against authoritative committed receipts, including unchanged IDs/revisions and exact lengths/hashes. Never-committed candidates, including the losing simultaneous desktop edit, the displaced unsaved draft and the rejected prepared merge, are exported from the existing history dialog and compared with their original text. Recovery exports leave the shared head and originals unchanged.

Convergence manifests and three quiet exchange cycles are recorded before the final revocation phase. A revoked device intentionally remains divergent with protected local work; it is not counted as an authorized synchronized client after access is removed. Its saved file, retained exact request and recovered editor draft are checked separately.

## Execution and isolation

Use Node 24 for the matrix's built-in read-only SQLite checks, the existing Windows native harness and a matching test build. Run:

```powershell
npm run test:e2e -- --grep 'three-client acceptance'
```

The six scenarios pass. The frontend suite passes with 466 tests, including two new fixture-boundary checks: absolute/authority-form requests cannot escape the owned server, and a partially acquired fixture rolls back on startup failure. TypeScript, repository formatting and the publication-candidate audit pass. The audit excludes unrelated untracked personal demo-vault notes without reading their content.

The unchanged 6.2 Rust/application checks are retained rather than repeated: the matching native build and its Rust checks are already validated. Native test artifacts include the Playwright report and each owned `.build-cache/multi-client-*/acceptance.json`, with reconnect traces, revision digests, exported recovery copies and manifests. Historical plaintext copies remain only in these ignored synthetic test directories.

Cleanup releases gates, settles concurrent actions, disconnects owned bindings and stops both application handles, browser, proxies and server even if a scenario fails. A crash fallback reads only owned binding metadata and removes only validated fixture credential targets. Windows long-path prefixes are normalized before ownership checks; credentials and authorization headers are never written to reports.

The full matrix is a finite functional convergence check, not a long-duration load benchmark. Attachments, structural file operations and operational deployment remain stages 7–8.
