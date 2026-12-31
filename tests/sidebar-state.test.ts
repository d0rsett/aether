import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useSidebarState } from "../src/workspace/sidebarState";
afterEach(() => {
  cleanup();
  localStorage.clear();
});
it("isolates panels and nested folder expansion by vault and follows renames and deletion", () => {
  const fail = vi.fn();
  const { result, rerender } = renderHook(
    (id: string) => useSidebarState(id, fail),
    { initialProps: "first" },
  );
  act(() => {
    for (const path of ["A", "A/B", "AA"])
      result.current.toggleFolder(path, true);
    result.current.setLeft(false);
    result.current.setRight(true);
  });
  rerender("second");
  expect(result.current.folders.size).toBe(0);
  expect(result.current.left).toBe(true);
  expect(result.current.right).toBe(false);
  act(() => result.current.toggleFolder("A", true));
  rerender("first");
  expect(result.current.left).toBe(false);
  expect(result.current.right).toBe(true);
  act(() => result.current.remapFolders("first", "A", "Z"));
  expect(result.current.folders).toEqual(new Set(["Z", "Z/B", "AA"]));
  act(() => result.current.remapFolders("first", "Z", null));
  expect(result.current.folders).toEqual(new Set(["AA"]));
  rerender("second");
  expect(result.current.folders).toEqual(new Set(["A"]));
  expect(fail).not.toHaveBeenCalled();
});
it("uses prior panel settings when no valid workspace layout is available", () => {
  localStorage.setItem("aether.ui.left", "false");
  localStorage.setItem("aether.ui.right", "true");
  localStorage.setItem("aether.sidebars.v1:test", "{");
  const { result } = renderHook(() => useSidebarState("test", vi.fn()));
  expect(result.current.left).toBe(false);
  expect(result.current.right).toBe(true);
  expect(result.current.folders.size).toBe(0);
});
