import type { ServiceApi } from "../../services/contracts";
import { BrowserError } from "../../services/browser/contracts";
import type { RenderContext } from "../../reading/types";
import { browserMessage, type BrowserWorkspace } from "./workspace";
import type { VaultId } from "../../protocol/types";
import {
  browserExternalMedia,
  openBrowserExternal,
} from "../../services/browser/externalMedia";

export function browserPreviews(model: BrowserWorkspace, vault: VaultId) {
  function file(path: string) {
    const state = model.getSnapshot();
    if (state.vault?.id !== vault) throw new BrowserError("stale_session");
    const file = state.files.find((file) => file.path === path);
    if (!file) throw new BrowserError("not_found");
    return file.fileId;
  }
  const notes: Pick<
    ServiceApi,
    "resolve" | "documentLink" | "read" | "renderFragment"
  > = {
    resolve: (_vault, source, target) =>
      model.client.resolve(vault, file(source), target),
    documentLink: async (_vault, source, target) => {
      const result = await model.client.resolve(
        vault,
        file(source),
        target,
        false,
      );
      if (!result.path)
        throw new BrowserError(
          result.status === "ambiguous" ? "ambiguous" : "not_found",
        );
      const anchor = target.includes("#")
        ? target.slice(target.indexOf("#"))
        : "";
      return result.path + anchor;
    },
    read: async (_vault, path) => {
      const note = await model.client.read(vault, file(path));
      return {
        path: note.state.path,
        content: note.text,
        revision: note.state.sha256,
      };
    },
    renderFragment: (_vault, path, content, anchor) =>
      model.client.render(vault, file(path), content, anchor),
  };
  const attachmentsFor = (path: string): RenderContext["attachments"] => ({
    image: (target, wiki) =>
      model.client
        .image(vault, file(path), target, wiki)
        .catch((error: unknown) => {
          throw new Error(browserMessage(error));
        }),
    media: (target, wiki) =>
      model.client
        .media(vault, file(path), target, wiki)
        .catch((error: unknown) => {
          throw new Error(browserMessage(error));
        }),
  });
  return {
    notes,
    attachmentsFor,
    externalMedia: browserExternalMedia,
    openExternal: openBrowserExternal,
  };
}
