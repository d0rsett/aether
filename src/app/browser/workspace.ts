import { decodeProtocol } from "../../protocol/codec";
import { parseCanvas } from "../../canvas/model";
import type { Cursor, FileId, OwnerId } from "../../protocol/types";
import {
  BrowserClient,
  inlineContent,
  randomId,
  type LiveFile,
  type PreparedWrite,
} from "../../services/browser/client";
import {
  BrowserError,
  type BrowserIdentity,
  type ServerVault,
} from "../../services/browser/contracts";
import {
  BrowserDrafts,
  type BrowserDraft,
  type StoredBrowserDraft,
} from "../../workspace/browserDrafts";
import type {
  AnchorLocation,
  AttachmentUpload,
  ImportPreferences,
} from "../../services/contracts";

export interface BrowserDocument {
  merge?: boolean;
  file: LiveFile;
  epoch: ServerVault["epoch"];
  text: string;
  savedText: string;
  pending: PreparedWrite | null;
  draftId: string;
  copies: StoredBrowserDraft[];
  consumed: StoredBrowserDraft[];
  edit: number;
  persisted: number;
  serverChanged?: boolean;
  navigation?: AnchorLocation & { id: number };
}
export interface BrowserState {
  phase: "login" | "workspace";
  sessionPending: boolean;
  identity: BrowserIdentity | null;
  vaults: ServerVault[];
  vault: ServerVault | null;
  files: LiveFile[];
  documents: BrowserDocument[];
  active: FileId | null;
  busy: boolean;
  error: string;
  updatesError: string;
  unreadable: number;
  recovery: StoredBrowserDraft[];
}
export function browserMessage(error: unknown): string {
  const code =
    error instanceof BrowserError
      ? error.code
      : error instanceof DOMException &&
          [
            "QuotaExceededError",
            "SecurityError",
            "DataError",
            "UnknownError",
          ].includes(error.name)
        ? "draft_persistence_failed"
        : "network";
  const messages: Record<string, string> = {
    unauthenticated: "Не удалось войти. Проверьте имя и пароль.",
    session_changed: "Сессия изменилась в другой вкладке. Войдите снова.",
    missing_csrf:
      "Браузер не сохранил cookie. Разрешите cookie для этого сервера.",
    https_required: "Откройте веб-редактор по HTTPS на адресе вашего сервера.",
    conflict:
      "На сервере уже другая версия. Ваш текст сохранён в редакторе. Сравните версии перед сохранением.",
    epoch_mismatch:
      "Хранилище восстановлено из другой версии. Сравните текст с сервером.",
    operation_session_changed:
      "Этот запрос отправлялся в прежней сессии. Сравните текст с сервером перед новым сохранением.",
    catalog_changed: "Список заметок изменился. Обновите список.",
    unsupported_note:
      "Файл нельзя открыть: нужен Markdown или Canvas в UTF-8 размером до 1 МиБ.",
    invalid_request: "Проверьте путь, формат файла и параметры хранилища.",
    invalid_canvas:
      "Не удалось сохранить доску: проверьте JSON, карточки и связи. Ваш текст остаётся в исходнике.",
    note_too_large: "Заметка превышает предел браузерного сохранения: 1 MiB.",
    limit_exceeded: "Превышен допустимый размер заметки или предпросмотра.",
    quota_exceeded: "Сервер достиг ограничения. Текст остаётся в редакторе.",
    rate_limited: "Слишком много запросов. Повторите действие немного позже.",
    not_found: "Заметка или цель ссылки не найдена.",
    ambiguous:
      "Найдено несколько заметок с таким именем. Уточните путь ссылки.",
    draft_changed: "Черновик изменился в другой вкладке и сохранён отдельно.",
    draft_key_unverified:
      "Не удалось открыть сохранённые черновики этим паролем. Исходные данные сохранены.",
    draft_persistence_failed:
      "Не удалось сохранить черновик в браузере. Освободите место и повторите действие; текст остаётся в редакторе.",
    network:
      "Не удалось связаться с сервером. Текст остаётся в редакторе. Повторите действие после восстановления соединения.",
    draft_lock_unavailable:
      "Этот браузер не поддерживает безопасное удаление восстановленных копий. Сохраните нужный текст как Markdown и используйте браузер с Web Locks.",
  };
  return (
    messages[code] ??
    "Не удалось выполнить действие. Текст и сохранённые черновики остаются доступны."
  );
}

export class BrowserWorkspace {
  private state: BrowserState = {
    phase: "login",
    sessionPending: false,
    identity: null,
    vaults: [],
    vault: null,
    files: [],
    documents: [],
    recovery: [],
    active: null,
    busy: false,
    error: "",
    updatesError: "",
    unreadable: 0,
  };
  private listeners = new Set<() => void>();
  private drafts: BrowserDrafts | null = null;
  private generation = 0;
  private actionGeneration = 0;
  private syncing = false;
  private updatesGeneration = 0;
  private cursor: Cursor | null = null;
  private through: Cursor | undefined;
  private settling: Promise<void> = Promise.resolve();
  private creates = new Map<string, PreparedWrite>();
  private archived = new WeakMap<
    BrowserDrafts,
    Map<string, StoredBrowserDraft>
  >();
  private retained = new Map<
    OwnerId,
    {
      drafts: BrowserDrafts;
      documents: BrowserDocument[];
      vault: ServerVault | null;
    }
  >();
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  readonly getSnapshot = () => this.state;
  constructor(readonly client: BrowserClient) {}
  attach() {
    const expired = () => this.expire();
    this.client.onExpired = expired;
    const poll = () => void this.synchronize();
    const timer = setInterval(poll, 3000);
    window.addEventListener("online", poll);
    window.addEventListener("focus", poll);
    return () => {
      this.client.cancelAttachmentImports();
      this.updatesGeneration++;
      clearInterval(timer);
      window.removeEventListener("online", poll);
      window.removeEventListener("focus", poll);
      if (this.client.onExpired === expired) this.client.onExpired = null;
    };
  }
  private set(patch: Partial<BrowserState>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((fn) => fn());
  }
  report(error: unknown) {
    this.set({
      error: typeof error === "string" ? error : browserMessage(error),
    });
  }
  dismissError() {
    this.set({ error: "" });
  }
  private check(generation: number) {
    if (generation !== this.generation) throw new BrowserError("stale_session");
  }
  private async run(
    action: (generation: number) => Promise<void>,
  ): Promise<void> {
    if (this.state.busy) return;
    const generation = this.generation;
    this.actionGeneration++;
    this.set({ busy: true, error: "" });
    try {
      await action(generation);
    } catch (error) {
      if (generation === this.generation) this.report(error);
    } finally {
      if (generation === this.generation) this.set({ busy: false });
    }
  }
  async login(username: string, password: string, remember = false) {
    await this.run(async (generation) => {
      await this.settling;
      this.check(generation);
      const identity = await this.client.login(username, password);
      this.check(generation);
      this.set({ sessionPending: true });
      try {
        this.creates.clear();
        this.cursor = null;
        this.through = undefined;
        const vaults = await this.client.vaults();
        this.check(generation);
        const previous = this.retained.get(identity.ownerId);
        const drafts =
          previous?.drafts ??
          (await BrowserDrafts.unlock(
            this.client.origin,
            identity.ownerId,
            password,
          ));
        this.check(generation);
        this.drafts = drafts;
        let warning = "";
        if (remember) {
          try {
            if (!(await drafts.remember(this.client.origin, identity)))
              warning =
                "Не удалось запомнить вход в этом браузере. После обновления потребуется пароль.";
          } catch {
            warning =
              "Не удалось запомнить вход в этом браузере. После обновления потребуется пароль.";
          }
          this.check(generation);
        }
        this.set({
          phase: "workspace",
          error: warning,
          sessionPending: false,
          identity,
          vaults,
          vault: null,
          files: [],
          documents: [],
          recovery: [],
          active: null,
        });
        if (
          previous?.vault &&
          vaults.some((v) => v.id === previous.vault?.id)
        ) {
          const vault = vaults.find((v) => v.id === previous.vault?.id)!;
          const files = await this.client.files(vault);
          this.check(generation);
          this.set({
            vault,
            files,
            documents: previous.documents,
            active: previous.documents[0]?.file.fileId ?? null,
          });
          this.retained.delete(identity.ownerId);
        }
      } catch (error) {
        if (generation === this.generation && this.state.phase === "login") {
          try {
            await this.client.logout();
            this.check(generation);
            this.set({ sessionPending: false });
          } catch {
            // Keep an explicit sign-out action when revocation could not finish.
          }
        }
        throw error;
      }
    });
    await this.openOnlyVault();
  }
  private async openOnlyVault() {
    if (
      this.state.phase === "workspace" &&
      !this.state.vault &&
      this.state.vaults.length === 1
    )
      await this.selectVault(this.state.vaults[0].id);
  }
  async refreshVaults() {
    await this.run(async (generation) => {
      const vaults = await this.client.vaults();
      this.check(generation);
      this.set({ vaults });
    });
    await this.openOnlyVault();
  }
  // Restore a key only after the server authorizes this exact browser device.
  async discover() {
    const action = this.actionGeneration;
    const generation = this.generation;
    try {
      const identity = await this.client.restore();
      if (
        action !== this.actionGeneration ||
        generation !== this.generation ||
        this.state.phase !== "login"
      )
        return;
      this.set({ sessionPending: true });
      const drafts = await BrowserDrafts.resume(this.client.origin, identity);
      if (
        action !== this.actionGeneration ||
        generation !== this.generation ||
        !drafts
      )
        return;
      const vaults = await this.client.vaults();
      if (
        action !== this.actionGeneration ||
        generation !== this.generation ||
        this.client.session?.deviceId !== identity.deviceId
      )
        return;
      this.drafts = drafts;
      this.set({
        phase: "workspace",
        identity,
        vaults,
        sessionPending: false,
        error: "",
      });
      let selected: string | null = null;
      try {
        selected = localStorage.getItem(
          `aether.browser.vault.v1:${identity.ownerId}`,
        );
      } catch {
        /* Vault selection is optional; encrypted recovery remains authoritative. */
      }
      if (selected && vaults.some((vault) => vault.id === selected))
        await this.selectVault(selected);
      else await this.openOnlyVault();
    } catch {
      /* The login screen remains available. */
    }
  }
  private document(id: FileId): BrowserDocument {
    const doc = this.state.documents.find((d) => d.file.fileId === id);
    if (!doc) throw new BrowserError("not_found");
    return doc;
  }
  private replace(
    id: FileId,
    change: (doc: BrowserDocument) => BrowserDocument,
  ) {
    this.set({
      documents: this.state.documents.map((doc) =>
        doc.file.fileId === id ? change(doc) : doc,
      ),
    });
  }
  private snapshot(doc: BrowserDocument, vault: ServerVault): BrowserDraft {
    return {
      ...(doc.merge ? { purpose: "merge" as const } : {}),
      vaultId: vault.id,
      fileId: doc.file.fileId,
      epoch: doc.epoch,
      path: doc.file.path,
      revision: doc.file.revision,
      text: doc.text,
      savedText: doc.savedText,
      pending: doc.pending,
    };
  }
  private async persist(
    doc: BrowserDocument,
    vault = this.state.vault,
    store = this.drafts,
  ) {
    if (!vault || !store) throw new BrowserError("drafts_locked");
    return store.put(doc.draftId, this.snapshot(doc, vault));
  }
  private async archive(store: BrowserDrafts, value: BrowserDraft) {
    let copies = this.archived.get(store);
    if (!copies) {
      copies = new Map();
      this.archived.set(store, copies);
    }
    const snapshot = { ...value, purpose: "version" as const };
    const bytes = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(JSON.stringify(snapshot)),
    );
    const key = Array.from(new Uint8Array(bytes), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    const cached = copies.get(key);
    if (
      cached &&
      (await store.list(snapshot.vaultId, snapshot.fileId)).drafts.some(
        (copy) => copy.version === cached.version,
      )
    )
      return cached;
    const saved = await store.put(store.newId(), snapshot);
    copies.set(key, saved);
    return saved;
  }
  change(id: FileId, text: string) {
    const doc = this.document(id);
    const updated = { ...doc, text, edit: doc.edit + 1 };
    this.replace(id, () => updated);
    const generation = this.generation;
    void this.persist(updated)
      .then(() => {
        if (generation === this.generation)
          this.replace(id, (current) => ({
            ...current,
            persisted: Math.max(current.persisted, updated.edit),
          }));
      })
      .catch((error) => {
        if (generation === this.generation)
          this.set({
            error: browserMessage(
              error instanceof DOMException
                ? new BrowserError("draft_persistence_failed")
                : error,
            ),
          });
      });
  }
  private async persistAll() {
    for (const doc of this.state.documents)
      if (doc.merge || doc.text !== doc.savedText || doc.pending)
        await this.persist(doc);
    await this.drafts?.flush();
  }
  async selectVault(id: string) {
    await this.run(async (generation) => {
      this.client.cancelAttachmentImports();
      const vault = this.state.vaults.find((v) => v.id === id);
      if (!vault) throw new BrowserError("not_found");
      await this.persistAll();
      this.check(generation);
      const catalog = await this.client.catalog(vault);
      this.check(generation);
      await this.persistAll();
      this.check(generation);
      this.cursor = catalog.cursor;
      this.through = undefined;
      this.set({
        vault,
        files: catalog.files,
        updatesError: "",
        documents: [],
        recovery: [],
        active: null,
        unreadable: 0,
      });
      try {
        if (this.state.identity)
          localStorage.setItem(
            `aether.browser.vault.v1:${this.state.identity.ownerId}`,
            vault.id,
          );
      } catch {
        /* Failing to remember navigation must not block opening files. */
      }
    });
  }
  // One bounded journal page per tick; cursor advances only after safe application.
  async synchronize() {
    const vault = this.state.vault;
    if (
      !vault ||
      this.state.busy ||
      this.syncing ||
      this.state.phase !== "workspace"
    )
      return;
    const generation = this.generation,
      updatesGeneration = this.updatesGeneration,
      actionGeneration = this.actionGeneration;
    const current = () =>
      generation === this.generation &&
      updatesGeneration === this.updatesGeneration &&
      actionGeneration === this.actionGeneration &&
      this.state.vault === vault &&
      !this.state.busy;
    this.syncing = true;
    try {
      const after = this.cursor ?? { epoch: vault.epoch, sequence: "0" };
      const page = await this.client.journal(vault, after, this.through);
      if (!current()) return;
      const changed = new Map(
        page.groups
          .flatMap((group) => group.files)
          .map((file) => [file.fileId, file]),
      );
      // Undo can make a previously protected buffer clean after its event was consumed.
      for (const doc of this.state.documents) {
        if (
          doc.serverChanged &&
          doc.epoch === vault.epoch &&
          doc.text === doc.savedText &&
          !doc.merge &&
          !doc.pending &&
          !changed.has(doc.file.fileId)
        ) {
          const file = this.state.files.find(
            (file) => file.fileId === doc.file.fileId,
          );
          if (file) changed.set(file.fileId, file);
        }
      }
      for (const [id, file] of changed) {
        const initial = this.state.documents.find(
          (doc) => doc.file.fileId === id,
        );
        if (
          !initial ||
          (!initial.serverChanged &&
            initial.epoch === vault.epoch &&
            BigInt(initial.file.revision) >= BigInt(file.revision))
        )
          continue;
        if (
          file.kind !== "live" ||
          initial.epoch !== vault.epoch ||
          initial.text !== initial.savedText ||
          initial.merge ||
          initial.pending
        ) {
          this.replace(id, (doc) => ({ ...doc, serverChanged: true }));
          continue;
        }
        let note;
        try {
          note = await this.client.read(vault.id, id);
        } catch (error) {
          if (!current()) return;
          if (
            error instanceof BrowserError &&
            ["not_found", "unsupported_note"].includes(error.code)
          ) {
            this.replace(id, (doc) => ({ ...doc, serverChanged: true }));
            continue;
          }
          throw error;
        }
        if (!current()) return;
        this.replace(id, (doc) =>
          doc.edit !== initial.edit ||
          doc.merge ||
          doc.text !== doc.savedText ||
          doc.pending
            ? { ...doc, serverChanged: true }
            : {
                ...doc,
                file: note.state,
                epoch: vault.epoch,
                text: note.text,
                savedText: note.text,
                serverChanged: false,
              },
        );
      }
      const files = new Map(
        this.state.files.map((file) => [file.fileId, file]),
      );
      for (const [id, file] of changed) {
        const known = files.get(id);
        if (known && BigInt(known.revision) > BigInt(file.revision)) continue;
        if (file.kind === "live") files.set(id, file);
        else files.delete(id);
      }
      this.cursor = page.next;
      this.through = page.hasMore ? page.through : undefined;
      this.set({ files: [...files.values()], updatesError: "" });
    } catch (error) {
      if (!current()) return;
      if (error instanceof BrowserError && error.code === "epoch_mismatch") {
        try {
          const vaults = await this.client.vaults();
          if (!current()) return;
          const restored = vaults.find((row) => row.id === vault.id);
          if (!restored) throw new BrowserError("not_found");
          const catalog = await this.client.catalog(restored);
          if (!current()) return;
          this.cursor = catalog.cursor;
          this.through = undefined;
          this.set({
            vaults,
            vault: restored,
            files: catalog.files,
            documents: this.state.documents.map((doc) => ({
              ...doc,
              serverChanged: true,
            })),
            updatesError: browserMessage(error),
          });
        } catch (recoveryError) {
          if (current())
            this.set({ updatesError: browserMessage(recoveryError) });
        }
      } else this.set({ updatesError: browserMessage(error) });
    } finally {
      this.syncing = false;
    }
  }
  async refresh() {
    await this.run(async (generation) => {
      const vault = this.state.vault;
      if (!vault) return;
      const files = await this.client.files(vault);
      this.check(generation);
      this.set({ files });
    });
  }
  async recoveries() {
    await this.run(async (generation) => {
      const vault = this.state.vault,
        store = this.drafts;
      if (!vault || !store) return;
      const listing = await store.list(vault.id);
      this.check(generation);
      this.set({
        recovery: listing.drafts,
        unreadable: listing.unreadable.length,
      });
    });
  }
  async discard(copy: StoredBrowserDraft) {
    await this.run(async (generation) => {
      if (!this.drafts || copy.draft.vaultId !== this.state.vault?.id)
        throw new BrowserError("invalid_draft");
      await this.drafts.consume(copy);
      this.check(generation);
      this.set({
        recovery: this.state.recovery.filter(
          (row) => row.version !== copy.version,
        ),
        documents: this.state.documents.map((doc) => ({
          ...doc,
          copies: doc.copies.filter((row) => row.version !== copy.version),
        })),
      });
    });
  }
  private async openNote(file: LiveFile, generation: number, activate = true) {
    if (activate && this.state.active !== file.fileId)
      this.client.cancelAttachmentImports();
    const vault = this.state.vault,
      store = this.drafts;
    if (!vault || !store) return;
    const existing = this.state.documents.find(
      (d) => d.file.fileId === file.fileId,
    );
    if (existing) {
      if (activate) this.set({ active: file.fileId });
      return;
    }
    const note = await this.client.read(vault.id, file.fileId);
    this.check(generation);
    const copies = await store.list(vault.id, file.fileId);
    this.check(generation);
    const doc: BrowserDocument = {
      file: note.state,
      epoch: vault.epoch,
      text: note.text,
      savedText: note.text,
      pending: null,
      draftId: store.newId(),
      copies: copies.drafts.filter(
        (copy) =>
          copy.draft.purpose ||
          copy.draft.text !== copy.draft.savedText ||
          copy.draft.pending,
      ),
      consumed: [],
      edit: 0,
      persisted: 0,
    };
    this.set({
      documents: [...this.state.documents, doc],
      active: activate ? file.fileId : this.state.active,
      unreadable: copies.unreadable.length,
    });
  }
  async open(file: LiveFile) {
    if (this.state.busy) return;
    if (this.state.active !== file.fileId)
      this.client.cancelAttachmentImports();
    if (this.state.documents.some((doc) => doc.file.fileId === file.fileId)) {
      this.set({ active: file.fileId });
      return;
    }
    await this.run((generation) => this.openNote(file, generation));
  }
  async editEmbedded(path: string): Promise<boolean> {
    const vault = this.state.vault;
    const file = this.state.files.find(
      (file) => file.path === path && /\.(md|markdown)$/i.test(path),
    );
    if (!vault || !file || this.state.busy) return false;
    await this.run((generation) => this.openNote(file, generation, false));
    const doc = this.state.documents.find(
      (doc) => doc.file.fileId === file.fileId,
    );
    if (this.state.vault === vault && doc?.copies.length) {
      this.set({ active: file.fileId });
      return false;
    }
    return (
      this.state.vault === vault &&
      !this.state.error &&
      this.state.documents.some((doc) => doc.file.fileId === file.fileId)
    );
  }
  async recover(id: FileId, copy: StoredBrowserDraft) {
    await this.run(async (generation) => {
      const doc = this.document(id),
        vault = this.state.vault,
        store = this.drafts;
      if (
        !vault ||
        !store ||
        copy.draft.fileId !== id ||
        copy.draft.vaultId !== vault.id
      )
        throw new BrowserError("invalid_draft");
      let preserved: StoredBrowserDraft[] = [];
      if (doc.merge || doc.text !== doc.savedText || doc.pending) {
        await this.persist(doc);
        const listing = await store.list(vault.id, id);
        preserved = listing.drafts.filter((saved) => saved.id === doc.draftId);
      }
      const currentHead =
        copy.draft.purpose === "version" ? await this.serverVersion(id) : null;
      this.check(generation);
      const updated = {
        ...doc,
        merge: copy.draft.purpose === "merge",
        text: copy.draft.text,
        savedText: currentHead?.text ?? copy.draft.savedText,
        file: currentHead?.state ?? {
          ...doc.file,
          revision: copy.draft.revision,
        },
        epoch: currentHead ? vault.epoch : copy.draft.epoch,
        pending: currentHead ? null : copy.draft.pending,
        draftId: store.newId(),
        copies: [
          ...preserved,
          ...doc.copies.filter((saved) => currentHead || saved.id !== copy.id),
        ],
        consumed: currentHead ? doc.consumed : [...doc.consumed, copy],
        edit: doc.edit + 1,
      };
      await this.persist(updated);
      this.check(generation);
      if (this.document(id).edit !== doc.edit)
        throw new BrowserError("conflict");
      this.replace(id, () => ({ ...updated, persisted: updated.edit }));
    });
  }
  private validatePending(
    doc: BrowserDocument,
    vault: ServerVault,
    pending: PreparedWrite,
  ) {
    const operation = decodeProtocol(pending.body).message;
    if (
      operation.type !== "operation" ||
      operation.vaultId !== vault.id ||
      operation.epoch !== doc.epoch ||
      operation.changes.length !== 1 ||
      operation.changes[0].fileId !== doc.file.fileId ||
      !["create", "update"].includes(operation.changes[0].kind)
    )
      throw new BrowserError("invalid_draft");
  }
  async save(id: FileId) {
    await this.run(async (generation) => {
      const initial = this.document(id),
        vault = this.state.vault,
        store = this.drafts;
      if (!vault || !store) return;
      const text = initial.text;
      if (
        !initial.pending &&
        /\.canvas$/i.test(initial.file.path) &&
        !parseCanvas(text)
      )
        throw new BrowserError("invalid_canvas");
      const pending =
        initial.pending ??
        this.client.prepare(
          { ...vault, epoch: initial.epoch },
          {
            kind: "update",
            fileId: id,
            expectedRevision: initial.file.revision,
            content: await inlineContent(text),
          },
        );
      this.check(generation);
      this.validatePending(initial, vault, pending);
      // Keep the sent snapshot separate from edits arriving while the request runs.
      const sent = decodeProtocol(pending.body).message;
      if (sent.type !== "operation") throw new BrowserError("invalid_draft");
      const change = sent.changes[0];
      if (
        (change.kind !== "create" && change.kind !== "update") ||
        change.content.kind !== "inline"
      )
        throw new BrowserError("invalid_draft");
      const snapshot = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(
        Uint8Array.from(atob(change.content.base64), (c) => c.charCodeAt(0)),
      );
      this.replace(id, (doc) => ({ ...doc, pending }));
      await this.persist(this.document(id));
      this.check(generation);
      let file: LiveFile;
      try {
        file = await this.client.write(pending);
      } catch (error) {
        if (
          error instanceof BrowserError &&
          error.code === "conflict" &&
          generation === this.generation
        )
          this.replace(id, (doc) => ({ ...doc, serverChanged: true }));
        throw error;
      }
      this.check(generation);
      this.replace(id, (doc) => ({
        ...doc,
        file,
        savedText: snapshot,
        merge: doc.text !== snapshot ? doc.merge : false,
        serverChanged: false,
        pending: null,
      }));
      const current = this.document(id);
      const persisted = await this.persist(current);
      this.check(generation);
      this.set({
        files: this.state.files.map((f) => (f.fileId === id ? file : f)),
      });
      // Remove only the confirmed clean ciphertext, preserving any newer queued edit.
      if (
        current.text === current.savedText &&
        !current.pending &&
        !current.merge
      )
        await store.discardClean(persisted);
      for (const copy of current.consumed) await store.consume(copy);
      this.replace(id, (doc) => ({
        ...doc,
        consumed: [],
        persisted: Math.max(doc.persisted, current.edit),
      }));
    });
  }
  async create(path: string, canvas = false) {
    await this.run(async (generation) => {
      const vault = this.state.vault;
      if (!vault) return;
      if (canvas) {
        if (!/\.canvas$/i.test(path)) path += ".canvas";
      } else if (!/\.(md|markdown)$/i.test(path)) path += ".md";
      const key = JSON.stringify([
        this.state.identity?.deviceId,
        vault.id,
        vault.epoch,
        path,
      ]);
      if (!this.creates.has(key)) {
        const files = await this.client.files(vault);
        this.check(generation);
        this.set({ files });
        const existing = files.find((file) => file.path === path);
        if (existing) {
          await this.openNote(existing, generation);
          return;
        }
      }
      const prepared =
        this.creates.get(key) ??
        this.client.prepare(vault, {
          kind: "create",
          fileId: randomId("fil"),
          path,
          content: await inlineContent(canvas ? '{"nodes":[],"edges":[]}' : ""),
        });
      this.creates.set(key, prepared);
      this.check(generation);
      // A create request is explicit; uncertain results are retried with this same ID in this action.
      let file: LiveFile;
      try {
        file = await this.client.write(prepared);
      } catch (error) {
        if (
          error instanceof BrowserError &&
          [
            "conflict",
            "invalid_request",
            "epoch_mismatch",
            "operation_id_reused",
            "operation_result_expired",
            "operation_session_changed",
          ].includes(error.code)
        )
          this.creates.delete(key);
        throw error;
      }
      this.check(generation);
      this.creates.delete(key);
      this.set({ files: [...this.state.files, file] });
      await this.openNote(file, generation);
    });
  }
  async importAttachments(
    id: FileId,
    uploads: AttachmentUpload[],
    rootImages: boolean,
    preferences?: ImportPreferences,
  ) {
    const generation = this.generation;
    const vault = this.state.vault;
    const doc = this.state.documents.find((doc) => doc.file.fileId === id);
    if (!vault || !doc) throw new BrowserError("not_found");
    const result = await this.client.importAttachments(
      vault,
      id,
      uploads,
      rootImages,
      preferences,
    );
    this.check(generation);
    if (
      this.state.vault !== vault ||
      !this.state.documents.some((doc) => doc.file.fileId === id)
    )
      throw new BrowserError("stale_session");
    return result;
  }
  async navigate(source: FileId, target: string, wiki = true) {
    await this.run(async (generation) => {
      const vault = this.state.vault;
      if (!vault) return;
      const resolved = await this.client.resolve(
        vault.id,
        source,
        target,
        wiki,
      );
      this.check(generation);
      if (resolved.status !== "resolved" || !resolved.path)
        throw new BrowserError(
          resolved.status === "ambiguous" ? "ambiguous" : "not_found",
        );
      const file = this.state.files.find((f) => f.path === resolved.path);
      if (!file) throw new BrowserError("not_found");
      await this.openNote(file, generation);
      this.check(generation);
      const anchor = target.includes("#")
        ? target.slice(target.indexOf("#") + 1)
        : "";
      if (anchor) {
        const doc = this.document(file.fileId);
        const location = await this.client.anchor(
          vault.id,
          file.fileId,
          doc.text,
          anchor,
        );
        this.check(generation);
        if (this.document(file.fileId).edit !== doc.edit) return;
        this.replace(file.fileId, (d) => ({
          ...d,
          navigation: { ...location, id: Date.now() },
        }));
      }
    });
  }
  async serverVersion(id: FileId) {
    const vault = this.state.vault;
    if (!vault) throw new BrowserError("not_found");
    return this.client.read(vault.id, id);
  }
  async rebase(
    id: FileId,
    expected: Awaited<ReturnType<BrowserClient["read"]>>,
    choice: "local" | "server" = "local",
  ) {
    await this.run(async (generation) => {
      const note = await this.serverVersion(id);
      this.check(generation);
      const vault = this.state.vault;
      if (!vault) return;
      if (
        note.state.revision !== expected.state.revision ||
        note.text !== expected.text
      )
        throw new BrowserError("conflict");
      const current = this.document(id),
        store = this.drafts;
      if (!store) throw new BrowserError("drafts_locked");
      // Separate immutable recovery copies keep the displaced editor, base and
      // pending request reachable after an explicit comparison choice.
      await this.archive(store, {
        ...this.snapshot(current, vault),
        purpose: "version",
      });
      this.check(generation);
      await this.archive(store, {
        ...this.snapshot(current, vault),
        text: note.text,
        revision: note.state.revision,
        epoch: vault.epoch,
        pending: null,
        purpose: "version",
      });
      this.check(generation);
      if (this.document(id).edit !== current.edit)
        throw new BrowserError("conflict");
      const updated = {
        ...current,
        file: note.state,
        savedText: note.text,
        serverChanged: false,
        pending: null,
        text: choice === "server" ? note.text : current.text,
        merge: choice === "server" ? false : current.merge,
        epoch: vault.epoch,
      };
      await this.persist(updated);
      this.check(generation);
      if (this.document(id).edit !== current.edit)
        throw new BrowserError("conflict");
      this.replace(id, () => updated);
    });
  }
  async beginMerge(id: FileId) {
    await this.run(async (generation) => {
      const doc = this.document(id),
        vault = this.state.vault,
        store = this.drafts;
      if (!vault || !store) return;
      await this.archive(store, {
        ...this.snapshot(doc, vault),
        purpose: "version",
      });
      this.check(generation);
      if (this.document(id).edit !== doc.edit)
        throw new BrowserError("conflict");
      const updated = { ...doc, merge: true, edit: doc.edit + 1 };
      await this.persist(updated);
      this.check(generation);
      if (this.document(id).edit !== doc.edit)
        throw new BrowserError("conflict");
      this.replace(id, () => ({ ...updated, persisted: updated.edit }));
    });
  }
  async logout() {
    await this.run(async (generation) => {
      await this.persistAll();
      this.check(generation);
      const identity = this.state.identity ?? this.client.session;
      if (identity)
        await BrowserDrafts.forgetSession(this.client.origin, identity);
      await this.client.logout();
      this.check(generation);
      await this.drafts?.flushAndLock();
      this.check(generation);
      this.drafts = null;
      this.generation++;
      this.set({
        phase: "login",
        sessionPending: false,
        identity: null,
        vault: null,
        files: [],
        documents: [],
        recovery: [],
        active: null,
        busy: false,
      });
    });
  }
  private expire() {
    const identity = this.state.identity;
    const owner = this.state.identity?.ownerId,
      store = this.drafts;
    if (!owner || !store) return;
    const docs = this.state.documents,
      vault = this.state.vault;
    this.retained.set(owner, { drafts: store, documents: docs, vault });
    this.creates.clear();
    this.generation++;
    this.drafts = null;
    this.set({
      phase: "login",
      sessionPending: false,
      identity: null,
      vault: null,
      files: [],
      documents: [],
      recovery: [],
      active: null,
      busy: false,
      error:
        "Сессия завершилась или изменилась. Текст скрыт. Сохраняем черновики для прежнего владельца…",
    });
    this.settling = Promise.all([
      ...docs
        .filter((d) => d.merge || d.text !== d.savedText || d.pending)
        .map((doc) => this.persist(doc, vault, store)),
      ...(identity
        ? [BrowserDrafts.forgetSession(this.client.origin, identity)]
        : []),
    ])
      .then(() => store.flushAndLock())
      .then(() => {
        this.retained.delete(owner);
        if (this.state.phase === "login")
          this.set({
            error:
              "Черновики сохранены в браузере для прежнего владельца. Войдите снова.",
          });
      })
      .catch(() => {
        if (this.state.phase === "login")
          this.set({
            error:
              "Не удалось записать черновик. Текст удерживается только в памяти этой страницы. Не закрывайте её; войдите прежним владельцем и освободите место в браузере.",
          });
      });
  }
  get hasUnsaved() {
    return (
      this.retained.size > 0 ||
      this.state.documents.some(
        (d) =>
          d.merge ||
          d.text !== d.savedText ||
          d.pending ||
          d.persisted < d.edit,
      )
    );
  }
}
