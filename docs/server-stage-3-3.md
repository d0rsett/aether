# Section 3.3 verification

[Русский](server-stage-3-3.ru.md) · [Browser guide](browser-editor.md) · [Implementation plan](server-sync-implementation-plan.md)

Stage 3 exit acceptance covers the opt-in browser editor against a real authenticated server. It reuses the section 3.1/3.2 acceptance runner and extends failure timing and reload coverage. Application, server and protocol behavior are unchanged.

## Acceptance evidence

| Requirement                                      | Evidence in `scripts/test-browser-server.mjs`                                                                                                                                                                                                                                                                           |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign in, select vault, open, edit, save, reopen  | A real HTTPS session selects the synthetic vault, edits and explicitly saves a note. The runner verifies server content, reloads the page, signs in again and verifies the reopened text.                                                                                                                               |
| Two browser tabs                                 | Shared-cookie tabs exercise authentication change and logout. Independent sessions additionally verify clean incoming updates and preservation of dirty text with explicit comparison and save.                                                                                                                         |
| Late response after note switching               | The runner holds the real Guide preview response, switches to A and waits for A's preview, then releases Guide's response. A remains selected and its preview remains intact.                                                                                                                                           |
| Session expires during save                      | The operation request is intercepted after Save starts. The fixture expires the real session before the request reaches the server. Sign-in, draft restoration, explicit comparison and a new save preserve the text.                                                                                                   |
| Disconnection and page reload                    | An aborted operation request produces a visible network error without changing the server revision. After reload, encrypted recovery restores the text. Explicit comparison and save succeed after reconnection; another reload verifies server persistence. Journal request interruption separately verifies catch-up. |
| Keyboard, narrow window, themes and localization | Tab Home/End navigation, editing and undo/redo across preview/language changes are exercised. At 560 × 800 the document has no horizontal overflow and the Save button and editor are in the viewport. Dark, light, Russian and English screenshots are inspected.                                                      |

## Verification and limits

- `npm run test:browser` passes 21 scenarios in Chrome over isolated loopback HTTPS. The runner builds the frontend and existing real-server fixture and stops its own processes. The evidence is stored under ignored `.build-cache/`.
- Temporarily removing the preview stale-response guard makes the new delayed-response check fail with Guide content displayed under A. The original source is restored before the final acceptance run.
- `npm run format:check`, `npm run repo:check` and `git diff --check` pass. Changes are limited to the acceptance runner, this report and the implementation plans.
- Sections [3.1](server-stage-3-1.md) and [3.2](server-stage-3-2.md) retain their unit, Rust, build and security verification evidence. These suites are not repeated for test-only and documentation changes.
- Faults are injected at the browser request boundary; session expiration is performed by the real fixture. This is not physical network, power-loss, public deployment or cross-browser certification.
- Desktop synchronization, vault provisioning, uploads and release remain later work. Stage 4 is separate.
