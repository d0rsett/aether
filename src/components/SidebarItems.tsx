import {
  createContext,
  useContext,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  Folder,
  FileText,
  Star,
  GripVertical,
  ChevronRight,
  FolderTree,
} from "lucide-react";
import { t } from "../i18n";
import type { useSidebarState } from "../workspace/sidebarState";
import { titleOf } from "../workspace/model";
type Layout = ReturnType<typeof useSidebarState>;
export const InspectorOrder = createContext<Layout | undefined>(undefined);

function sortable(layout: Layout, id: string, section: boolean) {
  const mime = section
    ? "application/x-aether-section"
    : "application/x-aether-favorite";
  const items = section ? layout.sections : [...layout.favorites.keys()];
  return {
    draggable: true,
    onDragStart(event: DragEvent<HTMLElement>) {
      event.stopPropagation();
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData(mime, id);
    },
    onDragOver(event: DragEvent<HTMLElement>) {
      if (!event.dataTransfer.types.includes(mime)) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "move";
      event.currentTarget.dataset.reorder = "true";
    },
    onDragLeave(event: DragEvent<HTMLElement>) {
      delete event.currentTarget.dataset.reorder;
    },
    onDragEnd() {
      document
        .querySelectorAll("[data-reorder]")
        .forEach((node) => node.removeAttribute("data-reorder"));
    },
    onDrop(event: DragEvent<HTMLElement>) {
      const from = event.dataTransfer.getData(mime);
      if (!items.includes(from)) return;
      event.preventDefault();
      event.stopPropagation();
      delete event.currentTarget.dataset.reorder;
      layout.reorder(section, from, id);
    },
    onKeyDown(event: KeyboardEvent<HTMLElement>) {
      if (
        !event.altKey ||
        !event.shiftKey ||
        !["ArrowUp", "ArrowDown"].includes(event.key)
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      const target =
        items[items.indexOf(id) + (event.key === "ArrowUp" ? -1 : 1)];
      if (target) layout.reorder(section, id, target);
    },
  };
}
export function InspectorSection({
  id,
  heading,
  children,
  className = "",
}: {
  id: string;
  heading: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const layout = useContext(InspectorOrder);

  return (
    <details
      className={"relations-section " + className}
      open
      style={{ order: layout ? layout.sections.indexOf(id) + 1 : undefined }}
      data-section={id}
    >
      <summary
        className="relations-heading"
        {...(layout ? sortable(layout, id, true) : {})}
      >
        {heading}
        <GripVertical className="sort-handle" size={13} aria-hidden="true" />
      </summary>
      {children}
    </details>
  );
}
export function Favorites({
  layout,
  onOpen,
  onFolder,
}: {
  layout: Layout;
  onOpen: (path: string) => void;
  onFolder: (path: string) => void;
}) {
  if (!layout.favorites.size) return null;
  return (
    <details open className="favorites">
      <summary>
        <Star size={13} />
        {t("Избранное")}
        <small>{layout.favorites.size}</small>
      </summary>
      {[...layout.favorites].map(([path, folder]) => (
        <div key={path} className="favorite-row">
          <button
            className="favorite-link"
            {...sortable(layout, path, false)}
            data-tooltip={path}
            aria-label={t("Избранное") + " · " + path}
            onClick={() => (folder ? onFolder(path) : onOpen(path))}
          >
            <GripVertical size={12} className="sort-handle" />
            {folder ? <Folder size={14} /> : <FileText size={14} />}
            <span>{folder ? path.split("/").pop() : titleOf(path)}</span>
          </button>
          <button
            className="favorite-remove"
            aria-label={t("Убрать из избранного") + " · " + path}
            data-tooltip={t("Убрать из избранного")}
            onClick={() => layout.toggleFavorite(path, folder)}
          >
            <Star size={13} fill="currentColor" />
          </button>
        </div>
      ))}
    </details>
  );
}
export function Breadcrumbs({
  path,
  onFolder,
  filename = false,
}: {
  path: string;
  onFolder: (path: string) => void;
  filename?: boolean;
}) {
  const parts = path.split("/");
  const file = parts.pop();
  return (
    <nav className="breadcrumbs folder-crumbs" aria-label={t("Путь к заметке")}>
      <button
        onClick={() => onFolder("")}
        aria-label={t("Корень хранилища")}
        data-tooltip={t("Корень хранилища")}
      >
        <FolderTree size={14} />
      </button>
      {parts.map((part, index) => {
        const target = parts.slice(0, index + 1).join("/");
        return (
          <button
            key={target}
            data-tooltip={target}
            onClick={() => onFolder(target)}
          >
            <ChevronRight size={11} />
            <span>{part}</span>
          </button>
        );
      })}
      {filename && <span data-tooltip={path}>{file}</span>}
    </nav>
  );
}
