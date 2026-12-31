import { type Shortcuts } from "../workspace/shortcuts";
import { type Preferences } from "../workspace/preferences";
import { t } from "../i18n";
import type { SharedEditors } from "../editor/sharedViews";
import { useEditorPanels } from "./useEditorPanels";
import { GroupDocumentToolbar } from "../components/GroupDocumentToolbar";
import { lazy, Suspense } from "react";
import { LoaderCircle } from "lucide-react";
import { ImageDocument } from "../components/ImageDocument";
import { useWorkspace } from "./useWorkspace";
import { NotePreviews } from "../services/notePreviews";
import { NoteTitle } from "../components/NoteTitle";
import { CanvasDocument } from "./CanvasDocument";
import type { DocumentCommands } from "./useDocumentCommands";
import type { Typography } from "../workspace/typography";
import type { Ask } from "./workspaceTypes";
interface Props {
  app: ReturnType<typeof useWorkspace>;
  editorPanels: ReturnType<typeof useEditorPanels>;
  commands: DocumentCommands;
  preferences: Preferences;
  theme: string;
  typography: Typography;
  shortcuts: Shortcuts;
  lineNumbers: boolean;
  lineWrapping: boolean;
  previews: NotePreviews;
  sharedEditors: SharedEditors;
  ask: Ask;
  toggleSplit: () => void;
  navigateWiki: (source: string, target: string) => void;
}
const ReadingView = lazy(() =>
  import("../reading/ReadingView").then((m) => ({ default: m.ReadingView })),
);
const MarkdownEditor = lazy(() =>
  import("../editor/MarkdownEditor").then((m) => ({
    default: m.MarkdownEditor,
  })),
);
export function DocumentPanels({
  app,
  editorPanels,
  preferences,
  theme,
  typography,
  shortcuts,
  lineNumbers,
  lineWrapping,
  previews,
  sharedEditors,
  ask,
  toggleSplit,
  navigateWiki,
  commands,
}: Props) {
  const groups = app.workspace.groups;
  const {
    noteModes,
    setNoteModes,
    templateCommand,
    propertyHistory,
    propertyFocus,
    propertyCommand,
    openPropertiesSource,
    taskCommand,
    setFormatState,
    formatCommand,
    changeProperty,
    changePropertyHistory,
    setTaskCommand,
  } = commands;
  return (
    <Suspense
      fallback={
        <div className="tree-loading">
          <LoaderCircle size={16} className="spin" />
          {t(" Загрузка редактора\u2026 ")}
        </div>
      }
    >
      {editorPanels.map(({ tab, group, slot, visible }) => {
        const tabModeKey = JSON.stringify([app.vault?.id, tab.path, slot]);
        const tabMode = noteModes.get(tabModeKey) ?? preferences.mode;
        const focused = visible && group === groups?.focused;
        const focusPanel = () => {
          if (visible && group && group !== groups?.focused)
            app.dispatch({ type: "focusGroup", group });
        };
        return (
          <div
            className="editor-tab-panel"
            role="tabpanel"
            aria-label={tab.path}
            hidden={!visible}
            style={
              groups
                ? {
                    gridColumn: group === "secondary" ? 3 : 1,
                    gridRow: 2,
                  }
                : undefined
            }
            data-pane-active={focused}
            onFocusCapture={focusPanel}
            onPointerDownCapture={focusPanel}
            key={JSON.stringify([app.vault?.id, tab.path, slot])}
          >
            {groups && (
              <GroupDocumentToolbar
                onFolder={app.sidebars.revealFolder}
                tab={tab}
                active={focused}
                busy={app.busy}
                mode={tabMode}
                onMode={(next) =>
                  setNoteModes((previous) =>
                    new Map(previous).set(tabModeKey, next),
                  )
                }
                onSave={() => void app.save(tab.path)}
                onClose={toggleSplit}
              />
            )}
            {/\.canvas$/i.test(tab.path) ? (
              <CanvasDocument
                app={app}
                tab={tab}
                theme={theme}
                previews={previews}
                shortcuts={shortcuts}
                preferences={preferences}
                sharedEditors={sharedEditors}
                ask={ask}
                navigateWiki={navigateWiki}
              />
            ) : tab.kind === "image" && app.vault ? (
              <ImageDocument
                vaultId={app.vault.id}
                path={tab.path}
                onError={app.setError}
              />
            ) : (
              <>
                <NoteTitle
                  focusRequest={
                    focused && app.titleFocus?.path === tab.path
                      ? app.titleFocus.id
                      : undefined
                  }
                  path={tab.path}
                  disabled={app.busy}
                  rename={app.rename}
                  onError={app.setError}
                />
                <div
                  className="editor-host"
                  data-note-editor
                  hidden={tabMode === "reading"}
                >
                  <MarkdownEditor
                    viewKey={tabModeKey}
                    focused={focused && tabMode !== "reading"}
                    sharedEditors={sharedEditors}
                    shortcuts={shortcuts}
                    templateCommand={
                      templateCommand?.slot === slot &&
                      templateCommand.path === tab.path &&
                      templateCommand.vaultId === app.vault?.id
                        ? templateCommand
                        : null
                    }
                    propertyHistory={
                      propertyHistory?.slot === slot &&
                      propertyHistory.path === tab.path &&
                      propertyHistory.vaultId === app.vault?.id
                        ? propertyHistory
                        : null
                    }
                    onPropertiesSource={() =>
                      openPropertiesSource(tab.path, slot)
                    }
                    propertyFocus={
                      propertyFocus?.slot === slot &&
                      propertyFocus.path === tab.path &&
                      propertyFocus.vaultId === app.vault?.id
                        ? propertyFocus.id
                        : undefined
                    }
                    propertyCommand={
                      propertyCommand?.slot === slot &&
                      propertyCommand.path === tab.path &&
                      propertyCommand.vaultId === app.vault?.id
                        ? propertyCommand
                        : null
                    }
                    previews={previews}
                    onNavigate={(source, target) =>
                      navigateWiki(source, target)
                    }
                    taskCommand={
                      taskCommand?.slot === slot &&
                      taskCommand.path === tab.path &&
                      taskCommand.vaultId === app.vault?.id
                        ? taskCommand
                        : null
                    }
                    onAttachmentsImported={() =>
                      app.setRefresh((value) => value + 1)
                    }
                    onFormatsChange={(formats) => {
                      if (!focused) return;
                      setFormatState((previous) =>
                        previous.path === tab.path &&
                        previous.formats.join() === formats.join()
                          ? previous
                          : { path: tab.path, formats },
                      );
                    }}
                    typography={typography}
                    showLineNumbers={lineNumbers}
                    lineWrapping={lineWrapping}
                    codeAutoIndent={preferences.codeAutoIndent}
                    indentWidth={preferences.indentWidth}
                    visible={tabMode !== "reading" && visible}
                    theme={theme}
                    onError={app.setError}
                    live={tabMode === "live"}
                    vaultId={app.vault?.id}
                    path={tab.path}
                    command={
                      formatCommand?.slot === slot &&
                      formatCommand.path === tab.path
                        ? formatCommand
                        : null
                    }
                    ready={!app.busy && tabMode !== "reading" && focused}
                    navigation={
                      focused &&
                      app.navigation?.path === tab.path &&
                      app.navigation.group === group
                        ? app.navigation
                        : null
                    }
                    content={tab.content}
                    onChange={(content) =>
                      app.dispatch({
                        type: "edit",
                        path: tab.path,
                        content,
                      })
                    }
                    onSave={() => void app.save(tab.path)}
                    onWikiLink={(target) => navigateWiki(tab.path, target)}
                  />
                </div>
                {tabMode === "reading" && visible && app.vault && (
                  <ReadingView
                    onProperty={changeProperty(tab.path, slot)}
                    onPropertyHistory={(redo) =>
                      changePropertyHistory(tab.path, slot, redo)
                    }
                    onPropertiesSource={() =>
                      openPropertiesSource(tab.path, slot)
                    }
                    previews={previews}
                    onNavigate={(source, target) =>
                      navigateWiki(source, target)
                    }
                    onTask={(node, snapshot) =>
                      setTaskCommand((previous) => ({
                        id: (previous?.id ?? 0) + 1,
                        vaultId: app.vault!.id,
                        path: tab.path,
                        slot,
                        node,
                        snapshot,
                      }))
                    }
                    theme={theme}
                    vaultId={app.vault.id}
                    path={tab.path}
                    content={tab.content}
                    navigation={
                      focused &&
                      app.navigation?.path === tab.path &&
                      app.navigation.group === group
                        ? app.navigation
                        : null
                    }
                    onWiki={(target) => navigateWiki(tab.path, target)}
                    onError={app.setError}
                  />
                )}
              </>
            )}
          </div>
        );
      })}
    </Suspense>
  );
}
