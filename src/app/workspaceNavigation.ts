import type { Dispatch, SetStateAction, RefObject } from "react";
import { t } from "../i18n";
import { api } from "../services/api";
import { markdownFile } from "../services/canvasFiles";
import { imageExtension } from "../services/images";
import { readPreferences } from "../workspace/preferences";
import { dirty, type Action } from "../workspace/model";
import { groupFor, otherGroup, type GroupId } from "../workspace/groups";
import type {
  Ask,
  WorkspaceSnapshot,
  WorkspaceTask,
  NavigationRequest,
  TitleFocus,
} from "./workspaceTypes";
interface NavigationContext {
  pins?: ReadonlySet<string>;
  rememberClosed?: (path: string, group?: GroupId) => void;
  getCurrent: () => WorkspaceSnapshot;
  task: WorkspaceTask;
  dispatch: Dispatch<Action>;
  ask: Ask;
  navigationId: RefObject<number>;
  setNavigation: (value: NavigationRequest | null) => void;
  setRefresh: Dispatch<SetStateAction<number>>;
  setTitleFocus: Dispatch<SetStateAction<TitleFocus | null>>;
}
export function createWorkspaceNavigation({
  pins,
  rememberClosed,
  getCurrent,
  task,
  dispatch,
  ask,
  navigationId,
  setNavigation,
  setRefresh,
  setTitleFocus,
}: NavigationContext) {
  const open = (
    path: string,
    background = false,
    anchor?: string,
    options?: { group?: GroupId },
  ) =>
    task(async () => {
      const current = getCurrent();
      if (!current.vault) return;
      const group = options?.group;
      const existing = current.workspace.tabs.find((tab) => tab.path === path);
      if (existing) {
        if (!background)
          dispatch(
            group
              ? { type: "activateGroupTab", path, group }
              : { type: "activate", path },
          );
      } else if (imageExtension(path)) {
        dispatch({ type: "openImage", path });
        return;
      }
      const note = existing ?? (await api.read(current.vault.id, path));
      if (getCurrent().vault?.id !== current.vault.id) return;
      if (!existing) dispatch({ type: "open", note, background, group });
      const navigationGroup = current.workspace.groups
        ? (group ??
          groupFor(current.workspace.groups, path) ??
          current.workspace.groups.focused)
        : undefined;
      if (anchor) {
        const location = await api.locateAnchor(
          current.vault.id,
          path,
          note.content,
          anchor,
        );
        if (
          getCurrent().vault?.id !== current.vault.id ||
          (existing &&
            !getCurrent().workspace.tabs.some((tab) => tab.path === path)) ||
          getCurrent().workspace.tabs.some(
            (tab) => tab.path === path && tab.content !== note.content,
          )
        )
          return;
        setNavigation({
          ...location,
          path,
          group: navigationGroup,
          id: ++navigationId.current,
        });
      }
    });

  const openCardEditor = async (path: string) => {
    const current = getCurrent();
    if (!current.vault || !markdownFile.test(path)) return false;
    if (current.workspace.tabs.some((tab) => tab.path === path)) return true;
    return task(async () => {
      const note = await api.read(current.vault!.id, path);
      if (getCurrent().vault?.id === current.vault?.id)
        dispatch({ type: "open", note, background: true });
    });
  };

  const close = (path: string, group?: GroupId) =>
    task(async () => {
      if (pins?.has(path)) return;
      const groups = getCurrent().workspace.groups;
      if (group && groups?.[otherGroup(group)].tabs.includes(path)) {
        rememberClosed?.(path, group);
        dispatch({ type: "closeGroupTab", path, group });
        return;
      }
      const tab = getCurrent().workspace.tabs.find((t) => t.path === path);
      if (
        tab &&
        dirty(tab) &&
        (await ask({
          title: t("Закрыть несохранённую заметку?"),
          description: t(
            "Изменения этой вкладки будут отброшены. Чтобы сохранить их, отмените действие и нажмите Ctrl+S.",
          ),
          label: t("Отбросить изменения"),
          dangerous: true,
        })) === null
      )
        return;
      if (
        tab &&
        getCurrent().workspace.tabs.find((item) => item.path === path)
          ?.content !== tab.content
      )
        throw new Error(
          t("Заметка изменилась во время подтверждения. Закройте её ещё раз."),
        );
      if (tab) rememberClosed?.(path, group);
      dispatch({ type: "close", path });
    });

  const closeMany = (paths: string[], group?: GroupId, after?: () => void) =>
    task(async () => {
      const { workspace } = getCurrent();
      const targets = paths.filter(
        (path) =>
          !pins?.has(path) && workspace.tabs.some((tab) => tab.path === path),
      );
      const shared = (path: string) =>
        group && workspace.groups?.[otherGroup(group)].tabs.includes(path);
      const affected = workspace.tabs.filter(
        (tab) => targets.includes(tab.path) && !shared(tab.path),
      );
      const drafts = affected.filter(dirty);
      if (
        drafts.length &&
        (await ask({
          title: t("Закрыть несохранённые вкладки?"),
          description:
            t("Будут отброшены изменения в заметках: ") +
            drafts.map((tab) => tab.path).join(", "),
          label: t("Отбросить изменения"),
          dangerous: true,
        })) === null
      )
        return;
      if (
        affected.some(
          (tab) =>
            getCurrent().workspace.tabs.find((item) => item.path === tab.path)
              ?.content !== tab.content,
        )
      )
        throw new Error(
          t("Заметка изменилась во время подтверждения. Закройте её ещё раз."),
        );
      for (const path of targets) {
        rememberClosed?.(path, group);
        dispatch(
          group && shared(path)
            ? { type: "closeGroupTab", path, group }
            : { type: "close", path },
        );
      }
      after?.();
    });
  const editTitle = (path = getCurrent().workspace.active) =>
    task(async () => {
      const current = getCurrent().vault;
      if (!current || !path) return;
      if (getCurrent().workspace.tabs.some((tab) => tab.path === path))
        dispatch({ type: "activate", path });
      else dispatch({ type: "open", note: await api.read(current.id, path) });
      setTitleFocus((previous) => ({ path, id: (previous?.id ?? 0) + 1 }));
    });

  const openWiki = (
    source: string,
    target: string,
    options?: { newTab?: boolean },
  ) =>
    task(async () => {
      const current = getCurrent().vault;
      if (!current) return;
      const groups = getCurrent().workspace.groups;
      const previous = getCurrent().workspace.active;
      const reuse =
        !options?.newTab &&
        readPreferences().links === "current" &&
        previous &&
        !pins?.has(previous) &&
        previous;
      const resolution = await api.resolve(current.id, source, target);
      if (getCurrent().vault?.id !== current.id) return;
      if (resolution.path) {
        const existing = getCurrent().workspace.tabs.find(
          (tab) => tab.path === resolution.path,
        );
        const note = existing ?? (await api.read(current.id, resolution.path));
        if (getCurrent().vault?.id !== current.id) return;
        if (reuse)
          dispatch({
            type: "openInTab",
            previous: reuse,
            note,
          });
        else if (existing)
          dispatch({ type: "activate", path: resolution.path });
        else dispatch({ type: "open", note });
        const hash = target.indexOf("#");
        if (hash >= 0) {
          const location = await api.locateAnchor(
            current.id,
            note.path,
            note.content,
            target.slice(hash + 1),
          );
          if (
            getCurrent().vault?.id !== current.id ||
            (existing &&
              !getCurrent().workspace.tabs.some(
                (tab) => tab.path === note.path,
              )) ||
            getCurrent().workspace.tabs.some(
              (tab) => tab.path === note.path && tab.content !== note.content,
            )
          )
            return;
          setNavigation({
            ...location,
            path: note.path,
            group: groups
              ? (groupFor(groups, note.path) ?? groups.focused)
              : undefined,
            id: ++navigationId.current,
          });
        }
        return;
      }
      if (resolution.status === "ambiguous")
        throw new Error(
          t`Неоднозначная ссылка. Укажите полный путь: ${resolution.candidates.join(", ")}`,
        );
      if (!resolution.createPath)
        throw new Error(
          t(
            "Ссылка выходит за пределы хранилища или содержит недопустимый путь.",
          ),
        );
      const name = await ask({
        title: t("Создать связанную заметку?"),
        description: t`Заметка «${target}» пока не существует.`,
        initial: resolution.createPath,
        label: t("Создать"),
      });
      if (name === null || getCurrent().vault?.id !== current.id) return;
      const note = await api.create(current.id, name.trim());
      if (getCurrent().vault?.id !== current.id) return;
      dispatch(
        reuse
          ? { type: "openInTab", previous: reuse, note }
          : { type: "open", note },
      );
      setRefresh((n) => n + 1);
    });
  return { open, openWiki, openCardEditor, close, closeMany, editTitle };
}
