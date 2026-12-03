# Server access and diagnostics

[Русский](server-access.ru.md) · [Administration](server.md) · [Durable writes](server-writes.md) · [Implementation plan](server-sync-implementation-plan.md)

The authenticated HTTP API provides owner login, browser sessions, device credential management, scoped current and historical reads, operations, and journal pages. The opt-in [browser editor](browser-editor.md) uses these endpoints and the [navigation API](server-browsing.md). It requires a registered vault. An initialized empty server lists no vaults. Vault provisioning/import, uploads, subscriptions, and desktop synchronization remain later workflows.

## Explicit API enablement

Without `publicOrigin`, the existing local/LAN configurations serve only `/health` and `/ready`. Set an HTTPS origin to enable the API, using a same-machine reverse proxy for TLS:

```powershell
npm run server -- serve --data-dir .aether-server-data --bind 127.0.0.1:4521 --public-origin https://aether.example.test
```

The [configuration example](../server/examples/https-proxy.json) uses a reserved example domain; select the actual origin under your control. Initialization still happens locally before serving. `publicOrigin` accepts only an HTTPS scheme, hostname/IP and optional port, without credentials, path, query or fragment. Default port 443, case and IPv6 text are canonicalized. CLI overrides JSON. The API listener must bind loopback, including when called through the Rust runtime; there is no direct TLS listener.

The proxy must preserve the configured public `Host`, bound its own clients/connections/bodies and timeouts, and protect the plaintext loopback backend from untrusted local processes. Forwarded headers never grant trust or override origin/host checks. A configured HTTPS name does not encrypt the backend socket. Public deployment still requires stage 8; current network verification uses isolated loopback processes, not an external deployment.

## Browser and device identities

`POST /api/auth/login` takes JSON `username` and `password`. Verification uses the existing singleton owner's Argon2id hash even for an unknown username. Failed credentials produce the same unauthenticated result. Login has a persistent global budget of five admitted attempts per 60 seconds; success does not reset it. This protects the one owner across restarts/proxies but allows an attacker to consume the shared login window. A public proxy must add suitable client-based controls. At most two password verifications and eight blocking storage jobs run concurrently.

Login generates independent 256-bit session and CSRF secrets. SQLite stores only their SHA-256 hashes. The session cookie is `__Host-aether_session`, `Path=/`, `Secure`, `HttpOnly`, `SameSite=Strict`, without a Domain attribute. The separate `__Host-aether_csrf` cookie has the same scope/security attributes except HttpOnly; login also returns `csrfToken` in JSON. Scripts send that value as `X-CSRF-Token` for every mutating cookie-authenticated request. It is checked against the session's stored hash, not merely against another supplied cookie.

Browser sessions expire absolutely after eight hours and after 30 minutes without successful session authentication. Activity updates idle time but never extends absolute expiry. A backwards wall clock does not extend an existing session. Timestamps are sampled under the store gate. Cookies may remain in the browser after idle expiry; the API returns 401 until login succeeds again. At most 16 active browser sessions and 64 active devices, including browser identities, are admitted. Logout expires both cookies and revokes that browser device; it does not revoke independent native devices.

Each login creates a new browser DeviceId. An identical operation can be retried in that session. After expiry or revocation, the browser editor retains the text and lets the owner compare it with the current server revision before preparing a new save. Other clients can use journal/history to reconcile an operation from an old device identity.

Only a live browser owner session may list, issue or revoke device credentials. Mutating requests also require CSRF and the exact Origin. This restriction is enforced in the store, not just HTTP/UI controls. Native bearer credentials cannot mint successors or revoke other devices. Device secrets are independently random 256-bit lowercase hexadecimal tokens, returned once at issuance; only their hashes are stored. Send them as `Authorization: Bearer <token>`. They remain valid until revoked. Desktop operating-system secret storage is part of client integration, not this server implementation.

Every file, historical read, operation and journal request rechecks its device and owner/vault access in the existing store use case, including session expiry/revocation after queueing. IDs inside a request do not authorize it. Revocation and logout share the writer gate; already admitted work may finish, while later use is denied. Legacy unbound session rows from earlier schema versions are revoked by migration 004.

## Request rules

- Require exactly one public Host matching the configured authority. Every supplied Origin must match exactly; `null`, foreign origins, and cross-site/same-site sibling browser requests are rejected. No cross-origin CORS access is enabled.
- Login requires Origin even without a cookie. Cookie-authenticated mutations require Origin and CSRF. Native bearer requests may omit Origin, but a supplied foreign Origin is still rejected.
- Reject duplicate authentication/Host/Origin/CSRF headers, duplicate session cookies, malformed tokens, and mixed bearer/session credentials. Cookie headers are capped at 4 KiB; application headers at 16 KiB.
- JSON routes require `application/json`, reject unknown fields, query strings and non-identity content encodings, and bound bytes before parsing. Login accepts at most 8 KiB, device issuance 4 KiB, journal requests 8 KiB, and operation envelopes 2 MiB. File/content/hash/path limits remain those of the store and protocol.
- API responses use `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer`. Raw content routes use `application/octet-stream`. The browser note route returns JSON with base64-encoded bytes. The data directory has no static route.

## Routes

| Route                                                               | Access and result                                                                                                        |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `GET /health`, `GET /ready`                                         | Public minimal liveness/readiness; no owner, paths, credentials or note content.                                         |
| `POST /api/auth/login`                                              | Owner password plus exact Origin; set secure cookies and return identity/CSRF.                                           |
| `GET /api/auth/session`                                             | Cookie session or device bearer; return current owner/device identity.                                                   |
| `POST /api/auth/logout`                                             | Browser session, Origin and CSRF; revoke browser identity and expire cookies.                                            |
| `GET /api/devices`                                                  | Browser owner session; bounded active-first list without credential hashes.                                              |
| `POST /api/devices`                                                 | Browser owner session, Origin and CSRF; JSON `label`, return a new secret once.                                          |
| `DELETE /api/devices/{device}`                                      | Browser owner session, Origin and CSRF; revoke a selected owned device and its sessions.                                 |
| `GET /api/vaults`                                                   | Authorized identity; list up to 256 owned registered vaults with epochs.                                                 |
| `GET /api/vaults/{vault}/files/{file}`                              | Authorized vault access; current file state.                                                                             |
| `GET /api/vaults/{vault}/files/{file}/content`                      | Same access; exact current bytes, up to 64 MiB.                                                                          |
| `GET /api/vaults/{vault}/files/{file}/revisions/{revision}/content` | Same access; immutable historical bytes.                                                                                 |
| `POST /api/operations`                                              | Authorized device; protocol envelope passed to the section-2.2 write coordinator. Cookie requests also need Origin/CSRF. |
| `POST /api/journal`                                                 | Authorized device; protocol journal request and fenced response. Cookie requests also need Origin/CSRF.                  |

Operation outcomes use the protocol envelope. A stored committed/rejected outcome is an HTTP 200 response; clients inspect `outcome.status`. Admission/authentication/negotiation errors use HTTP error statuses. Foreign and missing file/vault targets have the same generic 404 result. Authentication failures use 401, Origin/CSRF denials 403, malformed requests 400, unsupported versions 426, body limits 413, throttling 429 and temporary storage/capacity unavailability 503 where appropriate. Unsupported upload/subscription routes are authenticated before returning 404; those features are not implemented.

## Bounds, cancellation and diagnostics

Each authenticated device gets 120 requests per minute, with at most 256 in-memory counters retained for the active window. Anonymous failures cannot consume another device's budget. Login has its separate persistent budget. The backend admits at most 128 TCP connections, 32 application requests/responses, eight blocking jobs and two password verifications. These are first-version conservative limits, not performance claims.

Application processing and response-body emission have 15-second deadlines. Every TCP connection additionally has an absolute 30-second lifetime, including incomplete headers, idle keepalive and socket-write backpressure. Clients reconnect after expiry. Response chunks are at most 64 KiB; retained transport bytes keep their admission permit. This prevents a stalled reader from bypassing the application bound after a handler returns. Proxy/TLS/client-facing protections still require separate operational configuration.

A request timeout or closed connection does not cancel an admitted filesystem operation. Its worker keeps the blocking permit until real completion. Retry the identical operation with the same IDs/body to obtain its durable result. Graceful shutdown stops new work, drains HTTP for up to ten seconds, then cancels remaining sockets and waits for admitted workers/audits before releasing storage. A blocked operating-system filesystem call can delay this final drain; terminating the process relies on durable restart recovery.

Every application response gets a server-generated `X-Request-Id`; error JSON also carries it when it is outside a protocol envelope. Caller-supplied request IDs are not trusted. Structured diagnostics contain only generated IDs, numeric status and fixed event categories. Request URLs, paths, note bodies, owner input, passwords, bearer/cookie/CSRF values and raw storage errors never enter the HTTP audit record type.

Diagnostics use a bounded queue of 256 records and a separate writer thread. A stalled stderr sink cannot block Tokio workers. Overload drops records and aggregates a dropped count when writing resumes; logging is best effort rather than a lossless security audit. These bounds do not certify a public deployment against network-level denial of service.

## Initial-transfer API

These routes use the same authentication, origin/CSRF policy and request budget as the existing API. Device credentials access only their owner's vaults. Snapshot identifiers are bound to their creating device; unknown and foreign identifiers both return not found.

| Route                                        | Contract                                                                                                                                                            |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST /api/vaults                             | Authorized owner identity; JSON id and name creates a new empty vault. Matching initial-create IDs are idempotent; existing registered vaults cannot be repurposed. |
| PUT /api/initial/{vault}/blobs/{upload}      | Device/session; application/octet-stream and X-Content-Sha256. Validated bytes can be referenced by an operation's upload content.                                  |
| POST /api/initial/{vault}/snapshots          | Authorized vault access; JSON id pins current live bytes, manifest and cursor. Retrying the ID returns the same snapshot.                                           |
| GET /api/snapshots/{snapshot}/pages/{offset} | Up to 128 live entries; metadata includes count, byte length, cursor and expiresAt.                                                                                 |
| GET /api/snapshots/{snapshot}/files/{file}   | Exact pinned bytes, independent of later edits or deletion.                                                                                                         |
| DELETE /api/snapshots/{snapshot}             | Release pinned bytes; repeated release is safe.                                                                                                                     |

Snapshots allow 16,384 files / 512 MiB each and four active leases globally. Files are limited to 64 MiB. Leases last four hours, allowing the maximum file count within the existing 120 requests/minute device budget. Two transfer permits are acquired before binary request buffering and retained through response consumption. Upload blobs have a global 512 MiB quota and four-hour lease. Expired snapshots return HTTP 410 with error code snapshot_expired. Released/expired identities are not reused. Storage migration 005 adds recoverable empty-vault creation, upload blobs and pinned snapshots; readiness repairs unfinished vault creation before auditing. See [desktop initial transfer](desktop-server.md#initial-transfer).
