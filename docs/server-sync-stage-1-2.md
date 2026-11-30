# Environment contract and desktop adapter (1.2)

[Русский](server-sync-stage-1-2.ru.md) · [Plan](server-sync-implementation-plan.md) · [Investigation 1.1](server-sync-stage-1-1.md)

Status: section 1.2 is implemented on `codex/dev-server-sync`. Desktop uses its existing IPC commands through a separate adapter. Browser mode remains an interface preview; HTTP, server authentication, and synchronization belong to later stages.

## Service structure

| Module                                           | Responsibility                                                                                      |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| [contracts.ts](../src/services/contracts.ts)     | Shared models, explicit 44-operation `ServiceApi`, `WindowHost`, `KnowledgeEvent`, unsubscribe type |
| [api.ts](../src/services/api.ts)                 | Compatible public entry: api, types, desktop, localized errors                                      |
| [environment.ts](../src/services/environment.ts) | One-time safe isTauri probe and immutable capabilities                                              |
| [runtime.ts](../src/services/runtime.ts)         | Shared dynamic loading of desktop services only in the selected desktop environment                 |
| [desktop.ts](../src/services/desktop.ts)         | All invoke calls, native window, knowledge:changed; existing commands, payloads, defaults           |
| [preview.ts](../src/services/preview.ts)         | Explicit UnsupportedEnvironment rejections without synthetic data or successful saves               |
| [host.ts](../src/services/host.ts)               | Typed window operations/subscriptions; windowHost is null in browser preview                        |
| [events.ts](../src/services/events.ts)           | Vault-filtered change subscription with safe disposal                                               |

Public services/api imports remain compatible. Types move physically into a shared module and are re-exported. ServiceApi is independent of the desktop implementation; adapters and facade compile against one contract. This checks frontend compatibility, not Rust serialization; protocol fixtures belong to 1.3.

Shared UI imports no Tauri window/event modules. environment.ts uses the safe core isTauri function without IPC. Native services load dynamically only on desktop. Environment selection occurs at module initialization and cannot switch during a request.

## Capability matrix

| Capability                                         | Desktop now                                  | Browser now                                     | Future web design boundary                               |
| -------------------------------------------------- | -------------------------------------------- | ----------------------------------------------- | -------------------------------------------------------- |
| Read/save, tree, search, properties, links, Canvas | Existing vault IPC                           | Unavailable; preview reads no local folders     | Authorized HTTP in stages 2–3 and 7                      |
| Local vault selection/creation                     | Native dialogs and scoped host operations    | Native actions unavailable                      | Separate server-vault lifecycle without system paths     |
| Minimize/maximize/resize/close                     | WindowHost and draft protection              | Native chrome hidden                            | Browser owns browser-tab controls                        |
| File manager                                       | revealInExplorer action                      | File-manager commands disabled                  | Web must not open the server's file manager              |
| External URLs                                      | Validated host command                       | Clear API rejection; native buttons unavailable | Separate safe browser navigation policy                  |
| External media                                     | Existing bounded host transport              | Loading unavailable                             | No automatic server proxy; separate safeguards required  |
| Index events                                       | subscribeKnowledge and initial status        | No native subscription                          | Separate network adapter; hints do not replace a journal |
| Active Canvas disk polling                         | Existing desktop polling                     | Not started                                     | Server updates require their own lifecycle               |
| Drafts/UI state                                    | Existing localStorage keys and host settings | Preview-profile browser state only              | Scope by server/owner/vault before working web editing   |

Capabilities distinguish vault access, local picker, native window, reveal, external opening/media, knowledge events, and local polling. All are currently enabled for desktop and disabled for preview, not promises of implemented web support. Startup, native menus, folder selection, window actions, external media, and polling use these boundaries. Direct calls still reject clearly if UI checks are bypassed.

## Save compatibility

- IPC names, payloads, defaults, Markdown/Canvas/trash extension routing, and response formats remain unchanged.
- Save submits a content snapshot with the original revision; acknowledgement marks only submitted text saved while later typing stays dirty.
- Workspace/draft/recent/startup keys, vault identities, and .aether formats remain unchanged; no data migration is required.
- No implicit original-file saving is introduced. Rust retains existing path, conflict, import, and rename-recovery protections.
- Native close uses close() and the close-request guard. Destroy follows confirmation, successful draft persistence, and renewed guard/running checks.

## Lifetime and cancellation rules

1. subscribeKnowledge returns synchronous idempotent cleanup. It stops delivery immediately and disposes native listeners even when registration finishes after cleanup. Foreign-vault events are ignored.
2. useKnowledge disposes on vault changes/unmount, retains status/inspection disposed checks, and rejects older index status.
3. WindowHost returns Promise cleanup for resize/close. Effect owners retain disposed flags, immediately invoke late cleanup, and ignore late registration errors.
4. Close confirmation resolving after guard cleanup cannot destroy the window. Running is rechecked before destroy so a new workspace command is not interrupted.
5. Existing current-vault/buffer checks in navigation, Canvas polling, and rename reconciliation remain; host still validates active vault.
6. ServiceApi retains Promise signatures without a pretend AbortSignal. Stopping an IPC wait cannot be treated as cancelling a filesystem write: it may already have changed disk. Host errors propagate without becoming success.
7. Future HTTP reads need server/account/vault/document generations and cancellation on context changes. Unknown submitted-write outcomes require operation-ID reconciliation, not retries with changed bodies. These network mechanisms remain future work under 1.3 and server/queue stages.

## Verification

- Full npm test: 44 files, 250 tests passed. New coverage checks IPC snapshots/revisions, BOM/CRLF payloads, Canvas routing, defaults, host errors, filtered/late-disposed subscriptions, fixed environment selection, and real App rendering without the desktop adapter.
- Native-close regression covers confirmation resolving after cleanup without destroy.
- TypeScript AST comparison of all 44 moved methods against the original API confirms identical implementations independently of formatting.
- npm run build:e2e runs the production frontend build and builds a matching isolated Tauri executable in src-tauri/target/e2e without replacing the user's application.
- `npm run test:e2e -- --grep 'native MVP:|stage 2: native|vault menu and workspace refinements:|move notes by dragging'`: four scenarios passed outside the sandbox, covering actual saves/conflicts, close/draft recovery, rename/undo/recovery, vault switching, and reveal menus.
- Sandboxed WebView2 could not expose CDP; the successful retry uses the harness's isolated vaults/profiles outside the sandbox. This is a test-launch restriction, not an application-code workaround.
- Headless Edge production preview was checked at 1280×800 and 720×700: no native chrome, desktop chunk requests, or page errors; both screenshots were inspected. Preview server/browser share one test environment because sandbox/host loopback is separated.

Local artifacts remain in ignored .build-cache. These checks do not establish HTTP, network synchronization, macOS runtime, or new protocol behavior, which are outside 1.2.
