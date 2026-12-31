import { t } from "../i18n";
import { EditorView } from "@codemirror/view";
import { Text } from "@codemirror/state";
import {
  undo,
  redo,
  undoDepth,
  redoDepth,
  selectAll,
} from "@codemirror/commands";
import { useContextMenu } from "../components/ContextMenu";
import { pasteClipboard } from "./attachments";
import { binding, shortcutLabel, type Shortcuts } from "../workspace/shortcuts";
import { formatSelection, activeFormats } from "./enhancements";
import type { MouseEvent } from "react";
interface Options {
  getEditor: () => EditorView | null;
  show: ReturnType<typeof useContextMenu>["show"];
  shortcuts: Shortcuts;
  onSave: () => void;
}
export function showEditorContextMenu(
  event: MouseEvent<HTMLDivElement>,
  { getEditor, show, shortcuts, onSave }: Options,
) {
  const view = getEditor();
  if (!view) return;
  const point = view.posAtCoords({
    x: event.clientX,
    y: event.clientY,
  });
  const selection = view.state.selection.main;
  if (
    point !== null &&
    (selection.empty || point < selection.from || point > selection.to)
  )
    view.dispatch({ selection: { anchor: point } });
  const selected = view.state.selection.main;
  const snapshot = view.state.doc;
  const copiedText = view.state.sliceDoc(selected.from, selected.to);
  const copy = () => navigator.clipboard.writeText(copiedText);
  const ensureCurrent = () => {
    if (getEditor() !== view || view.state.readOnly)
      throw new Error(t("Редактор недоступен для изменения."));
    if (view.state.doc !== snapshot)
      throw new Error(t("Текст изменился. Откройте меню ещё раз."));
  };
  const formats = activeFormats(view.state);
  const formatting = selected.empty
    ? []
    : (
        [
          ["bold", t("Жирный"), shortcutLabel(binding(shortcuts, "bold"))],
          ["italic", t("Курсив"), shortcutLabel(binding(shortcuts, "italic"))],
          ["code", t("Код"), ""],
          ["heading", t("Заголовок"), ""],
          ["quote", t("Цитата"), ""],
          ["list", t("Список"), ""],
          ["link", t("Wiki-ссылка"), ""],
        ] as const
      ).map(([type, label, shortcut], index) => ({
        label,
        shortcut,
        heading: index === 0 ? t("Форматирование") : undefined,
        divider: index === 0,
        checked: formats.includes(type),
        disabled: view.state.readOnly,
        run: () => {
          ensureCurrent();
          view.dispatch({
            selection: { anchor: selected.anchor, head: selected.head },
          });
          formatSelection(view, type);
        },
      }));
  show(event, t("Действия редактора"), [
    {
      label: t("Вставить таблицу"),
      disabled: view.state.readOnly,
      run: () => {
        ensureCurrent();
        formatSelection(view, "table");
      },
    },
    {
      label: t("Отменить"),
      shortcut: shortcutLabel(binding(shortcuts, "undo")),
      disabled: undoDepth(view.state) === 0 || view.state.readOnly,
      run: () => {
        ensureCurrent();
        undo(view);
      },
    },
    {
      label: t("Повторить"),
      shortcut: shortcutLabel(binding(shortcuts, "redo")),
      disabled: redoDepth(view.state) === 0 || view.state.readOnly,
      run: () => {
        ensureCurrent();
        redo(view);
      },
    },
    {
      label: t("Вырезать"),
      shortcut: "Ctrl X",
      divider: true,
      disabled: selected.empty || view.state.readOnly,
      run: async () => {
        ensureCurrent();
        await copy();
        ensureCurrent();
        view.dispatch({
          changes: { from: selected.from, to: selected.to },
          selection: { anchor: selected.from },
          userEvent: "delete.cut",
        });
      },
    },
    {
      label: t("Копировать"),
      shortcut: "Ctrl C",
      disabled: selected.empty,
      run: copy,
    },
    {
      label: t("Вставить"),
      shortcut: "Ctrl V",
      disabled: view.state.readOnly,
      run: async () => {
        ensureCurrent();
        if (await pasteClipboard(view)) return;
        const text = await navigator.clipboard.readText();
        ensureCurrent();
        view.dispatch({
          changes: {
            from: selected.from,
            to: selected.to,
            insert: Text.of(text.replace(/\r\n?/g, "\n").split("\n")),
          },
          selection: {
            anchor: selected.from + text.replace(/\r\n?/g, "\n").length,
          },
          userEvent: "input.paste",
        });
      },
    },
    ...formatting,
    {
      label: t("Выделить всё"),
      shortcut: "Ctrl A",
      divider: true,
      run: () => {
        selectAll(view);
      },
    },
    {
      label: t("Сохранить заметку"),
      shortcut: shortcutLabel(binding(shortcuts, "save")),
      divider: true,
      disabled: view.state.readOnly,
      run: () => onSave(),
    },
  ]);
}
