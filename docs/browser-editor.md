# Browser Markdown editor

[Русский](browser-editor.ru.md) · [Server administration](server.md) · [Navigation API](server-browsing.md)

The opt-in browser workspace opens at `https://your-server/?server=1`. It provides owner sign-in/out, registered-vault selection, a Markdown note list, source editing, explicit create/save, preview, and note-link/anchor navigation. The ordinary desktop workspace and browser interface preview keep their existing entry points.

## Serving the interface

1. Run `npm run build` for `dist/` and `npm run build:server` for the independent server executable.
2. Configure the server's `publicOrigin` with the exact HTTPS origin the browser uses. Keep its backend bound to loopback.
3. Serve only the frontend `dist/` directory at that HTTPS origin, and forward `/api/` to the backend without changing the configured Host/Origin contract. TLS termination and hosting are selected by the operator; no provider is required. Never serve the managed server data directory as static files.
4. Open `/?server=1`, enter the locally initialized owner's username/password, and select an available registered vault.

The server does not serve the frontend itself. An initialized empty server lists no vaults; vault provisioning/import is a later workflow. The [access reference](server-access.md) describes cookie protection, session expiry, the login budget and active-session limits. A plain HTTP development preview is not an authenticated deployment.

## Writing and navigation

The note list shows Markdown paths and retains stable server file IDs. Open notes keep independent buffers and editor instances. Switching tabs preserves local text, selection, and undo history. Arrow keys and Home/End move between open tabs. Source and preview use the current buffer. Switching language between English and Russian, theme between dark and light, or mode between source and preview keeps the editor buffer and undo history.

Creating a note explicitly commits an empty Markdown file and opens it for editing. A path already present in the current catalog opens the existing note instead of overwriting it. Saving sends an immutable text snapshot with the expected revision. Typing after that snapshot remains dirty after the response. A lost response keeps the prepared operation for an identical retry in the same session.

A conflict keeps local text intact. **Compare with server** shows the server text. Choosing that displayed revision retains local text and explicitly permits a later save against that base; if the server changes again, comparison must be repeated. A prepared operation from a former session is not silently resubmitted as a new operation.

Ctrl-click wiki links in source or follow links in preview. Relative paths, aliases, ambiguity, headings and blocks use core parsing/resolution. Ambiguous/missing links report an error without replacing the editor. The first UI exposes Markdown writing; attachments, embedded media, graph and Canvas do not appear as working features. Raw HTML is displayed as text in browser preview.

## Incoming updates

The editor checks the server journal every three seconds, on focus, and when the network returns. This is periodic HTTPS polling, without a WebSocket/SSE subscription. Checks do not block typing, comparison or saving. The initial catalog and cursor are coherent; subsequent checks process one bounded journal page at a time. Pages retain their upper fence, and network failures retry from the last applied cursor. An update signal does not replace journal verification.

A clean open note receives new content through its existing editor instance. Dirty notes, unconfirmed writes and typing that starts during a read retain their text and base revision. A warning offers server-version comparison. Deleted notes leave the catalog while their open buffers remain available; unsaved text uses the normal recovery mechanism. Restoring a server with a new epoch reloads the catalog and requires explicit comparison for previous buffers. Late responses after user actions, vault/session changes or interface disposal are ignored.

The cursor is held in page memory. Reload starts from a new coherent catalog while unsaved text is recovered separately from encrypted copies. Network failures are visible. Browsers may throttle checks in background tabs.

## Recovery copies

New recovery copies are stored as ciphertext in IndexedDB (`aether.browser.recovery.v1`). The editor can also read older encrypted localStorage records. Recovery copies stay separate from desktop storage and original Markdown. Their scope includes server origin, owner ID, vault ID, file ID, and a unique editor-copy ID, so separate tabs keep their own copies. The non-extractable decryption key stays in memory and is derived from the owner's password. Reopening the page requires entering the password even if the cookie remains valid. Passwords, session tokens, and CSRF tokens are never written to draft storage.

Logging out persists dirty text before closing the session. Expiry or a session change in another tab hides note contents, then settles recovery writes. A failed recovery write keeps the original owner's buffer in memory, reports that the draft was not stored, and retains the close-page warning. The same owner can sign back in to retrieve the text. If recovery storage cannot open during sign-in, the editor attempts to end the new session. The sign-in screen offers a sign-out action if the session remains active.

Opening a note offers its available recovery copies. Restoring an older copy preserves current dirty text as a separate draft first. **Vault drafts** also opens copies whose original file was deleted or became unreadable on the server. They can be viewed, copied or downloaded as portable Markdown without reading that server file. Deleting a recovery copy requires a separate explicit confirmation and compares its exact stored version; a newer version is retained.

A confirmed clean recovery copy is removed without deleting later typing. Unreadable records remain stored and are reported separately from valid copies. Changing origin or owner does not migrate browser copies. Clearing browser data removes these local copies; they are independent of server history/backups.

## Current bounds

The tested browser is Chromium on Windows over HTTPS. Web Crypto is required; Web Locks coordinate cookie transitions and safe deletion of restored copies across tabs. Own confirmed copies can be cleaned through their local writer queue when Web Locks is absent, while deleting another instance's recovery copy remains unavailable.

Browser note reads and saves support UTF-8 Markdown up to 1 MiB and preserve BOM and line endings. Preview and anchor requests accept up to 256 KiB of UTF-8. The catalog accepts up to 16,384 entries. Link resolution is bounded to 2,048 Markdown notes and 8 MiB total note bytes. **Refresh note list** reloads the catalog. Dirty open buffers retain their content; automatic updates arrive through the journal. Push subscriptions and desktop synchronization remain later work.

Run `npm run test:browser` for isolated HTTPS acceptance using the real server API and an owned headless browser. It requires the existing Rust/Node toolchain and Chrome (`AETHER_BROWSER_CHANNEL` can select an installed Playwright channel). The runner generates an ephemeral certificate without changing OS trust, creates synthetic vaults, stops only its own processes, and leaves screenshots/results under ignored `.build-cache/`. This is not a public deployment or a native Tauri interaction test.
