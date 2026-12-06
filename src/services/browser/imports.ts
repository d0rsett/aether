import type { BrowserClient, PreparedUpload, PreparedWrite } from "./client";
import type {
  AttachmentLink,
  AttachmentUpload,
  ImportPreferences,
} from "../contracts";
import type { FileId } from "../../protocol/types";
import { decodeIdentity } from "../../protocol/codec";
import { BrowserError, type ServerVault } from "./contracts";
import { prepareUpload, randomId } from "./payloads";

/** Retain unknown publication identities until an explicit retry or session clear. */
export class AttachmentImports {
  private generation = 0;
  private attachmentWork: Promise<void> = Promise.resolve();
  private attachmentImports = new Map<
    string,
    {
      upload: PreparedUpload;
      prepared?: PreparedWrite;
      link?: AttachmentLink;
      complete: boolean;
    }[]
  >();
  constructor(
    private readonly client: Pick<
      BrowserClient,
      "upload" | "prepareFiles" | "writeFiles" | "planAttachment"
    >,
  ) {}
  clear() {
    this.generation++;
    this.attachmentImports.clear();
  }
  private requireGeneration(generation: number) {
    if (generation !== this.generation) throw new BrowserError("stale_session");
  }
  async importAttachments(
    vault: ServerVault,
    source: FileId,
    uploads: readonly AttachmentUpload[],
    rootImages: boolean,
    preferences: ImportPreferences = {},
  ): Promise<AttachmentLink[]> {
    const generation = this.generation;
    const run = () => {
      this.requireGeneration(generation);
      return this.importAttachmentsNow(
        vault,
        source,
        uploads,
        rootImages,
        preferences,
      );
    };
    const pending = this.attachmentWork.then(run, run);
    this.attachmentWork = pending.then(
      () => {},
      () => {},
    );
    return pending;
  }
  private async importAttachmentsNow(
    vault: ServerVault,
    source: FileId,
    uploads: readonly AttachmentUpload[],
    rootImages: boolean,
    preferences: ImportPreferences,
  ): Promise<AttachmentLink[]> {
    const generation = this.generation;
    decodeIdentity(source, "fil");
    if (!uploads.length || uploads.length > 20)
      throw new BrowserError("invalid_request");
    let total = 0;
    const captured = [];
    for (const entry of uploads) {
      if (entry.data.length > Math.ceil((25 * 1024 * 1024) / 3) * 4)
        throw new BrowserError("attachment_too_large");
      let raw: string;
      try {
        raw = atob(entry.data);
      } catch {
        throw new BrowserError("invalid_request");
      }
      if (btoa(raw) !== entry.data) throw new BrowserError("invalid_request");
      total += raw.length;
      if (total > 50 * 1024 * 1024)
        throw new BrowserError("attachment_too_large");
      captured.push({
        name: entry.name,
        upload: await prepareUpload(
          Uint8Array.from(raw, (char) => char.charCodeAt(0)),
        ),
      });
    }
    this.requireGeneration(generation);
    const key = JSON.stringify([
      vault.id,
      vault.epoch,
      source,
      rootImages,
      preferences,
      captured.map((entry) => [entry.name, entry.upload.sha256]),
    ]);
    let pending = this.attachmentImports.get(key);
    if (!pending) {
      if (this.attachmentImports.size >= 4)
        throw new BrowserError("quota_exceeded");
      pending = captured.map((entry) => ({
        upload: entry.upload,
        complete: false,
      }));
      this.attachmentImports.set(key, pending);
    }
    const links: AttachmentLink[] = [];
    for (let index = 0; index < pending.length; index++) {
      const entry = pending[index];
      if (!entry.complete) {
        await this.client.upload(vault.id, entry.upload);
        this.requireGeneration(generation);
        if (!entry.prepared) {
          const content = {
            kind: "upload" as const,
            uploadId: entry.upload.uploadId,
            sha256: entry.upload.sha256,
            byteLength: entry.upload.byteLength,
          };
          const planned = await this.client.planAttachment(
            vault.id,
            source,
            captured[index].name,
            content,
            rootImages,
            preferences,
          );
          this.requireGeneration(generation);
          const path = planned.path;
          entry.link = planned;
          entry.prepared = this.client.prepareFiles(vault, [
            { kind: "create", fileId: randomId("fil"), path, content },
          ]);
        }
        try {
          this.requireGeneration(generation);
          await this.client.writeFiles(entry.prepared);
        } catch (error) {
          // A definitive collision can choose another name on explicit retry.
          // Unknown outcomes retain the exact ID/body for receipt replay.
          if (error instanceof BrowserError && error.code === "conflict") {
            entry.prepared = undefined;
            entry.link = undefined;
          }
          throw error;
        }
        this.requireGeneration(generation);
        entry.complete = true;
      }
      if (!entry.link) throw new BrowserError("invalid_response");
      links.push(entry.link);
    }
    this.attachmentImports.delete(key);
    return links;
  }
}
