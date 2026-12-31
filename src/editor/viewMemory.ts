import {
  foldedRanges,
  foldable,
  foldEffect,
  ensureSyntaxTree,
} from "@codemirror/language";
import { Transaction } from "@codemirror/state";
import type { EditorView, ViewUpdate } from "@codemirror/view";

interface Position {
  head: number;
  top: number;
  folds: number[];
}
export function readPosition(key: string): Position | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "null");
    if (
      Number.isSafeInteger(value?.head) &&
      value.head >= 0 &&
      Number.isFinite(value.top) &&
      value.top >= 0 &&
      Array.isArray(value.folds)
    )
      return value;
  } catch {
    /* Optional view state. */
  }
}
export function rememberView(
  view: EditorView,
  key: string,
  saved: Position | undefined,
) {
  const panel =
    view.dom.closest<HTMLElement>(".editor-tab-panel") ?? view.scrollDOM;
  let top = saved?.top ?? 0;
  let frame = 0,
    timer = 0;
  let pending = top > 0;
  if (saved?.folds.length) {
    const { state } = view;
    ensureSyntaxTree(state, state.doc.length, 60);
    const effects = saved.folds.flatMap((pos) => {
      if (!Number.isSafeInteger(pos) || pos < 0 || pos > state.doc.length)
        return [];
      const line = state.doc.lineAt(pos);
      const range = foldable(state, line.from, line.to);
      return range && range.from === pos ? [foldEffect.of(range)] : [];
    });
    if (effects.length)
      view.dispatch({
        effects,
        annotations: Transaction.addToHistory.of(false),
      });
  }
  function save() {
    clearTimeout(timer);
    const { state } = view;
    const folds: number[] = [];
    foldedRanges(state).between(0, state.doc.length, (from) => {
      folds.push(from);
    });
    try {
      localStorage.setItem(
        key,
        JSON.stringify({ head: state.selection.main.head, top, folds }),
      );
    } catch {
      /* Do not interfere with draft recovery. */
    }
  }
  function schedule() {
    clearTimeout(timer);
    timer = window.setTimeout(save, 160);
  }
  function scroll() {
    if (!pending && panel.clientHeight) {
      top = panel.scrollTop;
      schedule();
    }
  }
  function show() {
    if (!pending || frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (!panel.clientHeight) return;
      panel.scrollTop = top;
      pending = false;
    });
  }
  function update(change: ViewUpdate) {
    if (
      change.selectionSet ||
      change.docChanged ||
      foldedRanges(change.startState) !== foldedRanges(change.state)
    )
      schedule();
  }
  panel.addEventListener("scroll", scroll);
  window.addEventListener("aether-flush-view", save);
  window.addEventListener("pagehide", save);
  return {
    update,
    show,
    destroy() {
      cancelAnimationFrame(frame);
      panel.removeEventListener("scroll", scroll);
      window.removeEventListener("aether-flush-view", save);
      window.removeEventListener("pagehide", save);
      save();
    },
  };
}
