import { useTabLayout } from "./useTabLayout";
import { DocumentPanels } from "./DocumentPanels";

import { type ShortcutCommand } from "../workspace/shortcuts";

import { readRecent } from "../workspace/preferences";
import { titleOf } from "../workspace/model";
import { KnowledgeGraph } from "../graph/KnowledgeGraph";
import { t, useLocale } from "../i18n";
import { Welcome } from "../components/Welcome";
import { FormattingToolbar } from "../components/FormattingToolbar";

import { graphTabPath } from "../workspace/groups";

import { Info, X } from "lucide-react";

import { desktop } from "../services/api";

import { useKnowledge } from "../hooks/useKnowledge";

import { NoteHeader, WorkspaceTabs } from "../components/WorkspaceChrome";

import { useLayoutEffect, useRef, useState, type ComponentProps } from "react";
interface Props {
  documents: ComponentProps<typeof DocumentPanels>;
  layout: ReturnType<typeof useTabLayout>;
  knowledge: ReturnType<typeof useKnowledge>;
  formatting: boolean;
  setFormatting: (value: boolean) => void;
  setTemplates: (value: boolean) => void;
  setHelp: (value: boolean) => void;
  stats: { words: number; chars: number; lines: number };
  hotkey: (id: ShortcutCommand) => string;
}
export function WorkspaceMain({
  documents,
  layout,
  knowledge,
  formatting,
  setFormatting,
  setTemplates,
  setHelp,
  stats,
  hotkey,
}: Props) {
  const locale = useLocale();
  const { app, preferences } = documents;
  const groups = app.workspace.groups;
  const divider = useRef<HTMLDivElement>(null);
  const [minimumShare, setMinimumShare] = useState(20);
  const split = !!groups;
  useLayoutEffect(() => {
    const handle = divider.current;
    const area = handle?.parentElement;
    if (!handle || !area || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const available = area.clientWidth - handle.offsetWidth;
      if (available > 0)
        setMinimumShare(
          Math.min(50, Math.max(20, Math.ceil(22000 / available))),
        );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    observer.observe(handle);
    return () => observer.disconnect();
  }, [split]);
  const clampShare = (value: number) =>
    Math.min(100 - minimumShare, Math.max(minimumShare, value));
  const share = clampShare(groups?.ratio ?? 50);
  const { mode, setMode, formatState, format } = documents.commands;
  const {
    draggedTab,
    dropGroup,
    setDropGroup,
    dragTab,
    graph,
    graphTab,
    graphPosition,
    setGraphPosition,
    setGraph,
    closeGraph,
    focusGraph,
    moveTab,
    splitTab,
    toggleSplit,
    tabDropDestination,
    setSingleGraph,
  } = layout;
  return (
    <main
      className="main-pane"
      data-group-drag={!!draggedTab || undefined}
      onDragOverCapture={(event) => {
        if (!draggedTab || draggedTab.vault !== app.vault?.id || app.busy)
          return;
        if (
          event.target instanceof Element &&
          event.target.closest(".workspace-tabs")
        ) {
          setDropGroup(null);
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = "move";
        const rect = event.currentTarget.getBoundingClientRect();
        const destination = tabDropDestination(event.clientX, rect);
        event.dataTransfer.dropEffect = destination ? "move" : "none";
        setDropGroup(destination);
      }}
      onDragLeave={(event) => {
        if (
          !(event.relatedTarget instanceof Node) ||
          !event.currentTarget.contains(event.relatedTarget)
        )
          setDropGroup(null);
      }}
      onDropCapture={(event) => {
        if (!draggedTab || draggedTab.vault !== app.vault?.id || app.busy)
          return;
        if (
          event.target instanceof Element &&
          event.target.closest(".workspace-tabs")
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        const rect = event.currentTarget.getBoundingClientRect();
        const destination = tabDropDestination(event.clientX, rect);
        if (destination) moveTab(draggedTab.path, destination);
        else dragTab(null);
      }}
    >
      {dropGroup && draggedTab && (
        <div
          className="workspace-group-drop"
          data-side={dropGroup}
          style={{
            left: dropGroup === "primary" ? 0 : `${groups?.ratio ?? 50}%`,
            width: `${dropGroup === "primary" ? (groups?.ratio ?? 50) : 100 - (groups?.ratio ?? 50)}%`,
          }}
          aria-hidden="true"
        />
      )}
      <div className="single-workspace-tabs" hidden={!!groups}>
        <WorkspaceTabs
          sharedDrag={draggedTab}
          onDragTab={dragTab}
          split={
            app.vault
              ? {
                  active: false,
                  disabled:
                    !app.active &&
                    app.workspace.tabs.length + Number(graphTab) < 2,
                  toggle: toggleSplit,
                  open: splitTab,
                }
              : undefined
          }
          showTabList={preferences.tabList}
          closeShortcut={hotkey("close")}
          app={app}
          graph={
            graphTab
              ? {
                  active: graph,
                  position: graphPosition,
                  onReorder: setGraphPosition,
                  onActivate: () => setGraph(true),
                  onClose: closeGraph,
                }
              : undefined
          }
          onActivateNote={() => setGraph(false)}
        />
      </div>

      <div className="graph-workspace-content">
        {app.renameState?.pending && (
          <div className="banner error" role="alert">
            <Info size={16} />
            <span>
              {t(" Обнаружено незавершённое переименование: ")}
              {app.renameState.from} → {app.renameState.to}
              {t(". Затронутые файлы защищены от записи. ")}
            </span>
            <button disabled={app.busy} onClick={() => void app.undoRename()}>
              {t(" Восстановить ")}
            </button>
          </div>
        )}
        {app.error && (
          <div className="banner error" role="alert">
            <Info size={16} />
            <span>{t(app.error)}</span>
            {(app.active || app.activeCanvas) && (
              <button
                onClick={() => void app.create(false, true)}
                disabled={app.busy}
              >
                {t(" Сохранить копию ")}
              </button>
            )}
            <button
              className="icon-button"
              aria-label={t("Скрыть ошибку")}
              onClick={() => app.setError("")}
            >
              <X size={15} />
            </button>
          </div>
        )}
        {!desktop && (
          <div className="banner preview">
            <Info size={15} />
            <span>
              {t(" Предпросмотр интерфейса. Работа с файлами доступна через")}{" "}
              <code>npm run tauri dev</code>.
            </span>
          </div>
        )}

        {app.active ||
        app.activeImage ||
        app.activeCanvas ||
        graph ||
        groups ? (
          <>
            {!app.activeCanvas && !groups && !graph ? (
              <NoteHeader
                app={app}
                mode={mode}
                setMode={setMode}
                saveShortcut={hotkey("save")}
                readingShortcut={hotkey("reading")}
              />
            ) : null}
            {app.active && !graph && formatting && mode !== "reading" && (
              <FormattingToolbar
                onTemplates={() => setTemplates(true)}
                active={
                  formatState.path === app.active.path
                    ? formatState.formats
                    : []
                }
                disabled={app.busy}
                onFormat={format}
                onClose={() => setFormatting(false)}
              />
            )}
            <div
              className={
                groups ? "document-area split-documents" : "document-area"
              }
              style={
                groups
                  ? {
                      gridTemplateColumns: `minmax(0, ${share}fr) var(--workspace-divider-width, 1px) minmax(0, ${100 - share}fr)`,
                    }
                  : undefined
              }
              inert={app.busy}
            >
              {groups &&
                (["primary", "secondary"] as const).map((id) => {
                  const group = groups[id];
                  const groupHasGraph =
                    group.tabs.includes(graphTabPath) && graphTab;
                  return (
                    <div
                      className="group-tab-strip"
                      key={id}
                      data-focused={groups.focused === id}
                      style={{
                        gridColumn: id === "primary" ? 1 : 3,
                        gridRow: 1,
                      }}
                    >
                      <WorkspaceTabs
                        groupLabel={t(
                          id === "primary"
                            ? "Вкладки левой группы"
                            : "Вкладки правой группы",
                        )}
                        app={{
                          ...app,
                          close: (path) => app.close(path, id),
                          closeMany: (paths, _group, after) =>
                            app.closeMany(paths, id, after),
                          workspace: {
                            tabs: group.tabs.flatMap((path) =>
                              app.workspace.tabs.filter(
                                (tab) => tab.path === path,
                              ),
                            ),
                            active:
                              group.active === graphTabPath
                                ? null
                                : group.active,
                          },
                        }}
                        showTabList={preferences.tabList}
                        closeShortcut={hotkey("close")}
                        sharedDrag={draggedTab}
                        onDragTab={(path) => dragTab(path, id)}
                        onMoveTab={(path, target, after) =>
                          moveTab(path, id, target, after)
                        }
                        onActivateTab={(path) => {
                          setSingleGraph(path === graphTabPath);
                          app.dispatch({
                            type: "activateGroupTab",
                            path,
                            group: id,
                          });
                        }}
                        onCreateTab={() => {
                          app.dispatch({ type: "focusGroup", group: id });
                          void app.createQuick();
                        }}
                        split={{
                          active: true,
                          toggle: toggleSplit,
                          open: (path) => splitTab(path, id),
                        }}
                        graph={
                          groupHasGraph
                            ? {
                                active: group.active === graphTabPath,
                                position: group.tabs.indexOf(graphTabPath),
                                onReorder: () => undefined,
                                onActivate: () => setGraph(true),
                                onClose: closeGraph,
                              }
                            : undefined
                        }
                      />
                    </div>
                  );
                })}
              {groups && (
                <div
                  className="split-divider"
                  ref={divider}
                  role="separator"
                  tabIndex={0}
                  aria-label={t("Ширина панелей")}
                  aria-orientation="vertical"
                  aria-valuemin={minimumShare}
                  aria-valuemax={100 - minimumShare}
                  aria-valuenow={share}
                  onPointerDown={(event) =>
                    event.currentTarget.setPointerCapture(event.pointerId)
                  }
                  data-tooltip={t("Двойной щелчок: равная ширина панелей")}
                  onDoubleClick={() =>
                    app.dispatch({ type: "resizeGroups", ratio: 50 })
                  }
                  onPointerUp={(event) => {
                    if (event.currentTarget.hasPointerCapture(event.pointerId))
                      event.currentTarget.releasePointerCapture(
                        event.pointerId,
                      );
                  }}
                  onPointerCancel={(event) => {
                    if (event.currentTarget.hasPointerCapture(event.pointerId))
                      event.currentTarget.releasePointerCapture(
                        event.pointerId,
                      );
                  }}
                  onPointerMove={(event) => {
                    if (!event.currentTarget.hasPointerCapture(event.pointerId))
                      return;
                    const rect =
                      event.currentTarget.parentElement!.getBoundingClientRect();
                    const ratio = clampShare(
                      ((event.clientX - rect.left) / rect.width) * 100,
                    );
                    if (ratio === share) return;
                    app.dispatch({
                      type: "resizeGroups",
                      ratio,
                    });
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
                      return;
                    event.preventDefault();
                    const ratio = clampShare(
                      share + (event.key === "ArrowLeft" ? -5 : 5),
                    );
                    if (ratio !== share)
                      app.dispatch({ type: "resizeGroups", ratio });
                  }}
                />
              )}

              <DocumentPanels {...documents} />
              {graphTab && app.vault && (
                <div
                  className="graph-tab-content"
                  data-grouped={!!groups || undefined}
                  hidden={
                    groups
                      ? ![
                          groups.primary.active,
                          groups.secondary.active,
                        ].includes(graphTabPath)
                      : !graph
                  }
                  style={
                    groups
                      ? {
                          gridColumn: groups.secondary.tabs.includes(
                            graphTabPath,
                          )
                            ? 3
                            : 1,
                          gridRow: 2,
                        }
                      : undefined
                  }
                  onPointerDownCapture={focusGraph}
                  onFocusCapture={focusGraph}
                >
                  <KnowledgeGraph
                    key={app.vault.id}
                    vaultId={app.vault.id}
                    revision={knowledge.status?.revision ?? 0}
                    indexRunning={!knowledge.status || knowledge.status.running}
                    visible={
                      groups
                        ? [
                            groups.primary.active,
                            groups.secondary.active,
                          ].includes(graphTabPath)
                        : graph
                    }
                    onOpenBackground={(path) => {
                      void app.open(path, true);
                    }}
                    active={app.active?.path}
                    onClose={closeGraph}
                    onOpen={(path) => {
                      setGraph(false);
                      void app.open(path);
                    }}
                  />
                </div>
              )}
            </div>
          </>
        ) : app.vault && preferences.startup === "recent" && !app.busy ? (
          <section className="recent-start" aria-label={t("Недавние файлы")}>
            <h2>{t("Недавние файлы")}</h2>
            {[
              ...new Set([
                ...readRecent(app.vault.id),
                ...app.workspace.tabs.map((tab) => tab.path),
              ]),
            ]
              .slice(0, 20)
              .map((path) => (
                <button
                  className="search-hit"
                  key={path}
                  onClick={() => void app.open(path)}
                >
                  <strong>{titleOf(path)}</strong>
                  <small>{path}</small>
                </button>
              ))}
            <button
              className="button secondary"
              onClick={() => void app.createQuick()}
            >
              {t("Новая заметка")}
            </button>
          </section>
        ) : (
          <Welcome app={app} onHelp={() => setHelp(true)} />
        )}
        <footer className="status-bar">
          <div>
            {app.busy && <span>{t("Выполняется операция\u2026")}</span>}
            {app.notice && (
              <button
                className="status-notice"
                data-tooltip={t(app.notice)}
                onClick={() => app.setNotice("")}
              >
                {t(app.notice)}
              </button>
            )}
          </div>
          <div>
            {app.active && (
              <>
                <span>
                  {stats.words.toLocaleString(locale)}
                  {t(" слов")}
                </span>
                <span>
                  {stats.chars.toLocaleString(locale)}
                  {t(" символов")}
                </span>
              </>
            )}
          </div>
        </footer>
      </div>
    </main>
  );
}
