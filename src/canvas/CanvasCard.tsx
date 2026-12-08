import type { PointerEvent } from "react";
import { type Card } from "./model";
import {
  corners,
  canvasColor,
  sides,
  type Point,
  type Drag,
  type Selection,
  type Corner,
  type Side,
  type Port,
} from "./geometry";
import { t } from "../i18n";
import { CanvasGroupBackground } from "./CanvasGroupBackground";
import { imageExtension } from "../services/images";
import { CanvasFileCard, type CanvasFiles } from "./CanvasFileCard";
import { canvasFilePath, markdownFile } from "../services/canvasFiles";
import { api, errorMessage } from "../services/api";
import { httpUrl } from "./interaction";
import "../styles/canvas.css";
import type { RefObject } from "react";
interface Props {
  card: Card;
  position: (card: Card) => Card;
  selectedIds: string[];
  editing: string | null;
  connection: Port | null;
  files?: CanvasFiles;
  alive: RefObject<boolean>;
  setEditing: (id: string | null) => void;
  addUrl: (card?: Card) => Promise<void>;
  setSelection: (value: Selection | null) => void;
  space: RefObject<boolean>;
  viewport: RefObject<HTMLDivElement | null>;
  startDrag: (event: PointerEvent<Element>, target: Drag["target"]) => void;
  movement: (ids: readonly string[]) => ReadonlySet<string>;
  connect: (id: string, source?: Port | null) => void;
  move: (ids: ReadonlySet<string>, dx: number, dy: number) => void;
  replaceCard: (card: Card, next: Card, edit?: string) => void;
  finishEdit: () => void;
  resize: (card: Card, corner: Corner, change: Point) => void;
  togglePort: (source: Port) => void;
}
export function CanvasCard({
  card,
  position,
  selectedIds,
  editing,
  connection,
  files,
  alive,
  setEditing,
  addUrl,
  setSelection,
  space,
  viewport,
  startDrag,
  movement,
  connect,
  move,
  replaceCard,
  finishEdit,
  resize,
  togglePort,
}: Props) {
  const { x, y, width, height } = position(card);
  const selected = selectedIds.includes(card.id);
  const group = card.type === "group";
  const url = typeof card.url === "string" ? httpUrl(card.url) : null;
  const color = canvasColor(card.color);
  const handles = selected && selectedIds.length === 1 && editing !== card.id;
  const label =
    card.type === "text"
      ? card.text
      : card.type === "file"
        ? card.file
        : card.type === "group"
          ? card.label
          : card.url;
  const editCard = () => {
    if (
      card.type === "file" &&
      canvasFilePath(card.file) &&
      markdownFile.test(card.file) &&
      files?.edit
    ) {
      const path = card.file;
      void files.edit(path).then((ok) => {
        if (ok && alive.current) setEditing(card.id);
      });
      return;
    }
    if (card.type === "link") {
      void addUrl(card);
      return;
    }
    if (card.type !== "text" && !group) return;
    setSelection({ kind: "card", id: card.id });
    setEditing(card.id);
  };
  return (
    <div
      className={group ? "canvas-card canvas-group" : "canvas-card"}
      data-selected={selected}
      data-canvas-node={card.id}
      onFocus={(event) => {
        if (event.target === event.currentTarget && !connection && !selected)
          setSelection({ kind: "card", id: card.id });
      }}
      key={card.id}
      tabIndex={0}
      style={{
        left: x,
        top: y,
        width,
        height,
        borderColor: color,
        backgroundColor:
          group && color
            ? `color-mix(in srgb, ${color} 12%, var(--base))`
            : undefined,
      }}
      onPointerDown={(event) => {
        if (event.button === 1 || space.current) return;
        event.stopPropagation();
        if (
          event.button !== 0 ||
          (event.target instanceof Element &&
            event.target.closest(
              "textarea, button, a, input, select, video, audio, [data-canvas-note-editor]",
            ))
        )
          return;
        if (connection) return;
        if (event.shiftKey) {
          event.preventDefault();
          viewport.current?.focus({ preventScroll: true });
          const ids = selected
            ? selectedIds.filter((id) => id !== card.id)
            : [card.id, ...selectedIds];
          setSelection(
            ids.length
              ? { kind: "card", id: ids[0], others: ids.slice(1) }
              : null,
          );
          return;
        }
        const ids = selected ? selectedIds : [card.id];
        if (!selected) setSelection({ kind: "card", id: card.id });
        setEditing(null);
        startDrag(event, {
          kind: "move",
          ids: movement(ids),
          anchor: card.id,
        });
      }}
      onClick={(event) => {
        if (
          connection &&
          !(
            event.target instanceof Element &&
            event.target.closest(
              "textarea, button, a, input, select, video, audio, [data-canvas-note-editor]",
            )
          )
        )
          connect(card.id);
      }}
      onDoubleClick={editCard}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter") {
          if (connection) connect(card.id);
          else editCard();
          return;
        }
        const dx =
          event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
        const dy =
          event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
        if (!dx && !dy) return;
        event.preventDefault();
        const step = event.shiftKey ? 10 : 1;
        move(
          movement(selected ? selectedIds : [card.id]),
          dx * step,
          dy * step,
        );
      }}
    >
      {group &&
        files &&
        canvasFilePath(card.background) &&
        imageExtension(card.background) && (
          <CanvasGroupBackground
            key={card.background}
            vaultId={files.context.vaultId}
            path={card.background}
            mode={
              card.backgroundStyle === "ratio" ||
              card.backgroundStyle === "repeat"
                ? card.backgroundStyle
                : "cover"
            }
            loadImage={files.context.attachments?.image}
          />
        )}
      {editing === card.id &&
      card.type === "file" &&
      typeof card.file === "string" &&
      files?.editor ? (
        <>
          <div className="canvas-note-actions">
            {files.saveNote && (
              <button
                type="button"
                onClick={() => {
                  if (typeof card.file === "string")
                    files.saveNote?.(card.file);
                }}
              >
                {t("Сохранить заметку")}
              </button>
            )}
            <button type="button" onClick={() => setEditing(null)}>
              {t("Готово")}
            </button>
          </div>
          {files.editor(card.file)}
        </>
      ) : card.type === "link" && typeof card.url === "string" ? (
        <div className="canvas-card-content canvas-link-card">
          <span>{card.url}</span>
          {url && (
            <button
              type="button"
              onClick={() =>
                void (files?.openExternal ?? api.openExternal)(url).catch(
                  (error) => files?.context.onError(errorMessage(error)),
                )
              }
            >
              {t("Открыть в браузере")}
            </button>
          )}
        </div>
      ) : editing === card.id && group ? (
        <input
          autoFocus
          className="canvas-group-label"
          aria-label={t("Название группы")}
          value={typeof card.label === "string" ? card.label : ""}
          onChange={(event) =>
            replaceCard(
              card,
              { ...card, label: event.currentTarget.value },
              card.id,
            )
          }
          onBlur={() => {
            finishEdit();
            setEditing(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              event.currentTarget.parentElement?.focus();
            }
          }}
        />
      ) : editing === card.id && card.type === "text" ? (
        <textarea
          autoFocus
          aria-label={t("Текст карточки")}
          value={typeof card.text === "string" ? card.text : ""}
          onChange={(event) =>
            replaceCard(
              card,
              {
                ...card,
                text: event.currentTarget.value,
              },
              card.id,
            )
          }
          onBlur={() => {
            finishEdit();
            setEditing(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              event.currentTarget.parentElement?.focus();
            }
          }}
        />
      ) : files && card.type === "file" && typeof card.file === "string" ? (
        <CanvasFileCard
          key={card.file}
          file={card.file}
          subpath={
            typeof card.subpath === "string" && card.subpath.startsWith("#")
              ? card.subpath
              : undefined
          }
          files={files}
        />
      ) : (
        <div className={group ? "canvas-group-label" : "canvas-card-content"}>
          {typeof label === "string" && label ? label : t("Карточка")}
        </div>
      )}
      {handles &&
        corners.map((corner) => (
          <button
            type="button"
            key={corner}
            className={`canvas-resize canvas-resize-${corner}`}
            aria-label={t("Изменить размер") + " · " + t(cornerLabels[corner])}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              event.stopPropagation();
              startDrag(event, {
                kind: "resize",
                id: card.id,
                corner,
              });
            }}
            onKeyDown={(event) => {
              const dx =
                event.key === "ArrowLeft"
                  ? -1
                  : event.key === "ArrowRight"
                    ? 1
                    : 0;
              const dy =
                event.key === "ArrowUp"
                  ? -1
                  : event.key === "ArrowDown"
                    ? 1
                    : 0;
              if (!dx && !dy) return;
              event.preventDefault();
              event.stopPropagation();
              const step = event.shiftKey ? 10 : 1;
              resize(card, corner, { x: dx * step, y: dy * step });
            }}
          />
        ))}
      {handles &&
        sides.map((side) => (
          <button
            key={side}
            type="button"
            className={`canvas-port canvas-port-${side}`}
            aria-label={t("Начать связь") + " · " + t(sideLabels[side])}
            aria-pressed={
              connection?.id === card.id && connection.side === side
            }
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              event.stopPropagation();
              startDrag(event, {
                kind: "connection",
                source: { id: card.id, side },
              });
            }}
            onClick={(event) => {
              event.stopPropagation();
              if (event.detail === 0) togglePort({ id: card.id, side });
            }}
          />
        ))}
    </div>
  );
}
const sideLabels: Record<Side, string> = {
  left: "Слева",
  right: "Справа",
  top: "Сверху",
  bottom: "Снизу",
};

const cornerLabels: Record<Corner, string> = {
  nw: "Сверху слева",
  ne: "Сверху справа",
  sw: "Снизу слева",
  se: "Снизу справа",
};
