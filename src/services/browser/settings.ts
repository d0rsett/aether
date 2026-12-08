import type {
  PortableSettingsSnapshot,
  PortableVaultSettings,
} from "../contracts";
import { decodeFileState } from "../../protocol/codec";
import { BrowserError, record } from "./contracts";
export const portableSettingsPath = "aether.settings.json";
export function portableSettings(value: unknown): PortableVaultSettings {
  const row = record(value);
  if (
    row.schemaVersion !== 1 ||
    typeof row.attachmentFolderPath !== "string" ||
    row.attachmentFolderPath.length > 4096 ||
    typeof row.useMarkdownLinks !== "boolean" ||
    !["absolute", "relative", "shortest"].includes(String(row.newLinkFormat)) ||
    Object.keys(row).some(
      (key) =>
        ![
          "schemaVersion",
          "attachmentFolderPath",
          "useMarkdownLinks",
          "newLinkFormat",
        ].includes(key),
    )
  )
    throw new BrowserError("invalid_response");
  const newLinkFormat = row.newLinkFormat;
  if (
    newLinkFormat !== "absolute" &&
    newLinkFormat !== "relative" &&
    newLinkFormat !== "shortest"
  )
    throw new BrowserError("invalid_response");
  return {
    schemaVersion: 1,
    attachmentFolderPath: row.attachmentFolderPath,
    useMarkdownLinks: row.useMarkdownLinks,
    newLinkFormat,
  };
}
export function settingsSnapshot(value: unknown) {
  const row = record(value);
  if (
    row.revision !== null &&
    (typeof row.revision !== "string" || !/^[0-9a-f]{64}$/.test(row.revision))
  )
    throw new BrowserError("invalid_response");
  const source = row.source;
  if (source !== "portable" && source !== "obsidian" && source !== "default")
    throw new BrowserError("invalid_response");
  const file = row.file === null ? null : decodeFileState(row.file);
  if (
    file &&
    (file.kind !== "live" ||
      file.path !== portableSettingsPath ||
      file.sha256 !== row.revision)
  )
    throw new BrowserError("invalid_response");
  if (!!file !== (row.revision !== null) || (source === "portable") !== !!file)
    throw new BrowserError("invalid_response");
  const snapshot: PortableSettingsSnapshot = {
    settings: portableSettings(row.settings),
    revision: row.revision,
    source,
  };
  return { ...snapshot, file };
}
