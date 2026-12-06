import type { PreparedUpload } from "./client";
import { BrowserError } from "./contracts";
import { MAX_INLINE_BYTES } from "../../protocol/codec";

export function randomId<P extends string>(prefix: P): `${P}_${string}` {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `${prefix}_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}
export async function sha256(bytes: Uint8Array): Promise<string> {
  const buffer = new Uint8Array(bytes).buffer;
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", buffer)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}
export async function inlineContent(text: string) {
  const bytes = new TextEncoder().encode(text);
  if (
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) !==
    text
  )
    throw new BrowserError("unsupported_note");
  if (bytes.length > MAX_INLINE_BYTES) throw new BrowserError("note_too_large");
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return {
    kind: "inline" as const,
    base64: btoa(binary),
    sha256: await sha256(bytes),
    byteLength: bytes.length,
  };
}

/** Capture immutable upload identity; retries validate the retained bytes before sending. */
export async function prepareUpload(
  input: Uint8Array,
): Promise<PreparedUpload> {
  if (input.length > 25 * 1024 * 1024)
    throw new BrowserError("attachment_too_large");
  const bytes = new Uint8Array(input);
  return Object.freeze({
    uploadId: randomId("upl"),
    sha256: await sha256(bytes),
    byteLength: bytes.length,
    bytes,
  });
}
