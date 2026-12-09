# Server installation and operations

[Русский](server-deployment.ru.md) · [Access](server-access.md) · [Storage](server-writes.md)

## Independent builds

`npm run build:server` builds the Rust server without Tauri or the frontend. `npm run build:browser` produces `dist/browser/`; serving its root opens the authenticated browser workspace without a query flag. Both use the same API contracts as desktop. Ordinary `npm run build` retains the desktop/preview entry.

The administrator chooses the host, HTTPS origin and storage. No hosted provider is required. Native binaries support the tested Windows/Linux/macOS storage boundaries in the [validation report](server-sync-validation.md). The container templates target Linux containers; Docker Desktop is not evidence that an arbitrary host-mounted filesystem is suitable for the live database.

## Compose installation

The [server Dockerfile](../deploy/server.Dockerfile) runs as UID/GID 10001, with a persistent `/data` volume. The independently built [web image](../deploy/web.Dockerfile) runs Nginx as UID/GID 101. Compose shares the server network namespace with the web proxy so plaintext port 4521 remains loopback-only. Only HTTPS port 8443 is published, as host port 443 by default. The web container never mounts the server data volume.

1. Install Docker Engine and Compose on a private Linux host. Allocate persistent local storage with enough free space and an administrator-enforced disk budget. Keep the checkout and all secrets separate from the data directory.
2. Obtain a valid certificate and key for an HTTPS name under your control. Store them outside the checkout and image. The proxy UID 101 must be able to read the mounted key; grant access specifically to the service, rather than making it world-readable. Compose file-backed secrets do not themselves encrypt the source files or repair host permissions.
3. Copy `deploy/nginx.conf` to an administrator-owned configuration file outside Git. Replace both `aether.example.test` occurrences with the selected hostname. Set `AETHER_PROXY_CONFIG` to that file, `AETHER_ORIGIN` to the exact HTTPS origin, and `AETHER_TLS_CERTIFICATE` / `AETHER_TLS_KEY` to the external PEM files. Optional `AETHER_HTTPS_PORT` changes the published port; a nonstandard port must also appear in `AETHER_ORIGIN`.
4. From repository root, validate and build:

   ```sh
   docker compose -f deploy/compose.yaml config --quiet
   docker compose -f deploy/compose.yaml build
   docker compose -f deploy/compose.yaml run --rm --no-deps server init --data-dir /data --username owner
   docker compose -f deploy/compose.yaml up -d
   ```

5. Verify the selected origin's `/health` and `/ready`, then open `/` and sign in. Empty installations contain no vaults; create an empty vault in the browser or explicitly upload a local vault from desktop. Do not mount a personal vault as `/data`.

`AETHER_HTTPS_BIND` optionally restricts the published interface; it defaults to `0.0.0.0`. Use `127.0.0.1` for isolated local checks. The initialization command prompts for a hidden password twice. Automation may use `--password-stdin` through a protected input channel; never put the password in arguments, environment variables, an image layer or a committed file. Running `init` again refuses to replace the owner. Never use `down --volumes` to restart an installation: that deletes its persistent data.

Recreate both services together when replacing the server container because they share a network namespace. Certificate renewal is external: replace protected certificate files, validate the proxy configuration and recreate the web service. Image tags follow the upstream maintained series; record and pin tested image digests for a deployment. Image updates are explicit administrative work.

## HTTPS boundary

The [proxy configuration](../deploy/nginx.conf) preserves public Host and original Origin, limits request bodies to 64 MiB and per-client connections to 16, and adds a five-per-minute login budget. The backend applies its narrower route limits, exact HTTPS origin/Host checks, CSRF checks and persistent login budget independently. No CORS access is enabled. TLS accepts 1.2/1.3. Access logs are disabled; the proxy error level is critical to avoid routine request/URL logging.

Proxy request/response buffering and upstream retries are disabled. Upstream connection timeout is three seconds; read/send inactivity timeouts are 20 seconds, above the backend's 15-second request lifetime. Current synchronization polls journal pages; there is no long-lived subscription endpoint. Adding one requires revisiting both backend and proxy lifetimes. Nginx timeout semantics are described in the [upstream reference](https://nginx.org/en/docs/http/ngx_http_proxy_module.html).

The template's shared network namespace follows [Compose networking controls](https://docs.docker.com/compose/how-tos/networking/). A separate external proxy may instead run on the same host as a native server. Do not publish plaintext API port 4521 or weaken loopback validation. Forwarded headers do not grant trust. Local administrators and processes with access to the namespace remain trusted.

## Owner and devices

Use the browser's device settings to issue a separate credential for each desktop and revoke a lost device. Credentials are shown once; store them through the desktop connection flow. Browser logout revokes that browser session, independently of other desktop devices. Revocation prevents later requests and download polls; bytes already delivered cannot be recalled. It does not erase the disconnected device's local files.

If the owner password is lost, an administrator with local data access stops the server and runs:

```sh
aether-server reset-password --data-dir /srv/aether-data
```

With Compose, stop both services, then use `docker compose -f deploy/compose.yaml run --rm --no-deps server reset-password --data-dir /data` and start both again. The command takes the same exclusive directory lock as serving, prompts for a new password and atomically revokes every browser session and device credential. It preserves the owner ID, vault files, history and receipts. Reissue credentials and explicitly reconnect every device. No remote password-reset route exists. Password recovery does not decrypt browser drafts encrypted with the previous password; export/unlock them with the old password before a planned password change. Unsaved desktop buffers remain local.

For an address change, finish or pause exchange and preserve/export outstanding drafts, deploy a valid certificate for the new name, then change the proxy authority and `publicOrigin` together. Verify the new endpoint before reconnecting clients. Desktop reconnects through its explicit connection flow and reconciles existing local data; do not overwrite a populated folder with an initial download. Browser recovery data is scoped to the old origin and is not automatically visible at the new one. Keep access to the old browser origin until required drafts have been exported. A changed address is not proof of a server's identity: verify the certificate and owner/vault identities, and do not send credentials to an unverified endpoint.

## Storage and retention

Keep `files`, `history`, `uploads`, and `metadata` under one private local data root on the same filesystem. SQLite, WAL, SHM and staging must stay together. The server verifies required same-filesystem publication boundaries. Supported operating assumptions are local NTFS on Windows, APFS on macOS and ext4 on Linux with reliable locks, flushes and rename/link semantics. NFS, SMB, FAT/exFAT, cloud-synchronized live data, independent submounts, multiple writers and shared SQLite instances are unsupported. Passing a small fixture does not establish safety for all hardware, mount options or filesystems. Administrators control ACLs, available space and storage failure handling.

The server defaults to 10 GiB of logical retained content globally: live file bytes, immutable history, upload BLOBs, pinned snapshot BLOBs and recovery BLOBs. JSON `contentQuotaBytes` accepts 1 byte through 1 TiB; stop/restart with the changed administrative config to adjust capacity. Compose mounts `deploy/server.json`; `AETHER_SERVER_CONFIG` selects an external configuration file. Writes reserve conservatively for current and historical publication; near the ceiling a request may be refused earlier than its eventual deduplicated size. Identical operation retries remain available at quota. This is not a physical disk quota: SQLite metadata, WAL, free pages, filesystem allocation and temporary duplication require additional headroom and host monitoring. Existing deployments above the ceiling remain readable; new content admission fails with `quota_exceeded`.

| Data                                               | Retention and limit                                                                                           |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| One file / operation                               | 64 MiB / existing 128 MiB transaction-content bound; JSON at most 2 MiB                                       |
| Vault file identities                              | 16,384 including tombstones; no silent identity reuse                                                         |
| Uploads                                            | 512 MiB and 16,384 objects globally, four-hour renewable lease                                                |
| Initial snapshots                                  | Four active globally, each at most 512 MiB / 16,384 file identities, four-hour lease                          |
| Operation result                                   | Valid for 90 days after commit; the identity/binding remains indefinitely, so expired results never reexecute |
| History, tombstones, journal, operation identities | Retained indefinitely; no automatic destructive garbage collection                                            |
| Expired temporary upload/snapshot BLOBs            | Collected during periodic storage maintenance under the writer gate; active leases remain pinned              |

Periodic cleanup retains snapshot headers/identities and deletes only expired leased content. It does not prune historical bases needed by conflicts or offline devices. A quota failure calls for capacity planning and a deliberate retention/migration decision; manually deleting history, tombstones or receipts is unsupported. Cleanup frees reusable SQLite pages; it does not promise that the database file shrinks. Use the [verified backup and restoration workflow](server-backup.md) before upgrades or recovery.

## Operational diagnostics

Public `/health` and `/ready` expose minimal categories only. A live browser owner session may call `GET /api/operations-status`; native bearer credentials cannot use this administrative route. Its `storage` object returns aggregate logical live/history/upload/snapshot bytes, SQLite/WAL/SHM file lengths, pending operation count and oldest pending age, active snapshots and expired upload count. Top-level `admittedStorageJobs` and `oldestStorageJobAgeMs` measure admitted running/waiting storage jobs before the diagnostic's own storage task. It contains no paths, note text, names, credentials or identity lists.

The server has up to eight admitted storage jobs and one serialized durable write intent. Job age uses a monotonic clock and remains counted when a cancelled/timed-out HTTP waiter leaves its real worker running; draining releases it. Pending receipt age is separate, and client offline queue age must be inspected on the client. A running write holds the gate, so diagnostics wait for its boundary; this route is not an independent stuck-thread detector. Poll `/ready` and host process/disk monitoring separately. Logical content counters overlap the SQLite disk counter for BLOBs and must not be added as a physical usage total. Use host filesystem monitoring for free bytes and allocation.

The backend's bounded structured audit emits generated request IDs, numeric statuses and fixed categories, without request URLs, note content or secrets. Compose rotates each service log at three files of 10 MiB. Logging is best effort; a stalled sink drops and counts records. Do not enable verbose upstream logging on real vault traffic without reviewing its contents and retention.

## Verification boundary

The standalone browser entry passes the existing real HTTPS acceptance runner. Server regressions cover quota refusal without publication, retained receipts, lease cleanup with active snapshots, aggregate diagnostics authorization and password-recovery revocation. The exact quota boundary test also detects a deliberately inverted comparison.

On 2026-12-09, Docker Desktop Engine 29.2.0 / Compose 5.0.2 on Windows builds and runs both Linux amd64 images with a Linux named volume. Nginx syntax checking, HTTPS with a verified synthetic certificate, foreign-Host rejection, login, exact BOM/CRLF note bytes, aggregate diagnostics and persistence after `down`/`up` and image replacement pass. Runtime inspection confirms UIDs 10001/101, read-only roots and all capabilities dropped. This does not certify external DNS, a public CA, certificate renewal automation, other container architectures or arbitrary host bind volumes. No live service or release is published by these checks.
