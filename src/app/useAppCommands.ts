import { capabilities } from "../services/environment";
import { t, useLocale } from "../i18n";
import type { ShortcutCommand } from "../workspace/shortcuts";
import type { Mode } from "../components/WorkspaceChrome";
import type { ThemePreference } from "../workspace/theme";
import type { FormatCommand } from "../editor/enhancements";
import type { useWorkspace } from "./useWorkspace";
interface Options {
  app: ReturnType<typeof useWorkspace>;
  graphTab: boolean;
  mode: Mode;
  hotkey: (id: ShortcutCommand) => string;
  toggleSplit: () => void;
  setSettings: (value: boolean) => void;
  setGraphTab: (value: boolean) => void;
  setGraph: (value: boolean) => void;
  changeLanguage: (value: "ru" | "en") => void;
  setTemplates: (value: boolean) => void;
  setFormatting: (value: boolean) => void;
  formatting: boolean;
  setLineNumbers: (value: boolean) => void;
  lineNumbers: boolean;
  setRight: (value: boolean) => void;
  right: boolean;
  format: (type: FormatCommand) => void;
  setMode: (value: Mode) => void;
  setLeft: (value: boolean) => void;
  setLeftView: (value: "explorer" | "search") => void;
  setTheme: (value: ThemePreference) => void;
  theme: string;
}
export function useAppCommands({
  app,
  graphTab,
  mode,
  hotkey,
  toggleSplit,
  setSettings,
  setGraphTab,
  setGraph,
  changeLanguage,
  setTemplates,
  setFormatting,
  formatting,
  setLineNumbers,
  lineNumbers,
  setRight,
  right,
  format,
  setMode,
  setLeft,
  setLeftView,
  setTheme,
  theme,
}: Options) {
  useLocale();
  const groups = app.workspace.groups;
  const commands = [
    {
      title: t("История версий синхронизации"),
      shortcut: "",
      action: () => void app.listSyncHistory(),
      enabled:
        capabilities.nativeWindow && !!app.vault && !app.busy && !app.syncBusy,
    },
    {
      title: t("Конфликты синхронизации"),
      shortcut: "",
      action: () => void app.listSyncConflicts(),
      enabled:
        capabilities.nativeWindow && !!app.vault && !app.busy && !app.syncBusy,
    },
    {
      title: t("Обменять заметку с сервером"),
      shortcut: "",
      action: () => void app.synchronize(),
      enabled:
        capabilities.nativeWindow && !!app.active && !app.busy && !app.syncBusy,
    },
    {
      title: t("Обменять файлы и папки с сервером"),
      shortcut: "",
      action: () => void app.synchronizeFiles(),
      enabled:
        capabilities.nativeWindow && !!app.vault && !app.busy && !app.syncBusy,
    },
    {
      title: t("Предпросмотр объединения папок"),
      shortcut: "",
      action: () => void app.previewFolderMerge(),
      enabled:
        capabilities.nativeWindow && !!app.vault && !app.busy && !app.syncBusy,
    },
    {
      title: t("Разделить рабочую область"),
      shortcut: "",
      enabled:
        !!groups ||
        !!app.active ||
        app.workspace.tabs.length + Number(graphTab) > 1,
      action: toggleSplit,
    },
    {
      title: t("Настройки"),
      shortcut: hotkey("settings"),
      enabled: true,
      action: () => setSettings(true),
    },
    {
      title: t("Граф связей"),
      shortcut: "",
      enabled: !!app.vault,
      action: () => {
        setGraphTab(true);
        setGraph(true);
      },
    },
    {
      title: "Language: English",
      shortcut: "",
      enabled: true,
      action: () => changeLanguage("en"),
    },
    {
      title: "Язык: Русский",
      shortcut: "",
      enabled: true,
      action: () => changeLanguage("ru"),
    },
    {
      title: t("Вставить шаблон"),
      shortcut: "",
      enabled: !!app.active,
      action: () => setTemplates(true),
    },
    {
      title: t("Создать хранилище"),
      shortcut: hotkey("newVault"),
      action: () => void app.createVault(),
      enabled: capabilities.localVaultPicker,
    },
    {
      title: t("Панель форматирования"),
      shortcut: "",
      action: () => setFormatting(!formatting),
      enabled: !!app.active,
    },
    {
      title: t("Номера строк"),
      shortcut: "",
      action: () => setLineNumbers(!lineNumbers),
      enabled: !!app.active,
    },
    {
      title: t("Связи и свойства"),
      shortcut: "",
      action: () => setRight(!right),
      enabled: true,
    },
    ...(
      [
        { type: "bold", label: t("Жирный") },
        { type: "italic", label: t("Курсив") },
        {
          type: "heading",
          label: t("Заголовок"),
        },
        { type: "code", label: t("Код") },
        { type: "quote", label: t("Цитата") },
        { type: "list", label: t("Список") },
        { type: "link", label: t("Wiki-ссылка") },
      ] as const
    ).map((item) => ({
      title: t`Форматирование: ${item.label}`,
      shortcut: "",
      action: () => format(item.type),
      enabled: !!app.active && mode !== "reading",
    })),
    ...(
      [
        {
          key: "source",
          title: t("Исходный Markdown"),
        },
        { key: "live", title: "Live Preview" },
        {
          key: "reading",
          title: t("Режим чтения"),
        },
      ] as const
    ).map((item) => ({
      title: item.title,
      shortcut: item.key === "reading" ? hotkey("reading") : "",
      action: () => setMode(item.key),
      enabled: !!app.active,
    })),
    {
      title: app.renameState?.pending
        ? t("Восстановить переименование")
        : t("Отменить переименование"),
      shortcut: "",
      action: () => void app.undoRename(),
      enabled: !!app.renameState,
    },
    {
      title: t("Поиск по хранилищу"),
      shortcut: hotkey("search"),
      action: () => {
        setLeft(true);
        setLeftView("search");
      },
      enabled: !!app.vault,
    },
    {
      title: t("Открыть хранилище"),
      shortcut: hotkey("openVault"),
      action: () => void app.choose(),
      enabled: capabilities.localVaultPicker,
    },
    {
      title: t("Новая доска"),
      shortcut: "",
      enabled: !!app.vault,
      action: () => {
        setGraph(false);
        void app.createCanvas();
      },
    },
    {
      title: t("Новая заметка"),
      shortcut: hotkey("newNote"),
      action: () => void app.createQuick(),
      enabled: !!app.vault,
    },
    {
      title: t("Создать папку"),
      shortcut: "",
      action: () => void app.createFolderQuick(),
      enabled: !!app.vault,
    },
    {
      title: t("Сохранить заметку"),
      shortcut: hotkey("save"),
      action: () => void app.save(),
      enabled: !!(app.active || app.activeCanvas),
    },
    {
      title: t("Переименовать заметку"),
      shortcut: "",
      action: () => void app.editTitle(),
      enabled: !!app.active,
    },
    {
      title: t("Предпросмотр переименования"),
      shortcut: "",
      action: () => void app.rename(),
      enabled: !!app.active,
    },
    {
      title: t("Сохранить копию"),
      shortcut: "",
      action: () => void app.create(false, true),
      enabled: !!app.active,
    },
    {
      title: t("Перечитать с диска"),
      shortcut: "",
      action: () => void app.reload(),
      enabled: !!app.active,
    },
    {
      title: t("Переключить тему"),
      shortcut: "",
      action: () => setTheme(theme === "dark" ? "light" : "dark"),
      enabled: true,
    },
  ];
  return commands;
}
