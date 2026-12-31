import { Favorites } from "../components/SidebarItems";
import { VersionHistory } from "../components/VersionHistory";
import { WorkspaceMain } from "./WorkspaceMain";
import { WorkspaceLayout } from "./WorkspaceLayout";
import { useTabLayout } from "./useTabLayout";

import { useDocumentCommands } from "./useDocumentCommands";
import { useAppShortcuts } from "./useAppShortcuts";
import { useAppCommands } from "./useAppCommands";
import { useAppearance } from "./useAppearance";
import {
  binding,
  readShortcuts,
  shortcutsKey,
  shortcutLabel,
  type Shortcuts,
  type ShortcutCommand,
} from "../workspace/shortcuts";
import { SettingsDialog } from "../components/settings/SettingsDialog";
import {
  preferencesKey,
  readPreferences,
  readStartupNote,
  startupNoteKey,
  type Preferences,
} from "../workspace/preferences";

import { t, useLocale, setLocale } from "../i18n";

import { Templates } from "../components/Templates";

import type { SharedEditors } from "../editor/sharedViews";
import { useEditorPanels } from "./useEditorPanels";
import { Inspector } from "../components/Inspector";
import { Titlebar } from "../components/Titlebar";
import { useEffect, useRef, useState } from "react";
import {
  Waypoints,
  CircleHelp,
  Command,
  FilePlus2,
  FolderOpen,
  FolderPlus,
  Settings,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Search,
} from "lucide-react";
import { FileTree } from "../explorer/FileTree";
import { EntryIconPicker } from "../components/EntryIconPicker";
import { Modal } from "../components/Modal";
import { useQuestion } from "../components/useQuestion";
import { useRenameReview } from "../components/RenameDialog";
import { useWorkspace } from "./useWorkspace";
import { api, errorMessage } from "../services/api";
import { NotePreviews } from "../services/notePreviews";
import { useKnowledge } from "../hooks/useKnowledge";
import { SearchPanel } from "../search/SearchPanel";

import { Popover } from "../components/Popover";
import { MoreHorizontal } from "lucide-react";
import { BrandMark } from "../components/BrandMark";
import { useVaultCreation } from "../components/CreateVaultDialog";
import { VaultSwitcher } from "../components/VaultSwitcher";
import { PaneResizeHandle, usePaneWidth } from "../components/PaneResizeHandle";
import type { MouseEvent } from "react";
import type { FileEntry } from "../services/api";
import { useContextMenu } from "../components/ContextMenu";
import { mediaFile } from "../services/canvasFiles";

function readFlag(name: string, fallback: boolean): boolean {
  try {
    const value = localStorage.getItem(`aether.ui.${name}`);
    return value === null ? fallback : value === "true";
  } catch {
    return fallback;
  }
}
export function App() {
  const locale = useLocale();
  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);
  const { ask, dialog } = useQuestion();
  const renameReview = useRenameReview();
  const vaultCreation = useVaultCreation();
  const app = useWorkspace(ask, renameReview.review, vaultCreation.request);
  const [iconPicker, setIconPicker] = useState<{
    vault: string;
    entry: FileEntry;
  } | null>(null);
  const groups = app.workspace.groups;
  const editorPanels = useEditorPanels(app.vault?.id, app.workspace);
  const activePanel = editorPanels.find(
    ({ visible, group }) => visible && group === groups?.focused,
  );
  const sharedEditors = useRef<SharedEditors>(new Map());
  const tabLayout = useTabLayout(app);
  const { graph, graphTab, setGraphTab, setGraph, closeGraph, toggleSplit } =
    tabLayout;
  const [preferences, setPreferences] = useState(readPreferences);
  const [shortcuts, setShortcuts] = useState(readShortcuts);
  const hotkey = (id: ShortcutCommand) => shortcutLabel(binding(shortcuts, id));
  const changeShortcuts = (next: Shortcuts) => {
    setShortcuts(next);
    try {
      localStorage.setItem(shortcutsKey, JSON.stringify(next));
    } catch {
      app.setError(t("Не удалось сохранить настройки."));
    }
  };
  const [startupNote, setStartupNote] = useState("");
  useEffect(() => {
    setStartupNote(app.vault ? readStartupNote(app.vault.id) : "");
  }, [app.vault?.id]);
  const changePreferences = (next: Preferences) => {
    setPreferences(next);
    try {
      localStorage.setItem(preferencesKey, JSON.stringify(next));
    } catch {
      app.setError(t("Не удалось сохранить настройки."));
    }
  };
  const changeStartupNote = (path: string) => {
    if (!app.vault) return;
    setStartupNote(path);
    try {
      localStorage.setItem(startupNoteKey(app.vault.id), path.trim());
    } catch {
      app.setError(t("Не удалось сохранить настройки."));
    }
  };
  const [previews] = useState(() => new NotePreviews());
  const context = useContextMenu(app.setError);
  const [dragged, setDragged] = useState<string | null>(null);
  const [rootDrop, setRootDrop] = useState(false);
  useEffect(() => {
    setDragged(null);
    setRootDrop(false);
  }, [app.vault?.id]);
  const {
    typography,
    changeTypography,
    themePreference,
    setTheme,
    palette,
    changePalette,
    density,
    changeDensity,
    dividerWidth,
    changeDividerWidth,
    theme,
  } = useAppearance(preferences, app.setError);
  const [settings, setSettings] = useState(false);
  const { left, setLeft, right, setRight } = app.sidebars;
  const [leftView, setLeftView] = useState<"explorer" | "search">("explorer");
  useEffect(() => {
    const reveal = app.sidebars.reveal;
    if (!reveal) return;
    setLeftView("explorer");
    app.setFolder(reveal.path);
    if (!reveal.path && sidebarRef.current) {
      const scroll = sidebarRef.current.querySelector(".explorer-scroll");
      if (scroll) scroll.scrollTop = 0;
      app.sidebars.finishReveal();
    }
  }, [app.sidebars.reveal]);
  const [searchCommand, setSearchCommand] = useState<{
    id: number;
    action: "clear" | "filters" | "refresh";
  } | null>(null);
  const [leftWidth, setLeftWidth] = usePaneWidth("left", 240, 180);
  const [rightWidth, setRightWidth] = usePaneWidth("right", 260, 220);
  const [formatting, setFormatting] = useState(() =>
    readFlag("formatting", false),
  );
  const [lineNumbers, setLineNumbers] = useState(() =>
    readFlag("lineNumbers", false),
  );
  const [lineWrapping, setLineWrapping] = useState(() =>
    readFlag("lineWrapping", true),
  );
  const shellRef = useRef<HTMLDivElement>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  useEffect(() => {
    try {
      for (const [key, value] of Object.entries({
        formatting,
        lineNumbers,
        lineWrapping,
      }))
        localStorage.setItem(`aether.ui.${key}`, String(value));
    } catch {
      /* Layout remains usable without persistence. */
    }
  }, [formatting, lineNumbers, lineWrapping]);
  useEffect(() => {
    if (!sidebarRef.current || typeof ResizeObserver === "undefined") return;
    const node = sidebarRef.current;
    const observer = new ResizeObserver(() =>
      shellRef.current?.style.setProperty(
        "--left-pane-actual-width",
        `${node.getBoundingClientRect().width}px`,
      ),
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [left]);
  const [paletteOpen, setPalette] = useState(false);
  const leftToggle = useRef<HTMLButtonElement>(null);
  const rightToggle = useRef<HTMLButtonElement>(null);
  const [templates, setTemplates] = useState(false);
  const documentCommands = useDocumentCommands(
    app,
    editorPanels,
    preferences.mode,
  );
  const { modeKey, mode, setMode, setTemplateCommand, format } =
    documentCommands;

  const [query, setQuery] = useState("");
  const [help, setHelp] = useState(false);
  const [stats, setStats] = useState({ words: 0, chars: 0, lines: 0 });
  const knowledge = useKnowledge(
    app.vault?.id,
    app.active?.path,
    app.active?.revision,
  );
  useEffect(() => {
    previews.update(
      app.vault?.id,
      app.workspace.tabs,
      knowledge.status?.revision ?? 0,
    );
  }, [previews, app.vault?.id, app.workspace.tabs, knowledge.status?.revision]);
  useEffect(() => {
    if (knowledge.status && !knowledge.status.running)
      app.setRefresh((n) => n + 1);
  }, [knowledge.status?.revision, knowledge.status?.running, app.setRefresh]);
  useEffect(() => {
    const text = app.active?.content ?? "";
    const timer = window.setTimeout(
      () =>
        setStats({
          words: text.match(/\S+/gu)?.length ?? 0,
          chars: text.length,
          lines: text ? text.split("\n").length : 0,
        }),
      500,
    );
    return () => window.clearTimeout(timer);
  }, [app.active?.content]);
  useAppShortcuts({
    reopen: () =>
      app.reopen((active) => {
        if (active) setGraphTab(true);
        setGraph(active);
      }),
    app,
    shortcuts,
    graph,
    mode,
    modeKey,
    closeGraph,
    setSettings,
    setLeft,
    setLeftView,
    setPalette,
    setQuery,
    setMode,
  });
  const changeLanguage = (next: "ru" | "en") => {
    if (!setLocale(next))
      app.setError(
        t(
          "Не удалось сохранить язык интерфейса. Выбор действует до закрытия приложения.",
        ),
      );
  };
  const commands = useAppCommands({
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
  });
  const matches = paletteOpen
    ? commands.filter((command) =>
        command.title.toLowerCase().includes(query.trim().toLowerCase()),
      )
    : [];
  const navigateWiki = (source: string, target: string) => {
    void app.openWiki(source, target, { newTab: !!groups });
  };
  const openFileEntry = (path: string) => {
    if (!app.vault) return;
    setGraph(false);
    if (mediaFile.test(path))
      void api
        .reveal(app.vault.id, path)
        .catch((error) => app.setError(errorMessage(error)));
    else void app.open(path);
  };
  const entryMenu = (event: MouseEvent<HTMLElement>, entry: FileEntry) => {
    if (app.busy || !app.vault) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const vault = app.vault.id;
    context.show(
      event,
      entry.isDirectory ? t("Действия с папкой") : t("Действия с файлом"),
      [
        ...(entry.isDirectory
          ? [
              {
                label: t("Новая заметка"),
                run: () => app.createQuick(entry.path),
              },
              {
                label: t("Новая доска"),
                run: () => {
                  setGraph(false);
                  return app.createCanvas(entry.path);
                },
              },
              {
                label: t("Новая папка"),
                run: () => app.createFolderQuick(entry.path),
              },
            ]
          : [{ label: t("Открыть"), run: () => openFileEntry(entry.path) }]),
        {
          label: app.sidebars.favorites.has(entry.path)
            ? t("Убрать из избранного")
            : t("Добавить в избранное"),
          run: () => app.sidebars.toggleFavorite(entry.path, entry.isDirectory),
        },
        { label: t("Переименовать"), run: () => app.setEntryEdit(entry.path) },
        {
          label: t("Выбрать значок"),
          run: () => setIconPicker({ vault, entry }),
        },
        {
          label: t("Копировать путь"),
          run: () => navigator.clipboard.writeText(entry.path),
        },
        {
          label: t("Открыть в проводнике"),
          run: () => api.reveal(vault, entry.path),
        },
        ...(entry.isDirectory
          ? [
              {
                label: t("Обновить дерево"),
                run: () => app.setRefresh((n) => n + 1),
              },
            ]
          : []),
        {
          label: t("Переместить в корзину"),
          danger: true,
          divider: true,
          run: () =>
            entry.isDirectory
              ? app.removeDirectory(entry.path)
              : app.remove(entry.path),
        },
      ],
    );
  };
  return (
    <WorkspaceLayout
      shellRef={shellRef}
      left={left}
      right={right}
      leftWidth={leftWidth}
      rightWidth={rightWidth}
      typography={typography}
      mode={mode}
      dragged={dragged}
    >
      {settings && (
        <SettingsDialog
          shortcuts={shortcuts}
          onShortcuts={changeShortcuts}
          preferences={preferences}
          onPreferences={changePreferences}
          startupNote={startupNote}
          activeNote={app.active?.path}
          setStartupNote={app.vault ? changeStartupNote : undefined}
          palette={palette}
          density={density}
          dividerWidth={dividerWidth}
          setDividerWidth={changeDividerWidth}
          setDensity={changeDensity}
          setPaletteColor={changePalette}
          typography={typography}
          setTypography={changeTypography}
          commands={commands
            .filter(({ shortcut }) => !shortcut)
            .map(({ title, shortcut }) => ({
              title,
              shortcut,
            }))}
          theme={themePreference}
          setTheme={setTheme}
          locale={locale}
          setLanguage={changeLanguage}
          formatting={formatting}
          setFormatting={setFormatting}
          lineNumbers={lineNumbers}
          setLineNumbers={setLineNumbers}
          lineWrapping={lineWrapping}
          setLineWrapping={setLineWrapping}
          onClose={() => setSettings(false)}
        />
      )}
      <Titlebar
        leading={
          <div className="chrome-brand" data-tauri-drag-region>
            <BrandMark />
            {left && (
              <span className="chrome-name" data-tauri-drag-region>
                Aether
              </span>
            )}
          </div>
        }
        onError={app.setError}
      >
        <div className="titlebar-drag-space" data-tauri-drag-region />
        <div
          className="panel-toggles"
          role="group"
          aria-label={t("Боковые панели")}
        >
          <button
            className="icon-button"
            aria-label={t("Переключить левую панель")}
            ref={leftToggle}
            aria-expanded={left}
            data-tooltip={t("Левая панель") + " · " + hotkey("sidebar")}
            onClick={() => setLeft(!left)}
          >
            {left ? <PanelLeftClose size={17} /> : <PanelLeftOpen size={17} />}
          </button>
          <button
            className="icon-button chrome-right-toggle"
            aria-label={t("Переключить правую панель")}
            ref={rightToggle}
            aria-expanded={right}
            data-tooltip={t("Связи и свойства")}
            onClick={() => setRight(!right)}
          >
            {right ? (
              <PanelRightClose size={17} />
            ) : (
              <PanelRightOpen size={17} />
            )}
          </button>
        </div>
      </Titlebar>

      <div className="workspace-shell">
        <nav className="activity-rail" aria-label={t("Панели приложения")}>
          <button
            className={
              "rail-button " + (left && leftView === "explorer" ? "active" : "")
            }
            aria-label={t("Показать проводник")}
            aria-pressed={left && leftView === "explorer"}
            data-tooltip={t("Файлы")}
            onClick={() => {
              setLeft(true);
              setLeftView("explorer");
            }}
          >
            <FolderOpen size={19} />
          </button>
          <button
            className={
              "rail-button " + (left && leftView === "search" ? "active" : "")
            }
            aria-label={t("Поиск по хранилищу")}
            aria-pressed={left && leftView === "search"}
            data-tooltip={t("Поиск") + " · " + hotkey("search")}
            onClick={() => {
              setLeft(true);
              setLeftView("search");
            }}
          >
            <Search size={19} />
          </button>
          <button
            className={`rail-button ${graph ? "active" : ""}`}
            aria-label={t("Граф связей")}
            aria-pressed={graph}
            disabled={!app.vault}
            data-tooltip={t("Граф связей")}
            onClick={() => {
              setGraphTab(true);
              setGraph(true);
            }}
          >
            <Waypoints size={19} />
          </button>
          <div className="rail-bottom">
            <button
              className="rail-button"
              aria-label={t("Справка")}
              data-tooltip={t("Справка")}
              onClick={() => setHelp(true)}
            >
              <CircleHelp size={18} />
            </button>
            <button
              className="rail-button"
              aria-label={t("Настройки")}
              data-tooltip={t("Настройки") + " · " + hotkey("settings")}
              onClick={() => setSettings(true)}
            >
              <Settings size={18} />
            </button>
            <button
              className="rail-button"
              aria-label={t("Палитра команд")}
              data-tooltip={t("Команды") + " · " + hotkey("palette")}
              onClick={() => {
                setPalette(true);
                setQuery("");
              }}
            >
              <Command size={19} />
            </button>
          </div>
        </nav>

        {left && (
          <aside className="sidebar" ref={sidebarRef}>
            <div className="sidebar-toolbar">
              <span className="sidebar-view-title">
                {leftView === "explorer" ? t("Файлы") : t("Поиск")}
              </span>
              <div className="sidebar-tools">
                {leftView === "explorer" ? (
                  <>
                    <button
                      className="icon-button"
                      aria-label={t("Новая заметка")}
                      data-tooltip={
                        t("Новая заметка") + " · " + hotkey("newNote")
                      }
                      disabled={!app.vault || app.busy}
                      onClick={() => void app.createQuick()}
                    >
                      <FilePlus2 size={16} />
                    </button>
                    <button
                      className="icon-button"
                      aria-label={t("Новая папка")}
                      data-tooltip={t("Новая папка")}
                      disabled={!app.vault || app.busy}
                      onClick={() => void app.createFolderQuick()}
                    >
                      <FolderPlus size={16} />
                    </button>
                    <Popover
                      label={t("Действия с файлами")}
                      icon={<MoreHorizontal size={17} />}
                    >
                      {" "}
                      <button
                        disabled={!app.vault || app.busy}
                        onClick={() => app.setRefresh((n) => n + 1)}
                      >
                        {t(" Обновить дерево ")}
                      </button>
                      <button
                        disabled={!app.vault}
                        onClick={() => {
                          if (app.vault)
                            void api
                              .reveal(app.vault.id)
                              .catch((error) =>
                                app.setError(errorMessage(error)),
                              );
                        }}
                      >
                        {t(" Открыть хранилище в проводнике ")}
                      </button>
                      <button
                        disabled={app.busy}
                        onClick={() => void app.choose()}
                      >
                        {t(" Открыть хранилище ")}
                      </button>
                    </Popover>
                  </>
                ) : (
                  <Popover
                    label={t("Действия поиска")}
                    icon={<MoreHorizontal size={17} />}
                  >
                    <button
                      onClick={() =>
                        setSearchCommand((previous) => ({
                          id: (previous?.id ?? 0) + 1,
                          action: "clear",
                        }))
                      }
                    >
                      {t(" Очистить запрос ")}
                    </button>
                    <button
                      onClick={() =>
                        setSearchCommand((previous) => ({
                          id: (previous?.id ?? 0) + 1,
                          action: "filters",
                        }))
                      }
                    >
                      {t(" Сбросить фильтры ")}
                    </button>
                    <button
                      onClick={() =>
                        setSearchCommand((previous) => ({
                          id: (previous?.id ?? 0) + 1,
                          action: "refresh",
                        }))
                      }
                    >
                      {t(" Обновить результаты ")}
                    </button>
                  </Popover>
                )}
              </div>
            </div>
            <div
              className="explorer-scroll"
              data-drop-root={rootDrop || undefined}
              inert={app.busy}
              onDragOver={(event) => {
                if (!dragged || leftView !== "explorer") return;
                event.preventDefault();
                event.dataTransfer.dropEffect = dragged.includes("/")
                  ? "move"
                  : "none";
                setRootDrop(dragged.includes("/"));
              }}
              onDragLeave={(event) => {
                if (
                  !event.currentTarget.contains(
                    event.relatedTarget as Node | null,
                  )
                )
                  setRootDrop(false);
              }}
              onDrop={(event) => {
                if (!dragged || leftView !== "explorer") return;
                event.preventDefault();
                if (dragged.includes("/")) void app.moveNote(dragged, "");
                setDragged(null);
                setRootDrop(false);
              }}
              onContextMenu={(event) => {
                if (leftView !== "explorer" || !app.vault) return;
                context.show(event, t("Действия проводника"), [
                  {
                    label: t("Новая заметка"),
                    run: () => app.createQuick(),
                  },
                  {
                    label: t("Новая доска"),
                    run: () => {
                      setGraph(false);
                      return app.createCanvas("");
                    },
                  },
                  {
                    label: t("Новая папка"),
                    run: () => app.createFolderQuick(),
                  },
                  {
                    label: t("Обновить дерево"),
                    divider: true,
                    run: () => app.setRefresh((n) => n + 1),
                  },
                ]);
              }}
            >
              {app.vault && leftView === "search" ? (
                <SearchPanel
                  vaultId={app.vault.id}
                  status={knowledge.status}
                  onOpen={(path) => {
                    setGraph(false);
                    void app.open(path);
                  }}
                  command={searchCommand}
                />
              ) : app.vault ? (
                <>
                  {dragged && (
                    <div className="tree-root-dropzone">
                      {t(" Переместить в корень ")}
                    </div>
                  )}
                  <Favorites
                    layout={app.sidebars}
                    onOpen={openFileEntry}
                    onFolder={app.sidebars.revealFolder}
                  />
                  <FileTree
                    key={app.vault.id}
                    vaultId={app.vault.id}
                    active={app.workspace.active}
                    refresh={app.refresh}
                    icons={app.entryIcons.icons}
                    expansion={app.sidebars}
                    onOpen={openFileEntry}
                    onFolder={app.setFolder}
                    onContext={entryMenu}
                    editPath={app.entryEdit}
                    busy={app.busy}
                    onRename={app.renameEntry}
                    onCancelRename={() => app.setEntryEdit(null)}
                    onError={app.setError}
                    dragged={dragged}
                    onDrag={(path) => {
                      setDragged(path);
                      setRootDrop(false);
                    }}
                    onMove={(path, directory) => {
                      setDragged(null);
                      setRootDrop(false);
                      void app.moveNote(path, directory);
                    }}
                  />
                </>
              ) : (
                <p className="tree-empty">{t("Выберите папку с заметками.")}</p>
              )}
            </div>
            <VaultSwitcher app={app} />
            <PaneResizeHandle
              side="left"
              width={leftWidth}
              minimum={180}
              defaultWidth={240}
              onWidth={setLeftWidth}
              onCollapse={() => {
                leftToggle.current?.focus();
                setLeft(false);
              }}
            />
          </aside>
        )}

        <WorkspaceMain
          documents={{
            app,
            editorPanels,
            commands: documentCommands,
            preferences,
            theme,
            typography,
            shortcuts,
            lineNumbers,
            lineWrapping,
            previews,
            sharedEditors: sharedEditors.current,
            ask,
            toggleSplit,
            navigateWiki,
          }}
          layout={tabLayout}
          knowledge={knowledge}
          formatting={formatting}
          setFormatting={setFormatting}
          setTemplates={setTemplates}
          setHelp={setHelp}
          stats={stats}
          hotkey={hotkey}
        />

        {right && (
          <div className="right-pane">
            <PaneResizeHandle
              side="right"
              width={rightWidth}
              minimum={220}
              defaultWidth={260}
              onWidth={setRightWidth}
              onCollapse={() => {
                rightToggle.current?.focus();
                setRight(false);
              }}
            />
            <Inspector
              app={app}
              inspection={knowledge.inspection}
              knowledgeError={knowledge.error}
            />
          </div>
        )}
      </div>

      {dialog}
      {app.historyOpen && app.active && app.vault && (
        <VersionHistory
          key={JSON.stringify([app.vault.id, app.active.path])}
          vault={app.vault.id}
          tab={app.active}
          onClose={() => app.setHistoryOpen(false)}
          onRestore={(content) => {
            app.dispatch({ type: "edit", path: app.active!.path, content });
            app.setHistoryOpen(false);
          }}
        />
      )}
      {iconPicker && iconPicker.vault === app.vault?.id && (
        <EntryIconPicker
          name={iconPicker.entry.name}
          current={app.entryIcons.icons.get(iconPicker.entry.path)}
          onClose={() => setIconPicker(null)}
          onSelect={(icon) => {
            if (
              app.entryIcons.assign(
                iconPicker.vault,
                iconPicker.entry.path,
                icon,
              )
            )
              setIconPicker(null);
          }}
        />
      )}
      {templates && app.active && app.vault && (
        <Templates
          key={`${app.vault.id}:${app.active.path}`}
          vaultId={app.vault.id}
          path={app.active.path}
          content={app.active.content}
          onClose={() => setTemplates(false)}
          onInsert={(text) => {
            if (!app.active || !app.vault || !activePanel) return;
            setMode("live");
            setTemplateCommand({
              id: Date.now(),
              text,
              path: app.active.path,
              vaultId: app.vault.id,
              slot: activePanel.slot,
            });
          }}
        />
      )}
      {vaultCreation.dialog}
      {context.menu}
      {renameReview.dialog}
      {paletteOpen && (
        <Modal title={t("Палитра команд")} onClose={() => setPalette(false)}>
          <div
            onKeyDown={(event) => {
              if (
                event.nativeEvent.isComposing ||
                event.altKey ||
                event.ctrlKey ||
                event.metaKey
              )
                return;
              const input = event.currentTarget.querySelector("input");
              const buttons = Array.from(
                event.currentTarget.querySelectorAll<HTMLButtonElement>(
                  ".command-list button:enabled",
                ),
              );
              if (event.key === "Enter" && event.target === input) {
                event.preventDefault();
                if (!event.repeat) buttons[0]?.click();
              }
              if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
              event.preventDefault();
              const index = buttons.findIndex(
                (button) => button === event.target,
              );
              const next =
                index < 0
                  ? event.key === "ArrowDown"
                    ? 0
                    : buttons.length - 1
                  : index + (event.key === "ArrowDown" ? 1 : -1);
              (buttons[next] ?? input)?.focus();
            }}
          >
            <div className="palette-search">
              <Search size={17} />
              <input
                autoFocus
                placeholder={t("Введите название команды\u2026")}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label={t("Поиск команды")}
              />
            </div>
            <div className="command-list">
              {!matches.length && <p role="status">{t("Совпадений нет")}</p>}
              {matches.map((command) => (
                <button
                  key={command.title}
                  disabled={!command.enabled || app.busy}
                  onClick={() => {
                    setPalette(false);
                    command.action();
                  }}
                >
                  <span>{command.title}</span>
                  <kbd>{command.shortcut}</kbd>
                </button>
              ))}
            </div>
          </div>
        </Modal>
      )}
      {help && (
        <Modal title={t("Быстрый старт")} onClose={() => setHelp(false)}>
          <p className="modal-description">
            {t(
              " Откройте папку с Markdown-файлами или создайте пустую папку в системном диалоге. Заметки сохраняются по Ctrl+S. Несохранённые черновики резервируются локально через 700 мс после ввода. ",
            )}
          </p>
          <div className="shortcut-list">
            {[
              [t("Открыть хранилище"), hotkey("openVault")],
              [t("Создать хранилище"), hotkey("newVault")],
              [t("Новая заметка"), hotkey("newNote")],
              [t("Сохранить"), hotkey("save")],
              [t("Закрыть вкладку"), hotkey("close")],
              [t("Открыть закрытую вкладку"), hotkey("reopen")],
              [t("Палитра команд"), hotkey("palette")],
              [t("Поиск в заметке"), hotkey("find")],
              [t("Замена"), "Ctrl H"],
              [t("Чтение / Live Preview"), hotkey("reading")],
              [t("Жирный / курсив"), hotkey("bold") + " / " + hotkey("italic")],
              [t("Отмена / повтор"), hotkey("undo") + " / " + hotkey("redo")],
            ].map(([label, shortcut]) => (
              <div key={label}>
                <span>{label}</span>
                <kbd>{shortcut}</kbd>
              </div>
            ))}
          </div>
          <p className="modal-description">
            {t(
              " Source Mode · Ctrl+щелчок по [[wiki-ссылке]] открывает заметку. Поиск по хранилищу \u2014 Ctrl+Shift+F. Backlinks, теги и свойства находятся справа. Режимы исходника, Live Preview и чтения переключаются над заметкой. ",
            )}
          </p>
        </Modal>
      )}
    </WorkspaceLayout>
  );
}
