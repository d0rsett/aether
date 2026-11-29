import { expect, it } from "vitest";
import { GraphHitIndex } from "../src/graph/hitIndex";
import type { GraphNode } from "../src/graph/model";
const node = (path: string, x: number, y: number): GraphNode => ({
  path,
  title: path,
  x,
  y,
  vx: 0,
  vy: 0,
});
it("matches brute-force picking for 10000 nodes, negative coordinates, different sizes and zoom tolerances", () => {
  const nodes = Array.from({ length: 10000 }, (_, i) =>
    node(String(i), (i % 100) * 50 - 2500, Math.floor(i / 100) * 50 - 2500),
  );
  const radius = (path: string) => 4 + (Number(path) % 21);
  const index = new GraphHitIndex(nodes, radius);
  for (let i = 0; i < 300; i++) {
    const x = ((i * 137) % 5200) - 2600,
      y = ((i * 311) % 5200) - 2600,
      tolerance = [1, 4, 40, 200][i % 4];
    let expected: GraphNode | undefined,
      distance = Infinity;
    for (const n of nodes) {
      const d = Math.hypot(n.x - x, n.y - y);
      if (d < radius(n.path) + tolerance && d < distance) {
        expected = n;
        distance = d;
      }
    }
    expect(index.find(x, y, tolerance)?.path).toBe(expected?.path);
  }
});
it("keeps tie ordering and allows a rebuilt index to select moved nodes", () => {
  const nodes = [node("first", -1, 0), node("second", 1, 0)];
  expect(new GraphHitIndex(nodes, () => 10).find(0, 0, 0)?.path).toBe("first");
  nodes[0].x = 1000;
  expect(new GraphHitIndex(nodes, () => 10).find(1000, 0, 4)?.path).toBe(
    "first",
  );
  expect(new GraphHitIndex(nodes, () => 10).find(0, 0, 1e20)?.path).toBe(
    "second",
  );
  expect(new GraphHitIndex(nodes, () => 10).find(NaN, 0, 1)).toBeUndefined();
});
