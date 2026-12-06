import { BrowserError } from "./contracts";

/** Display types only; core validates actual signatures before the server delivers bytes. */
export function passiveType(path: string): string {
  const types: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    bmp: "image/bmp",
    svg: "image/svg+xml",
    pdf: "application/pdf",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    ogg: "audio/ogg",
    flac: "audio/flac",
    m4a: "audio/mp4",
    mp4: "video/mp4",
    "3gp": "video/mp4",
    mov: "video/quicktime",
    webm: "video/webm",
    mkv: "video/x-matroska",
    ogv: "video/ogg",
  };
  const extension = path.split(".").at(-1)?.toLowerCase() ?? "";
  const mime = Object.hasOwn(types, extension) ? types[extension] : undefined;
  if (!mime) throw new BrowserError("unsupported_attachment");
  return mime;
}
export function attachmentData(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 16384)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
  return btoa(binary);
}
