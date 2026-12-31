import { useCallback, useEffect, useState, type SetStateAction } from "react";
import { t } from "../i18n";

export const defaultSections = ["incoming", "outgoing", "attachments"];
export function moveItem<T>(items: T[], from: number, to: number) {
  if (
    from < 0 ||
    to < 0 ||
    from >= items.length ||
    to >= items.length ||
    from === to
  )
    return items;
  const result = items.slice();
  result.splice(to, 0, ...result.splice(from, 1));
  return result;
}
interface SidebarState {
  pins: Set<string>;
  favorites: Map<string, boolean>;
  sections: string[];
  reveal?: { path: string };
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
    pins: new Set(),
    favorites: new Map(),
    sections: defaultSections,
  };
  try {
    state.left = localStorage.getItem("aether.ui.left") !== "false";
    state.right = localStorage.getItem("aether.ui.right") === "true";
    if (vault) {
      const saved = JSON.parse(localStorage.getItem(key(vault)) ?? "null");
      if (Array.isArray(saved?.pins))
        for (const path of saved.pins)
          if (typeof path === "string" && path) state.pins.add(path);
      if (Array.isArray(saved?.favorites))
        for (const pair of saved.favorites)
          if (
            Array.isArray(pair) &&
            typeof pair[0] === "string" &&
            typeof pair[1] === "boolean"
          )
            state.favorites.set(pair[0], pair[1]);
      if (
        Array.isArray(saved?.sections) &&
        saved.sections.length === defaultSections.length &&
        defaultSections.every((id) => saved.sections.includes(id))
      )
        state.sections = saved.sections;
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
          pins: [...state.pins],
          favorites: [...state.favorites],
          sections: state.sections,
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
  function remapFolders(
    id: string,
    from: string,
    to: string | null,
    directory = true,
  ) {
    setState((current) => {
      if (current.vault !== id) return current;
      const folders = new Set(current.folders);
      const mapped = (path: string) =>
        path === from || (directory && path.startsWith(from + "/"))
          ? to === null
            ? null
            : to + path.slice(from.length)
          : path;
      const favorites = new Map<string, boolean>();
      for (const [path, folder] of current.favorites) {
        const dest = mapped(path);
        if (dest) favorites.set(dest, folder);
      }
      const pins = new Set<string>();
      for (const path of current.pins) {
        const dest = mapped(path);
        if (dest) pins.add(dest);
      }
      if (directory)
        for (const path of current.folders) {
          if (path !== from && !path.startsWith(from + "/")) continue;
          folders.delete(path);
          if (to !== null) folders.add(to + path.slice(from.length));
        }
      return { ...current, folders, pins, favorites, reveal: undefined };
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
    finishReveal() {
      setState((current) =>
        current.reveal ? { ...current, reveal: undefined } : current,
      );
    },
    togglePin(path: string) {
      setState((current) => {
        const pins = new Set(current.pins);
        if (!pins.delete(path)) pins.add(path);
        return { ...current, pins };
      });
    },
    toggleFavorite(path: string, folder: boolean) {
      setState((current) => {
        const favorites = new Map(current.favorites);
        if (!favorites.delete(path)) favorites.set(path, folder);
        return { ...current, favorites };
      });
    },
    reorder(section: boolean, from: string, to: string) {
      setState((current) => {
        if (section)
          return {
            ...current,
            sections: moveItem(
              current.sections,
              current.sections.indexOf(from),
              current.sections.indexOf(to),
            ),
          };
        const paths = [...current.favorites.keys()];
        return {
          ...current,
          favorites: new Map(
            moveItem(
              [...current.favorites],
              paths.indexOf(from),
              paths.indexOf(to),
            ),
          ),
        };
      });
    },
    revealFolder(path: string) {
      setState((current) => {
        const folders = new Set(current.folders);
        for (let p = path; p; p = p.slice(0, Math.max(0, p.lastIndexOf("/"))))
          folders.add(p);
        return { ...current, left: true, folders, reveal: { path } };
      });
    },
    toggleFolder,
    remapFolders,
    setLeft: (value: SetStateAction<boolean>) => setPanel("left", value),
    setRight: (value: SetStateAction<boolean>) => setPanel("right", value),
  };
}
