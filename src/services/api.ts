import { t } from "../i18n";
import { trackTransfer } from "./transferStatus";
import type { AppError, ServiceApi, SyncApi } from "./contracts";
import { desktopServices } from "./runtime";
import { previewApi } from "./preview";
import { browserServer } from "./environment";
import { BrowserClient } from "./browser/client";
export const server = browserServer ? new BrowserClient(location.origin) : null;
export type * from "./contracts";
export { desktop } from "./environment";

const services = desktopServices;
const syncUnavailable = () =>
  Promise.reject({ code: "UnsupportedEnvironment" });
export const syncApi: SyncApi = services
  ? {
      savedLogin: (...args) =>
        services.then(({ desktopSync }) => desktopSync.savedLogin(...args)),
      forgetLogin: (...args) =>
        services.then(({ desktopSync }) => desktopSync.forgetLogin(...args)),
      previewFolderMerge: (input) =>
        services.then(({ desktopSync }) =>
          desktopSync.previewFolderMerge(input),
        ),
      applyFolderMerge: (input) =>
        services.then(({ desktopSync }) => desktopSync.applyFolderMerge(input)),
      filesystem: (input) =>
        services.then(({ desktopSync }) => desktopSync.filesystem(input)),
      conflicts: (vaultId, history) =>
        services.then(({ desktopSync }) =>
          desktopSync.conflicts(vaultId, history),
        ),
      mergeDraft: (input) =>
        services.then(({ desktopSync }) => desktopSync.mergeDraft(input)),
      saveMergeDraft: (input) =>
        services.then(({ desktopSync }) => desktopSync.saveMergeDraft(input)),
      reconcile: (input) =>
        services.then(({ desktopSync }) => desktopSync.reconcile(input)),
      queueControl: (...args) =>
        services.then(({ desktopSync }) => desktopSync.queueControl(...args)),
      note: (input) =>
        services.then(({ desktopSync }) => desktopSync.note(input)),
      protectDraft: (input) =>
        services.then(({ desktopSync }) => desktopSync.protectDraft(input)),
      versions: (input) =>
        services.then(({ desktopSync }) => desktopSync.versions(input)),
      resolveNote: (input) =>
        services.then(({ desktopSync }) => desktopSync.resolveNote(input)),
      exportVersion: (input) =>
        services.then(({ desktopSync }) => desktopSync.exportVersion(input)),
      initialUpload: (input) =>
        trackTransfer(input.vaultId, () =>
          services.then(({ desktopSync }) => desktopSync.initialUpload(input)),
        ),
      initialDownload: (input) =>
        trackTransfer(input.vaultId, () =>
          services.then(({ desktopSync }) =>
            desktopSync.initialDownload(input),
          ),
        ),
      initialRetry: (vault) =>
        trackTransfer(vault, () =>
          services.then(({ desktopSync }) => desktopSync.initialRetry(vault)),
        ),
      status: (...args) =>
        services.then(({ desktopSync }) => desktopSync.status(...args)),
      vaults: (...args) =>
        services.then(({ desktopSync }) => desktopSync.vaults(...args)),
      connect: (...args) =>
        services.then(({ desktopSync }) => desktopSync.connect(...args)),
      disconnect: (...args) =>
        services.then(({ desktopSync }) => desktopSync.disconnect(...args)),
    }
  : {
      savedLogin: syncUnavailable,
      forgetLogin: syncUnavailable,
      previewFolderMerge: syncUnavailable,
      applyFolderMerge: syncUnavailable,
      filesystem: syncUnavailable,
      conflicts: syncUnavailable,
      mergeDraft: syncUnavailable,
      saveMergeDraft: syncUnavailable,
      reconcile: syncUnavailable,
      queueControl: syncUnavailable,
      note: syncUnavailable,
      protectDraft: syncUnavailable,
      versions: syncUnavailable,
      resolveNote: syncUnavailable,
      exportVersion: syncUnavailable,
      initialUpload: syncUnavailable,
      initialDownload: syncUnavailable,
      initialRetry: syncUnavailable,
      status: syncUnavailable,
      vaults: syncUnavailable,
      connect: syncUnavailable,
      disconnect: syncUnavailable,
    };

export const api: ServiceApi = services
  ? {
      portableSettings: (...args) =>
        services.then(({ desktopApi }) => desktopApi.portableSettings(...args)),
      savePortableSettings: (...args) =>
        services.then(({ desktopApi }) =>
          desktopApi.savePortableSettings(...args),
        ),
      graph: (...args) =>
        services.then(({ desktopApi }) => desktopApi.graph(...args)),
      propertyTypes: (...args) =>
        services.then(({ desktopApi }) => desktopApi.propertyTypes(...args)),
      templateFolder: (...args) =>
        services.then(({ desktopApi }) => desktopApi.templateFolder(...args)),
      propertyCatalog: (...args) =>
        services.then(({ desktopApi }) => desktopApi.propertyCatalog(...args)),
      setPropertyType: (...args) =>
        services.then(({ desktopApi }) => desktopApi.setPropertyType(...args)),
      importAttachments: (...args) =>
        services.then(({ desktopApi }) =>
          desktopApi.importAttachments(...args),
        ),
      attachmentLinks: (...args) =>
        services.then(({ desktopApi }) => desktopApi.attachmentLinks(...args)),
      resolveAttachment: (...args) =>
        services.then(({ desktopApi }) =>
          desktopApi.resolveAttachment(...args),
        ),
      renameDirectory: (...args) =>
        services.then(({ desktopApi }) => desktopApi.renameDirectory(...args)),
      trashDirectory: (...args) =>
        services.then(({ desktopApi }) => desktopApi.trashDirectory(...args)),
      reveal: (...args) =>
        services.then(({ desktopApi }) => desktopApi.reveal(...args)),
      anchorOptions: (...args) =>
        services.then(({ desktopApi }) => desktopApi.anchorOptions(...args)),
      renderMarkdown: (...args) =>
        services.then(({ desktopApi }) => desktopApi.renderMarkdown(...args)),
      renderFragment: (...args) =>
        services.then(({ desktopApi }) => desktopApi.renderFragment(...args)),
      readImage: (...args) =>
        services.then(({ desktopApi }) => desktopApi.readImage(...args)),
      readMedia: (...args) =>
        services.then(({ desktopApi }) => desktopApi.readMedia(...args)),
      readExternalMedia: (...args) =>
        services.then(({ desktopApi }) =>
          desktopApi.readExternalMedia(...args),
        ),
      documentLink: (...args) =>
        services.then(({ desktopApi }) => desktopApi.documentLink(...args)),
      openExternal: (...args) =>
        services.then(({ desktopApi }) => desktopApi.openExternal(...args)),
      restore: (...args) =>
        services.then(({ desktopApi }) => desktopApi.restore(...args)),
      choose: (...args) =>
        services.then(({ desktopApi }) => desktopApi.choose(...args)),
      vaults: (...args) =>
        services.then(({ desktopApi }) => desktopApi.vaults(...args)),
      switchVault: (...args) =>
        services.then(({ desktopApi }) => desktopApi.switchVault(...args)),
      chooseVaultParent: (...args) =>
        services.then(({ desktopApi }) =>
          desktopApi.chooseVaultParent(...args),
        ),
      createVault: (...args) =>
        services.then(({ desktopApi }) => desktopApi.createVault(...args)),
      list: (...args) =>
        services.then(({ desktopApi }) => desktopApi.list(...args)),
      read: (...args) =>
        services.then(({ desktopApi }) => desktopApi.read(...args)),
      save: (...args) =>
        services.then(({ desktopApi }) => desktopApi.save(...args)),
      create: (...args) =>
        services.then(({ desktopApi }) => desktopApi.create(...args)),
      createCanvas: (...args) =>
        services.then(({ desktopApi }) => desktopApi.createCanvas(...args)),
      mkdir: (...args) =>
        services.then(({ desktopApi }) => desktopApi.mkdir(...args)),
      previewRename: (...args) =>
        services.then(({ desktopApi }) => desktopApi.previewRename(...args)),
      renamePage: (...args) =>
        services.then(({ desktopApi }) => desktopApi.renamePage(...args)),
      applyRename: (...args) =>
        services.then(({ desktopApi }) => desktopApi.applyRename(...args)),
      renameState: (...args) =>
        services.then(({ desktopApi }) => desktopApi.renameState(...args)),
      undoRename: (...args) =>
        services.then(({ desktopApi }) => desktopApi.undoRename(...args)),
      locateAnchor: (...args) =>
        services.then(({ desktopApi }) => desktopApi.locateAnchor(...args)),
      assetRevision: (...args) =>
        services.then(({ desktopApi }) => desktopApi.assetRevision(...args)),
      trash: (...args) =>
        services.then(({ desktopApi }) => desktopApi.trash(...args)),
      indexStatus: (...args) =>
        services.then(({ desktopApi }) => desktopApi.indexStatus(...args)),
      inspect: (...args) =>
        services.then(({ desktopApi }) => desktopApi.inspect(...args)),
      search: (...args) =>
        services.then(({ desktopApi }) => desktopApi.search(...args)),
      linkSuggestions: (...args) =>
        services.then(({ desktopApi }) => desktopApi.linkSuggestions(...args)),
      resolve: (...args) =>
        services.then(({ desktopApi }) => desktopApi.resolve(...args)),
    }
  : previewApi;

export function errorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const detail = error as AppError;
    if (detail.code === "UnsupportedEnvironment")
      return t("Эта функция доступна в desktop-приложении.");
    if (detail.code === "Conflict")
      return t(
        "Файл изменился на диске. Ваш текст сохранён в редакторе. Сохраните копию или перечитайте файл.",
      );
    if (detail.code === "AlreadyExists")
      return t("Файл или папка с таким именем уже существует.");
    if (detail.code === "NoVault") return t("Откройте хранилище заново.");
    return t(detail.message ?? detail.code);
  }
  return t(error instanceof Error ? error.message : String(error));
}
