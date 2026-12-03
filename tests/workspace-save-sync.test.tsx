import { act, renderHook, cleanup } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useWorkspaceFiles } from "../src/app/workspaceFiles";
import { useEntryIcons } from "../src/workspace/entryIconStorage";
import { api } from "../src/services/api";
import {
  initialWorkspace,
  workspaceReducer,
  type Action,
} from "../src/workspace/model";
import type { WorkspaceSnapshot } from "../src/app/workspaceTypes";
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
it("does not acknowledge an old save into a reactivated vault while network exchange is active", async () => {
  const vault = { id: "same-path", path: "Synthetic", name: "Synthetic" };
  const state: WorkspaceSnapshot = {
    vault,
    workspace: workspaceReducer(initialWorkspace, {
      type: "open",
      note: { path: "A.md", content: "Original", revision: "r1" },
    }),
  };
  state.workspace = workspaceReducer(state.workspace, {
    type: "edit",
    path: "A.md",
    content: "Captured save",
  });
  const dispatch = vi.fn((action: Action) => {
    state.workspace = workspaceReducer(state.workspace, action);
  });
  const notice = vi.fn();
  let release: (value: string) => void = () => {};
  vi.spyOn(api, "save").mockReturnValue(
    new Promise((done) => {
      release = done;
    }),
  );
  const view = renderHook(() =>
    useWorkspaceFiles({
      syncBusy: true,
      getCurrent: () => state,
      task: async (action) => {
        await action();
        return true;
      },
      dispatch,
      ask: async () => null,
      entryIcons: useEntryIcons(vault.id, vi.fn()),
      folder: "",
      vault,
      workspace: state.workspace,
      busy: false,
      activeCanvas: undefined,
      running: { current: true },
      setError: vi.fn(),
      setNotice: notice,
      setRefresh: vi.fn(),
      setFolder: vi.fn(),
      setEntryEdit: vi.fn(),
      setTitleFocus: vi.fn(),
    }),
  );
  let saved: ReturnType<typeof view.result.current.save>;
  act(() => {
    saved = view.result.current.save("A.md");
  });
  state.vault = { ...vault };
  state.workspace = workspaceReducer(initialWorkspace, {
    type: "open",
    note: { path: "A.md", content: "Other session", revision: "other" },
  });
  await act(async () => {
    release("r2");
    await saved;
  });
  expect(dispatch).not.toHaveBeenCalled();
  expect(notice).not.toHaveBeenCalled();
  expect(state.workspace.tabs[0].revision).toBe("other");
});
