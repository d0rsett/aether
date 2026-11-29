import { useState, type PointerEvent } from "react";
import { isRecord, type Card } from "./model";
import {
  endpoint,
  sides,
  type Point,
  type Drag,
  type Selection,
  type Port,
} from "./geometry";
import { t } from "../i18n";
import "../styles/canvas.css";

interface Props {
  edges: unknown[];
  byId: Map<string, Card>;
  position: (card: Card) => Card;
  arrow: string;
  edgeIndex: number;
  setConnection: (value: Port | null) => void;
  setSelection: (value: Selection | null) => void;
  startDrag: (event: PointerEvent<Element>, target: Drag["target"]) => void;
  wire: { source: Port; point: Point } | null;
  wireStart: Point | null;
  onLabelChange: (index: number, value: string) => void;
  onLabelEditEnd: () => void;
}
export function CanvasConnections({
  edges,
  byId,
  position,
  arrow,
  edgeIndex,
  setConnection,
  setSelection,
  startDrag,
  wire,
  wireStart,
  onLabelChange,
  onLabelEditEnd,
}: Props) {
  const [editing, setEditing] = useState<number | null>(null);
  const finish = () => {
    setEditing(null);
    onLabelEditEnd();
  };
  return (
    <svg className="canvas-edges">
      <defs>
        <marker
          id={arrow}
          markerWidth="8"
          markerHeight="8"
          refX="7"
          refY="4"
          orient="auto-start-reverse"
        >
          <path d="M0 0 L8 4 L0 8 Z" fill="currentColor" />
        </marker>
      </defs>
      {edges.map((value: unknown, index) => {
        if (
          !isRecord(value) ||
          typeof value.fromNode !== "string" ||
          typeof value.toNode !== "string"
        )
          return null;
        const from = byId.get(value.fromNode);
        const to = byId.get(value.toNode);
        if (!from || !to) return null;
        const start = position(from);
        const end = position(to);
        const a = endpoint(start, value.fromSide, {
          x: end.x + end.width / 2,
          y: end.y + end.height / 2,
        });
        const b = endpoint(end, value.toSide, {
          x: start.x + start.width / 2,
          y: start.y + start.height / 2,
        });
        const line = { x1: a.x, y1: a.y, x2: b.x, y2: b.y };
        const label = typeof value.label === "string" ? value.label : "";
        const labelWidth = Math.min(360, Math.max(120, label.length * 8 + 24));
        return (
          <g
            key={index}
            className="canvas-edge"
            data-selected={edgeIndex === index}
            role="button"
            tabIndex={0}
            aria-label={
              typeof value.label === "string" && value.label
                ? value.label
                : t("Связь")
            }
            aria-pressed={edgeIndex === index}
            onClick={() => {
              setEditing(null);
              setConnection(null);
              setSelection({ kind: "edge", index });
            }}
            onDoubleClick={(event) => {
              event.stopPropagation();
              setConnection(null);
              setSelection({ kind: "edge", index });
              setEditing(index);
            }}
            onKeyDown={(event) => {
              if (event.target !== event.currentTarget) return;
              if (
                event.key === "F2" ||
                (event.key === "Enter" && edgeIndex === index)
              ) {
                event.preventDefault();
                setEditing(index);
                return;
              }
              if (event.key !== "Enter" && event.key !== " ") return;
              event.preventDefault();
              setConnection(null);
              setSelection({ kind: "edge", index });
            }}
          >
            <line {...line} className="canvas-edge-hit" />
            <line
              {...line}
              className="canvas-edge-line"
              markerStart={
                value.fromEnd === "arrow" ? `url(#${arrow})` : undefined
              }
              markerEnd={value.toEnd !== "none" ? `url(#${arrow})` : undefined}
            />
            {edgeIndex === index ? (
              <foreignObject
                className="canvas-edge-label-box"
                x={(a.x + b.x - labelWidth) / 2}
                y={(a.y + b.y) / 2 - 16}
                width={labelWidth}
                height={32}
              >
                {editing === index ? (
                  <input
                    className="canvas-edge-label-input"
                    autoFocus
                    aria-label={t("Подпись связи")}
                    placeholder={t("Подпись связи")}
                    value={label}
                    onChange={(event) =>
                      onLabelChange(index, event.currentTarget.value)
                    }
                    onBlur={finish}
                    onClick={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                    onDoubleClick={(event) => event.stopPropagation()}
                    onKeyDown={(event) => {
                      if (
                        event.nativeEvent.isComposing ||
                        !["Enter", "Escape"].includes(event.key)
                      )
                        return;
                      event.preventDefault();
                      event.stopPropagation();
                      const edgeElement =
                        event.currentTarget.closest<SVGElement>(".canvas-edge");
                      event.currentTarget.blur();
                      requestAnimationFrame(() => {
                        if (edgeElement?.isConnected) edgeElement.focus();
                      });
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    className="canvas-edge-label-display"
                    aria-label={t("Изменить подпись связи")}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation();
                      setEditing(index);
                    }}
                  >
                    {label || t("Добавить подпись")}
                  </button>
                )}
              </foreignObject>
            ) : (
              label && (
                <text
                  x={(a.x + b.x) / 2}
                  y={(a.y + b.y) / 2}
                  dominantBaseline="central"
                  textAnchor="middle"
                >
                  {label}
                </text>
              )
            )}
            {edgeIndex === index &&
              (
                [
                  ["from", a, to, value.toSide],
                  ["to", b, from, value.fromSide],
                ] as const
              ).map(([end, at, opposite, side]) => (
                <circle
                  key={end}
                  className="canvas-edge-handle"
                  cx={at.x}
                  cy={at.y}
                  r={6}
                  onPointerDown={(event) => {
                    if (event.button !== 0) return;
                    event.stopPropagation();
                    const fixedSide =
                      sides.find((candidate) => candidate === side) ??
                      sides.find((candidate) => {
                        const point = endpoint(
                          position(opposite),
                          candidate,
                          at,
                        );
                        const fixed = end === "from" ? b : a;
                        return point.x === fixed.x && point.y === fixed.y;
                      }) ??
                      "right";
                    startDrag(event, {
                      kind: "connection",
                      source: { id: opposite.id, side: fixedSide },
                      replace: { index, end },
                    });
                  }}
                />
              ))}
          </g>
        );
      })}
      {wire && wireStart && (
        <line
          className="canvas-edge-line"
          x1={wireStart.x}
          y1={wireStart.y}
          x2={wire.point.x}
          y2={wire.point.y}
        />
      )}
    </svg>
  );
}
