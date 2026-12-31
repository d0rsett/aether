import { t } from "../i18n";
import { syntaxTree } from "@codemirror/language";
import {
  EditorSelection,
  Text,
  type EditorState,
  type Range,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import {
  autocompletion,
  pickedCompletion,
  type CompletionContext,
  type CompletionResult,
  type Completion,
} from "@codemirror/autocomplete";
import { api } from "../services/api";
export type FormatCommand =
  "bold" | "italic" | "code" | "heading" | "quote" | "list" | "link" | "table";
export function activeFormats(state: EditorState): FormatCommand[] {
  const tree = syntaxTree(state);
  const { from, to } = state.selection.main;
  const at = (position: number) => {
    const formats = new Set<FormatCommand>();
    let node: ReturnType<typeof tree.resolve> | null = tree.resolve(
      position,
      1,
    );
    while (node) {
      if (node.from > from || node.to < to) {
        node = node.parent;
        continue;
      }
      if (node.name === "StrongEmphasis") formats.add("bold");
      if (node.name === "Emphasis") formats.add("italic");
      if (/^(InlineCode|FencedCode|CodeBlock)$/.test(node.name))
        formats.add("code");
      if (/^(ATXHeading|SetextHeading)/.test(node.name)) formats.add("heading");
      if (node.name === "Blockquote") formats.add("quote");
      if (/^(BulletList|OrderedList|ListItem)$/.test(node.name))
        formats.add("list");
      if (node.name === "Link") formats.add("link");
      node = node.parent;
    }
    if (!formats.has("code")) {
      const line = state.doc.lineAt(position);
      for (const match of line.text.matchAll(/!?\[\[[^\]\n]+\]\]/g)) {
        const start = line.from + match.index!;
        if (
          position >= start &&
          position < start + match[0].length &&
          from >= start &&
          to <= start + match[0].length
        )
          formats.add("link");
      }
    }
    return formats;
  };
  const start = at(from),
    end = at(Math.max(from, to - 1));
  return [...start].filter((format) => end.has(format));
}
function codeDelimiters(body: string): [string, string] {
  const runs = [...body.matchAll(/`+/g)].map((match) => match[0].length);
  let open = "`".repeat(Math.max(0, ...runs) + 1);
  let close = open;
  if (/^`|`$/.test(body) || (/^ .* $/s.test(body) && /\S/.test(body))) {
    open += " ";
    close = " " + close;
  }
  return [open, close];
}

const typedPairs = new Map([
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
  ...Array.from("*_~'\"=`", (char): [string, string] => [char, char]),
]);
export function wrapTypedSelection(event: InputEvent, view: EditorView) {
  const marker = event.data;
  const { state } = view;
  if (
    event.inputType !== "insertText" ||
    !event.cancelable ||
    event.isComposing ||
    view.composing ||
    state.readOnly ||
    !marker ||
    !typedPairs.has(marker) ||
    !state.selection.ranges.some((range) => !range.empty)
  )
    return false;
  const change = state.changeByRange((range) => {
    const { from, to, anchor, head } = range;
    if (range.empty)
      return {
        changes: { from, insert: marker },
        range: EditorSelection.cursor(from + 1),
      };
    const [open, close] =
      marker !== "`"
        ? [marker, typedPairs.get(marker)!]
        : codeDelimiters(state.doc.sliceString(from, to));
    return {
      changes: [
        { from, insert: open },
        { from: to, insert: close },
      ],
      range: EditorSelection.range(anchor + open.length, head + open.length),
    };
  });
  event.preventDefault();
  view.dispatch({ ...change, userEvent: "input.wrap", scrollIntoView: true });
  return true;
}

export function formatSelection(
  view: EditorView,
  command: FormatCommand,
): void {
  const { from, to } = view.state.selection.main;
  if (command === "table") {
    view.dispatch({
      changes: {
        from,
        to,
        insert: Text.of([
          "",
          "",
          t("| Заголовок | Заголовок |"),
          "| --- | --- |",
          "|  |  |",
          "",
          "",
        ]),
      },
      userEvent: "input.table",
    });
    view.focus();
    return;
  }
  if (["heading", "quote", "list"].includes(command)) {
    const numbers = new Set<number>();
    for (const range of view.state.selection.ranges) {
      const first = view.state.doc.lineAt(range.from).number;
      const last = view.state.doc.lineAt(
        Math.max(range.from, range.to - 1),
      ).number;
      for (let n = first; n <= last; n++) numbers.add(n);
    }
    const prefix =
      command === "heading" ? "## " : command === "quote" ? "> " : "- ";
    const lines = Array.from(numbers, (n) => view.state.doc.line(n));
    const heading = (text: string) =>
      /^( {0,3})(#{1,6})(?:[ \t]+|$)/.exec(text);
    const remove = lines.every((line) =>
      command === "heading"
        ? !!heading(line.text)
        : line.text.startsWith(prefix),
    );
    view.dispatch({
      changes: lines.map((line) => {
        const existing = command === "heading" ? heading(line.text) : null;
        const indent = existing?.[1].length ?? 0;
        return {
          from: line.from + indent,
          to:
            line.from +
            (existing?.[0].length ?? (remove ? prefix.length : indent)),
          insert: remove ? "" : prefix,
        };
      }),
      userEvent: "input",
    });
  } else {
    const edit = view.state.changeByRange((range) => {
      const { from, to } = range;
      const selected = view.state.doc.sliceString(from, to);
      // Remove syntax markers only from the requested Markdown node. A star in
      // StrongEmphasis is not an italic delimiter.
      const nodeName =
        command === "bold"
          ? "StrongEmphasis"
          : command === "italic"
            ? "Emphasis"
            : command === "code"
              ? "InlineCode"
              : null;
      let wrapper: {
        from: number;
        to: number;
        start: number;
        end: number;
      } | null = null;
      if (nodeName)
        syntaxTree(view.state).iterate({
          from: Math.max(0, from - 1),
          to: Math.min(view.state.doc.length, to + 1),
          enter(node) {
            if (node.name !== nodeName) return;
            const first = node.node.firstChild,
              last = node.node.lastChild;
            if (!first || !last || first === last) return;
            let bodyFrom = first.to,
              bodyTo = last.from;
            if (command === "code") {
              const body = view.state.doc.sliceString(bodyFrom, bodyTo);
              if (
                body.startsWith(" ") &&
                body.endsWith(" ") &&
                /\S/.test(body)
              ) {
                bodyFrom++;
                bodyTo--;
              }
            }
            if (
              (node.from === from && node.to === to) ||
              (bodyFrom <= from && bodyTo >= to)
            )
              wrapper = {
                from: node.from,
                to: node.to,
                start: bodyFrom,
                end: bodyTo,
              };
          },
        });
      if (wrapper) {
        const { from: start, to: end, start: bodyFrom, end: bodyTo } = wrapper;
        const changes = view.state.changes([
          { from: start, to: bodyFrom },
          { from: bodyTo, to: end },
        ]);
        return { changes, range: range.map(changes) };
      }
      let [open, close] =
        command === "bold"
          ? ["**", "**"]
          : command === "italic"
            ? ["*", "*"]
            : command === "code"
              ? ["`", "`"]
              : ["[[", "]]"];
      let start = from,
        end = to,
        body = selected;
      if (command === "bold" || command === "italic") {
        const leading = /^\s*/.exec(body)![0].length;
        const trailing = /\s*$/.exec(body)![0].length;
        if (leading < body.length) {
          start += leading;
          end -= trailing;
          body = view.state.doc.sliceString(start, end);
        } else if (body.length) return { range };
      }
      if (command === "code") {
        [open, close] = codeDelimiters(body);
      }
      if (
        range.empty &&
        command !== "link" &&
        from >= open.length &&
        view.state.doc.sliceString(from - open.length, from) === open &&
        view.state.doc.sliceString(to, to + close.length) === close
      ) {
        return {
          changes: { from: from - open.length, to: to + close.length },
          range: EditorSelection.cursor(from - open.length),
        };
      }
      if (
        command === "link" &&
        selected.startsWith(open) &&
        selected.endsWith(close) &&
        selected.length >= open.length + close.length
      )
        return {
          changes: {
            from,
            to,
            insert: Text.of(
              selected.slice(open.length, -close.length).split("\n"),
            ),
          },
          range: EditorSelection.range(from, to - open.length - close.length),
        };
      else if (
        command === "link" &&
        from >= open.length &&
        view.state.sliceDoc(from - open.length, from) === open &&
        view.state.sliceDoc(to, to + close.length) === close
      )
        return {
          changes: [
            { from: from - open.length, to: from, insert: "" },
            { from: to, to: to + close.length, insert: "" },
          ],
          range: EditorSelection.range(from - open.length, to - open.length),
        };
      else
        return {
          changes: {
            from: start,
            to: end,
            insert: Text.of((open + body + close).split("\n")),
          },
          range: EditorSelection.range(start + open.length, end + open.length),
        };
    });
    view.dispatch({ ...edit, userEvent: "input" });
  }
  view.focus();
}
export const wikiSyntax = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = this.build(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged)
        this.decorations = this.build(update.view);
    }
    build(view: EditorView) {
      const spans: Range<Decoration>[] = [],
        visited = new Set<number>();
      for (const range of view.visibleRanges) {
        const start = view.state.doc.lineAt(range.from).number,
          end = view.state.doc.lineAt(range.to).number;
        for (let number = start; number <= end; number++) {
          if (visited.has(number)) continue;
          visited.add(number);
          const line = view.state.doc.line(number);
          for (const match of line.text.matchAll(/!?\[\[([^\]\n]*)\]\]/g)) {
            let escapes = 0;
            for (
              let at = match.index! - 1;
              at >= 0 && line.text[at] === "\\";
              at--
            )
              escapes++;
            if (escapes % 2) continue;
            const from = line.from + match.index!;
            let node = syntaxTree(view.state).resolve(from, 1),
              literal = false;
            for (;;) {
              if (/Code|URL/.test(node.name)) literal = true;
              if (!node.parent) break;
              node = node.parent;
            }
            if (!literal)
              spans.push(
                Decoration.mark({ class: "wiki-link" }).range(
                  from,
                  from + match[0].length,
                ),
              );
          }
        }
      }
      return Decoration.set(spans, true);
    }
  },
  { decorations: (instance) => instance.decorations },
);
export const livePreview = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = this.build(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet || update.viewportChanged)
        this.decorations = this.build(update.view);
    }
    build(view: EditorView): DecorationSet {
      const spans: Range<Decoration>[] = [];
      const activeLines = new Set(
        view.state.selection.ranges.map(
          (range) => view.state.doc.lineAt(range.head).number,
        ),
      );
      const touches = (from: number, to: number) =>
        view.state.selection.ranges.some(
          (selection) => selection.from <= to && selection.to >= from,
        );
      const wiki: {
        from: number;
        to: number;
      }[] = [];
      const visited = new Set<number>();
      for (const range of view.visibleRanges) {
        const first = view.state.doc.lineAt(range.from).number;
        const last = view.state.doc.lineAt(range.to).number;
        for (let number = first; number <= last; number++) {
          if (visited.has(number)) continue;
          visited.add(number);
          const line = view.state.doc.line(number);
          for (const match of line.text.matchAll(/!?\[\[([^\]\n]+)\]\]/g)) {
            const from = line.from + match.index!,
              to = from + match[0].length;
            let escapes = 0;
            for (
              let at = match.index! - 1;
              at >= 0 && line.text[at] === "\\";
              at--
            )
              escapes++;
            if (escapes % 2) continue;
            let node = syntaxTree(view.state).resolve(from, 1);
            let code = false;
            for (;;) {
              if (/Code/.test(node.name)) code = true;
              if (!node.parent) break;
              node = node.parent;
            }
            if (code) continue;
            wiki.push({ from, to });
            if (match[0].startsWith("!")) {
              spans.push(
                Decoration.mark({ class: "live-attachment-source" }).range(
                  from,
                  to,
                ),
              );
              continue;
            }
            spans.push(
              Decoration.mark({ class: "live-wiki-link" }).range(from, to),
            );
            if (touches(from, to)) continue;
            const opening = match[0].startsWith("!") ? 3 : 2;
            const pipe = match[1].indexOf("|");
            spans.push(
              Decoration.replace({}).range(
                from,
                from + opening + (pipe >= 0 ? pipe + 1 : 0),
              ),
            );
            spans.push(Decoration.replace({}).range(to - 2, to));
          }
        }
      }
      for (const range of view.visibleRanges)
        syntaxTree(view.state).iterate({
          from: range.from,
          to: range.to,
          enter(node) {
            if (["FencedCode", "CodeBlock"].includes(node.name)) return false;
            // Lezer treats a named footnote as a reference link. Its replacement
            // marks would obscure the richer footnote widget over this range.
            if (
              node.name === "Link" &&
              view.state.doc.sliceString(node.from, node.from + 2) === "[^"
            )
              return false;
            if (
              wiki.some((link) => node.from >= link.from && node.to <= link.to)
            )
              return false;
            if (node.name === "Image") {
              spans.push(
                Decoration.mark({ class: "live-attachment-source" }).range(
                  node.from,
                  node.to,
                ),
              );
              return false;
            }
            const line = view.state.doc.lineAt(node.from);
            if (/^ATXHeading\d$/.test(node.name))
              spans.push(
                Decoration.line({
                  class: `live-heading live-h${node.name.slice(-1)}`,
                }).range(line.from),
              );
            if (node.name === "Blockquote")
              for (
                let number = line.number;
                number <=
                view.state.doc.lineAt(Math.max(node.from, node.to - 1)).number;
                number++
              )
                spans.push(
                  Decoration.line({ class: "live-quote" }).range(
                    view.state.doc.line(number).from,
                  ),
                );
            if (node.name === "ListItem")
              spans.push(
                Decoration.line({ class: "live-list-item" }).range(line.from),
              );
            if (
              [
                "HeaderMark",
                "EmphasisMark",
                "CodeMark",
                "LinkMark",
                "StrikethroughMark",
                "URL",
              ].includes(node.name)
            ) {
              if (node.name === "HeaderMark") {
                if (!activeLines.has(line.number))
                  spans.push(Decoration.replace({}).range(node.from, node.to));
                return;
              }
              let parent = node.node.parent;
              while (
                parent &&
                ![
                  "StrongEmphasis",
                  "Emphasis",
                  "InlineCode",
                  "Link",
                  "Image",
                  "Strikethrough",
                ].includes(parent.name)
              )
                parent = parent.parent;
              if (parent && !touches(parent.from, parent.to))
                spans.push(Decoration.replace({}).range(node.from, node.to));
            }
          },
        });
      return Decoration.set(spans, true);
    }
  },
  { decorations: (instance) => instance.decorations },
);
export function applyWikiCompletion(
  view: EditorView,
  completion: Completion,
  from: number,
  to: number,
  insert = completion.label,
) {
  const after = view.state.sliceDoc(to, to + 2);
  const closing = after.startsWith("]]")
    ? ""
    : after.startsWith("]")
      ? "]"
      : "]]";
  view.dispatch({
    changes: { from, to, insert: insert + closing },
    selection: { anchor: from + insert.length + 2 },
    annotations: pickedCompletion.of(completion),
    userEvent: "input.complete",
  });
}
export function linkCompletion(vaultId: string, path: string) {
  return autocompletion({
    icons: false,
    override: [
      async (context: CompletionContext): Promise<CompletionResult | null> => {
        try {
          const match = context.matchBefore(/\[\[[^\]\n|]*/);
          if (!match) return null;
          let syntax = syntaxTree(context.state).resolve(context.pos, -1);
          for (;;) {
            if (/Code/.test(syntax.name)) return null;
            if (!syntax.parent) break;
            syntax = syntax.parent;
          }
          const typed = match.text.slice(2),
            hash = typed.indexOf("#");
          if (hash >= 0) {
            const resolution = await api.resolve(
              vaultId,
              path,
              typed.slice(0, hash),
            );
            if (!resolution.path) return null;
            const content =
              resolution.path === path
                ? context.state.sliceDoc()
                : (await api.read(vaultId, resolution.path)).content;
            const options = await api.anchorOptions(
              vaultId,
              resolution.path,
              content,
            );
            return {
              from: match.from + 2 + hash + 1,
              options: options.map((label) => ({
                label,
                type: label.startsWith("^") ? "variable" : "text",
                apply: applyWikiCompletion,
              })),
              validFor: /^[^\]\n|]*$/,
            };
          }
          const suggestions = await api.linkSuggestions(vaultId, typed);
          return {
            from: match.from + 2,
            getMatch: (completion, matched = []) => {
              const offset = completion.detail?.startsWith("→ ")
                ? 0
                : completion.label.lastIndexOf("/") + 1;
              const result: number[] = [];
              for (let index = 0; index < matched.length; index += 2) {
                const from = Math.max(0, matched[index] - offset);
                const to = matched[index + 1] - offset;
                if (to > from) result.push(from, to);
              }
              return result;
            },
            options: suggestions.map((hit) => ({
              label: hit.alias ?? hit.path.replace(/\.(md|markdown)$/i, ""),
              displayLabel:
                hit.alias ??
                hit.path
                  .split("/")
                  .pop()!
                  .replace(/\.(md|markdown)$/i, ""),
              detail: hit.alias
                ? `→ ${hit.path}`
                : hit.path.includes("/")
                  ? hit.path.slice(0, hit.path.lastIndexOf("/"))
                  : undefined,
              type: "text",
              apply: (view, completion, from, to) =>
                applyWikiCompletion(
                  view,
                  completion,
                  from,
                  to,
                  hit.path.replace(/\.(md|markdown)$/i, "") +
                    (hit.alias ? `|${hit.alias}` : ""),
                ),
            })),
            validFor: /^[^\]\n|#]*$/,
          };
        } catch {
          return null;
        }
      },
    ],
    activateOnTyping: true,
  });
}
