import { t, useLocale } from "../i18n";
import { Fragment, lazy, Suspense, type ReactNode } from "react";
import { api, errorMessage, type RenderNode } from "../services/api";
import {
  FileText,
  Info,
  Lightbulb,
  AlertTriangle,
  CircleAlert,
  CheckCircle2,
  HelpCircle,
  List,
  Quote,
  Bug,
  Flame,
} from "lucide-react";
import { NoteHover } from "./NoteHover";
import { NoteEmbed } from "./NoteEmbed";
import { HighlightedCode } from "./HighlightedCode";
import { EditableTable } from "../components/TableEditor";
import { followFootnote } from "./footnotes";
import { InlineFootnote } from "./InlineFootnote";
import { LocalMedia, mediaTarget } from "./LocalMedia";
import { ExternalMedia, externalKind } from "./ExternalMedia";
import { renderHtmlNodes } from "./html";
import type { RenderContext } from "./types";
import { LocalImage } from "./LocalImage";
const imageTarget = /\.(png|jpe?g|gif|webp|svg|bmp)(?:#|$)/i;
const attachmentTarget =
  /\.(pdf|mp3|wav|ogg|m4a|flac|3gp|mp4|webm|mov|mkv|ogv|canvas|txt|csv|docx|xlsx|pptx|zip|png|jpe?g|gif|webp|svg|bmp)(?:#|$)/i;
function revealAttachment(context: Context, target: string, wiki: boolean) {
  void api
    .resolveAttachment(context.vaultId, context.path, target, wiki)
    .then((path) => api.reveal(context.vaultId, path))
    .catch((error) => context.onError(errorMessage(error)));
}
const MathView = lazy(() =>
  import("./RichBlocks").then((m) => ({ default: m.MathView })),
);
const Diagram = lazy(() =>
  import("./RichBlocks").then((m) => ({ default: m.Diagram })),
);
type Context = RenderContext;
function text(node: RenderNode): string {
  return node.text || node.children.map(text).join("");
}
function tableCellPreview(node: RenderNode): ReactNode {
  const children = node.children.map((child, index) => (
    <Fragment key={index}>{tableCellPreview(child)}</Fragment>
  ));
  switch (node.kind) {
    case "text":
      return node.text;
    case "code":
      return <code>{node.text}</code>;
    case "strong":
      return <strong>{children}</strong>;
    case "emphasis":
      return <em>{children}</em>;
    case "strike":
      return <del>{children}</del>;
    case "highlight":
      return <mark>{children}</mark>;
    case "link":
    case "wiki":
      return (
        <span className="table-preview-link">
          {children.length ? children : node.target}
        </span>
      );
    case "break":
      return <br />;
    case "literalHtml":
      return /^<br\s*\/?>$/i.test(node.text.trim()) ? <br /> : node.text;
    default:
      return children.length ? children : node.text;
  }
}
function containsNoteEmbed(node: RenderNode): boolean {
  return isNoteEmbed(node) || node.children.some(containsNoteEmbed);
}
function isNoteEmbed(node: RenderNode): boolean {
  return (
    (node.kind === "embed" &&
      !safeExternal(node.target) &&
      !imageTarget.test(node.target) &&
      !attachmentTarget.test(node.target)) ||
    (node.kind === "image" &&
      /\.(md|markdown)(?:#|$)/i.test(node.target) &&
      !/^[a-z][a-z0-9+.-]*:/i.test(node.target))
  );
}
export function safeExternal(value: string): boolean {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol);
  } catch {
    return false;
  }
}
export function Nodes({
  nodes,
  context,
  head = false,
}: {
  nodes: RenderNode[];
  context: Context;
  head?: boolean;
}) {
  useLocale();
  if (!context.textOnly && nodes.some((node) => node.kind === "literalHtml"))
    return renderHtmlNodes(nodes, context, head);
  return nodes.map((node, index) => (
    <Fragment key={index}>{renderNode(node, context, head)}</Fragment>
  ));
}
export function renderNode(
  node: RenderNode,
  context: Context,
  head = false,
): ReactNode {
  if (context.textOnly) {
    if (
      context.externalMedia &&
      safeExternal(node.target) &&
      (node.kind === "image" || node.kind === "embed")
    )
      return (
        <ExternalMedia
          key={JSON.stringify([
            context.vaultId,
            context.path,
            node.target,
            node.kind,
          ])}
          target={node.target}
          alt={text(node)}
          kind={externalKind(node.target)}
          context={context}
        />
      );
    if (context.notes && isNoteEmbed(node))
      return (
        <NoteEmbed
          target={node.target}
          label={text(node) || node.target}
          wiki={node.kind === "embed"}
          context={context}
        />
      );
    if (
      context.attachments &&
      !safeExternal(node.target) &&
      (node.kind === "image" || node.kind === "embed")
    ) {
      if (imageTarget.test(node.target))
        return (
          <LocalImage
            target={node.target}
            alt={text(node)}
            caption={node.text}
            wiki={node.kind === "embed"}
            context={context}
          />
        );
      if (mediaTarget.test(node.target))
        return (
          <LocalMedia
            target={node.target}
            wiki={node.kind === "embed"}
            context={context}
          />
        );
    }
    if (
      node.kind === "image" ||
      node.kind === "embed" ||
      node.kind === "embedLimit"
    )
      return (
        <span className="browser-unavailable">
          {node.target} — {t("Встраивание недоступно в браузере.")}
        </span>
      );
    if (node.kind === "literalHtml") return <span>{node.text}</span>;
    if (
      (node.kind === "wiki" || node.kind === "link") &&
      attachmentTarget.test(node.target)
    )
      return (
        <span className="browser-unavailable">
          {node.target} — {t("Вложение недоступно в браузере.")}
        </span>
      );
  }
  const children = (
    <Nodes nodes={node.children} context={context} head={head} />
  );
  const source = {
    "data-source-line": node.line,
    "data-source-end": node.endLine,
  };
  const open = (target: string, wiki: boolean) => {
    if (context.textOnly) {
      if (safeExternal(target)) {
        if (context.openExternal)
          void context
            .openExternal(target)
            .catch((error) => context.onError(errorMessage(error)));
        else window.open(target, "_blank", "noopener,noreferrer");
        return;
      }
      if (context.onLink) context.onLink(target, wiki);
      else if (!wiki && context.notes)
        void context.notes
          .documentLink(context.vaultId, context.path, target)
          .then(context.onWiki)
          .catch(() =>
            context.onError(
              t("Не удалось открыть исходную заметку. Проверьте ссылку."),
            ),
          );
      else context.onWiki(target);
      return;
    }
    if (!safeExternal(target) && attachmentTarget.test(target)) {
      revealAttachment(context, target, wiki);
      return;
    }
    if (wiki) {
      context.onWiki(target);
      return;
    }
    if (safeExternal(target)) {
      void api
        .openExternal(target)
        .catch((e) => context.onError(errorMessage(e)));
      return;
    }
    void api
      .documentLink(context.vaultId, context.path, target)
      .then(context.onWiki)
      .catch((e) => context.onError(errorMessage(e)));
  };
  switch (node.kind) {
    case "embedLimit":
      return (
        <button
          type="button"
          className="note-embed"
          onClick={() => context.onWiki(node.target)}
        >
          {t(" Показано слишком много встроенных заметок. Открыть:")}{" "}
          {text(node) || node.target}
        </button>
      );
    case "comment":
      return null;
    case "text":
      return node.text;
    case "paragraph":
      return containsNoteEmbed(node) ? (
        <div {...source}>{children}</div>
      ) : (
        <p {...source}>{children}</p>
      );
    case "heading": {
      const H = (["h1", "h2", "h3", "h4", "h5", "h6"] as const)[
        Math.max(0, Math.min(5, node.level - 1))
      ];
      return <H {...source}>{children}</H>;
    }
    case "emphasis":
      return <em>{children}</em>;
    case "strong":
      return <strong>{children}</strong>;
    case "strike":
      return <del>{children}</del>;
    case "highlight":
      return <mark>{children}</mark>;
    case "calloutTitle":
      return (
        <>
          {node.text}
          {children}
        </>
      );
    case "callout": {
      const kind = node.target.toLowerCase();
      const Icon = /^(tip|hint|important)$/.test(kind)
        ? Lightbulb
        : /^(warning|caution|attention)$/.test(kind)
          ? AlertTriangle
          : /^(danger|error|failure|fail|missing)$/.test(kind)
            ? CircleAlert
            : /^(success|check|done)$/.test(kind)
              ? CheckCircle2
              : /^(question|help|faq)$/.test(kind)
                ? HelpCircle
                : /^(abstract|summary|tldr)$/.test(kind)
                  ? List
                  : /^(quote|cite)$/.test(kind)
                    ? Quote
                    : kind === "bug"
                      ? Bug
                      : kind === "example"
                        ? Flame
                        : Info;
      const title = node.children[0];
      const body = <Nodes nodes={node.children.slice(1)} context={context} />;
      const heading = (
        <>
          <Icon className="callout-icon" size={17} aria-hidden="true" />
          <span>{title ? renderNode(title, context) : node.target}</span>
        </>
      );
      return node.level ? (
        <details
          className="reading-callout"
          data-callout={node.target}
          open={node.level === 1}
          {...source}
        >
          <summary>{heading}</summary>
          {body}
        </details>
      ) : (
        <aside
          className="reading-callout"
          data-callout={node.target}
          {...source}
        >
          <div className="callout-title">{heading}</div>
          {body}
        </aside>
      );
    }
    case "quote":
      return <blockquote {...source}>{children}</blockquote>;
    case "list":
      return <ul {...source}>{children}</ul>;
    case "orderedList":
      return (
        <ol start={node.level} {...source}>
          {children}
        </ol>
      );
    case "item":
      return <li {...source}>{children}</li>;
    case "code":
      return <code>{node.text}</code>;
    case "codeBlock":
      return node.target === "mermaid" ? (
        <div {...source}>
          <Suspense fallback={<pre>{text(node)}</pre>}>
            <Diagram code={text(node)} dark={context.theme !== "light"} />
          </Suspense>
        </div>
      ) : (
        <div className="reading-code" {...source}>
          {node.target && <small>{node.target}</small>}
          <pre>
            <HighlightedCode source={text(node)} language={node.target} />
          </pre>
        </div>
      );
    case "math":
      return (
        <Suspense fallback={<code>{node.text}</code>}>
          <MathView value={node.text} display={!!node.level} />
        </Suspense>
      );
    case "link":
    case "wiki": {
      const blocked =
        node.kind === "link" &&
        /^[a-z][a-z0-9+.-]*:/i.test(node.target) &&
        !safeExternal(node.target);
      const link = blocked ? (
        <span
          className="blocked-link"
          data-tooltip={t("Недопустимый протокол ссылки")}
        >
          {children}
        </span>
      ) : (
        <a
          href="#"
          data-tooltip={
            safeExternal(node.target) || attachmentTarget.test(node.target)
              ? node.target
              : undefined
          }
          onClick={(e) => {
            e.preventDefault();
            open(node.target, node.kind === "wiki");
          }}
        >
          {children}
        </a>
      );
      return !blocked &&
        !context.textOnly &&
        !safeExternal(node.target) &&
        !attachmentTarget.test(node.target) ? (
        <NoteHover
          target={node.target}
          wiki={node.kind === "wiki"}
          context={context}
        >
          {link}
        </NoteHover>
      ) : (
        link
      );
    }
    case "image":
    case "embed": {
      if (safeExternal(node.target))
        return (
          <ExternalMedia
            key={JSON.stringify([
              context.vaultId,
              context.path,
              node.target,
              node.kind,
            ])}
            target={node.target}
            alt={node.children.map(text).join("")}
            kind={externalKind(node.target)}
            context={context}
          />
        );
      if (mediaTarget.test(node.target))
        return (
          <LocalMedia
            key={JSON.stringify([
              context.vaultId,
              context.path,
              node.target,
              node.kind,
            ])}
            target={node.target}
            wiki={node.kind === "embed"}
            context={context}
          />
        );
      if (isNoteEmbed(node))
        return (
          <NoteEmbed
            target={node.target}
            label={text(node) || node.target}
            wiki={node.kind === "embed"}
            context={context}
          />
        );
      if (node.kind === "embed" && !imageTarget.test(node.target))
        return (
          <button
            className={
              attachmentTarget.test(node.target)
                ? "note-embed attachment-card"
                : "note-embed"
            }
            data-tooltip={
              attachmentTarget.test(node.target)
                ? t("Открыть вложение в проводнике")
                : undefined
            }
            onClick={() =>
              attachmentTarget.test(node.target)
                ? revealAttachment(context, node.target, true)
                : context.onWiki(node.target)
            }
          >
            <FileText size={17} /> {text(node) || node.target}
          </button>
        );
      if (
        node.kind === "image" &&
        !imageTarget.test(node.target) &&
        attachmentTarget.test(node.target)
      )
        return (
          <button
            className="note-embed attachment-card"
            data-tooltip={t("Открыть вложение в проводнике")}
            onClick={() => revealAttachment(context, node.target, false)}
          >
            <FileText size={17} />
            {text(node) || node.target}
          </button>
        );
      return (
        <LocalImage
          target={node.target}
          alt={node.children.map(text).join("")}
          caption={
            node.kind === "image" || node.hasAlias
              ? node.children.map(text).join("")
              : ""
          }
          wiki={node.kind === "embed"}
          context={context}
        />
      );
    }
    case "table": {
      const table = context.tableFor?.(node) ?? context.table;
      return (
        <div className="reading-table" {...source}>
          {table ? (
            <EditableTable
              key={table.version}
              {...table}
              previews={node.children.map((row) =>
                row.children.map(tableCellPreview),
              )}
            />
          ) : (
            <>
              <table>
                {node.children.map((row, i) =>
                  row.kind === "tableHead" ? (
                    <thead key={i}>
                      <tr>
                        <Nodes nodes={row.children} context={context} head />
                      </tr>
                    </thead>
                  ) : (
                    <tbody key={i}>{renderNode(row, context)}</tbody>
                  ),
                )}
              </table>
            </>
          )}
        </div>
      );
    }
    case "tableRow":
      return <tr>{children}</tr>;
    case "tableCell": {
      const align =
        node.target === "left" ||
        node.target === "center" ||
        node.target === "right"
          ? node.target
          : undefined;
      return head ? (
        <th style={{ textAlign: align }}>{children}</th>
      ) : (
        <td style={{ textAlign: align }}>{children}</td>
      );
    }
    case "task":
      return (
        <input
          type="checkbox"
          checked={!!node.level}
          disabled={!context.onTask}
          onChange={() => context.onTask?.(node)}
          aria-label={node.level ? t("Выполнено") : t("Не выполнено")}
        />
      );
    case "rule":
      return <hr {...source} />;
    case "break":
      return <br />;
    case "literalHtml":
      return renderHtmlNodes([node], context);
    case "inlineFootnote":
      return <InlineFootnote number={node.level}>{children}</InlineFootnote>;
    case "footnote":
      return (
        <aside
          className="reading-footnote"
          data-footnote={node.target}
          tabIndex={-1}
          {...source}
        >
          <sup>{node.target}</sup>
          {children}
          <button
            type="button"
            aria-label={t`Вернуться из сноски ${node.target}`}
            onClick={(event) =>
              context.onFootnote
                ? context.onFootnote(node.target, true, node.from)
                : followFootnote(event.currentTarget, node.target, true)
            }
          >
            ↩
          </button>
        </aside>
      );
    case "footnoteRef":
      return (
        <sup>
          <button
            type="button"
            data-footnote-ref={node.target}
            aria-label={t`Перейти к сноске ${node.target}`}
            onClick={(event) =>
              context.onFootnote
                ? context.onFootnote(node.target, false, node.from)
                : followFootnote(event.currentTarget, node.target)
            }
          >
            {node.target}
          </button>
        </sup>
      );
    default:
      return children;
  }
}

export type { RenderContext } from "./types";
