import { beforeEach, expect, it, vi } from "vitest";
import { api } from "../src/services/api";
import { subscribeKnowledge } from "../src/services/events";
import { windowHost } from "../src/services/host";
import type { KnowledgeEvent } from "../src/services/api";

const native = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  close: vi.fn(),
  destroy: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  invoke: native.invoke,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: native.listen }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => native }));

beforeEach(() => {
  vi.resetAllMocks();
});

it("preserves Markdown/Canvas save snapshots, revisions and host errors", async () => {
  native.invoke
    .mockResolvedValueOnce({ revision: "r2", syncWarning: true })
    .mockResolvedValueOnce("c2");
  expect(await api.save("v", "Заметка.md", "\ufeff# Текст\r\n", "r1")).toEqual({
    revision: "r2",
    syncWarning: true,
  });
  expect(native.invoke).toHaveBeenNthCalledWith(1, "save_note", {
    vaultId: "v",
    path: "Заметка.md",
    content: "\ufeff# Текст\r\n",
    revision: "r1",
  });
  expect(await api.save("v", "Board.CANVAS", "{}\n", "c1")).toBe("c2");
  expect(native.invoke).toHaveBeenNthCalledWith(2, "save_canvas", {
    vaultId: "v",
    path: "Board.CANVAS",
    content: "{}\n",
    revision: "c1",
  });
  const error = { code: "Conflict" };
  native.invoke.mockRejectedValueOnce(error);
  await expect(api.save("v", "Заметка.md", "keep draft", "r1")).rejects.toBe(
    error,
  );
});

it("keeps create/import defaults and extension-specific trash routing", async () => {
  await api.create("v", "New.md");
  expect(native.invoke).toHaveBeenLastCalledWith("create_note", {
    vaultId: "v",
    path: "New.md",
    content: "",
  });
  const uploads = [{ name: "photo.png", data: "bytes" }];
  await api.importAttachments("v", "New.md", uploads);
  expect(native.invoke).toHaveBeenLastCalledWith("import_attachments", {
    vaultId: "v",
    source: "New.md",
    uploads,
    rootImages: false,
    preferences: undefined,
  });
  for (const [path, command] of [
    ["A.markdown", "trash_note"],
    ["B.canvas", "trash_canvas"],
    ["C.png", "trash_asset"],
  ]) {
    await api.trash("v", path, "base");
    expect(native.invoke).toHaveBeenLastCalledWith(command, {
      vaultId: "v",
      path,
      revision: "base",
    });
  }
});

it("keeps reveal defaults and requests a guarded close rather than destroy", async () => {
  await api.reveal("v");
  expect(native.invoke).toHaveBeenLastCalledWith("reveal_in_explorer", {
    vaultId: "v",
    path: "",
  });
  await windowHost?.close();
  expect(native.close).toHaveBeenCalledOnce();
  expect(native.destroy).not.toHaveBeenCalled();
});

it("filters vault events and disposes a listener registered after cleanup", async () => {
  let deliver: ((event: { payload: KnowledgeEvent }) => void) | undefined;
  let finish: ((cleanup: () => void) => void) | undefined;
  native.listen.mockImplementation((_name, callback) => {
    deliver = callback;
    return new Promise<() => void>((resolve) => {
      finish = resolve;
    });
  });
  const changed = vi.fn(),
    failed = vi.fn(),
    cleanup = vi.fn();
  const stop = subscribeKnowledge("v", changed, failed);
  await vi.waitFor(() => expect(native.listen).toHaveBeenCalledOnce());
  const status = {
    running: false,
    indexed: 1,
    errors: 0,
    revision: 2,
    message: null,
  };
  deliver?.({ payload: { vaultId: "other", status } });
  expect(changed).not.toHaveBeenCalled();
  deliver?.({ payload: { vaultId: "v", status } });
  expect(changed).toHaveBeenCalledOnce();
  stop();
  deliver?.({ payload: { vaultId: "v", status } });
  expect(changed).toHaveBeenCalledOnce();
  finish?.(cleanup);
  await vi.waitFor(() => expect(cleanup).toHaveBeenCalledOnce());
  stop();
  expect(cleanup).toHaveBeenCalledOnce();
  expect(failed).not.toHaveBeenCalled();
});

it("reports active subscription failures and ignores failures after disposal", async () => {
  const error = new Error("listener denied");
  native.listen.mockRejectedValue(error);
  const failed = vi.fn();
  const stop = subscribeKnowledge("v", vi.fn(), failed);
  await vi.waitFor(() => expect(failed).toHaveBeenCalledWith(error));
  stop();
  const staleFailure = vi.fn();
  const stopEarly = subscribeKnowledge("v", vi.fn(), staleFailure);
  stopEarly();
  await vi.waitFor(() => expect(native.listen).toHaveBeenCalledTimes(2));
  await Promise.resolve();
  expect(staleFailure).not.toHaveBeenCalled();
});
