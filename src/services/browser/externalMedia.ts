import type { MediaKind } from "../contracts";
import { attachmentData } from "./media";
import { t } from "../../i18n";

export async function openBrowserExternal(target: string) {
  const url = new URL(target);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  )
    throw new Error(t("Недопустимый протокол ссылки"));
  window.open(url.href, "_blank", "noopener,noreferrer");
}
function signature(mime: string, bytes: Uint8Array) {
  const starts = (...value: number[]) =>
    value.every((value, index) => bytes[index] === value);
  const ascii = (value: string, offset = 0) =>
    [...value].every(
      (value, index) => bytes[offset + index] === value.charCodeAt(0),
    );
  switch (mime) {
    case "image/png":
      return starts(137, 80, 78, 71, 13, 10, 26, 10);
    case "image/jpeg":
      return starts(255, 216, 255);
    case "image/gif":
      return ascii("GIF87a") || ascii("GIF89a");
    case "image/webp":
      return ascii("RIFF") && ascii("WEBP", 8);
    case "image/bmp":
      return ascii("BM");
    case "application/pdf":
      return ascii("%PDF-");
    case "audio/mpeg":
      return ascii("ID3") || (bytes[0] === 255 && (bytes[1] & 224) === 224);
    case "audio/wav":
      return ascii("RIFF") && ascii("WAVE", 8);
    case "audio/flac":
      return ascii("fLaC");
    case "audio/ogg":
    case "video/ogg":
      return ascii("OggS");
    case "audio/mp4":
    case "video/mp4":
    case "video/quicktime":
      return ascii("ftyp", 4);
    case "audio/webm":
    case "video/webm":
      return starts(26, 69, 223, 163);
    default:
      return false;
  }
}

/** Explicit browser-side CORS fetch. No server proxy, credentials or redirects. */
export async function browserExternalMedia(
  target: string,
  kind: MediaKind,
  signal: AbortSignal,
  transport: typeof fetch = fetch,
) {
  const url = new URL(target);
  if (url.protocol !== "https:" || url.username || url.password)
    throw new Error(
      t(
        "Внешние вложения доступны только по HTTPS без имени и пароля в адресе.",
      ),
    );
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal.aborted) abort();
  signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, 20000);
  const limit = (kind === "image" ? 8 : 64) * 1024 * 1024;
  try {
    const response = await transport(url, {
      method: "GET",
      mode: "cors",
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      signal: controller.signal,
    });
    const mime =
      response.headers
        .get("Content-Type")
        ?.split(";")[0]
        .trim()
        .toLowerCase() ?? "";
    const correctType =
      kind === "pdf" ? mime === "application/pdf" : mime.startsWith(`${kind}/`);
    if (
      !response.ok ||
      !response.body ||
      !correctType ||
      mime === "image/svg+xml"
    ) {
      await response.body?.cancel();
      throw new Error(
        t("Источник не предоставил поддерживаемое внешнее вложение."),
      );
    }
    if (Number(response.headers.get("Content-Length")) > limit) {
      await response.body.cancel();
      throw new Error(t("Внешнее вложение превышает допустимый размер."));
    }
    const reader = response.body.getReader(),
      chunks: Uint8Array[] = [];
    let length = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.length;
        if (length > limit)
          throw new Error(t("Внешнее вложение превышает допустимый размер."));
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    if (controller.signal.aborted)
      throw new DOMException("Aborted", "AbortError");
    if (!signature(mime, bytes))
      throw new Error(
        t("Содержимое внешнего вложения не соответствует его формату."),
      );
    return { mime, data: attachmentData(bytes) };
  } catch (error) {
    if (error instanceof TypeError)
      throw new Error(
        t(
          "Не удалось загрузить внешний ресурс. Проверьте адрес и разрешение CORS на стороне источника.",
        ),
      );
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}
