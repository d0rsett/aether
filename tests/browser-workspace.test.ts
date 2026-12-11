import { webcrypto } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BrowserError } from "../src/services/browser/contracts";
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
async function fixture(path = "A.md") {
  const content = await inlineContent("server\n");
  let state: LiveFile = {
    kind: "live",
    fileId: file,
    path,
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
    if (url.pathname === "/api/auth/session")
      return Response.json({
        ownerId: owner,
        deviceId: device,
        expiresAt: 2000000000,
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
        protocolVersion: 2,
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
    transport,
    remote: async (text: string, revision = "3") => {
      const content = await inlineContent(text);
      state = {
        ...state,
        revision,
        sha256: content.sha256,
        byteLength: content.byteLength,
      };
      base64 = content.base64;
      return state;
    },
    writes,
    hold: (pending: Promise<void>) => {
      hold = pending;
    },
  };
}

it("resumes an authorized remembered browser session and its vault after a reload without another login", async () => {
  const { client, transport } = await fixture();
  const drafts = await BrowserDrafts.unlock(origin, owner, password);
  const resume = vi.spyOn(BrowserDrafts, "resume").mockResolvedValue(drafts);
  const restored = new BrowserWorkspace(client);
  const logins = transport.mock.calls.filter(([url]) =>
    String(url).endsWith("/api/auth/login"),
  ).length;
  await restored.discover();
  expect(restored.getSnapshot().phase).toBe("workspace");
  expect(restored.getSnapshot().vault?.id).toBe(vault.id);
  expect(restored.getSnapshot().files).toHaveLength(1);
  expect(resume).toHaveBeenCalledWith(
    origin,
    expect.objectContaining({ ownerId: owner, deviceId: device }),
  );
  expect(
    transport.mock.calls.filter(([url]) =>
      String(url).endsWith("/api/auth/login"),
    ),
  ).toHaveLength(logins);
});

it("keeps recovery locked when an authorized session has no remembered key", async () => {
  const { client } = await fixture();
  vi.spyOn(BrowserDrafts, "resume").mockResolvedValue(null);
  const restored = new BrowserWorkspace(client);
  await restored.discover();
  expect(restored.getSnapshot().phase).toBe("login");
  expect(restored.getSnapshot().sessionPending).toBe(true);
  expect(restored.getSnapshot().documents).toHaveLength(0);
});

it("refreshes a vault uploaded by another client without requiring another sign-in", async () => {
  const { client } = await fixture();
  vi.spyOn(client, "vaults")
    .mockResolvedValueOnce([])
    .mockResolvedValue([vault]);
  const model = new BrowserWorkspace(client);
  await model.login("fixture", password);
  expect(model.getSnapshot().vaults).toHaveLength(0);
  await model.refreshVaults();
  expect(model.getSnapshot().vault?.id).toBe(vault.id);
  expect(model.getSnapshot().files).toHaveLength(1);
});

it("never reads a remembered key when the server rejects session discovery", async () => {
  const { client } = await fixture();
  vi.spyOn(client, "restore").mockRejectedValue(
    new BrowserError("unauthenticated", 401),
  );
  const key = vi.spyOn(BrowserDrafts, "resume");
  const model = new BrowserWorkspace(client);
  await model.discover();
  expect(key).not.toHaveBeenCalled();
  expect(model.getSnapshot().phase).toBe("login");
  expect(model.getSnapshot().documents).toHaveLength(0);
});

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

it("keeps invalid Canvas source local and saves valid portable JSON without dropping extension fields", async () => {
  const { model, writes } = await fixture("Board.canvas");
  model.change(file, "[]");
  await model.save(file);
  expect(writes).toHaveLength(0);
  expect(model.getSnapshot().documents[0].text).toBe("[]");
  expect(model.getSnapshot().error).toContain("доску");
  const content = '{"nodes":[],"edges":[],"extension":{"keep":true}}';
  model.change(file, content);
  await model.save(file);
  expect(writes).toHaveLength(1);
  expect(model.getSnapshot().documents[0].savedText).toBe(content);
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

function journalPage(
  files: LiveFile[],
  sequence = "2",
  hasMore = false,
): Extract<Message, { type: "journal_page" }> {
  return {
    type: "journal_page" as const,
    vaultId: vault.id,
    after: { epoch: vault.epoch, sequence: String(BigInt(sequence) - 1n) },
    through: { epoch: vault.epoch, sequence: hasMore ? "3" : sequence },
    next: { epoch: vault.epoch, sequence },
    hasMore,
    groups: [
      {
        groupId: "grp_00000000000000000000000000000002" as const,
        operationId: "op_00000000000000000000000000000002" as const,
        deviceId: device,
        cursor: { epoch: vault.epoch, sequence },
        files,
      },
    ],
  };
}
it("updates a clean open buffer from the journal without writing to the server", async () => {
  const { model, client, remote, writes } = await fixture();
  const state = await remote("incoming text");
  const journal = vi
    .spyOn(client, "journal")
    .mockResolvedValue(journalPage([state]));
  await model.synchronize();
  expect(journal).toHaveBeenCalledWith(
    vault,
    { epoch: vault.epoch, sequence: "1" },
    undefined,
  );
  expect(model.getSnapshot().documents[0]).toMatchObject({
    text: "incoming text",
    savedText: "incoming text",
    serverChanged: false,
  });
  expect(writes).toEqual([]);
});
it("preserves a dirty buffer and its expected revision when incoming changes arrive", async () => {
  const { model, client, remote } = await fixture();
  model.change(file, "local unsaved");
  const state = await remote("other device");
  vi.spyOn(client, "journal").mockResolvedValue(journalPage([state]));
  const read = vi.spyOn(client, "read");
  await model.synchronize();
  expect(read).not.toHaveBeenCalled();
  expect(model.getSnapshot().documents[0]).toMatchObject({
    text: "local unsaved",
    savedText: "server\n",
    file: { revision: "1" },
    serverChanged: true,
  });
});
it("preserves typing that starts during an incoming read", async () => {
  const { model, client, remote } = await fixture();
  const state = await remote("remote text");
  vi.spyOn(client, "journal").mockResolvedValue(journalPage([state]));
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const read = client.read.bind(client);
  const reading = vi
    .spyOn(client, "read")
    .mockImplementation(async (...args) => {
      await hold;
      return read(...args);
    });
  const incoming = model.synchronize();
  await vi.waitFor(() => expect(reading).toHaveBeenCalled());
  expect(model.getSnapshot().busy).toBe(false);
  model.change(file, "typing during download");
  release();
  await incoming;
  expect(model.getSnapshot().documents[0]).toMatchObject({
    text: "typing during download",
    file: { revision: "1" },
    serverChanged: true,
  });
});
it("retries the same journal cursor after disconnect and keeps the page fence", async () => {
  const { model, client, remote } = await fixture();
  const state = await remote("caught up");
  const journal = vi
    .spyOn(client, "journal")
    .mockRejectedValueOnce(new TypeError("offline"))
    .mockResolvedValueOnce(journalPage([state], "2", true))
    .mockResolvedValueOnce(journalPage([state], "3"));
  await model.synchronize();
  expect(model.getSnapshot().updatesError).toContain("связаться");
  await model.synchronize();
  await model.synchronize();
  expect(journal.mock.calls.map((call) => call[1].sequence)).toEqual([
    "1",
    "1",
    "2",
  ]);
  expect(journal.mock.calls[2][2]).toEqual({
    epoch: vault.epoch,
    sequence: "3",
  });
  expect(model.getSnapshot().updatesError).toBe("");
});
it("does not advance past a failed incoming read and ignores results after detach", async () => {
  const { model, client, remote } = await fixture();
  const state = await remote("retry content");
  const journal = vi
    .spyOn(client, "journal")
    .mockResolvedValue(journalPage([state]));
  vi.spyOn(client, "read").mockRejectedValueOnce(new TypeError("disconnected"));
  await model.synchronize();
  await model.synchronize();
  expect(journal.mock.calls.map((call) => call[1].sequence)).toEqual([
    "1",
    "1",
  ]);
  const detach = model.attach();
  let release!: (page: ReturnType<typeof journalPage>) => void;
  journal.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const incoming = model.synchronize();
  detach();
  release(journalPage([await remote("stale after unmount", "4")]));
  await incoming;
  expect(model.getSnapshot().documents[0].text).toBe("retry content");
});
it("keeps an open deleted note available and removes it only from the catalog", async () => {
  const { model, client } = await fixture();
  const page = journalPage([]);
  vi.spyOn(client, "journal").mockResolvedValue({
    ...page,
    groups: [
      {
        ...page.groups[0],
        files: [{ kind: "deleted", fileId: file, path: "A.md", revision: "2" }],
      },
    ],
  });
  await model.synchronize();
  expect(model.getSnapshot().files).toEqual([]);
  expect(model.getSnapshot().documents[0]).toMatchObject({
    text: "server\n",
    serverChanged: true,
  });
});

it("keeps previous-epoch buffers when a restored server requires a new catalog", async () => {
  const { model, client } = await fixture();
  const restored = {
    ...vault,
    epoch: "epc_00000000000000000000000000000002" as const,
  };
  vi.spyOn(client, "journal").mockRejectedValue(
    new BrowserError("epoch_mismatch"),
  );
  vi.spyOn(client, "vaults").mockResolvedValue([restored]);
  vi.spyOn(client, "catalog").mockResolvedValue({
    files: [],
    cursor: { epoch: restored.epoch, sequence: "0" },
  });
  await model.synchronize();
  expect(model.getSnapshot().vault?.epoch).toBe(restored.epoch);
  expect(model.getSnapshot().documents[0]).toMatchObject({
    text: "server\n",
    epoch: vault.epoch,
    serverChanged: true,
  });
});
it("advances past a file removed between the journal page and note read", async () => {
  const { model, client, remote } = await fixture();
  vi.spyOn(client, "journal").mockResolvedValue(
    journalPage([await remote("gone")]),
  );
  vi.spyOn(client, "read").mockRejectedValue(new BrowserError("not_found"));
  await model.synchronize();
  expect(model.getSnapshot().updatesError).toBe("");
  expect(model.getSnapshot().documents[0]).toMatchObject({
    text: "server\n",
    serverChanged: true,
  });
});

it("discards an incoming read when a user action starts and finishes while it waits", async () => {
  const { model, client, remote } = await fixture();
  const state = await remote("delayed remote");
  vi.spyOn(client, "journal").mockResolvedValue(journalPage([state]));
  const read = client.read.bind(client);
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reading = vi
    .spyOn(client, "read")
    .mockImplementation(async (...args) => {
      const note = await read(...args);
      await hold;
      return note;
    });
  const incoming = model.synchronize();
  await vi.waitFor(() => expect(reading).toHaveBeenCalled());
  await model.refresh();
  release();
  await incoming;
  expect(model.getSnapshot().documents[0].text).toBe("server\n");
});

it("updates a protected note after undo makes it clean even without another event", async () => {
  const { model, client, remote } = await fixture();
  model.change(file, "temporary local edits");
  const page = journalPage([await remote("new server text")]);
  const journal = vi
    .spyOn(client, "journal")
    .mockResolvedValueOnce(page)
    .mockResolvedValueOnce({ ...page, after: page.next, groups: [] });
  await model.synchronize();
  model.change(file, "server\n");
  await model.synchronize();
  expect(journal).toHaveBeenCalledTimes(2);
  expect(model.getSnapshot().documents[0]).toMatchObject({
    text: "new server text",
    savedText: "new server text",
    serverChanged: false,
  });
});

it("retains displaced browser text and the server comparison before using the server version", async () => {
  const { model, remote } = await fixture();
  model.change(file, "Unsaved local text");
  await remote("Independent server text", "3");
  const comparison = await model.serverVersion(file);
  await model.rebase(file, comparison, "server");
  expect(model.getSnapshot().error).toBe("");
  expect(model.getSnapshot().documents[0].text).toBe("Independent server text");
  const store = await BrowserDrafts.unlock(origin, owner, password);
  const copies = (await store.list(vault.id, file)).drafts.filter(
    (row) => row.draft.purpose === "version",
  );
  expect(
    copies.some(
      (row) =>
        row.draft.text === "Unsaved local text" &&
        row.draft.savedText === "server\n",
    ),
  ).toBe(true);
  expect(
    copies.some(
      (row) =>
        row.draft.text === "Independent server text" &&
        row.draft.revision === "3",
    ),
  ).toBe(true);
  await model.logout();
  await model.login("fixture", password);
  await model.selectVault(vault.id);
  await model.recoveries();
  expect(
    model
      .getSnapshot()
      .recovery.some((row) => row.draft.text === "Unsaved local text"),
  ).toBe(true);
});

it("recovers a manual browser merge buffer after signing in again without changing server content", async () => {
  const { model, remote, writes } = await fixture();
  await model.beginMerge(file);
  model.change(file, "Prepared browser merge");
  await vi.waitFor(() =>
    expect(model.getSnapshot().documents[0].persisted).toBe(
      model.getSnapshot().documents[0].edit,
    ),
  );
  expect(writes).toHaveLength(0);
  await model.logout();
  await model.login("fixture", password);
  await model.selectVault(vault.id);
  await model.recoveries();
  const buffer = model
    .getSnapshot()
    .recovery.find(
      (row) =>
        row.draft.purpose === "merge" &&
        row.draft.text === "Prepared browser merge",
    );
  expect(buffer).toBeDefined();
  const head = await remote("New remote comparison", "4");
  await model.open(head);
  if (!buffer) throw new Error("Merge buffer missing");
  await model.recover(file, buffer);
  expect(model.getSnapshot().documents[0].merge).toBe(true);
  expect(model.getSnapshot().documents[0].text).toBe("Prepared browser merge");
  expect(writes).toHaveLength(0);
});

it("does not replace browser text when the comparison becomes stale", async () => {
  const { model, remote } = await fixture();
  await model.beginMerge(file);
  model.change(file, "Prepared result survives another conflict");
  const old = await model.serverVersion(file);
  await remote("Changed after comparison", "5");
  await model.rebase(file, old, "server");
  expect(model.getSnapshot().error).not.toBe("");
  expect(model.getSnapshot().documents[0].text).toBe(
    "Prepared result survives another conflict",
  );
  const store = await BrowserDrafts.unlock(origin, owner, password);
  expect(
    (await store.list(vault.id, file)).drafts.some(
      (row) =>
        row.draft.purpose === "merge" &&
        row.draft.text === "Prepared result survives another conflict",
    ),
  ).toBe(true);
});

it("restores an archived version as a new explicit write instead of replaying its old pending body", async () => {
  const { model, client, remote, writes } = await fixture();
  const pending = client.prepare(vault, {
    kind: "update",
    fileId: file,
    expectedRevision: "1",
    content: await inlineContent("Old pending body"),
  });
  const store = await BrowserDrafts.unlock(origin, owner, password);
  const copy = await store.put(store.newId(), {
    vaultId: vault.id,
    fileId: file,
    epoch: vault.epoch,
    path: "A.md",
    revision: "1",
    text: "Visible archived text",
    savedText: "server\n",
    pending,
    purpose: "version",
  });
  await remote("Current verified server head", "5");
  await model.recover(file, copy);
  const restored = model.getSnapshot().documents[0];
  expect(restored.text).toBe("Visible archived text");
  expect(restored.pending).toBeNull();
  expect(restored.file.revision).toBe("5");
  await model.save(file);
  const request = writes[0];
  if (request.type !== "operation") throw new Error("Expected operation");
  const update = request.changes[0];
  if (update.kind !== "update" || update.content.kind !== "inline")
    throw new Error("Expected update");
  expect(update.expectedRevision).toBe("5");
  expect(atob(update.content.base64)).toBe("Visible archived text");
  expect(
    (await store.list(vault.id, file)).drafts.some(
      (row) =>
        row.version === copy.version &&
        row.draft.pending?.body === pending.body,
    ),
  ).toBe(true);
});

it("keeps the editor unchanged when comparison persistence fails and reuses already retained versions on retry", async () => {
  const { model, remote } = await fixture();
  model.change(file, "Unchanged local editor");
  await vi.waitFor(() =>
    expect(model.getSnapshot().documents[0].persisted).toBe(
      model.getSnapshot().documents[0].edit,
    ),
  );
  await remote("Remote comparison head", "3");
  const comparison = await model.serverVersion(file);
  const put = BrowserDrafts.prototype.put;
  let fail = true,
    archives = 0;
  vi.spyOn(BrowserDrafts.prototype, "put").mockImplementation(function (
    this: BrowserDrafts,
    id,
    value,
  ) {
    if (value.purpose === "version") archives++;
    if (fail && !value.purpose && value.savedText === "Remote comparison head")
      return Promise.reject(new DOMException("Full", "QuotaExceededError"));
    return put.call(this, id, value);
  });
  await model.rebase(file, comparison, "server");
  expect(model.getSnapshot().error).not.toBe("");
  expect(model.getSnapshot().documents[0].text).toBe("Unchanged local editor");
  expect(model.getSnapshot().documents[0].file.revision).toBe("1");
  await model.rebase(file, comparison, "server");
  expect(archives).toBe(2);
  expect(model.getSnapshot().documents[0].text).toBe("Unchanged local editor");
  fail = false;
  await model.rebase(file, comparison, "server");
  expect(model.getSnapshot().error).toBe("");
  expect(model.getSnapshot().documents[0].text).toBe("Remote comparison head");
  expect(archives).toBe(2);
});

it("protects an intentional equal-to-base merge buffer from journal and focus polling", async () => {
  const { model, client, remote, writes } = await fixture();
  await model.beginMerge(file);
  model.change(file, "server\n");
  const state = await remote("New remote head", "3");
  const read = vi.spyOn(client, "read");
  const journal = vi
    .spyOn(client, "journal")
    .mockResolvedValue(journalPage([state]));
  await model.synchronize();
  expect(read).not.toHaveBeenCalled();
  expect(model.getSnapshot().documents[0]).toMatchObject({
    merge: true,
    text: "server\n",
    savedText: "server\n",
    pending: null,
    serverChanged: true,
    file: { revision: "1" },
  });
  const empty = journalPage([], "3");
  empty.groups = [];
  journal.mockResolvedValue(empty);
  await model.synchronize();
  expect(read).not.toHaveBeenCalled();
  expect(model.getSnapshot().documents[0].text).toBe("server\n");
  expect(model.hasUnsaved).toBe(true);
  expect(writes).toEqual([]);
  await model.logout();
  const store = await BrowserDrafts.unlock(origin, owner, password);
  expect(
    (await store.list(vault.id, file)).drafts.some(
      (row) => row.draft.purpose === "merge" && row.draft.text === "server\n",
    ),
  ).toBe(true);
});

it("keeps merge recovery and the immutable pending body when saving a rebased result fails", async () => {
  for (const failure of [
    new TypeError("Lost reply"),
    new BrowserError("conflict"),
  ]) {
    const { model, client, remote } = await fixture();
    await model.beginMerge(file);
    model.change(file, "Merged result awaiting confirmation");
    await remote("Current comparison head", "3");
    const comparison = await model.serverVersion(file);
    await model.rebase(file, comparison);
    expect(model.getSnapshot().documents[0].merge).toBe(true);
    const write = vi.spyOn(client, "write").mockRejectedValue(failure);
    await model.save(file);
    const pending = model.getSnapshot().documents[0].pending;
    expect(pending).not.toBeNull();
    expect(model.getSnapshot().documents[0].merge).toBe(true);
    await model.logout();
    await model.login("fixture", password);
    await model.selectVault(vault.id);
    await model.recoveries();
    expect(
      model
        .getSnapshot()
        .recovery.some(
          (row) =>
            row.draft.purpose === "merge" &&
            row.draft.text === "Merged result awaiting confirmation" &&
            row.draft.pending?.body === pending?.body,
        ),
    ).toBe(true);
    write.mockRestore();
  }
});
