import type { PointerEvent, RefObject, Dispatch, SetStateAction } from "react";
import {
  isRecord,
  type Card,
  type CanvasBoardModel,
  type CanvasPatch,
} from "./model";
import type { Camera, Point, Port, Drag, Selection, Corner } from "./geometry";
import { snapAxis } from "./interaction";
interface Context {
  gesture: RefObject<Drag | null>;
  viewport: RefObject<HTMLDivElement | null>;
  camera: Camera;
  gridSnap: boolean;
  objectSnap: boolean;
  board: CanvasBoardModel;
  byId: Map<string, Card>;
  world: (point: Point) => Point;
  setCamera: Dispatch<SetStateAction<Camera>>;
  setMarquee: (value: { start: Point; end: Point } | null) => void;
  setWire: (value: { source: Port; point: Point } | null) => void;
  setOffset: (value: Point | null) => void;
  setSelection: (value: Selection | null) => void;
  commit: (patch: CanvasPatch, edit?: string) => void;
  connect: (id: string, source?: Port | null) => void;
  move: (ids: ReadonlySet<string>, dx: number, dy: number) => void;
  resize: (card: Card, corner: Corner, change: Point) => void;
  togglePort: (source: Port) => void;
}
export function createCanvasGestures({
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
}: Context) {
  const startDrag = (event: PointerEvent<Element>, target: Drag["target"]) => {
    if (gesture.current) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    gesture.current = {
      pointer: event.pointerId,
      start: { x: event.clientX, y: event.clientY },
      target,
    };
  };
  const delta = (event: PointerEvent, drag: Drag) => ({
    x: event.clientX - drag.start.x,
    y: event.clientY - drag.start.y,
  });
  const moveOffset = (drag: Drag, change: Point) => {
    let x = change.x / camera.zoom,
      y = change.y / camera.zoom;
    if (drag.target.kind !== "move") return { x, y };
    const anchor = byId.get(drag.target.anchor);
    if (!anchor) return { x, y };
    if (gridSnap) {
      x = Math.round((anchor.x + x) / 24) * 24 - anchor.x;
      y = Math.round((anchor.y + y) / 24) * 24 - anchor.y;
    }
    if (objectSnap) {
      const ids = drag.target.ids;
      const targets = board.cards.filter((card) => !ids.has(card.id));
      x =
        snapAxis(
          anchor.x + x,
          anchor.width,
          targets.flatMap((card) => [
            card.x,
            card.x + card.width / 2,
            card.x + card.width,
          ]),
          8 / camera.zoom,
        ) - anchor.x;
      y =
        snapAxis(
          anchor.y + y,
          anchor.height,
          targets.flatMap((card) => [
            card.y,
            card.y + card.height / 2,
            card.y + card.height,
          ]),
          8 / camera.zoom,
        ) - anchor.y;
    }
    return { x, y };
  };
  const selectionBox = (drag: Drag, event: PointerEvent) => {
    const rect = viewport.current?.getBoundingClientRect();
    return rect
      ? {
          start: { x: drag.start.x - rect.left, y: drag.start.y - rect.top },
          end: { x: event.clientX - rect.left, y: event.clientY - rect.top },
        }
      : null;
  };
  const updateDrag = (event: PointerEvent) => {
    const drag = gesture.current;
    if (drag?.pointer !== event.pointerId) return;
    const change = delta(event, drag);
    if (drag.target.kind === "pan") {
      const start = drag.target.camera;
      setCamera({ ...start, x: start.x + change.x, y: start.y + change.y });
    } else if (drag.target.kind === "select") {
      setMarquee(selectionBox(drag, event));
    } else if (drag.target.kind === "connection") {
      const rect = viewport.current?.getBoundingClientRect();
      if (rect)
        setWire({
          source: drag.target.source,
          point: world({
            x: event.clientX - rect.left,
            y: event.clientY - rect.top,
          }),
        });
    } else {
      setOffset(moveOffset(drag, change));
    }
  };
  const cancelDrag = (event: PointerEvent) => {
    if (gesture.current?.pointer !== event.pointerId) return;
    gesture.current = null;
    setOffset(null);
    setWire(null);
    setMarquee(null);
  };
  const finishDrag = (event: PointerEvent) => {
    const drag = gesture.current;
    if (drag?.pointer !== event.pointerId) return;
    const change = delta(event, drag);
    cancelDrag(event);
    if (drag.target.kind === "select") {
      const rect = selectionBox(drag, event);
      if (!rect) return;
      const a = world(rect.start),
        b = world(rect.end);
      const ids = board.cards
        .filter(
          (card) =>
            card.x >= Math.min(a.x, b.x) &&
            card.y >= Math.min(a.y, b.y) &&
            card.x + card.width <= Math.max(a.x, b.x) &&
            card.y + card.height <= Math.max(a.y, b.y),
        )
        .map((card) => card.id);
      setSelection(
        ids.length ? { kind: "card", id: ids[0], others: ids.slice(1) } : null,
      );
      return;
    }
    if (drag.target.kind === "connection") {
      if (Math.hypot(change.x, change.y) < 4) {
        if (!drag.target.replace) togglePort(drag.target.source);
        return;
      }
      const target = document
        .elementFromPoint(event.clientX, event.clientY)
        ?.closest<HTMLElement>("[data-canvas-node]");
      const id = target?.dataset.canvasNode;
      if (
        id &&
        target &&
        viewport.current?.contains(target) &&
        id !== drag.target.source.id
      ) {
        const replacement = drag.target.replace;
        if (replacement) {
          const edge: unknown = board.edges[replacement.index];
          if (isRecord(edge)) {
            const { fromSide, toSide, ...rest } = edge;
            const next =
              replacement.end === "from"
                ? { ...rest, fromNode: id, toSide }
                : { ...rest, toNode: id, fromSide };
            commit({
              edges: board.edges.map((value, i) =>
                i === replacement.index ? next : value,
              ),
            });
          }
        } else connect(id, drag.target.source);
      }
      return;
    }
    const snapped = moveOffset(drag, change);
    const dx = Math.round(snapped.x);
    const dy = Math.round(snapped.y);
    if (drag.target.kind === "move") move(drag.target.ids, dx, dy);
    else if (drag.target.kind === "resize") {
      const card = byId.get(drag.target.id);
      if (card) resize(card, drag.target.corner, { x: dx, y: dy });
    }
  };
  return { startDrag, updateDrag, cancelDrag, finishDrag };
}
