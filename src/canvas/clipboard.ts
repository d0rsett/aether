import {
  parseCanvas,
  isCard,
  isRecord,
  type CanvasBoardModel,
  type CanvasPatch,
} from "./model";
import { enclosing, type Point, type Selection } from "./geometry";
import { clipboardType } from "./interaction";
interface Context {
  board: CanvasBoardModel;
  selectedIds: string[];
  movement: (ids: readonly string[]) => ReadonlySet<string>;
  world: (point: Point) => Point;
  center: () => Point;
  commit: (patch: CanvasPatch, edit?: string) => void;
  setSelection: (value: Selection | null) => void;
  vaultId: string;
}
export function createCanvasClipboard({
  board,
  selectedIds,
  movement,
  world,
  center,
  commit,
  setSelection,
  vaultId,
}: Context) {
  const copySelection = (data: DataTransfer) => {
    const ids = movement(selectedIds);
    if (!ids.size) return false;
    const nodes = board.cards.filter((card) => ids.has(card.id));
    const edges = board.edges.filter(
      (edge) =>
        isRecord(edge) &&
        typeof edge.fromNode === "string" &&
        typeof edge.toNode === "string" &&
        ids.has(edge.fromNode) &&
        ids.has(edge.toNode),
    );
    const payload = JSON.stringify({
      nodes,
      edges,
      vault: vaultId,
    });
    data.setData(clipboardType, payload);
    return true;
  };
  const pasteCards = (raw: string) => {
    if (!raw || raw.length > 8 * 1024 * 1024) return false;
    const copied = parseCanvas(raw);
    if (!copied || copied.data.vault !== vaultId || !copied.cards.length)
      return false;
    const bounds = enclosing(copied.cards);
    const at = world(center());
    const ids = new Map(
      copied.cards.map((card) => [card.id, crypto.randomUUID()]),
    );
    const nodes = copied.cards.map((card) => ({
      ...card,
      id: ids.get(card.id)!,
      x: Math.round(at.x + card.x - bounds.left),
      y: Math.round(at.y + card.y - bounds.top),
    }));
    if (!nodes.every(isCard)) return false;
    const edges = copied.edges.flatMap((edge: unknown) => {
      if (
        !isRecord(edge) ||
        typeof edge.fromNode !== "string" ||
        typeof edge.toNode !== "string"
      )
        return [];
      const fromNode = ids.get(edge.fromNode),
        toNode = ids.get(edge.toNode);
      return fromNode && toNode
        ? [{ ...edge, id: crypto.randomUUID(), fromNode, toNode }]
        : [];
    });
    commit({
      nodes: [...board.nodes, ...nodes],
      edges: [...board.edges, ...edges],
    });
    setSelection({
      kind: "card",
      id: nodes[0].id,
      others: nodes.slice(1).map((card) => card.id),
    });
    return true;
  };
  return { copySelection, pasteCards };
}
