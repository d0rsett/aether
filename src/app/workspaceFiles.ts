import { noteHistory } from "../workspace/noteHistory";
import {
  useRef,
  useEffect,
  type Dispatch,
  type SetStateAction,
  type RefObject,
} from "react";
import { t } from "../i18n";
import { api, desktop, type Note, type VaultInfo } from "../services/api";
import {
  dirty,
  type Tab,
  type Workspace,
  type Action,
} from "../workspace/model";
import type { useEntryIcons } from "../workspace/entryIconStorage";
import { attachmentBase64 } from "../services/attachmentUploads";
import { markdownFile } from "../services/canvasFiles";
import { imageExtension } from "../services/images";
import { readPreferences } from "../workspace/preferences";
import type {
  Ask,
  WorkspaceSnapshot,
  WorkspaceTask,
  TitleFocus,
} from "./workspaceTypes";
interface FileContext {
  getCurrent: () => WorkspaceSnapshot;
  task: WorkspaceTask;
  dispatch: Dispatch<Action>;
  ask: Ask;
  remapEntries: ReturnType<typeof useEntryIcons>["remap"];
  folder: string;
  vault: VaultInfo | null;
  workspace: Workspace;
  busy: boolean;
  activeCanvas: Tab | undefined;
  running: RefObject<boolean>;
  setError: (message: string) => void;
  setNotice: (message: string) => void;
  setRefresh: Dispatch<SetStateAction<number>>;
  setFolder: Dispatch<SetStateAction<string>>;
  setEntryEdit: (path: string | null) => void;
  setTitleFocus: Dispatch<SetStateAction<TitleFocus | null>>;
}
export function useWorkspaceFiles({
  getCurrent,
  task,
  dispatch,
  ask,
  remapEntries,
  folder,
  vault,
  activeCanvas,
  running,
  setError,
  setNotice,
  setRefresh,
  setFolder,
  setEntryEdit,
  setTitleFocus,
}: FileContext) {
  // A second explicit save can arrive while the previous write is still being
  // acknowledged. Only queue the text captured by the shortcut, never later edits.
  const saving = useRef<{
    vault: string;
    path: string;
    requested: string;
    done: Promise<boolean>;
  } | null>(null);
  const save = (path = getCurrent().workspace.active) => {
    const { vault: current, workspace: state } = getCurrent();
    const tab = state.tabs.find((item) => item.path === path);
    if (!current || !tab || tab.kind === "image") return Promise.resolve(false);
    const pending = saving.current;
    if (pending && pending.vault === current.id && pending.path === tab.path) {
      pending.requested = tab.content;
      return pending.done;
    }
    if (!dirty(tab)) return Promise.resolve(true);
    const job = {
      vault: current.id,
      path: tab.path,
      requested: tab.content,
      done: Promise.resolve(false),
    };
    job.done = task(async () => {
      saving.current = job;
      setError("");
      let previous = tab.savedContent;
      let revision = tab.revision;
      try {
        while (job.requested !== previous) {
          const content = job.requested;
          revision = await api.save(current.id, tab.path, content, revision);
          dispatch({ type: "saved", path: tab.path, content, revision });
          if (markdownFile.test(tab.path)) {
            void noteHistory(current.id, tab.path, previous).catch(() =>
              setError(
                t("Заметка сохранена, но записать историю версий не удалось."),
              ),
            );
          }
          previous = content;
        }
        setNotice(t("Изменения сохранены на диск."));
      } finally {
        saving.current = null;
      }
    }, markdownFile.test(tab.path));
    return job.done;
  };

  useEffect(() => {
    if (!desktop || !vault || !activeCanvas) return;
    const path = activeCanvas.path;
    let disposed = false;
    let reading = false;
    const check = async () => {
      const tab = getCurrent().workspace.tabs.find(
        (item) => item.path === path,
      );
      if (!tab || reading || running.current) return;
      reading = true;
      try {
        const disk = await api.read(vault.id, path);
        if (
          disposed ||
          running.current ||
          getCurrent().vault?.id !== vault.id ||
          getCurrent().workspace.tabs.find((item) => item.path === path) !==
            tab ||
          disk.revision === tab.revision
        )
          return;
        if (dirty(tab)) {
          setError(
            t("Доска изменена на диске. Перечитайте её или сохраните копию."),
          );
        } else dispatch({ type: "replace", path, note: disk });
      } catch {
        // A deleted or inaccessible file is reported on Save or Reload.
      } finally {
        reading = false;
      }
    };
    const timer = window.setInterval(() => void check(), 2000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [vault, activeCanvas?.path]);

  const convertCard = async (content: string) => {
    let path: string | undefined;
    await task(async () => {
      const current = getCurrent();
      if (!current.vault) return;
      const parent = current.workspace.active
        ?.split("/")
        .slice(0, -1)
        .join("/");
      const name = await ask({
        title: t("Преобразовать в заметку"),
        initial: `${parent ? parent + "/" : ""}${t("Без названия")}.md`,
        label: t("Создать"),
      });
      if (!name?.trim()) return;
      const destination = markdownFile.test(name.trim())
        ? name.trim()
        : name.trim() + ".md";
      path = (await api.create(current.vault.id, destination, content)).path;
      setRefresh((value) => value + 1);
    });
    return path;
  };
  const importCanvasFiles = async (path: string, files: File[]) => {
    let imported: string[] = [];
    await task(async () => {
      const current = getCurrent();
      if (
        !current.vault ||
        !current.workspace.tabs.some((tab) => tab.path === path)
      )
        return;
      if (
        files.length > 20 ||
        files.reduce((total, file) => total + file.size, 0) > 50 * 1024 * 1024
      )
        throw new Error(
          t("За один раз можно вставить до 20 файлов общим размером до 50 МБ."),
        );
      for (const file of files) {
        const limit = imageExtension(file.name) ? 8 : 25;
        if (file.size > limit * 1024 * 1024)
          throw new Error(t`${file.name}: размер превышает ${limit} МБ.`);
      }
      const uploads = await Promise.all(
        files.map(async (file) => ({
          name: file.name,
          data: await attachmentBase64(file),
        })),
      );
      const folder = readPreferences().attachmentFolder;
      imported = (
        await api.importAttachments(
          current.vault.id,
          path,
          uploads,
          false,
          typeof folder === "string" ? { folder } : undefined,
        )
      ).map((file) => file.path);
      setRefresh((value) => value + 1);
    });
    return imported;
  };
  const create = (directory = false, copy = false, parent = folder) =>
    task(async () => {
      const current = getCurrent().vault;
      if (!current) return;
      const tab = getCurrent().workspace.tabs.find(
        (t) => t.path === getCurrent().workspace.active,
      );
      const canvasCopy = copy && tab && /\.canvas$/i.test(tab.path);
      const prefix = parent ? `${parent}/` : "";
      const name = await ask({
        title: directory
          ? t("Новая папка")
          : copy
            ? t("Сохранить копию")
            : t("Новая заметка"),
        description: t(
          "Путь относительно хранилища. Родительская папка должна существовать.",
        ),
        initial: directory
          ? t`${prefix}Новая папка`
          : `${prefix}${copy ? t("Копия") : t("Без названия")}${canvasCopy ? ".canvas" : ".md"}`,
        label: t("Создать"),
      });
      if (name === null) return;
      if (!name.trim()) throw new Error(t("Укажите имя."));
      if (directory) {
        await api.mkdir(current.id, name.trim());
      } else {
        const createFile = canvasCopy ? api.createCanvas : api.create;
        const note = await createFile(
          current.id,
          name.trim(),
          copy ? (tab?.content ?? "") : "",
        );
        dispatch({ type: "open", note });
      }
      setRefresh((n) => n + 1);
    });
  const createCanvas = (parent = folder) =>
    task(async () => {
      const current = getCurrent().vault;
      if (!current) return;
      const entries = await api.list(current.id, parent);
      const used = new Set(entries.map((entry) => entry.name.toLowerCase()));
      for (let index = 0; index < 10000; index++) {
        const name = t("Без названия") + (index ? " " + index : "") + ".canvas";
        if (used.has(name.toLowerCase())) continue;
        const path = (parent ? parent + "/" : "") + name;
        let note: Note;
        try {
          note = await api.createCanvas(
            current.id,
            path,
            '{ "nodes": [], "edges": [] }\n',
          );
        } catch (error) {
          if (
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === "AlreadyExists"
          )
            continue;
          throw error;
        }
        dispatch({ type: "open", note });
        setFolder(parent);
        setEntryEdit(note.path);
        setRefresh((n) => n + 1);
        return;
      }
      throw new Error(t("Укажите имя."));
    });
  const createFolderQuick = (parent = "") =>
    task(async () => {
      const current = getCurrent().vault;
      if (!current) return;
      const entries = await api.list(current.id, parent);
      const used = new Set(entries.map((entry) => entry.name.toLowerCase()));
      for (let index = 0; index < 10000; index++) {
        const name = t`Новая папка${index ? ` ${index}` : ""}`;
        if (used.has(name.toLowerCase())) continue;
        const path = (parent ? `${parent}/` : "") + name;
        try {
          await api.mkdir(current.id, path);
        } catch (error) {
          if (
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === "AlreadyExists"
          )
            continue;
          throw error;
        }
        setFolder(path);
        setEntryEdit(path);
        setRefresh((n) => n + 1);
        return;
      }
      throw new Error(t("Не удалось подобрать свободное имя папки."));
    });
  const createQuick = (parent = "") =>
    task(async () => {
      const current = getCurrent().vault;
      if (!current) return;
      const entries = await api.list(current.id, parent);
      const used = new Set(entries.map((entry) => entry.name.toLowerCase()));
      for (let index = 0; index < 10000; index++) {
        const name = t`Новая заметка${index ? ` ${index}` : ""}.md`;
        if (used.has(name.toLowerCase())) continue;
        const path = (parent ? `${parent}/` : "") + name;
        try {
          const note = await api.create(current.id, path);
          dispatch({ type: "open", note });
          setRefresh((n) => n + 1);
          setTitleFocus((previous) => ({
            path: note.path,
            id: (previous?.id ?? 0) + 1,
          }));
          return;
        } catch (error) {
          if (
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === "AlreadyExists"
          )
            continue;
          throw error;
        }
      }
      throw new Error(t("Не удалось подобрать свободное имя заметки."));
    });
  const remove = (targetPath?: string) =>
    task(async () => {
      const current = getCurrent().vault;
      const selectedPath = targetPath ?? getCurrent().workspace.active;
      const tab = getCurrent().workspace.tabs.find(
        (t) => t.path === selectedPath,
      );
      if (!current || !selectedPath) return;
      if (tab && dirty(tab))
        throw new Error(
          t(
            "Сохраните изменения перед удалением или закройте вкладку, отбросив их.",
          ),
        );
      const revision =
        tab?.revision ||
        (markdownFile.test(selectedPath)
          ? (await api.read(current.id, selectedPath)).revision
          : await api.assetRevision(current.id, selectedPath));
      if (
        (await ask({
          title: t(
            /\.canvas$/i.test(selectedPath)
              ? "Переместить доску в корзину?"
              : markdownFile.test(selectedPath)
                ? "Переместить заметку в корзину?"
                : "Переместить файл в корзину?",
          ),
          description: t`${selectedPath} будет сохранена в .aether/trash внутри хранилища.`,
          label: t("В корзину"),
          dangerous: true,
        })) === null
      )
        return;
      const path = await api.trash(current.id, selectedPath, revision);
      remapEntries(current.id, selectedPath, null, false);
      dispatch({ type: "close", path: selectedPath });
      setNotice(t`Файл перемещён в ${path}`);
      setRefresh((n) => n + 1);
    });
  const reload = (path = getCurrent().workspace.active) =>
    task(async () => {
      const current = getCurrent().vault;
      const tab = getCurrent().workspace.tabs.find((t) => t.path === path);
      if (!current || !tab || tab.kind === "image") return;
      if (
        dirty(tab) &&
        (await ask({
          title: t("Загрузить версию с диска?"),
          description: t(
            "Несохранённый текст будет заменён. Перед этим можно сохранить копию.",
          ),
          label: t("Перечитать"),
          dangerous: true,
        })) === null
      )
        return;
      const note: Note = await api.read(current.id, tab.path);
      dispatch({ type: "replace", path: tab.path, note });
    });
  const removeDirectory = (path: string) =>
    task(async () => {
      const current = getCurrent().vault;
      if (!current) return;
      const prefix = `${path}/`;
      const requireClean = () => {
        if (
          getCurrent().workspace.tabs.some(
            (tab) => tab.path.startsWith(prefix) && dirty(tab),
          )
        )
          throw new Error(
            t(
              "Сохраните изменения в заметках папки или закройте их, отбросив изменения, перед удалением.",
            ),
          );
      };
      requireClean();
      if (
        (await ask({
          title: t("Переместить папку в корзину?"),
          description: t`${path} со всем содержимым будет сохранена в .aether/trash внутри хранилища.`,
          label: t("В корзину"),
          dangerous: true,
        })) === null
      )
        return;
      requireClean();
      const result = await api.trashDirectory(current.id, path);
      remapEntries(current.id, path, null, true);
      for (const tab of getCurrent().workspace.tabs)
        if (tab.path.startsWith(prefix))
          dispatch({ type: "closeIfClean", path: tab.path });
      if (
        getCurrent().workspace.tabs.some(
          (tab) => tab.path.startsWith(prefix) && dirty(tab),
        )
      )
        setError(
          t(
            "Папка перемещена в корзину. Новые изменения оставлены в открытых черновиках; сохраните их как копии.",
          ),
        );
      setFolder((previous) =>
        previous === path || previous.startsWith(prefix) ? "" : previous,
      );
      setEntryEdit(null);
      setRefresh((n) => n + 1);
      setNotice(t`Папка сохранена в ${result.trash}`);
    });
  return {
    save,
    convertCard,
    importCanvasFiles,
    create,
    createCanvas,
    createFolderQuick,
    createQuick,
    remove,
    reload,
    removeDirectory,
  };
}
