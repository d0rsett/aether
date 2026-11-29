import type { Card } from "./model";
export type Point = { x: number; y: number };
export type Camera = Point & { zoom: number };
export type Drag = {
  pointer: number;
  start: Point;
  target:
    | { kind: "move"; ids: ReadonlySet<string>; anchor: string }
    | { kind: "select" }
    | { kind: "resize"; id: string; corner: Corner }
    | { kind: "pan"; camera: Camera }
    | {
        kind: "connection";
        source: Port;
        replace?: { index: number; end: "from" | "to" };
      };
};
export type Selection =
  | { kind: "card"; id: string; others?: string[] }
  | { kind: "edge"; index: number };
export type Corner = "nw" | "ne" | "sw" | "se";
export const corners: Corner[] = ["nw", "ne", "sw", "se"];
export const colors: Record<string, string> = {
  "1": "#df6666",
  "2": "#d98c53",
  "3": "#ccac47",
  "4": "#75b77b",
  "5": "#56b2ba",
  "6": "#a082ce",
};
export function canvasColor(color: unknown) {
  if (typeof color !== "string") return undefined;
  if (/^#[\da-f]{6}$/i.test(color)) return color;
  return Object.hasOwn(colors, color) ? colors[color] : undefined;
}

export function enclosing(cards: readonly Card[]) {
  return cards.reduce(
    (box, card) => ({
      left: Math.min(box.left, card.x),
      top: Math.min(box.top, card.y),
      right: Math.max(box.right, card.x + card.width),
      bottom: Math.max(box.bottom, card.y + card.height),
    }),
    { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity },
  );
}

export function contains(group: Card, card: Card) {
  return (
    card.x >= group.x &&
    card.y >= group.y &&
    card.x + card.width <= group.x + group.width &&
    card.y + card.height <= group.y + group.height
  );
}

export function resized(card: Card, corner: Corner, offset: Point): Card {
  const west = corner.endsWith("w");
  const north = corner.startsWith("n");
  const width = Math.max(48, card.width + (west ? -offset.x : offset.x));
  const height = Math.max(48, card.height + (north ? -offset.y : offset.y));
  return {
    ...card,
    width,
    height,
    x: west ? card.x + card.width - width : card.x,
    y: north ? card.y + card.height - height : card.y,
  };
}

export type Side = "left" | "right" | "top" | "bottom";

export type Port = { id: string; side: Side };

export const sides: Side[] = ["left", "right", "top", "bottom"];

export function endpoint(card: Card, side: unknown, other: Point) {
  const center = {
    x: card.x + card.width / 2,
    y: card.y + card.height / 2,
  };
  const dx = other.x - center.x;
  const dy = other.y - center.y;
  const direction =
    side === "left" || side === "right" || side === "top" || side === "bottom"
      ? side
      : Math.abs(dx / card.width) >= Math.abs(dy / card.height)
        ? dx < 0
          ? "left"
          : "right"
        : dy < 0
          ? "top"
          : "bottom";
  return {
    x:
      center.x +
      (direction === "left"
        ? -card.width / 2
        : direction === "right"
          ? card.width / 2
          : 0),
    y:
      center.y +
      (direction === "top"
        ? -card.height / 2
        : direction === "bottom"
          ? card.height / 2
          : 0),
  };
}

export function zoomAt(camera: Camera, point: Point, factor: number): Camera {
  const zoom = Math.max(0.1, Math.min(3, camera.zoom * factor));
  const ratio = zoom / camera.zoom;
  return {
    x: point.x - (point.x - camera.x) * ratio,
    y: point.y - (point.y - camera.y) * ratio,
    zoom,
  };
}
