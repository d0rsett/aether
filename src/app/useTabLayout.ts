import { useState, useEffect, useRef } from "react";
import { t } from "../i18n";
import { readGraphTab, writeGraphTab } from "../workspace/graphStorage";
import {
  graphTabPath,
  groupFor,
  otherGroup,
  type GroupId,
} from "../workspace/groups";
import { markdownFile } from "../services/canvasFiles";
import type { useWorkspace } from "./useWorkspace";
export function useTabLayout(app: ReturnType<typeof useWorkspace>) {
  const groups = app.workspace.groups;
  const [draggedTab, setDraggedTab] = useState<{
    path: string;
    vault: string | undefined;
    from?: GroupId;
  } | null>(null);
  const [dropGroup, setDropGroup] = useState<GroupId | null>(null);
  const dragTab = (path: string | null, from?: GroupId) => {
    setDraggedTab(path ? { path, vault: app.vault?.id, from } : null);
    setDropGroup(null);
  };
  useEffect(() => {
    dragTab(null);
  }, [app.vault?.id]);
  const [singleGraph, setSingleGraph] = useState(false);
  const graph = groups
    ? groups[groups.focused].active === graphTabPath
    : singleGraph;
  const setGraph = (active: boolean) => {
    setSingleGraph(active);
    if (active && groups)
      app.dispatch({
        type: "activateGroupTab",
        group: groups.focused,
        path: graphTabPath,
      });
  };
  const [graphTab, setGraphTab] = useState(false);
  const [graphPosition, setGraphPosition] = useState(Number.MAX_SAFE_INTEGER);
  const graphOrder = useRef<{ vault: string | undefined; paths: string[] }>({
    vault: undefined,
    paths: [],
  });
  useEffect(() => {
    const previous = graphOrder.current;
    const paths = app.workspace.tabs.map((tab) => tab.path);
    if (
      previous.vault === app.vault?.id &&
      paths.length < previous.paths.length
    ) {
      const removedBefore = previous.paths
        .slice(0, graphPosition)
        .filter((path) => !paths.includes(path)).length;
      if (removedBefore && graphPosition !== Number.MAX_SAFE_INTEGER)
        setGraphPosition((position) => Math.max(0, position - removedBefore));
    }
    graphOrder.current = { vault: app.vault?.id, paths };
  }, [app.vault?.id, app.workspace.tabs, graphPosition]);
  const [graphSessionVault, setGraphSessionVault] = useState<string | null>(
    null,
  );
  const focusGraph = () => {
    if (!groups) return;
    const owner = groupFor(groups, graphTabPath);
    if (owner && groups.focused !== owner)
      app.dispatch({ type: "focusGroup", group: owner });
  };
  const closeGraph = () => {
    if (app.sidebars.pins.has(graphTabPath)) return;
    if (graphTab) app.rememberClosed(graphTabPath, groups?.focused);
    setGraph(false);
    setGraphTab(false);
    app.dispatch({ type: "closeGroupGraph" });
  };
  useEffect(() => {
    setGraph(false);
    setGraphTab(false);
    setGraphSessionVault(null);
  }, [app.vault?.id]);
  const hadGroups = useRef(false);
  useEffect(() => {
    if (!groups) {
      if (hadGroups.current) setSingleGraph(!app.workspace.active && graphTab);
      else if (app.workspace.active) setSingleGraph(false);
    }
    hadGroups.current = !!groups;
  }, [app.workspace.active, !!groups]);
  useEffect(() => {
    const id = app.vault?.id;
    if (!id || app.busy || graphSessionVault === id) return;
    const saved = readGraphTab(id);
    setGraphTab(saved.open);
    setGraphPosition(saved.position);
    setGraph(saved.active && !app.startupOverride);
    setGraphSessionVault(id);
  }, [app.vault?.id, app.busy, app.startupOverride, graphSessionVault]);
  useEffect(() => {
    if (!app.vault || graphSessionVault !== app.vault.id || app.busy) return;
    try {
      writeGraphTab(app.vault.id, graphTab, graph, graphPosition);
    } catch {
      app.setError(t("Не удалось сохранить состояние вкладки графа."));
    }
  }, [
    app.vault?.id,
    app.busy,
    graphSessionVault,
    graphTab,
    graphPosition,
    graph,
    setSingleGraph,
    app.setError,
  ]);
  useEffect(() => {
    if (!app.vault || graphSessionVault !== app.vault.id || app.busy) return;
    if (graphTab)
      app.dispatch({ type: "registerGroupGraph", position: graphPosition });
    else app.dispatch({ type: "closeGroupGraph" });
  }, [app.vault?.id, graphSessionVault, app.busy, graphTab, !!groups]);
  const moveTab = (
    path: string,
    group: GroupId,
    target?: string,
    after?: boolean,
  ) => {
    setSingleGraph(path === graphTabPath);
    app.dispatch({
      type: "moveToGroup",
      path,
      group,
      from: draggedTab?.from,
      target,
      after,
      graphOpen: graphTab,
      graphPosition,
      activeGraph: graph,
    });
    dragTab(null);
  };
  const splitTab = (path: string, from?: GroupId) => {
    const owner = groups
      ? (from ?? groupFor(groups, path) ?? groups.focused)
      : "primary";
    if (markdownFile.test(path)) {
      app.dispatch({
        type: "openBeside",
        path,
        from: owner,
        graphOpen: graphTab,
        graphPosition,
        activeGraph: graph,
      });
    } else moveTab(path, otherGroup(owner));
  };
  const toggleSplit = () => {
    if (groups) {
      if (graphTab)
        setGraphPosition(
          [...groups.primary.tabs, ...groups.secondary.tabs].indexOf(
            graphTabPath,
          ),
        );
      app.dispatch({ type: "mergeGroups" });
    } else {
      const path = graph ? graphTabPath : app.workspace.active;
      if (!path) return;
      if (app.workspace.tabs.length + Number(graphTab) > 1)
        moveTab(path, "secondary");
      else splitTab(path);
    }
  };
  const tabDropDestination = (
    clientX: number,
    rect: DOMRect,
  ): GroupId | null => {
    if (!draggedTab || rect.width <= 0) return null;
    const destination =
      ((clientX - rect.left) / rect.width) * 100 < (groups?.ratio ?? 50)
        ? "primary"
        : "secondary";
    if (groups) {
      const source = draggedTab.from ?? groupFor(groups, draggedTab.path);
      return source === destination ? null : destination;
    }
    return app.workspace.tabs.length + Number(graphTab) > 1
      ? destination
      : null;
  };
  return {
    draggedTab,
    dropGroup,
    setDropGroup,
    dragTab,
    graph,
    setSingleGraph,
    graphTab,
    setGraphTab,
    graphPosition,
    setGraphPosition,
    setGraph,
    closeGraph,
    focusGraph,
    moveTab,
    splitTab,
    toggleSplit,
    tabDropDestination,
  };
}
