import { memo } from "react";
import type { GraphNode } from "./model";
export const GraphAccessibleNodes = memo(function GraphAccessibleNodes({
  nodes,
  onOpen,
  onFocusNode,
}: {
  nodes: GraphNode[];
  onOpen: (path: string) => void;
  onFocusNode: (node: GraphNode) => void;
}) {
  return (
    <>
      {nodes.map((n) => (
        <g
          key={n.path}
          data-node={n.path}
          role="button"
          aria-label={n.path}
          tabIndex={0}
          onFocus={() => onFocusNode(n)}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              onOpen(n.path);
            }
          }}
        />
      ))}
    </>
  );
});
