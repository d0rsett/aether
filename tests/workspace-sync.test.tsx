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
import type { WorkspaceSnapshot } from "../src/app/workspaceTypes";
type PublishedChange = Awaited<
  ReturnType<typeof syncApi.reconcile>
>["changes"][number];

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
beforeEach(() => {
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
    vault,
    getCurrent: () => state,
    task: async (action: () => Promise<void>) => {
      await action();
      return true;
    },
    dispatch,
    ask: vi.fn(async () => null),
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
