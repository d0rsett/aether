# Stage 1 acceptance: contracts and environments

[Русский](server-sync-stage-1-4.ru.md) · [Plan](server-sync-implementation-plan.md) · [Changelog](../CHANGELOG.md) · [Protocol](sync-protocol.md)

Status: section 1.4 and stage 1 acceptance criteria are complete on `codex/dev-server-sync`. This record captures verification on November 30, 2026. Stage 1 comprises investigation 1.1, service extraction 1.2, minimal protocol 1.3, and acceptance 1.4.

## Result

- Shared frontend starts in a browser without native window/event APIs or loading the desktop adapter. environment.ts retains the safe environment probe; preview is not an HTTP editor.
- Desktop retains existing IPC/file behavior, explicit original saves, revisions, drafts, ongoing typing, selection, undo, and editor mode switching.
- Rust/TypeScript verify protocol v1 against shared messages. Wire identities/revisions do not automatically replace local data.
- Plan sections 1.1–1.4 are checked. Next is stage 2: server, access, and durable writes. HTTP, receipt storage, and actual synchronization remain unimplemented.

## Executed verification

| Check                                         | Command/environment                                                      | Actual result                                                                                                                |
| --------------------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Frontend                                      | npm test                                                                 | 45 files, 379 tests passed                                                                                                   |
| Shared protocol messages                      | npm run test:protocol                                                    | 3 Rust tests passed, covering the same 37 valid and 89 invalid scenarios                                                     |
| TypeScript codec                              | tests/protocol.test.ts in the full suite                                 | 129 tests cover optional/null, unknown fields/variants, revisions, versions, exact counters, base64, Unicode, and pagination |
| Production frontend and matching native build | npm run build:e2e                                                        | TypeScript/Vite and isolated Tauri build succeeded                                                                           |
| Native behavior                               | Eight npm run test:e2e scenarios                                         | All passed with real WebView2/IPC                                                                                            |
| Browser preview                               | Production assets, headless Edge                                         | At 1280×800 and 720×700, no page errors, native window controls, or desktop chunk requests; both screenshots inspected       |
| Formatting                                    | npm run format:check; cargo fmt --all -- --check                         | Passed                                                                                                                       |
| Rust analysis                                 | cargo clippy --locked --offline --workspace --all-targets -- -D warnings | New workspace passed                                                                                                         |
| Repository hygiene                            | npm run repo:check; git diff --check                                     | Passed                                                                                                                       |

build:e2e uses separate app identity, data directory, WebView profile, and Cargo target, without the user's profile. Native/browser checks run outside the sandbox because it restricts WebView2/Edge startup and separates loopback; application permissions are unchanged.

Native selection:

```powershell
npm run test:e2e -- --grep 'native MVP:|stage 2: native|vault menu and workspace refinements:|move notes by dragging|settings preserve|editor compatibility:|Obsidian vault: paste/drop|tab groups: drag'
```

Scenarios cover:

1. Settings with preserved drafts, editor history, and preferences.
2. Tables, footnotes, media, and passive HTML through the real host.
3. Attachment import, unchanged Obsidian configuration, CRLF, short names, and Markdown links.
4. Real files, Unicode, revision conflicts, trash, tabs, close guard, and restart recovery.
5. Anchors, rename previews, dirty guards, undo, conflicts, and journal recovery.
6. Vault switching, drafts, and registered-vault restrictions.
7. Note moves, repaired links, and file-manager commands.
8. Tab groups, shared drafts/undo, independent modes, and session restoration.

## Artifacts and limits

After acceptance checks completed, `npm run tauri -- build --no-bundle -- --locked` successfully produced the ordinary `src-tauri/target/release/aether.exe`, application version 1.3.0, without the e2e feature. This is a local executable rather than an installer or published release. It remains in the ignored Cargo target.

Local native report is .build-cache/native-results/report.json; artifacts are under .build-cache/native-results/artifacts/. Browser captures are .build-cache/service-preview/wide.png and narrow.png. Harness-created vaults/profiles stay in ignored .build-cache; tests neither delete user data nor terminate the user's application.

The complete stage change list is in the English/Russian Unreleased changelog sections; historical releases remain intact. Local verification results belong in this engineering record rather than the changelog.

Checks establish current Windows desktop/browser preview behavior, not macOS runtime, server access, network idempotency, server history persistence, or outage recovery. The protocol package is not connected to app runtime yet. App version remains 1.3.0; a new release is outside this acceptance scope.
