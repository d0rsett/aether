# Server backup, restoration and upgrades

[Русский](server-backup.ru.md) · [Installation](server-deployment.md) · [Storage](server-writes.md)

## Backup contract

Backups are local administrative operations. Stop the server before running `backup`, `restore`, or `export`; do not terminate a desktop application or delete a client's local vault. Administrative commands take the same exclusive data-directory lock as serving. A second process fails rather than copying a changing server. The library also holds the storage gate throughout capture.

Use the currently installed server binary to take the **pre-upgrade** backup. Opening data with a newer binary may already migrate its SQLite schema, including when opening it for a backup command. A backup taken after that migration does not replace the required pre-upgrade copy.

```sh
aether-server backup --data-dir /srv/aether-data --destination /srv/backups/before-upgrade
aether-server verify-backup --backup-dir /srv/backups/before-upgrade
```

The destination must not exist; its parent must exist. It cannot overlap the source data directory. Existing files or even an existing empty destination folder are never merged or replaced. Symlinks, junctions and unsupported reparse paths are rejected. Select private parent directories with sufficient free space on supported local storage.

The command finishes durable recovery and checks the registered files/history against metadata before copying. SQLite `VACUUM INTO` captures committed database state, including content still in WAL. It does not copy only `server.sqlite` and discard its WAL. The [SQLite documentation](https://www.sqlite.org/lang_vacuum.html) describes this consistent snapshot operation. Files, attachments, immutable history, retained receipts and snapshot/upload BLOBs are captured under the same writer exclusion.

Files stream through bounded buffers with exact length and SHA-256 verification. A complete copy is prepared in a sibling staging directory and published exclusively as a whole directory. On Unix staging and its published root have mode `0700`. On Windows they inherit parent ACLs: run as the service account and use a private NTFS parent. The command does not copy or repair host ACLs, service definitions, reverse-proxy configuration, TLS keys or external environment files.

## Backup format and verification

```text
before-upgrade/
  manifest.json
  data/
    format.json
    metadata/server.sqlite
    files/<vault-id>/...
    history/...
    uploads/...
```

`manifest.json` records backup format 1, producer server version, wire protocol, SQLite schema, creation time, empty directories, file lengths and SHA-256 hashes. The manifest is limited to 64 MiB; larger manifests fail explicitly. The backup omits the live writer lock, transient recovery stages and raw WAL/SHM files: the standalone database snapshot contains their committed logical state.

`verify-backup` compares the complete tree with the manifest, rejecting missing, extra, truncated, changed or unsafe entries. It opens SQLite read-only and checks integrity, foreign keys, schema version and known migration checksums. Verification does not migrate or repair the backup. A corrupt copy remains unusable; no restore destination is published.

The manifest detects accidental corruption, not an attacker who can rewrite both data and hashes. Backups contain note contents, password hashes, native credential hashes and other authentication state. Protect their permissions, encrypt them through an administrator-controlled backup system when needed, and keep an independent copy outside the server's failure domain. A local sibling copy does not protect against loss of the same disk. Test restoration regularly; a successful file copy alone is insufficient.

## Restore into a new directory

```sh
aether-server verify-backup --backup-dir /srv/backups/before-upgrade
aether-server restore --backup-dir /srv/backups/before-upgrade --data-dir /srv/aether-restored
aether-server check --data-dir /srv/aether-restored
```

The original data directory and backup remain untouched. Restoration requires a new absent destination under an existing private parent. It verifies and copies the backup into private staging, runs supported schema migrations there, checks owner/file/history integrity, changes every vault's journal epoch and resets its sequence to zero. Historical bytes, revisions, tombstones, receipts and old journal identities remain available; old epochs are not replayed as current events. Temporary transfer leases are invalidated and their BLOBs released.

The default restore revokes every browser session and device credential. This avoids resurrecting access revoked after the backup was taken. The owner ID and stored password hash are preserved. Before reopening public access, review permissions and rotate an old or potentially compromised owner password with the offline `reset-password` command. Reissue native credentials as needed. Do not initialize a replacement owner or edit SQLite by hand.

For a trusted disaster-recovery scenario, an administrator who has checked that the backup's native grants are still authorized may explicitly preserve them:

```sh
aether-server restore --backup-dir /srv/backups/before-upgrade --data-dir /srv/aether-restored --preserve-device-access
```

This option preserves native credential records, including revocations present in the copy; it cannot know revocations made after the backup. Browser sessions and their device identities are revoked in either mode. Preserve native access only after that review, and do not expose the restored server while unreviewed credentials may still work.

Before switching the service to the restored directory, run `check` as the service account, verify private ACLs/ownership, open it behind restricted local access, and confirm `/ready`. Retain the former data directory separately. Then update the service's data-directory setting and reopen access. Never copy a restored database over a running server or combine unrelated database/files/history generations.

## Client behavior after restoration

An old epoch is rejected with `epoch_mismatch`; the server does not accept a stale write just because its file revision number happens to match. The client must perform a full snapshot reconciliation. Existing reconciliation retains newer acknowledged local history, unsent/unknown operation bytes, incoming recovery records and unsaved buffers. It holds old-epoch requests and presents differing versions for explicit resolution. A chosen local version creates a new operation identity against the restored revision; it does not rewrite and resend the old request.

With preserved, reviewed native access, the existing explicit reconciliation flow can proceed on the old binding. With default revocation, authentication stops first. Preserve/export outstanding drafts, reconnect explicitly with a new credential and compare the populated local folder with the restored server. Existing exchange recovery records remain in the local profile; do not delete that profile or assume a fresh connection migrates every old operation record. Keep the old binding/recovery data until needed versions are recovered. Never use an initial download to replace the populated local vault.

Browser sessions require login again. Recovery drafts remain scoped to origin/owner/vault/editor copy and may require the previous password to decrypt; password reset does not decrypt older drafts. Export needed text before changing origins or credentials where possible. Restoration is not permission to overwrite the current editor buffer with older server text.

## Upgrade and rollback procedure

1. Stop both server and web/proxy services, preserving persistent volumes and client files. Record the deployed server, web and desktop build references, protocol/schema versions, configuration paths and image digests.
2. With the old installed server binary, create and verify a new backup outside the live data tree. Keep that binary/image and its matching configuration. Check available disk space for the backup, migration and restoration copy.
3. Read compatibility limits, then replace server and matching web artifacts. Start against the existing data only after the pre-upgrade backup exists. Schema migration is automatic, transactional per migration, and verifies known checksums; unknown/newer/modified schemas fail.
4. Verify readiness, login, a synthetic note save/read, device authorization and a client exchange before reopening ordinary access. Keep the pre-upgrade backup and old data generation until acceptance is complete.
5. To roll back after a migration or writes, stop the new services. Use a compatible backup/restore tool and the complete pre-upgrade generation in a new directory, then run the compatible old binary. Recheck permissions, integrity and readiness, and reconcile clients through the new epoch. Preserve the newer data generation separately for recovery.

Replacing the binary alone does not roll back SQLite, files, history or journal state. Do not downgrade against an unknown newer schema. Updates made after the selected backup remain only in the retained newer server/client data until recovered; do not discard them. Backup tools from an earlier development checkout that predates these commands are not claimed to support this procedure.

## Compatibility matrix

| Component combination                                                                                              | Supported boundary                                                                                      |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| Desktop application/core 1.3.0 development checkout, sync 0.1.0, server 0.1.0, wire protocol 2, matching web build | Current synchronization implementation; use builds from the same development checkout                   |
| Ordinary published desktop 1.3.0 release                                                                           | Its version number alone does not establish support for this development synchronization implementation |
| Wire protocol other than 2                                                                                         | Refused with `unsupported_protocol` and the supported-version list; HTTP negotiation uses 426           |
| Backup format 1, producer server 0.1.0, protocol 2, known SQLite schemas 1–6 with matching checksums               | Read-only verification; restore migrates a copy to current schema 6                                     |
| Unknown backup format, producer version, protocol, schema or altered migration checksum                            | Refused before publishing restored storage                                                              |
| Binary older than the stored SQLite schema                                                                         | Refused; restore the corresponding complete backup instead of downgrading the live directory            |

These are development compatibility boundaries, not a promise that every historical build bearing the same package version interoperates. A package version is not a substitute for a recorded build reference. Future releases need their own tested matrix.

## Export without Aether

```sh
aether-server export --data-dir /srv/aether-data --vault-id vlt_REPLACE_WITH_ACTUAL_ID --destination /srv/exports/recovered-vault
```

Use an actual registered vault ID from the authenticated vault list. Export is offline, scoped, collision-safe and verified before publication. It contains ordinary Markdown, attachments, Canvas/settings files and empty folders with their relative paths, including original BOM and line endings. It does not require the server database or Aether to read the text. Application metadata, credentials and historical revisions are not part of this current-file export; obtain older bytes through a verified server restore/history workflow.

## Verification boundaries

Regression coverage uses synthetic temporary vaults: committed WAL backup, exact note/binary bytes, empty folders, corruption, incompatible manifests, migration checksums, old-schema migration in staging, collision refusal, default revocation and epoch rotation. A real backup/restore pair feeds the existing client reconciliation test with newer local history and an unknown queued operation. CLI tests take the actual interprocess writer lock and read exported Markdown directly.

Windows checks and Linux container checks are recorded for this implementation. New backup/restore commands have not been executed on macOS in stage 8.2; earlier macOS filesystem/sync checks do not substitute for that run. Network volumes, live external editors, hostile filesystem races and power-loss guarantees beyond the OS/storage's flush/rename semantics are unsupported. An abruptly killed process can leave an unpublished private staging folder; it is not a valid backup or restoration. Keep it private and retain the original data; remove it only after confirming its ownership and that no operation uses it.
