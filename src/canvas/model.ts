export type RecordValue = Record<string, unknown>;
export type Card = RecordValue & {
  id: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
};

export function isRecord(value: unknown): value is RecordValue {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isCard(value: unknown): value is Card {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.type === "string" &&
    [value.x, value.y, value.width, value.height].every(
      (n) =>
        typeof n === "number" &&
        Number.isSafeInteger(n) &&
        Math.abs(n) <= 1_000_000,
    ) &&
    Number(value.width) > 0 &&
    Number(value.height) > 0
  );
}

export function parseCanvas(content: string) {
  try {
    const data: unknown = JSON.parse(content.replace(/^\uFEFF/, ""));
    if (!isRecord(data)) return null;
    const nodes = data.nodes === undefined ? [] : data.nodes;
    const edges = data.edges === undefined ? [] : data.edges;
    if (!Array.isArray(nodes) || !Array.isArray(edges)) return null;
    const cards = nodes.filter(isCard);
    if (new Set(cards.map((card) => card.id)).size !== cards.length)
      return null;
    return { data, nodes, cards, edges };
  } catch {
    return null;
  }
}

export type CanvasBoardModel = NonNullable<ReturnType<typeof parseCanvas>>;
export interface CanvasPatch {
  nodes?: unknown[];
  edges?: unknown[];
}
