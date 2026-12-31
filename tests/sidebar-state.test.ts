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

it("keeps pinned tabs, favorites and inspector order local to each vault", () => {
  const fail = vi.fn();
  const { result, rerender } = renderHook(
    (id: string) => useSidebarState(id, fail),
    { initialProps: "vault" },
  );
  act(() => {
    result.current.toggleFavorite("Docs", true);
    result.current.toggleFavorite("Docs/Intro.md", false);
    result.current.togglePin("Docs/Intro.md");
    result.current.reorder(false, "Docs/Intro.md", "Docs");
    result.current.reorder(true, "attachments", "incoming");
    result.current.remapFolders("vault", "Docs", "Guides");
  });
  rerender("another");
  expect(result.current.pins.size).toBe(0);
  expect(result.current.favorites.size).toBe(0);
  expect(result.current.sections[0]).toBe("incoming");
  rerender("vault");
  expect([...result.current.favorites]).toEqual([
    ["Guides/Intro.md", false],
    ["Guides", true],
  ]);
  expect([...result.current.pins]).toEqual(["Guides/Intro.md"]);
  expect(result.current.sections[0]).toBe("attachments");
  act(() =>
    result.current.remapFolders(
      "vault",
      "Guides/Intro.md",
      "Guides/Start.md",
      false,
    ),
  );
  expect([...result.current.pins]).toEqual(["Guides/Start.md"]);
  act(() => result.current.remapFolders("vault", "Guides", null));
  expect(result.current.pins.size + result.current.favorites.size).toBe(0);
  expect(fail).not.toHaveBeenCalled();
});
