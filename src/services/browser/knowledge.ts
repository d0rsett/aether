import type { GraphSnapshot, SearchPage } from "../contracts";
import { decodeRelativePath } from "../../protocol/codec";
import { BrowserError, record } from "./contracts";

function text(value: unknown): string {
  if (typeof value !== "string" || value.length > 1024 * 1024)
    throw new BrowserError("invalid_response");
  return value;
}
function list(value: unknown, limit: number): unknown[] {
  if (!Array.isArray(value) || value.length > limit)
    throw new BrowserError("invalid_response");
  return value;
}
export function searchPage(value: unknown): SearchPage {
  const row = record(value);
  if (typeof row.hasMore !== "boolean")
    throw new BrowserError("invalid_response");
  return {
    hasMore: row.hasMore,
    hits: list(row.hits, 50).map((value) => {
      const hit = record(value);
      return {
        path: decodeRelativePath(hit.path),
        title: text(hit.title),
        snippet: text(hit.snippet),
      };
    }),
  };
}
export function graphSnapshot(value: unknown): GraphSnapshot {
  const row = record(value);
  const nodes = list(row.nodes, 2048).map((value) => {
    const node = record(value);
    return { path: decodeRelativePath(node.path), title: text(node.title) };
  });
  const paths = new Set(nodes.map((node) => node.path));
  if (paths.size !== nodes.length) throw new BrowserError("invalid_response");
  const edges = list(row.edges, 100000).map((value): [string, string] => {
    const pair = list(value, 2);
    if (pair.length !== 2) throw new BrowserError("invalid_response");
    const a = decodeRelativePath(pair[0]),
      b = decodeRelativePath(pair[1]);
    if (!paths.has(a) || !paths.has(b))
      throw new BrowserError("invalid_response");
    return [a, b];
  });
  return { nodes, edges };
}

export interface BrowserRelations {
  backlinks: { path: string; title: string; line: number; mentions: number }[];
}
export function relations(value: unknown): BrowserRelations {
  const row = record(value);
  return {
    backlinks: list(row.backlinks, 100).map((value) => {
      const link = record(value);
      if (
        typeof link.line !== "number" ||
        !Number.isSafeInteger(link.line) ||
        link.line < 1 ||
        typeof link.mentions !== "number" ||
        !Number.isSafeInteger(link.mentions) ||
        link.mentions < 1
      )
        throw new BrowserError("invalid_response");
      return {
        path: decodeRelativePath(link.path),
        title: text(link.title),
        line: link.line,
        mentions: link.mentions,
      };
    }),
  };
}
