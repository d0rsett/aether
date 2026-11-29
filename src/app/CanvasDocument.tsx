import { lazy } from "react";
import { CanvasBoard } from "../canvas/CanvasBoard";
import { t } from "../i18n";
import { api, errorMessage } from "../services/api";
import { markdownFile } from "../services/canvasFiles";
import { imageExtension } from "../services/images";
import type { NotePreviews } from "../services/notePreviews";
import type { SharedEditors } from "../editor/sharedViews";
import type { Tab } from "../workspace/model";
import type { Preferences } from "../workspace/preferences";
import type { Shortcuts } from "../workspace/shortcuts";
import type { Ask } from "./workspaceTypes";
import type { useWorkspace } from "./useWorkspace";

const MarkdownEditor = lazy(() =>
  import("../editor/MarkdownEditor").then((module) => ({
    default: module.MarkdownEditor,
  })),
);
type Controller = Pick<
  ReturnType<typeof useWorkspace>,
  | "vault"
  | "workspace"
  | "refresh"
  | "dispatch"
  | "setError"
  | "openCardEditor"
  | "reload"
  | "busy"
  | "save"
  | "convertCard"
  | "importCanvasFiles"
  | "openWiki"
  | "open"
>;
interface Props {
  app: Controller;
  tab: Tab;
  theme: string;
  previews: NotePreviews;
  shortcuts: Shortcuts;
  preferences: Pick<Preferences, "codeAutoIndent" | "indentWidth">;
  sharedEditors: SharedEditors;
  ask: Ask;
  navigateWiki: (source: string, target: string) => void;
}

export function CanvasDocument({
  app,
  tab,
  theme,
  previews,
  shortcuts,
  preferences,
  sharedEditors,
  ask,
  navigateWiki,
}: Props) {
  return (
    <CanvasBoard
      onSave={() => void app.save(tab.path)}
      onReload={() => void app.reload(tab.path)}
      saving={app.busy}
      shortcuts={shortcuts}
      content={tab.content}
      refresh={app.refresh}
      files={
        app.vault
          ? {
              context: {
                vaultId: app.vault.id,
                path: tab.path,
                theme,
                previews,
                onWiki: (target) => navigateWiki(tab.path, target),
                onNavigate: (source, target) => navigateWiki(source, target),
                onError: app.setError,
              },
              edit: app.openCardEditor,
              saveNote: (path) => void app.save(path),
              convert: app.convertCard,
              importFiles: (files) => app.importCanvasFiles(tab.path, files),
              requestUrl: (initial) =>
                ask({
                  title: t("Адрес веб-страницы"),
                  initial: initial ?? "https://",
                  label: t("Сохранить"),
                }),
              editor: (path) => {
                const note = app.workspace.tabs.find(
                  (item) => item.path === path,
                );
                if (!note || !app.vault) return null;
                return (
                  <div
                    className="canvas-note-editor"
                    data-canvas-note-editor={path}
                  >
                    <MarkdownEditor
                      sharedEditors={sharedEditors}
                      content={note.content}
                      vaultId={app.vault.id}
                      path={path}
                      live
                      theme={theme}
                      previews={previews}
                      shortcuts={shortcuts}
                      codeAutoIndent={preferences.codeAutoIndent}
                      indentWidth={preferences.indentWidth}
                      onChange={(content) =>
                        app.dispatch({
                          type: "edit",
                          path,
                          content,
                        })
                      }
                      onSave={() => void app.save(path)}
                      onWikiLink={(target) => void app.openWiki(path, target)}
                      onError={app.setError}
                    />
                  </div>
                );
              },
              open: (path, subpath) => {
                if (markdownFile.test(path) && subpath)
                  void app.open(path, false, subpath.slice(1));
                else if (
                  markdownFile.test(path) ||
                  imageExtension(path) ||
                  /\.canvas$/i.test(path)
                )
                  void app.open(path);
                else if (app.vault)
                  void api
                    .reveal(app.vault.id, path)
                    .catch((error) => app.setError(errorMessage(error)));
              },
            }
          : undefined
      }
      onChange={(content) =>
        app.dispatch({
          type: "edit",
          path: tab.path,
          content,
        })
      }
    />
  );
}
