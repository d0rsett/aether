import type { CSSProperties, ReactNode, Ref } from "react";
import type { Typography } from "../workspace/typography";
import type { Mode } from "../components/WorkspaceChrome";
interface Props {
  children: ReactNode;
  shellRef: Ref<HTMLDivElement>;
  left: boolean;
  right: boolean;
  leftWidth: number;
  rightWidth: number;
  typography: Typography;
  mode: Mode;
  dragged: string | null;
}
export function WorkspaceLayout({
  children,
  shellRef,
  left,
  right,
  leftWidth,
  rightWidth,
  typography,
  mode,
  dragged,
}: Props) {
  return (
    <div
      className={`app-shell ${left ? "" : "left-collapsed"}`}
      ref={shellRef}
      style={
        {
          "--note-font-size": `${typography.fontSize}px`,
          "--note-line-height": typography.lineHeight,
          "--note-text-width": `${typography.textWidth}px`,
          "--left-pane-width": `${leftWidth}px`,
          "--right-pane-width": `${rightWidth}px`,
          "--visible-right-width": right ? `${rightWidth}px` : "0px",
        } as CSSProperties
      }
      data-editor-mode={mode}
      onDragOver={(event) => {
        if (!dragged && event.dataTransfer.types.includes("Files")) {
          event.preventDefault();
          event.dataTransfer.dropEffect = "none";
        }
      }}
      onDrop={(event) => {
        if (!dragged && event.dataTransfer.types.includes("Files"))
          event.preventDefault();
      }}
    >
      {children}
    </div>
  );
}
