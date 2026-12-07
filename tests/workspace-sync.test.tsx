import { act, renderHook, cleanup, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useWorkspaceSync } from "../src/app/workspaceSync";
import {
  syncApi,
  api,
  type NoteExchange,
  type VaultInfo,
} from "../src/services/api";
import {
  workspaceReducer,
  initialWorkspace,
  type Action,
} from "../src/workspace/model";
import type { WorkspaceSnapshot, Ask } from "../src/app/workspaceTypes";
type PublishedChange = Awaited<
  ReturnType<typeof syncApi.reconcile>
>["changes"][number];

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
beforeEach(() => {
  vi.spyOn(syncApi, "filesystem").mockResolvedValue({
    changes: [],
    issues: [],
    complete: true,
  });
  vi.spyOn(api, "read").mockImplementation(async (_vaultId, path) =>
    path === "B.md"
      ? { path, content: "Server B", revision: "b2" }
      : { path, content: "Server", revision: "r2" },
  );
  vi.spyOn(syncApi, "reconcile").mockResolvedValue({
    changes: [],
    complete: true,
    warning: null,
  });
});

it("keeps typing while a filesystem rename is in flight and relocates the live buffer", async () => {
  const s = setup();
  let release: (
    value: Awaited<ReturnType<typeof syncApi.filesystem>>,
  ) => void = () => {};
  vi.mocked(syncApi.filesystem).mockReturnValue(
    new Promise((done) => {
      release = done;
    }),
  );
  let running: Promise<boolean> | undefined;
  act(() => {
    running = s.hook.result.current.synchronizeFiles();
  });
  s.dispatch({ type: "edit", path: "A.md", content: "Later local draft" });
  await act(async () => {
    release({
      changes: [{ from: "A.md", to: "Final.md" }],
      issues: [],
      complete: true,
    });
    await running;
  });
  expect(s.state.workspace.tabs[0].path).toBe("Final.md");
  expect(s.state.workspace.tabs[0].content).toBe("Later local draft");
  expect(s.state.workspace.tabs[0].revision).toBe("r1");
});

it("allows folder-only exchange without an open note and surfaces a whole-group conflict", async () => {
  const s = setup();
  s.dispatch({ type: "close", path: "A.md" });
  vi.mocked(syncApi.filesystem).mockResolvedValue({
    changes: [],
    issues: [
      {
        id: "group",
        direction: "incoming",
        paths: ["Folder/A.md", "Ref.md"],
        phase: "conflict",
      },
    ],
    complete: false,
  });
  await act(async () => {
    await s.hook.result.current.synchronizeFiles();
  });
  expect(syncApi.filesystem).toHaveBeenCalledWith({
    vaultId: "vault",
    drafts: [],
  });
  expect(s.hook.result.current.fileIssues?.[0].paths).toEqual([
    "Folder/A.md",
    "Ref.md",
  ]);
});

it("keeps a late draft open when an incoming group deletes the saved original", async () => {
  const s = setup();
  let release: (
    value: Awaited<ReturnType<typeof syncApi.filesystem>>,
  ) => void = () => {};
  vi.mocked(syncApi.filesystem).mockReturnValue(
    new Promise((done) => {
      release = done;
    }),
  );
  let running: Promise<boolean> | undefined;
  act(() => {
    running = s.hook.result.current.synchronizeFiles();
  });
  s.dispatch({
    type: "edit",
    path: "A.md",
    content: "Retained after deletion",
  });
  await act(async () => {
    release({
      changes: [{ from: "A.md", to: null }],
      issues: [],
      complete: true,
    });
    await running;
  });
  expect(s.state.workspace.tabs[0].content).toBe("Retained after deletion");
});

it("updates another open note even if the initiating tab closes during full reconciliation", async () => {
  const s = setup();
  s.dispatch({
    type: "open",
    note: { path: "B.md", content: "Before B", revision: "b1" },
    background: true,
  });
  let release: (value: {
    changes: PublishedChange[];
    complete: boolean;
    warning: string | null;
  }) => void = () => {};
  vi.spyOn(syncApi, "reconcile").mockReturnValue(
    new Promise((done) => {
      release = done;
    }),
  );
  const note = vi.spyOn(syncApi, "note");
  let running: Promise<boolean> | undefined;
  act(() => {
    running = s.hook.result.current.synchronize();
  });
  s.dispatch({ type: "close", path: "A.md" });
  await act(async () => {
    release({
      changes: [
        {
          path: "B.md",
          revision: "b2",
          applied: ["incoming"],
        },
      ],
      complete: true,
      warning: null,
    });
    await running;
  });
  expect(s.state.workspace.tabs[0].content).toBe("Server B");
  expect(s.state.workspace.tabs[0].revision).toBe("b2");
  expect(note).not.toHaveBeenCalled();
});

it("protects a dirty note opened during a pending full reconciliation", async () => {
  const s = setup();
  let release: (value: {
    changes: PublishedChange[];
    complete: boolean;
    warning: string | null;
  }) => void = () => {};
  vi.spyOn(syncApi, "reconcile").mockReturnValue(
    new Promise((done) => {
      release = done;
    }),
  );
  vi.spyOn(syncApi, "note").mockResolvedValue({
    ...s.incoming,
    note: { path: "A.md", content: "Original", revision: "r1" },
    applied: [],
  });
  const protect = vi
    .spyOn(syncApi, "protectDraft")
    .mockResolvedValue({ ...s.incoming, applied: [] });
  let running: Promise<boolean> | undefined;
  act(() => {
    running = s.hook.result.current.synchronize();
  });
  s.dispatch({
    type: "open",
    note: { path: "B.md", content: "Before B", revision: "b1" },
    background: true,
  });
  s.dispatch({ type: "edit", path: "B.md", content: "Newly opened draft" });
  await act(async () => {
    release({
      changes: [
        {
          path: "B.md",
          revision: "b2",
          applied: ["incoming"],
        },
      ],
      complete: true,
      warning: null,
    });
    await running;
  });
  expect(protect).toHaveBeenCalledWith({
    vaultId: "vault",
    path: "B.md",
    id: "incoming",
    draft: "Newly opened draft",
  });
  expect(
    s.state.workspace.tabs.find((tab) => tab.path === "B.md")?.content,
  ).toBe("Newly opened draft");
});

it("refreshes a clean note opened during reconciliation only against the observed disk revision", async () => {
  const s = setup();
  let release: (value: {
    changes: PublishedChange[];
    complete: boolean;
    warning: string | null;
  }) => void = () => {};
  vi.spyOn(syncApi, "reconcile").mockReturnValue(
    new Promise((done) => {
      release = done;
    }),
  );
  vi.spyOn(syncApi, "note").mockResolvedValue({
    ...s.incoming,
    note: { path: "A.md", content: "Original", revision: "r1" },
    applied: [],
  });
  vi.spyOn(api, "read").mockResolvedValue({
    path: "B.md",
    content: "Server B",
    revision: "b2",
  });
  let running: Promise<boolean> | undefined;
  act(() => {
    running = s.hook.result.current.synchronize();
  });
  s.dispatch({
    type: "open",
    note: { path: "B.md", content: "Before B", revision: "b1" },
    background: true,
  });
  await act(async () => {
    release({
      changes: [
        {
          path: "B.md",
          revision: "b2",
          applied: ["incoming"],
        },
      ],
      complete: true,
      warning: null,
    });
    await running;
  });
  expect(api.read).toHaveBeenCalledWith("vault", "B.md");
  expect(
    s.state.workspace.tabs.find((tab) => tab.path === "B.md")?.content,
  ).toBe("Server B");
});

it("retains typing during preflight and applies partial results before reporting an interrupted reconciliation", async () => {
  const s = setup();
  let release: (value: {
    changes: PublishedChange[];
    complete: boolean;
    warning: string | null;
  }) => void = () => {};
  vi.spyOn(syncApi, "reconcile").mockReturnValue(
    new Promise((done) => {
      release = done;
    }),
  );
  const protect = vi
    .spyOn(syncApi, "protectDraft")
    .mockResolvedValue({ ...s.incoming, applied: [] });
  const note = vi.spyOn(syncApi, "note");
  let running: Promise<boolean> | undefined;
  act(() => {
    running = s.hook.result.current.synchronize();
  });
  s.dispatch({ type: "edit", path: "A.md", content: "Typed during preflight" });
  await act(async () => {
    release({
      changes: [{ path: "A.md", revision: "r2", applied: ["incoming"] }],
      complete: false,
      warning: "Сверка прервана",
    });
    await running;
  });
  expect(protect).toHaveBeenCalledWith({
    vaultId: "vault",
    path: "A.md",
    id: "incoming",
    draft: "Typed during preflight",
  });
  expect(s.state.workspace.tabs[0].content).toBe("Typed during preflight");
  expect(note).not.toHaveBeenCalled();
  expect(s.props.setError).toHaveBeenCalledWith("Сверка прервана");
});
function setup() {
  const vault: VaultInfo = {
    id: "vault",
    name: "Synthetic",
    path: "Synthetic",
  };
  const note = { path: "A.md", content: "Original", revision: "r1" };
  const state: WorkspaceSnapshot = {
    vault,
    workspace: workspaceReducer(initialWorkspace, { type: "open", note }),
  };
  const dispatch = vi.fn((action: Action) => {
    state.workspace = workspaceReducer(state.workspace, action);
  });
  const setNotice = vi.fn(),
    setError = vi.fn();
  const props = {
    openNote: async (path: string) => {
      dispatch({ type: "activate", path });
    },
    vault,
    getCurrent: () => state,
    task: async (action: () => Promise<void>) => {
      await action();
      return true;
    },
    dispatch,
    ask: vi.fn<Ask>(async () => null),
    setNotice,
    setError,
    setRefresh: vi.fn(),
  };
  const hook = renderHook((input: typeof props) => useWorkspaceSync(input), {
    initialProps: props,
  });
  const incoming: NoteExchange = {
    note: { path: "A.md", content: "Server", revision: "r2" },
    conflicts: [],
    applied: ["incoming"],
    warning: null,
  };
  return { state, dispatch, props, hook, incoming };
}
it("refreshes a clean note through an ordinary workspace transaction", async () => {
  const s = setup();
  vi.spyOn(syncApi, "note").mockResolvedValue(s.incoming);
  await act(async () => {
    await s.hook.result.current.synchronize();
  });
  expect(s.state.workspace.tabs[0].content).toBe("Server");
  expect(s.state.workspace.tabs[0].revision).toBe("r2");
  expect(syncApi.note).toHaveBeenCalledWith({
    vaultId: "vault",
    path: "A.md",
    draft: null,
  });
  expect(s.hook.result.current.syncBusy).toBe(false);
});

it("keeps workspace actions available during exchange, prevents duplicate exchange and ignores a late failure after a vault switch", async () => {
  const s = setup();
  const gate = vi.fn(async () => false);
  s.hook.rerender({ ...s.props, task: gate });
  let reject: (error: Error) => void = () => {};
  const request = vi.spyOn(syncApi, "note").mockReturnValue(
    new Promise((_, fail) => {
      reject = fail;
    }),
  );
  let sending: Promise<boolean> | undefined;
  act(() => {
    sending = s.hook.result.current.synchronize();
  });
  await act(async () => {
    expect(await s.hook.result.current.synchronize()).toBe(false);
  });
  expect(request).toHaveBeenCalledTimes(1);
  expect(gate).not.toHaveBeenCalled();
  const next = { ...s.props.vault, id: "other" };
  s.state.vault = next;
  s.hook.rerender({ ...s.props, vault: next });
  await act(async () => {
    reject(new Error("old context"));
    await sending;
  });
  expect(s.props.setError).not.toHaveBeenCalledWith(
    expect.stringContaining("old context"),
  );
  expect(s.dispatch).not.toHaveBeenCalled();
});
it("retains text typed while an incoming request is pending instead of replacing the buffer", async () => {
  const s = setup();
  let release: (value: NoteExchange) => void = () => {};
  vi.spyOn(syncApi, "note").mockReturnValue(
    new Promise((done) => {
      release = done;
    }),
  );
  const protect = vi
    .spyOn(syncApi, "protectDraft")
    .mockResolvedValue({ ...s.incoming, applied: [] });
  let running: Promise<boolean> | undefined;
  act(() => {
    running = s.hook.result.current.synchronize();
  });
  expect(s.hook.result.current.syncBusy).toBe(true);
  await waitFor(() => expect(syncApi.note).toHaveBeenCalledTimes(1));
  s.dispatch({ type: "edit", path: "A.md", content: "Typed while receiving" });
  await act(async () => {
    release({
      ...s.incoming,
      warning:
        "Часть изменений получена. Обмен прерван; версии сохранены, повторите действие для продолжения.",
    });
    await running;
  });
  expect(protect).toHaveBeenCalledWith({
    vaultId: "vault",
    path: "A.md",
    id: "incoming",
    draft: "Typed while receiving",
  });
  expect(s.state.workspace.tabs[0].content).toBe("Typed while receiving");
  expect(s.props.setNotice).toHaveBeenCalledWith(
    "Часть изменений получена. Обмен прерван; версии сохранены, повторите действие для продолжения.",
  );
  expect(
    s.dispatch.mock.calls.some(([action]) => action.type === "replace"),
  ).toBe(false);
});
it("reconciles an already applied partial result and presents its warning", async () => {
  const s = setup();
  const warning =
    "Часть изменений получена. Обмен прерван; версии сохранены, повторите действие для продолжения.";
  vi.spyOn(syncApi, "note").mockResolvedValue({ ...s.incoming, warning });
  await act(async () => {
    await s.hook.result.current.synchronize();
  });
  expect(s.state.workspace.tabs[0].revision).toBe("r2");
  expect(s.props.setNotice).toHaveBeenCalledWith(warning);
});
it("ignores a late result after reactivating a vault at the same path", async () => {
  const s = setup();
  let release: (value: NoteExchange) => void = () => {};
  const note = vi.spyOn(syncApi, "note").mockReturnValue(
    new Promise((done) => {
      release = done;
    }),
  );
  let running: Promise<boolean> | undefined;
  act(() => {
    running = s.hook.result.current.synchronize();
  });
  await waitFor(() => expect(note).toHaveBeenCalledTimes(1));
  const next = { ...s.props.vault };
  s.state.vault = next;
  s.hook.rerender({ ...s.props, vault: next });
  await act(async () => {
    release(s.incoming);
    await running;
  });
  expect(s.state.workspace.tabs[0].content).toBe("Original");
  expect(s.dispatch).not.toHaveBeenCalled();
});

function conflictFixture() {
  const server = {
    kind: "live",
    fileId: "fil_fixture",
    path: "A.md",
    revision: "2",
    sha256: "server",
    byteLength: 6,
  } as const;
  const conflict = { id: "conflict", path: "A.md", server, hasDraft: true };
  const versions = {
    retained: [conflict],
    baseText: "Original",
    commonBase: true,
    baseIssue: null,
    baseState: { ...server, revision: "1" },
    baseEpoch: "epoch",
    serverState: server,
    serverEpoch: "epoch",
    localRevision: "r1",
    draftRevision: "draft",
    observedRevision: null,
    serverText: "Server",
    localText: "Original",
    draftText: "Draft",
    observedText: null,
    canResolve: true,
  };
  return { conflict, versions };
}

it("opens a conflict from the vault list without exchanging or replacing editor text", async () => {
  const s = setup();
  const { conflict, versions } = conflictFixture();
  vi.spyOn(syncApi, "conflicts").mockResolvedValue([conflict]);
  vi.spyOn(syncApi, "versions").mockResolvedValue(versions);
  const exchange = vi.spyOn(syncApi, "note");
  s.dispatch({ type: "edit", path: "A.md", content: "Unsaved editor" });
  await act(async () => {
    await s.hook.result.current.listSyncConflicts();
  });
  expect(s.hook.result.current.syncConflicts).toEqual([conflict]);
  await act(async () => {
    await s.hook.result.current.openSyncConflict(conflict);
  });
  expect(s.hook.result.current.syncReview?.id).toBe("conflict");
  expect(s.state.workspace.tabs[0].content).toBe("Unsaved editor");
  expect(exchange).not.toHaveBeenCalled();
});

it("applies a recovered merge without overwriting newer typing while its explicit save is pending", async () => {
  const s = setup();
  const { conflict, versions } = conflictFixture();
  vi.spyOn(syncApi, "versions").mockResolvedValue(versions);
  await act(async () => {
    await s.hook.result.current.openSyncConflict(conflict);
  });
  vi.spyOn(syncApi, "mergeDraft").mockResolvedValue({
    sourceId: "prior",
    content: "Recovered combination",
    version: 7,
  });
  await act(async () => {
    await s.hook.result.current.beginSyncMerge();
  });
  expect(s.hook.result.current.syncMerge?.text).toBe("Recovered combination");
  let release: (value: NoteExchange) => void = () => {};
  const save = vi.spyOn(syncApi, "resolveNote").mockReturnValue(
    new Promise((done) => {
      release = done;
    }),
  );
  let pending: Promise<boolean> | undefined;
  act(() => {
    pending = s.hook.result.current.resolveSync("merge");
  });
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  expect(save).toHaveBeenCalledWith(
    expect.objectContaining({
      content: "Recovered combination",
      draft: "Original",
      choice: "local",
      revision: "r2",
    }),
  );
  s.dispatch({
    type: "edit",
    path: "A.md",
    content: "Typed during explicit save",
  });
  await act(async () => {
    release({
      ...s.incoming,
      note: {
        path: "A.md",
        content: "Recovered combination",
        revision: "merged",
      },
      applied: [],
    });
    await pending;
  });
  expect(s.state.workspace.tabs[0].content).toBe("Typed during explicit save");
  expect(s.state.workspace.tabs[0].savedContent).toBe("Recovered combination");
  expect(s.state.workspace.tabs[0].revision).toBe("merged");
});

it("exports the server copy before keeping both and leaves the original alone if export fails", async () => {
  const s = setup();
  const { conflict, versions } = conflictFixture();
  vi.spyOn(syncApi, "versions").mockResolvedValue(versions);
  await act(async () => {
    await s.hook.result.current.openSyncConflict(conflict);
  });
  s.props.ask.mockResolvedValue("Server copy.md");
  const copy = vi
    .spyOn(syncApi, "exportVersion")
    .mockRejectedValue(new Error("Destination already exists"));
  const save = vi.spyOn(syncApi, "resolveNote");
  await expect(s.hook.result.current.keepBothSync()).rejects.toThrow(
    "Destination already exists",
  );
  expect(copy).toHaveBeenCalledWith({
    vaultId: "vault",
    id: "conflict",
    version: "server",
    destination: "Server copy.md",
  });
  expect(save).not.toHaveBeenCalled();
  expect(s.state.workspace.tabs[0].content).toBe("Original");
});

it("views and exports retained conflict text when the original file and tab are absent", async () => {
  const s = setup();
  const { conflict, versions } = conflictFixture();
  s.dispatch({ type: "close", path: "A.md" });
  vi.spyOn(api, "read").mockRejectedValue(new Error("Original missing"));
  vi.spyOn(syncApi, "versions").mockResolvedValue(versions);
  await act(async () => {
    await s.hook.result.current.openSyncConflict(conflict);
  });
  expect(s.hook.result.current.syncReview?.readOnly).toBe(true);
  expect(s.hook.result.current.syncReview?.versions.canResolve).toBe(false);
  s.props.ask.mockResolvedValue("Exported.md");
  const copy = vi.spyOn(syncApi, "exportVersion").mockResolvedValue({
    path: "Exported.md",
    content: "Draft",
    revision: "copied",
  });
  await act(async () => {
    await s.hook.result.current.copySync("draft");
  });
  expect(copy).toHaveBeenCalledWith({
    vaultId: "vault",
    id: "conflict",
    version: "draft",
    destination: "Exported.md",
  });
  expect(s.state.workspace.tabs).toHaveLength(0);
});

it("ignores a completed merge-copy response after vault reactivation", async () => {
  const s = setup();
  const { conflict, versions } = conflictFixture();
  vi.spyOn(syncApi, "versions").mockResolvedValue(versions);
  await act(async () => {
    await s.hook.result.current.openSyncConflict(conflict);
  });
  vi.spyOn(syncApi, "mergeDraft").mockResolvedValue({
    sourceId: "prior",
    content: "Prepared buffer",
    version: 1,
  });
  await act(async () => {
    await s.hook.result.current.beginSyncMerge();
  });
  s.props.ask.mockResolvedValue("Merge copy.md");
  let release: (value: {
    path: string;
    content: string;
    revision: string;
  }) => void = () => {};
  const create = vi.spyOn(api, "create").mockReturnValue(
    new Promise((done) => {
      release = done;
    }),
  );
  let pending: Promise<boolean> | undefined;
  act(() => {
    pending = s.hook.result.current.copyMergeSync();
  });
  await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  const vault = { ...s.props.vault };
  s.state.vault = vault;
  s.hook.rerender({ ...s.props, vault });
  await act(async () => {
    release({
      path: "Merge copy.md",
      content: "Prepared buffer",
      revision: "copied",
    });
    await pending;
  });
  expect(s.props.setNotice).not.toHaveBeenCalled();
  expect(s.props.setRefresh).not.toHaveBeenCalled();
  expect(s.hook.result.current.syncReview).toBeNull();
});
