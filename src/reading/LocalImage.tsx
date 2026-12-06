import { t, useLocale } from "../i18n";
import { useEffect, useRef, useState } from "react";
import { api, errorMessage } from "../services/api";
import { createPortal } from "react-dom";
import { ImageLightbox } from "../components/ImageLightbox";
import type { RenderContext as Context } from "./types";
export function LocalImage({
  target,
  alt,
  caption,
  wiki,
  context,
}: {
  target: string;
  alt: string;
  caption: string;
  wiki: boolean;
  context: Context;
}) {
  useLocale();
  const ref = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [src, setSrc] = useState("");
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const parts = caption.split("|");
  const dimensions = /^(\d+)(?:x(\d+))?$/.exec(parts.at(-1)?.trim() || "");
  const description = (
    dimensions ? parts.slice(0, -1).join("|") : caption
  ).trim();
  const label = description || (dimensions ? target : alt || target);
  useEffect(() => {
    if (!ref.current) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "300px" },
    );
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    setSrc("");
    setError("");
    void (
      context.attachments
        ? context.attachments.image(target, wiki)
        : api.readImage(context.vaultId, context.path, target, wiki)
    )
      .then((value) => {
        if (!cancelled) setSrc(value);
      })
      .catch((e) => {
        if (!cancelled) setError(errorMessage(e));
      });
    return () => {
      cancelled = true;
    };
  }, [
    visible,
    context.vaultId,
    context.path,
    context.attachments,
    target,
    wiki,
  ]);
  return (
    <span ref={ref} className="reading-image">
      {src ? (
        <button
          className="image-open"
          ref={button}
          aria-label={t`Открыть изображение: ${label}`}
          data-tooltip={t("Открыть изображение")}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setExpanded(true);
          }}
        >
          <img
            src={src}
            alt={label}
            loading="lazy"
            style={
              dimensions
                ? {
                    width: Math.min(Number(dimensions[1]), 8192),
                    height: dimensions[2]
                      ? Math.min(Number(dimensions[2]), 8192)
                      : undefined,
                    objectFit: "contain",
                  }
                : undefined
            }
          />
        </button>
      ) : (
        <span className="image-placeholder">
          {error || t`Изображение: ${alt || target}`}
        </span>
      )}
      {description && <span className="image-caption">{description}</span>}
      {expanded &&
        createPortal(
          <ImageLightbox
            label={label}
            src={src}
            onClose={() => {
              setExpanded(false);
              button.current?.focus();
            }}
          />,
          document.body,
        )}
    </span>
  );
}
