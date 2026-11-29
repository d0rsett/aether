import { useState, useEffect, useRef } from "react";
import { t } from "../i18n";
import type { Mode } from "../components/WorkspaceChrome";
import type { PropertyApply } from "../components/properties/InlineProperties";
import type { PropertyCommand } from "../editor/properties";
import type { FormatCommand } from "../editor/enhancements";
import type { RenderNode } from "../services/api";
import type { useEditorPanels } from "./useEditorPanels";
import type { useWorkspace } from "./useWorkspace";
export function useDocumentCommands(
  app: ReturnType<typeof useWorkspace>,
  editorPanels: ReturnType<typeof useEditorPanels>,
  defaultMode: Mode,
) {
  const groups = app.workspace.groups;
  const activePanel = editorPanels.find(
    ({ visible, group }) => visible && group === groups?.focused,
  );
  const [templateCommand, setTemplateCommand] = useState<{
    id: number;
    text: string;
    path: string;
    vaultId: string;
    slot: number;
  } | null>(null);
  const [noteModes, setNoteModes] = useState<Map<string, Mode>>(
    () => new Map(),
  );
  const modeKey = JSON.stringify([
    app.vault?.id,
    app.workspace.active,
    activePanel?.slot,
  ]);
  const mode = noteModes.get(modeKey) ?? defaultMode;
  const setMode = (next: Mode) => {
    setNoteModes((previous) => new Map(previous).set(modeKey, next));
  };
  useEffect(() => {
    const open = new Set(
      editorPanels.map(({ tab, slot }) =>
        JSON.stringify([app.vault?.id, tab.path, slot]),
      ),
    );
    setNoteModes((previous) => {
      const retained = [...previous].filter(([key]) => open.has(key));
      return retained.length === previous.size ? previous : new Map(retained);
    });
  }, [app.vault?.id, app.workspace.tabs, groups]);
  const [propertyCommand, setPropertyCommand] = useState<
    | (PropertyCommand & {
        path: string;
        vaultId: string;
        slot: number;
      })
    | null
  >(null);
  const propertyId = useRef(0);
  const [propertyHistory, setPropertyHistory] = useState<{
    id: number;
    path: string;
    vaultId: string;
    redo: boolean;
    slot: number;
  } | null>(null);
  const [propertyFocus, setPropertyFocus] = useState<{
    id: number;
    path: string;
    vaultId: string;
    slot: number;
  } | null>(null);
  useEffect(
    () => setPropertyFocus(null),
    [app.vault?.id, app.workspace.active],
  );
  useEffect(
    () => setPropertyCommand(null),
    [app.vault?.id, app.workspace.active],
  );
  useEffect(
    () => setPropertyHistory(null),
    [app.vault?.id, app.workspace.active],
  );
  const [taskCommand, setTaskCommand] = useState<{
    id: number;
    vaultId: string;
    path: string;
    node: RenderNode;
    snapshot: string;
    slot: number;
  } | null>(null);
  useEffect(() => setTaskCommand(null), [app.vault?.id, app.workspace.active]);
  const [formatCommand, setFormatCommand] = useState<{
    id: number;
    type: FormatCommand;
    path: string;
    slot: number;
  } | null>(null);
  const formatId = useRef(0);
  const [formatState, setFormatState] = useState<{
    path: string;
    formats: FormatCommand[];
  }>({ path: "", formats: [] });
  const format = (type: FormatCommand) => {
    if (app.active && activePanel)
      setFormatCommand({
        id: ++formatId.current,
        type,
        path: app.active.path,
        slot: activePanel.slot,
      });
  };
  const openPropertiesSource = (path: string, slot: number) => {
    if (!app.vault) return;
    const key = JSON.stringify([app.vault.id, path, slot]);
    setNoteModes((previous) => new Map(previous).set(key, "source"));
    setPropertyFocus({
      id: ++propertyId.current,
      path,
      slot,
      vaultId: app.vault.id,
    });
  };
  const changeProperty =
    (path: string, slot: number): PropertyApply =>
    (action, expected, done) => {
      if (!app.vault) {
        done(t("Откройте заметку заново."));
        return;
      }
      setPropertyCommand({
        id: ++propertyId.current,
        path,
        slot,
        vaultId: app.vault.id,
        action,
        expected,
        done,
      });
    };
  const changePropertyHistory = (path: string, slot: number, redo: boolean) => {
    if (!app.vault) return;
    setPropertyHistory({
      id: ++propertyId.current,
      path,
      slot,
      vaultId: app.vault.id,
      redo,
    });
  };
  return {
    noteModes,
    setNoteModes,
    modeKey,
    mode,
    setMode,
    templateCommand,
    setTemplateCommand,
    propertyCommand,
    propertyHistory,
    propertyFocus,
    taskCommand,
    setTaskCommand,
    formatCommand,
    formatState,
    setFormatState,
    format,
    openPropertiesSource,
    changeProperty,
    changePropertyHistory,
  };
}
export type DocumentCommands = ReturnType<typeof useDocumentCommands>;
