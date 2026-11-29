import type { GraphNode } from "./model";

/** A spatial grid for pointer picking. Rebuild after geometry changes, not on every pointer move. */
export class GraphHitIndex {
  private readonly cells = new Map<
    string,
    { node: GraphNode; radius: number; order: number }[]
  >();
  private maxRadius = 0;
  constructor(
    nodes: readonly GraphNode[],
    radius: (path: string) => number,
    private readonly cellSize = 128,
  ) {
    nodes.forEach((node, order) => {
      if (!Number.isFinite(node.x) || !Number.isFinite(node.y)) return;
      const measured = radius(node.path);
      const r = Number.isFinite(measured) ? Math.max(0, measured) : 0;
      this.maxRadius = Math.max(this.maxRadius, r);
      const key = this.key(node.x, node.y);
      const bucket = this.cells.get(key) ?? [];
      bucket.push({ node, radius: r, order });
      this.cells.set(key, bucket);
    });
  }
  private key(x: number, y: number) {
    return Math.floor(x / this.cellSize) + ":" + Math.floor(y / this.cellSize);
  }
  find(x: number, y: number, tolerance: number): GraphNode | undefined {
    if (![x, y, tolerance].every(Number.isFinite)) return undefined;
    const reach = this.maxRadius + Math.max(0, tolerance);
    let best: GraphNode | undefined,
      distance = Infinity,
      order = Infinity;
    const visit = (
      entries: { node: GraphNode; radius: number; order: number }[],
    ) => {
      for (const entry of entries) {
        const dx = entry.node.x - x,
          dy = entry.node.y - y,
          d = dx * dx + dy * dy;
        if (
          d < (entry.radius + Math.max(0, tolerance)) ** 2 &&
          (d < distance || (d === distance && entry.order < order))
        ) {
          best = entry.node;
          distance = d;
          order = entry.order;
        }
      }
    };
    const left = Math.floor((x - reach) / this.cellSize),
      right = Math.floor((x + reach) / this.cellSize),
      top = Math.floor((y - reach) / this.cellSize),
      bottom = Math.floor((y + reach) / this.cellSize);
    if (
      (right - left + 1) * (bottom - top + 1) >
        Math.max(16, this.cells.size * 4) ||
      ![left, right, top, bottom].every(Number.isSafeInteger)
    ) {
      for (const entries of this.cells.values()) visit(entries);
    } else {
      for (let row = top; row <= bottom; row++)
        for (let col = left; col <= right; col++)
          visit(this.cells.get(col + ":" + row) ?? []);
    }
    return best;
  }
}
