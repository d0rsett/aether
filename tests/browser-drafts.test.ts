import { webcrypto } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  BrowserDrafts,
  type BrowserDraft,
} from "../src/workspace/browserDrafts";
const origin = "https://aether.example.test";
const owner = "own_00000000000000000000000000000001";
const password = "synthetic-owner-password";
const sample: BrowserDraft = {
  vaultId: "vlt_00000000000000000000000000000001",
  fileId: "fil_00000000000000000000000000000001",
  epoch: "epc_00000000000000000000000000000001",
  path: "Private.md",
  revision: "1",
  text: "\ufeffPRIVATE unsaved мысль\r\n",
  savedText: "before\r\n",
  pending: { body: "private pending operation" },
};
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("crypto", webcrypto);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it("encrypts text/path/pending work and restores it only with the original owner password", async () => {
  const store = await BrowserDrafts.unlock(origin, owner, password);
  const id = store.newId();
  await store.put(id, sample);
  await store.flush();
  const serialized = JSON.stringify({ ...localStorage });
  for (const secret of [
    sample.text,
    sample.savedText,
    sample.path,
    password,
    "private pending operation",
  ])
    expect(serialized).not.toContain(secret);
  store.lock();
  await expect(store.list(sample.vaultId)).rejects.toMatchObject({
    code: "drafts_locked",
  });
  const reopened = await BrowserDrafts.unlock(origin, owner, password);
  expect((await reopened.list(sample.vaultId)).drafts[0]).toMatchObject({
    id,
    draft: sample,
  });
  const wrong = await BrowserDrafts.unlock(origin, owner, "different-password");
  expect((await wrong.list(sample.vaultId)).unreadable).toHaveLength(1);
  await expect(wrong.put(wrong.newId(), sample)).rejects.toMatchObject({
    code: "draft_key_unverified",
  });
  expect(localStorage.length).toBe(1);
});

it("partitions owner, server, vault and file and never uses desktop keys", async () => {
  localStorage.setItem("aether.workspace.fixture", "desktop untouched");
  const store = await BrowserDrafts.unlock(origin, owner, password);
  await store.put(store.newId(), sample);
  const anotherOwner = await BrowserDrafts.unlock(
    origin,
    "own_00000000000000000000000000000002",
    password,
  );
  const anotherServer = await BrowserDrafts.unlock(
    "https://other.example.test",
    owner,
    password,
  );
  expect(await anotherOwner.list(sample.vaultId)).toEqual({
    drafts: [],
    unreadable: [],
  });
  expect(await anotherServer.list(sample.vaultId)).toEqual({
    drafts: [],
    unreadable: [],
  });
  expect(await store.list("vlt_00000000000000000000000000000002")).toEqual({
    drafts: [],
    unreadable: [],
  });
  expect(
    await store.list(sample.vaultId, "fil_00000000000000000000000000000002"),
  ).toEqual({ drafts: [], unreadable: [] });
  expect(localStorage.getItem("aether.workspace.fixture")).toBe(
    "desktop untouched",
  );
});

it("retains independent drafts from two tabs rather than overwriting either buffer", async () => {
  const first = await BrowserDrafts.unlock(origin, owner, password);
  const second = await BrowserDrafts.unlock(origin, owner, password);
  const one = first.newId(),
    two = second.newId();
  expect(one).not.toBe(two);
  await Promise.all([
    first.put(one, sample),
    second.put(two, { ...sample, text: "second tab" }),
  ]);
  expect(
    (await first.list(sample.vaultId, sample.fileId)).drafts
      .map((row) => row.draft.text)
      .sort(),
  ).toEqual([sample.text, "second tab"].sort());
  await expect(first.put(two, sample)).rejects.toMatchObject({
    code: "draft_not_owned",
  });
});

it("keeps write order and blocks a successful flush after quota failure until recovery", async () => {
  const store = await BrowserDrafts.unlock(origin, owner, password);
  const id = store.newId();
  await Promise.all([
    store.put(id, { ...sample, text: "old" }),
    store.put(id, { ...sample, text: "new" }),
  ]);
  expect((await store.list(sample.vaultId)).drafts[0].draft.text).toBe("new");
  const set = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementationOnce(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
  await expect(store.put(id, { ...sample, text: "latest" })).rejects.toThrow(
    "full",
  );
  await expect(store.flush()).rejects.toMatchObject({
    code: "draft_persistence_failed",
  });
  expect((await store.list(sample.vaultId)).drafts[0].draft.text).toBe("new");
  set.mockRestore();
  await store.put(id, { ...sample, text: "latest" });
  await store.flush();
  expect((await store.list(sample.vaultId)).drafts[0].draft.text).toBe(
    "latest",
  );
});

it("does not publish an in-flight encrypted write after locking and preserves corrupt data for recovery", async () => {
  const store = await BrowserDrafts.unlock(origin, owner, password);
  const id = store.newId();
  const pending = store.put(id, sample);
  store.lock();
  await expect(pending).rejects.toMatchObject({ code: "drafts_locked" });
  expect(localStorage.length).toBe(0);
  const reopened = await BrowserDrafts.unlock(origin, owner, password);
  await reopened.put(reopened.newId(), sample);
  const address = localStorage.key(0)!;
  const raw = JSON.parse(localStorage.getItem(address)!);
  raw.data = raw.data.slice(0, -8) + "AAAAAA==";
  localStorage.setItem(address, JSON.stringify(raw));
  expect((await reopened.list(sample.vaultId)).unreadable).toHaveLength(1);
  expect(localStorage.getItem(address)).not.toBeNull();
});

it("keeps valid recovery copies visible when one encrypted record is unreadable", async () => {
  const store = await BrowserDrafts.unlock(origin, owner, password);
  await store.put(store.newId(), sample);
  const corrupt = localStorage.key(0)!;
  localStorage.setItem(corrupt, "corrupted ciphertext");
  await store.put(store.newId(), { ...sample, text: "readable copy" });
  const reopened = await BrowserDrafts.unlock(origin, owner, password);
  const listing = await reopened.list(sample.vaultId);
  expect(listing.drafts.map((row) => row.draft.text)).toEqual([
    "readable copy",
  ]);
  expect(listing.unreadable).toEqual([corrupt]);
  await reopened.put(reopened.newId(), { ...sample, text: "new copy" });
});

it("consumes only the exact restored version and preserves edits from its original tab", async () => {
  vi.stubGlobal("navigator", {
    locks: {
      request: vi.fn(async (_name: string, action: () => unknown) => action()),
    },
  });
  const writer = await BrowserDrafts.unlock(origin, owner, password);
  const id = writer.newId();
  await writer.put(id, sample);
  const reader = await BrowserDrafts.unlock(origin, owner, password);
  const original = (await reader.list(sample.vaultId)).drafts[0];
  await writer.put(id, { ...sample, text: "newer original tab" });
  await expect(reader.consume(original)).rejects.toMatchObject({
    code: "draft_changed",
  });
  const latest = (await reader.list(sample.vaultId)).drafts[0];
  expect(latest.draft.text).toBe("newer original tab");
  await expect(reader.consume(original)).rejects.toMatchObject({
    code: "draft_changed",
  });
  await reader.consume(latest);
  expect(localStorage.length).toBe(0);
});

it("flushes every admitted write before locking without an await gap", async () => {
  const store = await BrowserDrafts.unlock(origin, owner, password);
  const id = store.newId();
  const first = store.put(id, sample);
  const closing = store.flushAndLock();
  const last = store.put(id, { ...sample, text: "last accepted edit" });
  await Promise.all([first, last, closing]);
  const reader = await BrowserDrafts.unlock(origin, owner, password);
  expect((await reader.list(sample.vaultId)).drafts[0].draft.text).toBe(
    "last accepted edit",
  );
  await expect(store.put(id, sample)).rejects.toThrow();
});

it("cleans a confirmed ciphertext without deleting newer queued typing", async () => {
  vi.stubGlobal("navigator", {
    locks: {
      request: vi.fn(async (_name: string, action: () => unknown) => action()),
    },
  });
  const store = await BrowserDrafts.unlock(origin, owner, password),
    id = store.newId();
  const clean = await store.put(id, {
    ...sample,
    text: "saved",
    savedText: "saved",
    pending: null,
  });
  await store.put(id, { ...sample, text: "new typing" });
  await store.discardClean(clean);
  expect((await store.list(sample.vaultId)).drafts[0].draft.text).toBe(
    "new typing",
  );
  const next = await store.put(id, {
    ...sample,
    text: "confirmed",
    savedText: "confirmed",
    pending: null,
  });
  await store.discardClean(next);
  expect((await store.list(sample.vaultId)).drafts).toEqual([]);
});

it("cleans its own confirmed snapshot through the local writer queue without Web Locks", async () => {
  const store = await BrowserDrafts.unlock(origin, owner, password),
    id = store.newId();
  const clean = await store.put(id, {
    ...sample,
    text: "saved",
    savedText: "saved",
    pending: null,
  });
  await store.discardClean(clean);
  expect((await store.list(sample.vaultId)).drafts).toEqual([]);
  const older = await store.put(id, {
    ...sample,
    text: "saved",
    savedText: "saved",
    pending: null,
  });
  const latest = store.put(id, { ...sample, text: "newer" });
  await store.discardClean(older);
  await latest;
  expect((await store.list(sample.vaultId)).drafts[0].draft.text).toBe("newer");
});
