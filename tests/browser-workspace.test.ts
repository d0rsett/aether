import { webcrypto } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BrowserWorkspace } from "../src/app/browser/workspace";
import {
  BrowserClient,
  inlineContent,
  type LiveFile,
} from "../src/services/browser/client";
import {
  BrowserDrafts,
  type BrowserDraft,
} from "../src/workspace/browserDrafts";
import { decodeProtocol } from "../src/protocol/codec";
import type { Message } from "../src/protocol/types";

const origin = "https://aether.example.test",
  owner = "own_00000000000000000000000000000001",
  device = "dev_00000000000000000000000000000001",
  file = "fil_00000000000000000000000000000001",
  csrf = "a".repeat(64),
  password = "synthetic-test-password";
const vault = {
  id: "vlt_00000000000000000000000000000001",
  epoch: "epc_00000000000000000000000000000001",
  name: "Fixture",
} as const;
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("crypto", webcrypto);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});
async function fixture() {
  const content = await inlineContent("server\n");
  let state: LiveFile = {
    kind: "live",
    fileId: file,
    path: "A.md",
    revision: "1",
    sha256: content.sha256,
    byteLength: content.byteLength,
  } as const;
  let base64 = content.base64;
  const writes: Message[] = [];
  let hold: Promise<void> | null = null;
  const transport = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/auth/login")
      return Response.json({
        identity: { ownerId: owner, deviceId: device, expiresAt: 2000000000 },
        csrfToken: csrf,
      });
    if (url.pathname === "/api/vaults")
      return Response.json({ vaults: [vault] });
    if (url.pathname.endsWith("/tree"))
      return Response.json({
        files: [state],
        cursor: { epoch: vault.epoch, sequence: "1" },
        nextAfter: file,
        hasMore: false,
      });
    if (url.pathname.endsWith("/note")) return Response.json({ state, base64 });
    if (url.pathname === "/api/operations") {
      const operation = decodeProtocol(String(init?.body)).message;
      writes.push(operation);
      if (operation.type !== "operation") throw new Error("operation expected");
      const change = operation.changes[0];
      if (change.kind !== "update" || change.content.kind !== "inline")
        throw new Error("update expected");
      const sent = change.content;
      await hold;
      state = {
        ...state,
        revision: "2",
        sha256: sent.sha256,
        byteLength: sent.byteLength,
      };
      base64 = sent.base64;
      return Response.json({
        protocolVersion: 1,
        message: {
          type: "operation_result",
          vaultId: vault.id,
          deviceId: device,
          operationId: operation.operationId,
          outcome: {
            status: "committed",
            group: {
              groupId: operation.groupId,
              operationId: operation.operationId,
              deviceId: device,
              cursor: { epoch: vault.epoch, sequence: "2" },
              files: [state],
            },
          },
        },
      });
    }
    return Response.json({ error: { code: "not_found" } }, { status: 404 });
  });
  const client = new BrowserClient(origin, transport, () => csrf),
    model = new BrowserWorkspace(client);
  model.attach();
  await model.login("fixture", password);
  await model.selectVault(vault.id);
  await model.open(state);
  return {
    model,
    client,
    writes,
    hold: (pending: Promise<void>) => {
      hold = pending;
    },
  };
}

it("keeps typing after the sent save snapshot dirty and persists the newer text", async () => {
  const { model, writes, hold } = await fixture();
  model.change(file, "sent snapshot\n");
  let release = () => {};
  hold(
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  const saving = model.save(file);
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  model.change(file, "sent snapshot\nnewer typing\n");
  release();
  await saving;
  const doc = model.getSnapshot().documents[0];
  expect(doc.text).toBe("sent snapshot\nnewer typing\n");
  expect(doc.savedText).toBe("sent snapshot\n");
  expect(doc.file.revision).toBe("2");
  const store = await BrowserDrafts.unlock(origin, owner, password);
  expect(
    (await store.list(vault.id, file)).drafts.some(
      (row) =>
        row.draft.text === doc.text && row.draft.savedText === doc.savedText,
    ),
  ).toBe(true);
});

it("retains the unsaved current buffer separately before restoring an older draft", async () => {
  const older = await BrowserDrafts.unlock(origin, owner, password);
  const old: BrowserDraft = {
    vaultId: vault.id,
    fileId: file,
    epoch: vault.epoch,
    path: "A.md",
    revision: "1",
    text: "older recovery",
    savedText: "server\n",
    pending: null,
  };
  await older.put(older.newId(), old);
  const { model } = await fixture();
  model.change(file, "current local edits");
  await vi.waitFor(() =>
    expect(model.getSnapshot().documents[0].persisted).toBe(1),
  );
  const copy = model.getSnapshot().documents[0].copies[0];
  await model.recover(file, copy);
  expect(model.getSnapshot().documents[0].text).toBe("older recovery");
  const reader = await BrowserDrafts.unlock(origin, owner, password);
  const drafts = (await reader.list(vault.id, file)).drafts.map(
    (row) => row.draft.text,
  );
  expect(drafts).toContain("older recovery");
  expect(drafts).toContain("current local edits");
});

it("keeps the unload guard and honest warning after expiry when storage is denied", async () => {
  const { model, client } = await fixture();
  const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  model.change(file, "memory only latest text");
  client.onExpired?.();
  await vi.waitFor(() =>
    expect(model.getSnapshot().error).toContain("только в памяти"),
  );
  expect(model.getSnapshot().phase).toBe("login");
  expect(model.hasUnsaved).toBe(true);
  expect(model.getSnapshot().documents).toEqual([]);
  set.mockRestore();
  await model.login("fixture", password);
  expect(model.getSnapshot().documents[0].text).toBe("memory only latest text");
});

it("rejects a pending recovery request for another file before sending a write", async () => {
  const { model, client, writes } = await fixture();
  const wrong = client.prepare(vault, {
    kind: "update",
    fileId: "fil_00000000000000000000000000000002",
    expectedRevision: "1",
    content: await inlineContent("another file"),
  });
  const store = await BrowserDrafts.unlock(origin, owner, password);
  const recovery: BrowserDraft = {
    vaultId: vault.id,
    fileId: file,
    epoch: vault.epoch,
    path: "A.md",
    revision: "1",
    text: "local draft",
    savedText: "server\n",
    pending: wrong,
  };
  await store.put(store.newId(), recovery);
  const copy = (await store.list(vault.id, file)).drafts[0];
  await model.recover(file, copy);
  await model.save(file);
  expect(writes).toHaveLength(0);
  expect(model.getSnapshot().documents[0].text).toBe("local draft");
  expect(model.getSnapshot().error).not.toBe("");
});

it("removes a confirmed clean recovery copy after saving", async () => {
  vi.stubGlobal("navigator", {
    locks: {
      request: vi.fn(
        async (_name: string, _options: unknown, callback?: () => unknown) =>
          callback ? callback() : (_options as () => unknown)(),
      ),
    },
  });
  const { model } = await fixture();
  model.change(file, "confirmed text");
  await model.save(file);
  const store = await BrowserDrafts.unlock(origin, owner, password);
  expect((await store.list(vault.id)).drafts).toEqual([]);
});

it("lists vault recovery copies even when their file is absent from the live catalog", async () => {
  const { model } = await fixture();
  const store = await BrowserDrafts.unlock(origin, owner, password);
  await store.put(store.newId(), {
    vaultId: vault.id,
    fileId: "fil_00000000000000000000000000000002",
    epoch: vault.epoch,
    path: "Deleted.md",
    revision: "1",
    text: "orphaned text",
    savedText: "old",
    pending: null,
  });
  await model.recoveries();
  expect(model.getSnapshot().recovery[0].draft.text).toBe("orphaned text");
});

it("keeps the active expiry observer when an unused Strict Mode initializer is constructed", async () => {
  const { model, client } = await fixture();
  new BrowserWorkspace(client);
  client.onExpired?.();
  expect(model.getSnapshot().phase).toBe("login");
});

it("revokes a granted session when draft setup fails and exposes failed revocation for retry", async () => {
  const { model, client } = await fixture();
  vi.spyOn(BrowserDrafts, "unlock").mockRejectedValue(
    new DOMException("Storage unavailable", "SecurityError"),
  );
  const revoke = vi
    .spyOn(client, "logout")
    .mockRejectedValueOnce(new TypeError("Offline"));
  // Return to the login screen as a real expiry would.
  client.onExpired?.();
  await model.login("fixture", password);
  expect(model.getSnapshot().phase).toBe("login");
  expect(model.getSnapshot().sessionPending).toBe(true);
  expect(revoke).toHaveBeenCalledTimes(1);
  revoke.mockResolvedValue(undefined);
  await model.logout();
  expect(model.getSnapshot().sessionPending).toBe(false);
  expect(revoke).toHaveBeenCalledTimes(2);

  await model.login("fixture", password);
  expect(model.getSnapshot().phase).toBe("login");
  expect(model.getSnapshot().sessionPending).toBe(false);
  expect(revoke).toHaveBeenCalledTimes(3);
});
