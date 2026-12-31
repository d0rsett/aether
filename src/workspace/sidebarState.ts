import { useCallback, useEffect, useState, type SetStateAction } from "react";
import { t } from "../i18n";

interface SidebarState {
  vault?: string;
  left: boolean;
  right: boolean;
  folders: Set<string>;
  active?: string | null;
}

const key = (vault: string) => "aether.sidebars.v1:" + vault;

function readState(vault?: string): SidebarState {
  const state: SidebarState = {
    vault,
    left: true,
    right: false,
    folders: new Set(),
  };
  try {
    state.left = localStorage.getItem("aether.ui.left") !== "false";
    state.right = localStorage.getItem("aether.ui.right") === "true";
    if (vault) {
      const saved = JSON.parse(localStorage.getItem(key(vault)) ?? "null");
      if (typeof saved?.active === "string") state.active = saved.active;
      if (typeof saved?.left === "boolean") state.left = saved.left;
      if (typeof saved?.right === "boolean") state.right = saved.right;
      if (Array.isArray(saved?.folders))
        for (const path of saved.folders)
          if (typeof path === "string" && path) state.folders.add(path);
    }
  } catch {
    /* Use defaults if storage is unavailable or malformed. */
  }
  return state;
}

export function useSidebarState(
  vault: string | undefined,
  onError: (message: string) => void,
  active?: string | null,
) {
  const [state, setState] = useState(() => readState(vault));
  if (state.vault !== vault) setState(readState(vault));
  else if (active !== undefined && state.active !== active) {
    const folders = new Set(state.folders);
    if (active)
      for (let i = active.indexOf("/"); i >= 0; i = active.indexOf("/", i + 1))
        folders.add(active.slice(0, i));
    setState({ ...state, active, folders });
  }
  useEffect(() => {
    if (!state.vault) return;
    const { left, right, folders } = state;
    try {
      localStorage.setItem(
        key(state.vault),
        JSON.stringify({
          left,
          right,
          active: state.active,
          folders: [...folders],
        }),
      );
    } catch {
      onError(t("Не удалось сохранить настройки."));
    }
  }, [state, onError]);
  const toggleFolder = useCallback(
    (path: string, expanded: boolean) => {
      setState((current) => {
        if (current.vault !== vault || current.folders.has(path) === expanded)
          return current;
        const folders = new Set(current.folders);
        if (expanded) folders.add(path);
        else folders.delete(path);
        return { ...current, folders };
      });
    },
    [vault],
  );
  function remapFolders(id: string, from: string, to: string | null) {
    setState((current) => {
      if (current.vault !== id) return current;
      const folders = new Set(current.folders);
      for (const path of current.folders) {
        if (path !== from && !path.startsWith(from + "/")) continue;
        folders.delete(path);
        if (to !== null) folders.add(to + path.slice(from.length));
      }
      return { ...current, folders };
    });
  }
  function setPanel(side: "left" | "right", value: SetStateAction<boolean>) {
    setState((current) => ({
      ...current,
      [side]: typeof value === "function" ? value(current[side]) : value,
    }));
  }
  return {
    ...state,
    toggleFolder,
    remapFolders,
    setLeft: (value: SetStateAction<boolean>) => setPanel("left", value),
    setRight: (value: SetStateAction<boolean>) => setPanel("right", value),
  };
}
