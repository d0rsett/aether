import { useContextMenu } from "../components/ContextMenu";
import { CanvasCard } from "./CanvasCard";
import { CanvasConnections } from "./CanvasConnections";
import { createCanvasGestures } from "./gestures";
import { createCanvasClipboard } from "./clipboard";
import { CanvasToolbar } from "./CanvasToolbar";
import { colors } from "./geometry";
import {
  parseCanvas,
  isCard,
  isRecord,
  type Card,
  type RecordValue,
} from "./model";
import {
  enclosing,
  contains,
  resized,
  endpoint,
  zoomAt,
  type Point,
  type Camera,
  type Drag,
  type Selection,
  type Corner,
  type Side,
  type Port,
} from "./geometry";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Trash2 } from "lucide-react";
import { t } from "../i18n";
import { imageExtension } from "../services/images";
import { type CanvasFiles } from "./CanvasFileCard";
import { Modal } from "../components/Modal";
import { FileTree } from "../explorer/FileTree";
import {
  canvasFileDragType,
  canvasFilePath,
  isCanvasAttachment,
  readCanvasFileDrag,
} from "../services/canvasFiles";
import { clipboardType, httpUrl } from "./interaction";
import { useCanvasHistory } from "./history";
import {
  binding,
  shortcutFromEvent,
  type Shortcuts,
} from "../workspace/shortcuts";
import "../styles/canvas.css";

export function CanvasBoard({
  content,
  onChange,
  files,
  refresh = 0,
  shortcuts = {},
  onSave,
  onReload,
  saving = false,
}: {
  onSave?: () => void;
  onReload?: () => void;
  saving?: boolean;
  content: string;
  onChange: (content: string) => void;
  files?: CanvasFiles;
  refresh?: number;
  shortcuts?: Shortcuts;
}) {
  const menu = useContextMenu(files?.context.onError);
  const history = useCanvasHistory(content, onChange);
  const board = useMemo(() => parseCanvas(content), [content]);
  const [chooseFile, setChooseFile] = useState<
    "card" | { group: string } | null
  >(null);
  const [marquee, setMarquee] = useState<{ start: Point; end: Point } | null>(
    null,
  );
  const [gridSnap, setGridSnap] = useState(false);
  const [objectSnap, setObjectSnap] = useState(false);
  const [settings, setSettings] = useState(false);
  const space = useRef(false);
  const alive = useRef(true);
  const latestContent = useRef(content);
  latestContent.current = content;
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const viewport = useRef<HTMLDivElement>(null);
  const gesture = useRef<Drag | null>(null);
  const [offset, setOffset] = useState<Point | null>(null);
  const [wire, setWire] = useState<{ source: Port; point: Point } | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [connection, setConnection] = useState<{
    id: string;
    side: Side;
  } | null>(null);
  const arrow = useId();
  const [camera, setCamera] = useState<Camera>(() => {
    const origin = board?.cards.reduce(
      (point, card) => ({
        x: Math.min(point.x, card.x),
        y: Math.min(point.y, card.y),
      }),
      { x: 0, y: 0 },
    );
    return { x: 48 - (origin?.x ?? 0), y: 48 - (origin?.y ?? 0), zoom: 1 };
  });

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      if (
        event.target instanceof Element &&
        event.target.closest("textarea, input, [data-canvas-note-editor]")
      )
        return;
      const preview =
        event.target instanceof Element
          ? event.target.closest<HTMLElement>(".canvas-file-preview")
          : null;
      if (
        !event.ctrlKey &&
        !event.metaKey &&
        preview &&
        preview.scrollHeight > preview.clientHeight
      )
        return;
      event.preventDefault();
      if (gesture.current) return;
      const rect = element.getBoundingClientRect();
      const point = {
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
      };
      const unit =
        event.deltaMode === 1
          ? 16
          : event.deltaMode === 2
            ? element.clientHeight
            : 1;
      setCamera((current) => {
        if (event.ctrlKey || event.metaKey)
          return zoomAt(current, point, Math.exp(-event.deltaY * unit * 0.002));
        return {
          ...current,
          x:
            current.x -
            (event.deltaX || (event.shiftKey ? event.deltaY : 0)) * unit,
          y: current.y - (event.shiftKey ? 0 : event.deltaY) * unit,
        };
      });
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, [board !== null]);

  const addImported = useRef<(paths: string[], point: Point) => void>(
    () => undefined,
  );
  const replaceLatest = useRef<
    (id: string, text: string, path: string) => void
  >(() => undefined);
  if (!board) return <p role="alert">{t("Некорректный файл доски.")}</p>;
  const commit = (
    patch: { nodes?: unknown[]; edges?: unknown[] },
    edit?: string,
  ) =>
    history.commit(
      (content.startsWith("\uFEFF") ? "\uFEFF" : "") +
        JSON.stringify({ ...board.data, ...patch }, null, 2) +
        "\n",
      edit,
    );
  const replaceCard = (card: Card, next: Card, edit?: string) =>
    commit(
      { nodes: board.nodes.map((node) => (node === card ? next : node)) },
      edit,
    );
  const byId = new Map(board.cards.map((card) => [card.id, card]));
  const selectedIds =
    selection?.kind === "card"
      ? [selection.id, ...(selection.others ?? [])]
      : [];
  const movement = (ids: readonly string[]) => {
    const result = new Set(ids);
    for (const id of ids) {
      const group = byId.get(id);
      if (group?.type === "group") {
        for (const card of board.cards)
          if (contains(group, card)) result.add(card.id);
      }
    }
    return result;
  };
  const move = (ids: ReadonlySet<string>, dx: number, dy: number) => {
    if (!dx && !dy) return;
    const next = board.cards
      .filter((card) => ids.has(card.id))
      .map((card) => ({
        ...card,
        x: card.x + dx,
        y: card.y + dy,
      }));
    if (next.some((card) => !isCard(card))) return;
    const moved = new Map(next.map((card) => [card.id, card]));
    commit({
      nodes: board.nodes.map((node) =>
        isCard(node) ? (moved.get(node.id) ?? node) : node,
      ),
    });
  };
  const position = (card: Card) => {
    const target = gesture.current?.target;
    if (offset && target?.kind === "move" && target.ids.has(card.id))
      return { ...card, x: card.x + offset.x, y: card.y + offset.y };
    if (offset && target?.kind === "resize" && target.id === card.id)
      return resized(card, target.corner, offset);
    return card;
  };
  const resize = (card: Card, corner: Corner, change: Point) => {
    if (!change.x && !change.y) return;
    const next = resized(card, corner, change);
    if (isCard(next)) replaceCard(card, next);
  };
  const stepHistory = (redo: boolean) => {
    if (gesture.current || !history.step(redo)) return;
    setSelection(null);
    setEditing(null);
    setConnection(null);
    viewport.current?.focus({ preventScroll: true });
  };
  const center = () => ({
    x: (viewport.current?.clientWidth ?? 0) / 2,
    y: (viewport.current?.clientHeight ?? 0) / 2,
  });
  const world = (point: Point) => ({
    x: (point.x - camera.x) / camera.zoom,
    y: (point.y - camera.y) / camera.zoom,
  });
  const addCard = (point: Point, file?: string) => {
    if (
      file !== undefined &&
      (!canvasFilePath(file) || !isCanvasAttachment(file))
    )
      return;
    const at = world(point);
    const card = {
      id: crypto.randomUUID(),
      ...(file === undefined
        ? { type: "text", text: "" }
        : { type: "file", file }),
      x: Math.round(at.x),
      y: Math.round(at.y),
      width: file === undefined ? 240 : 320,
      height: file === undefined ? 140 : 220,
    };
    if (!isCard(card)) return;
    commit({ nodes: [...board.nodes, card] });
    setConnection(null);
    setSelection({ kind: "card", id: card.id });
    setEditing(file === undefined ? card.id : null);
  };
  addImported.current = (paths, at) => {
    const cards = paths
      .filter(canvasFilePath)
      .map((file, index) => ({
        id: crypto.randomUUID(),
        type: "file",
        file,
        x: Math.round(at.x + index * 24),
        y: Math.round(at.y + index * 24),
        width: 320,
        height: 220,
      }))
      .filter(isCard);
    if (cards.length) commit({ nodes: [...board.nodes, ...cards] });
  };
  replaceLatest.current = (id, text, path) => {
    const card = byId.get(id);
    if (!card || card.type !== "text" || card.text !== text) return;
    const { text: _text, ...rest } = card;
    replaceCard(card, { ...rest, type: "file", file: path });
  };
  const addUrl = async (card?: Card) => {
    const value = await files?.requestUrl?.(
      typeof card?.url === "string" ? card.url : undefined,
    );
    if (value == null || !alive.current) return;
    if (latestContent.current !== content) {
      files?.context.onError(t("Доска изменилась. Повторите действие."));
      return;
    }
    const url = httpUrl(value);
    if (!url) {
      files?.context.onError(t("Введите адрес HTTP или HTTPS."));
      return;
    }
    if (card) replaceCard(card, { ...card, url });
    else {
      const at = world(center());
      const node = {
        id: crypto.randomUUID(),
        type: "link",
        url,
        x: Math.round(at.x),
        y: Math.round(at.y),
        width: 300,
        height: 112,
      };
      if (isCard(node)) commit({ nodes: [...board.nodes, node] });
    }
  };
  const { copySelection, pasteCards } = createCanvasClipboard({
    board,
    selectedIds,
    movement,
    world,
    center,
    commit,
    setSelection,
    vaultId: files?.context.vaultId ?? "",
  });
  const addGroup = () => {
    const cards = board.cards.filter((card) => selectedIds.includes(card.id));
    const point = world(center());
    const bounds = cards.length ? enclosing(cards) : null;
    const group = {
      id: crypto.randomUUID(),
      type: "group",
      label: t("Новая группа"),
      x: bounds ? bounds.left - 24 : Math.round(point.x),
      y: bounds ? bounds.top - 42 : Math.round(point.y),
      width: bounds ? bounds.right - bounds.left + 48 : 360,
      height: bounds ? bounds.bottom - bounds.top + 66 : 260,
    };
    if (!isCard(group)) return;
    commit({ nodes: [group, ...board.nodes] });
    setConnection(null);
    setSelection({ kind: "card", id: group.id });
    setEditing(group.id);
  };
  const connect = (id: string, source = connection) => {
    if (!source || source.id === id || !byId.has(source.id) || !byId.has(id))
      return;
    const edge = {
      id: crypto.randomUUID(),
      fromNode: source.id,
      fromSide: source.side,
      toNode: id,
    };
    commit({ edges: [...board.edges, edge] });
    setSelection({ kind: "edge", index: board.edges.length });
    setConnection(null);
  };
  const fit = () => {
    if (!board.cards.length) {
      setCamera({ x: 48, y: 48, zoom: 1 });
      return;
    }
    const bounds = enclosing(board.cards);
    const point = center();
    const zoom = Math.max(
      0.1,
      Math.min(
        1,
        (2 * point.x - 64) / (bounds.right - bounds.left),
        (2 * point.y - 64) / (bounds.bottom - bounds.top),
      ),
    );
    setCamera({
      x: point.x - ((bounds.left + bounds.right) * zoom) / 2,
      y: point.y - ((bounds.top + bounds.bottom) * zoom) / 2,
      zoom,
    });
  };
  const togglePort = (source: Port) =>
    setConnection((current) =>
      current?.id === source.id && current.side === source.side ? null : source,
    );
  const { startDrag, updateDrag, cancelDrag, finishDrag } =
    createCanvasGestures({
      gesture,
      viewport,
      camera,
      gridSnap,
      objectSnap,
      board,
      byId,
      world,
      setCamera,
      setMarquee,
      setWire,
      setOffset,
      setSelection,
      commit,
      connect,
      move,
      resize,
      togglePort,
    });
  const wireCard = wire && byId.get(wire.source.id);
  const wireStart =
    wireCard && wire
      ? endpoint(position(wireCard), wire.source.side, wire.point)
      : null;
  const edgeIndex = selection?.kind === "edge" ? selection.index : -1;
  const edge: unknown = board.edges[edgeIndex];
  const updateEdge = (patch: RecordValue, edit?: string) => {
    if (isRecord(edge))
      commit(
        {
          edges: board.edges.map((value, i) =>
            i === edgeIndex ? { ...edge, ...patch } : value,
          ),
        },
        edit,
      );
  };
  const removeEdge = () => {
    commit({ edges: board.edges.filter((_, i) => i !== edgeIndex) });
    setSelection(null);
  };

  const selectedGroup =
    selectedIds.length === 1 ? byId.get(selectedIds[0]) : undefined;
  const groupOptions =
    selectedGroup?.type === "group" ? selectedGroup : undefined;
  const removeSelection = () => {
    if (isRecord(edge)) {
      removeEdge();
      return;
    }
    if (!selectedIds.length) return;
    commit({
      nodes: board.nodes.filter(
        (node) => !isCard(node) || !selectedIds.includes(node.id),
      ),
      edges: board.edges.filter(
        (value) =>
          !isRecord(value) ||
          !selectedIds.some(
            (id) => id === value.fromNode || id === value.toNode,
          ),
      ),
    });
    setSelection(null);
    setConnection(null);
  };

  return (
    <>
      {menu.menu}
      <div
        ref={viewport}
        tabIndex={0}
        className="canvas-scroll"
        aria-label={t("Полотно доски")}
        onContextMenu={(event) => {
          if (
            event.target instanceof Element &&
            event.target.closest(
              "input, textarea, [contenteditable=true], .cm-editor",
            )
          )
            return;
          menu.show(event, t("Полотно доски"), [
            {
              label: t("Сохранить"),
              run: () => onSave?.(),
              disabled: saving || !onSave,
            },
            {
              label: t("Перечитать"),
              run: () => onReload?.(),
              disabled: saving || !onReload,
            },
            {
              label: t("Отменить"),
              run: () => stepHistory(false),
              disabled: !history.canUndo,
              divider: true,
            },
            {
              label: t("Повторить"),
              run: () => stepHistory(true),
              disabled: !history.canRedo,
            },
          ]);
        }}
        onPointerDown={(event) => {
          if (
            event.target instanceof Element &&
            event.target.closest(".canvas-controls, .canvas-edge")
          )
            return;
          if (event.button !== 0 && event.button !== 1) return;
          setSelection(null);
          setEditing(null);
          setConnection(null);
          startDrag(
            event,
            event.button === 1 || space.current
              ? { kind: "pan", camera }
              : { kind: "select" },
          );
        }}
        onDragOver={(event) => {
          if (
            !files ||
            (!event.dataTransfer.types.includes(canvasFileDragType) &&
              !(
                files.importFiles && event.dataTransfer.types.includes("Files")
              ))
          )
            return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
        }}
        onDrop={(event) => {
          if (
            !files ||
            (!event.dataTransfer.types.includes(canvasFileDragType) &&
              !(
                files.importFiles && event.dataTransfer.types.includes("Files")
              ))
          )
            return;
          event.preventDefault();
          event.stopPropagation();
          const rect = event.currentTarget.getBoundingClientRect();
          const point = {
            x: event.clientX - rect.left,
            y: event.clientY - rect.top,
          };
          const dropped = Array.from(event.dataTransfer.files ?? []);
          if (dropped.length && files.importFiles) {
            const at = world(point);
            void files.importFiles(dropped).then((paths) => {
              if (alive.current) addImported.current(paths, at);
            });
            return;
          }
          const path = readCanvasFileDrag(
            event.dataTransfer.getData(canvasFileDragType),
            files.context.vaultId,
          );
          if (!path) {
            files.context.onError(
              t("Перетащите заметку или вложение из текущего хранилища."),
            );
            return;
          }
          addCard(point, path);
        }}
        onPointerMove={updateDrag}
        onPointerUp={finishDrag}
        onPointerCancel={cancelDrag}
        onLostPointerCapture={cancelDrag}
        onDoubleClick={(event) => {
          if (event.target !== event.currentTarget) return;
          const rect = event.currentTarget.getBoundingClientRect();
          addCard({
            x: event.clientX - rect.left,
            y: event.clientY - rect.top,
          });
        }}
        onCopy={(event) => {
          if (
            event.target instanceof Element &&
            event.target.closest(
              "textarea, input, [contenteditable], [data-canvas-note-editor]",
            )
          )
            return;
          if (copySelection(event.clipboardData)) event.preventDefault();
        }}
        onPaste={(event) => {
          if (
            event.target instanceof Element &&
            event.target.closest(
              "textarea, input, [contenteditable], [data-canvas-note-editor]",
            )
          )
            return;
          if (pasteCards(event.clipboardData.getData(clipboardType)))
            event.preventDefault();
        }}
        onKeyUp={(event) => {
          if (event.code === "Space") space.current = false;
        }}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget))
            space.current = false;
        }}
        onKeyDown={(event) => {
          if (
            event.code === "Space" &&
            !(
              event.target instanceof Element &&
              event.target.closest(
                "textarea, input, select, button, [contenteditable]",
              )
            )
          ) {
            space.current = true;
            event.preventDefault();
            return;
          }
          if (
            gesture.current ||
            event.nativeEvent.isComposing ||
            (event.target instanceof Element &&
              event.target.closest(
                "textarea, input, select, [contenteditable]",
              ))
          )
            return;
          const key = shortcutFromEvent(event);
          if (
            key === binding(shortcuts, "undo") ||
            key === binding(shortcuts, "redo")
          ) {
            event.preventDefault();
            stepHistory(key === binding(shortcuts, "redo"));
            return;
          }
          if (
            (event.key === "Delete" || event.key === "Backspace") &&
            selection
          ) {
            event.preventDefault();
            removeSelection();
            return;
          }
          if (event.key === "Escape" && connection) {
            event.stopPropagation();
            setConnection(null);
          }
        }}
      >
        <div
          className="canvas-surface"
          style={{
            transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.zoom})`,
          }}
        >
          <CanvasConnections
            edges={board.edges}
            byId={byId}
            position={position}
            arrow={arrow}
            edgeIndex={edgeIndex}
            setConnection={setConnection}
            setSelection={setSelection}
            startDrag={startDrag}
            wire={wire}
            wireStart={wireStart}
            onLabelChange={(index, label) => {
              const edge = board.edges[index];
              if (!isRecord(edge)) return;
              commit(
                {
                  edges: board.edges.map((value, at) =>
                    at === index ? { ...edge, label } : value,
                  ),
                },
                `edge-label-${index}`,
              );
            }}
            onLabelEditEnd={history.finishEdit}
          />
          {board.cards.map((card) => (
            <CanvasCard
              key={card.id}
              card={card}
              position={position}
              selectedIds={selectedIds}
              editing={editing}
              connection={connection}
              files={files}
              alive={alive}
              setEditing={setEditing}
              addUrl={addUrl}
              setSelection={setSelection}
              space={space}
              viewport={viewport}
              startDrag={startDrag}
              movement={movement}
              connect={connect}
              move={move}
              replaceCard={replaceCard}
              resize={resize}
              togglePort={togglePort}
              finishEdit={history.finishEdit}
            />
          ))}
        </div>
        {marquee && (
          <div
            className="canvas-marquee"
            style={{
              left: Math.min(marquee.start.x, marquee.end.x),
              top: Math.min(marquee.start.y, marquee.end.y),
              width: Math.abs(marquee.start.x - marquee.end.x),
              height: Math.abs(marquee.start.y - marquee.end.y),
            }}
          />
        )}
        <CanvasToolbar
          canAddFiles={!!files}
          canAddUrl={!!files?.requestUrl}
          onAddCard={() => addCard(center())}
          onAddFile={() => setChooseFile("card")}
          onAddUrl={() => void addUrl()}
          onAddGroup={addGroup}
          settings={settings}
          setSettings={setSettings}
          gridSnap={gridSnap}
          setGridSnap={setGridSnap}
          objectSnap={objectSnap}
          setObjectSnap={setObjectSnap}
          canUndo={history.canUndo}
          canRedo={history.canRedo}
          stepHistory={stepHistory}
          zoom={(factor) => setCamera(zoomAt(camera, center(), factor))}
          fit={fit}
        />
        {selectedIds.length > 0 && !editing && !connection && (
          <div className="canvas-controls canvas-selection">
            {selectedIds.length === 1 &&
              files?.convert &&
              byId.get(selectedIds[0])?.type === "text" && (
                <button
                  type="button"
                  onClick={() => {
                    const card = byId.get(selectedIds[0]);
                    if (!card || typeof card.text !== "string") return;
                    const text = card.text;
                    void files.convert?.(text).then((path) => {
                      if (path && alive.current)
                        replaceLatest.current(card.id, text, path);
                    });
                  }}
                >
                  {t("Преобразовать в заметку")}
                </button>
              )}
            {groupOptions && (
              <>
                <select
                  aria-label={t("Цвет группы")}
                  value={
                    typeof groupOptions.color === "string"
                      ? groupOptions.color
                      : ""
                  }
                  onChange={(event) => {
                    const { color: _color, ...rest } = groupOptions;
                    const color = event.currentTarget.value;
                    replaceCard(
                      groupOptions,
                      color ? { ...rest, color } : rest,
                    );
                  }}
                >
                  <option value="">{t("Цвет по умолчанию")}</option>
                  {Object.entries(colors).map(([id, color]) => (
                    <option key={id} value={id}>
                      {color}
                    </option>
                  ))}
                  {typeof groupOptions.color === "string" &&
                    !Object.hasOwn(colors, groupOptions.color) && (
                      <option value={groupOptions.color}>
                        {groupOptions.color}
                      </option>
                    )}
                </select>
                {files && (
                  <button
                    type="button"
                    onClick={() => setChooseFile({ group: groupOptions.id })}
                  >
                    {t("Фон группы")}
                  </button>
                )}
                {files && typeof groupOptions.background === "string" && (
                  <>
                    <select
                      aria-label={t("Масштаб фона")}
                      value={
                        groupOptions.backgroundStyle === "ratio" ||
                        groupOptions.backgroundStyle === "repeat"
                          ? groupOptions.backgroundStyle
                          : "cover"
                      }
                      onChange={(event) =>
                        replaceCard(groupOptions, {
                          ...groupOptions,
                          backgroundStyle: event.currentTarget.value,
                        })
                      }
                    >
                      <option value="cover">{t("Заполнить")}</option>
                      <option value="ratio">{t("Вписать")}</option>
                      <option value="repeat">{t("Повторять")}</option>
                    </select>
                    <button
                      type="button"
                      onClick={() => {
                        const {
                          background: _background,
                          backgroundStyle: _style,
                          ...rest
                        } = groupOptions;
                        replaceCard(groupOptions, rest);
                      }}
                    >
                      {t("Убрать фон")}
                    </button>
                  </>
                )}
              </>
            )}
            <button
              type="button"
              aria-label={t("Удалить выбранное")}
              onClick={removeSelection}
            >
              <Trash2 size={16} />
            </button>
          </div>
        )}
        {connection && (
          <div className="canvas-controls canvas-selection" role="status">
            {t("Выберите карточку для связи")}
          </div>
        )}
        {isRecord(edge) && (
          <div className="canvas-controls canvas-selection">
            {(["from", "to"] as const).map((end) => {
              const enabled =
                edge[end + "End"] === "arrow" ||
                (end === "to" && edge.toEnd !== "none");
              const label = t(end === "from" ? "Начало связи" : "Конец связи");
              const Icon = end === "from" ? ArrowLeft : ArrowRight;
              return (
                <button
                  key={end}
                  type="button"
                  className="icon-button canvas-arrow-toggle"
                  aria-label={label}
                  data-tooltip={label}
                  aria-pressed={enabled}
                  onClick={() =>
                    updateEdge({ [end + "End"]: enabled ? "none" : "arrow" })
                  }
                >
                  <Icon size={16} aria-hidden="true" />
                </button>
              );
            })}
            <span className="canvas-control-divider" aria-hidden="true" />
            <button
              type="button"
              aria-label={t("Удалить связь")}
              onClick={removeEdge}
            >
              <Trash2 size={16} />
            </button>
          </div>
        )}
      </div>
      {files && chooseFile && (
        <Modal
          title={t(
            chooseFile === "card"
              ? "Добавить файл на доску"
              : "Выбрать фон группы",
          )}
          className="canvas-file-picker"
          onClose={() => setChooseFile(null)}
        >
          <FileTree
            listEntries={files.listEntries}
            vaultId={files.context.vaultId}
            refresh={refresh}
            active={null}
            includeFile={
              chooseFile === "card"
                ? isCanvasAttachment
                : (path) => !!imageExtension(path)
            }
            onFolder={() => undefined}
            onOpen={(path) => {
              if (chooseFile === "card") addCard(center(), path);
              else {
                const group = byId.get(chooseFile.group);
                if (
                  group?.type === "group" &&
                  canvasFilePath(path) &&
                  imageExtension(path)
                )
                  replaceCard(group, { ...group, background: path });
              }
              setChooseFile(null);
            }}
          />
        </Modal>
      )}
    </>
  );
}
