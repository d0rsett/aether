import { expect, type Page } from "@playwright/test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { filePage, record } from "../../src/services/browser/contracts";
import { decodeFileState } from "../../src/protocol/codec";
import type { SyncBinding } from "../../src/services/contracts";

export const hash = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
export interface ExportedCopy {
  path: string;
  sha256: string;
}
export function retainedRequest(data: string, operationId: string): string {
  const db = new DatabaseSync(join(data, "sync/exchange.sqlite3"), {
    readOnly: true,
  });
  try {
    const row = db
      .prepare("SELECT body FROM queue WHERE operation_id=?")
      .get(operationId);
    if (typeof row?.body !== "string") throw Error("Retained request missing");
    return row.body;
  } finally {
    db.close();
  }
}
async function inventory(root: string, prefix = ""): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(join(root, prefix), {
    withFileTypes: true,
  })) {
    if ([".aether", ".obsidian", ".git"].includes(entry.name.toLowerCase()))
      continue;
    expect(entry.isSymbolicLink()).toBe(false);
    const path = prefix ? prefix + "/" + entry.name : entry.name;
    if (entry.isDirectory()) files.push(...(await inventory(root, path)));
    else files.push(path);
  }
  return files.sort();
}
/** Compare all ordinary local paths, explicitly accounting for user-exported copies. */
export async function assertManifests(
  origin: string,
  authorization: string,
  vaultId: string,
  locals: {
    vault: string;
    data: string;
    binding: SyncBinding;
    copies: ExportedCopy[];
  }[],
  web: Page,
  expectedPaths = ["Main.md", "Other.md"],
) {
  const response = await fetch(`${origin}/api/vaults/${vaultId}/tree`, {
    method: "POST",
    headers: {
      Authorization: authorization,
      "Content-Type": "application/json",
    },
    body: "{}",
  });
  expect(response.status).toBe(200);
  const catalog = filePage(await response.json());
  expect(catalog.hasMore).toBe(false);
  expect(catalog.files.map((file) => file.path).sort()).toEqual(
    [...expectedPaths].sort(),
  );
  const server = [];
  for (const file of catalog.files) {
    if (file.kind !== "live") throw Error("Expected live shared file");
    const response = await fetch(
      `${origin}/api/vaults/${vaultId}/files/${file.fileId}/content`,
      { headers: { Authorization: authorization } },
    );
    expect(response.status).toBe(200);
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(hash(bytes)).toBe(file.sha256);
    expect(bytes.length).toBe(file.byteLength);
    server.push({ ...file, epoch: catalog.cursor.epoch });
  }
  const local = [];
  for (const client of locals) {
    const db = new DatabaseSync(join(client.data, "sync/exchange.sqlite3"), {
      readOnly: true,
    });
    let rows;
    try {
      rows = db
        .prepare("SELECT json FROM bases WHERE binding_id=? ORDER BY file_id")
        .all(client.binding.id);
    } finally {
      db.close();
    }
    const bases = rows
      .map((row) => {
        if (typeof row.json !== "string") throw Error("Invalid retained base");
        const base = record(JSON.parse(row.json));
        return { ...decodeFileState(base.file), epoch: base.epoch };
      })
      .filter((file) => file.kind === "live");
    expect(bases).toEqual(server);
    expect(await inventory(client.vault)).toEqual(
      [
        ...server.map((file) => file.path),
        ...client.copies.map((copy) => copy.path),
      ].sort(),
    );
    for (const file of server) {
      const bytes = await readFile(join(client.vault, file.path));
      expect(hash(bytes)).toBe(file.sha256);
      expect(bytes.length).toBe(file.byteLength);
    }
    for (const copy of client.copies)
      expect(hash(await readFile(join(client.vault, copy.path)))).toBe(
        copy.sha256,
      );
    local.push({ files: bases, exportedCopies: client.copies });
  }
  const browserCatalog = filePage(
    await web.evaluate(async (vaultId) => {
      const csrf = document.cookie
        .split(";")
        .map((v) => v.trim())
        .find((v) => v.startsWith("__Host-aether_csrf="))
        ?.split("=")[1];
      if (!csrf || !/^[a-f0-9]{64}$/.test(csrf))
        throw Error("Missing isolated CSRF token");
      const response = await fetch(`/api/vaults/${vaultId}/tree`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body: "{}",
      });
      if (!response.ok) throw Error("Browser catalog unavailable");
      return response.json();
    }, vaultId),
  );
  expect(browserCatalog.files).toEqual(catalog.files);
  expect(browserCatalog.cursor).toEqual(catalog.cursor);
  for (const file of server) {
    const bytes = await web.evaluate(
      async ({ vaultId, fileId }) => {
        const response = await fetch(
          `/api/vaults/${vaultId}/files/${fileId}/content`,
        );
        if (!response.ok) throw Error("Browser content unavailable");
        return Array.from(new Uint8Array(await response.arrayBuffer()));
      },
      { vaultId, fileId: file.fileId },
    );
    expect(hash(Uint8Array.from(bytes))).toBe(file.sha256);
    expect(bytes.length).toBe(file.byteLength);
  }
  return { server, local, browser: browserCatalog };
}
