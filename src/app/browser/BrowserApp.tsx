import { BrowserPreview } from "./Preview";
import { t, useLocale, setLocale } from "../../i18n";
import {
  useEffect,
  useCallback,
  lazy,
  Suspense,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { FilePlus2, LogOut, RefreshCw, Save, SunMoon } from "lucide-react";
import { server } from "../../services/api";
import { BrowserClient, type ServerNote } from "../../services/browser/client";
import { BrandMark } from "../../components/BrandMark";
import { Titlebar } from "../../components/Titlebar";
import { FileTree } from "../../explorer/FileTree";
import type { FileEntry } from "../../services/contracts";
import { Modal } from "../../components/Modal";
import { MarkdownEditor } from "../../editor/MarkdownEditor";

import type { FileId } from "../../protocol/types";
import { BrowserWorkspace, browserMessage } from "./workspace";
import "../../styles/browser.css";
import { RecoveryDialog } from "./RecoveryDialog";
import { KnowledgePanel } from "./KnowledgePanel";

import { BrowserCanvasDocument, browserEditorKey } from "./CanvasDocument";
import type { SharedEditors } from "../../editor/sharedViews";
import { VaultAttachmentSettings } from "../../components/settings/VaultAttachmentSettings";
const KnowledgeGraph = lazy(() =>
  import("../../graph/KnowledgeGraph").then((module) => ({
    default: module.KnowledgeGraph,
  })),
);

export function BrowserApp({
  workspace,
}: { workspace?: BrowserWorkspace } = {}) {
  const locale = useLocale();
  const [model] = useState(
    () =>
      workspace ??
      new BrowserWorkspace(server ?? new BrowserClient(location.origin)),
  );
  const state = useSyncExternalStore(model.subscribe, model.getSnapshot);
  const [username, setUsername] = useState(""),
    [password, setPassword] = useState("");
  const [remember, setRemember] = useState(true);
  const [blocked, setBlocked] = useState(false),
    [preview, setPreview] = useState(false);
  const [theme, setTheme] = useState<"dark" | "light">(() => {
    try {
      return localStorage.getItem("aether.browser.theme") === "light"
        ? "light"
        : "dark";
    } catch {
      return "dark";
    }
  });
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  const [newNote, setNewNote] = useState(false),
    [path, setPath] = useState(t("Новая заметка.md"));
  const [canvasCreate, setCanvasCreate] = useState(false);
  const [canvasSource, setCanvasSource] = useState(false);
  const [sharedEditors] = useState<SharedEditors>(() => new Map());
  const [recovery, setRecovery] = useState<{
    owner: string;
    vault: string;
  } | null>(null);
  const [conflictsOpen, setConflictsOpen] = useState(false);
  const [graphOpen, setGraphOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsServices = useMemo(() => {
    const vault = state.vault;
    return vault
      ? {
          portableSettings: (_vault: string) =>
            model.client.portableSettings(vault.id),
          savePortableSettings: (
            _vault: string,
            settings: import("../../services/contracts").PortableVaultSettings,
            revision: string | null,
          ) => model.client.savePortableSettings(vault.id, settings, revision),
        }
      : null;
  }, [model, state.vault?.id]);
  const [indexRevision, setIndexRevision] = useState(0);
  const listEntries = useCallback(
    async (_vault: string, directory: string) => {
      const entries = new Map<string, FileEntry>();
      const prefix = directory ? directory + "/" : "";
      for (const file of state.files) {
        if (
          !/\.(md|markdown|canvas)$/i.test(file.path) ||
          !file.path.startsWith(prefix)
        )
          continue;
        const remainder = file.path.slice(prefix.length),
          name = remainder.split("/")[0];
        const path = prefix + name;
        entries.set(path, { path, name, isDirectory: remainder.includes("/") });
      }
      return [...entries.values()].sort(
        (a, b) =>
          Number(b.isDirectory) - Number(a.isDirectory) ||
          a.name.localeCompare(b.name),
      );
    },
    [state.files],
  );
  useEffect(() => setIndexRevision((revision) => revision + 1), [state.files]);
  const loadGraph = useCallback(async () => {
    if (!state.vault) throw new Error(t("Откройте хранилище заново."));
    return model.client.graph(state.vault.id);
  }, [model, state.vault?.id]);
  const [comparison, setComparison] = useState<{
    id: FileId;
    note: ServerNote;
  } | null>(null);
  const generation = useRef(0);
  const active = state.documents.find(
    (doc) => doc.file.fileId === state.active,
  );
  const activeCanvas = !!active && /\.canvas$/i.test(active.file.path);
  useEffect(() => {
    const detach = model.attach();
    void model.discover();
    const channel =
      typeof BroadcastChannel !== "undefined"
        ? new BroadcastChannel("aether.browser.auth.v1")
        : null;
    model.client.onAuthChanged = () => channel?.postMessage("changed");
    const changed = () => model.client.checkCookie();
    if (channel) channel.onmessage = changed;
    const timer = setInterval(changed, 1000);
    window.addEventListener("focus", changed);
    const unload = (event: BeforeUnloadEvent) => {
      if (model.hasUnsaved) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", unload);
    return () => {
      detach();
      channel?.close();
      model.client.onAuthChanged = null;
      clearInterval(timer);
      window.removeEventListener("focus", changed);
      window.removeEventListener("beforeunload", unload);
    };
  }, [model]);
  useEffect(() => {
    generation.current++;
    setComparison(null);
    setNewNote(false);
    setRecovery(null);
    setConflictsOpen(false);
    setGraphOpen(false);
    setSettingsOpen(false);
  }, [state.identity?.ownerId, state.vault?.id, state.phase]);
  async function transition(action: () => Promise<void>) {
    setBlocked(true);
    try {
      await action();
    } finally {
      setBlocked(false);
    }
  }
  async function compare(id: FileId) {
    const current = generation.current;
    try {
      const note = await model.serverVersion(id);
      if (current === generation.current) setComparison({ id, note });
    } catch (error) {
      model.report(error);
    }
  }
  const compared = comparison
    ? state.documents.find((doc) => doc.file.fileId === comparison.id)
    : undefined;
  async function resolveComparison(
    choice: "local" | "server" | "merge" | "both",
  ) {
    if (!comparison) return;
    const current = generation.current;
    await model.rebase(
      comparison.id,
      comparison.note,
      choice === "server" ? "server" : "local",
    );
    if (current !== generation.current || model.getSnapshot().error) return;
    if (choice !== "server") await model.save(comparison.id);
    if (current !== generation.current || model.getSnapshot().error) return;
    setComparison(null);
    if (choice === "both") {
      await model.recoveries();
      const state = model.getSnapshot();
      if (current === generation.current && state.identity && state.vault)
        setRecovery({ owner: state.identity.ownerId, vault: state.vault.id });
    }
  }
  if (state.phase === "login")
    return (
      <main className="browser-login">
        <form
          className="browser-login-card"
          onSubmit={(event) => {
            event.preventDefault();
            void model
              .login(username, password, remember)
              .finally(() => setPassword(""));
          }}
        >
          <BrandMark />
          <h1>Aether</h1>
          <h2>{t("Вход в веб-редактор")}</h2>
          <p className="browser-muted">
            {t("Сервер:")} {model.client.origin}
          </p>
          <p>
            {t(
              "Войдите на свой сервер. На личном устройстве можно сохранить вход, чтобы продолжить после обновления страницы.",
            )}{" "}
          </p>
          <label>
            {t("Имя пользователя")}{" "}
            <input
              autoComplete="username"
              name="username"
              required
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              disabled={state.busy}
            />
          </label>
          <label>
            {t("Пароль")}{" "}
            <input
              type="password"
              autoComplete="current-password"
              name="password"
              required
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              disabled={state.busy}
            />
          </label>
          <label className="browser-remember">
            <input
              type="checkbox"
              checked={remember}
              onChange={(event) => setRemember(event.target.checked)}
            />
            {t("Оставаться в системе на этом устройстве")}
          </label>
          {state.error && (
            <p role="alert" className="browser-error">
              {t(state.error)}
            </p>
          )}
          <button
            className="primary-button"
            disabled={state.busy}
            type="submit"
          >
            {state.busy ? t("Вход…") : t("Войти")}
          </button>
          {state.sessionPending && (
            <button
              type="button"
              disabled={state.busy}
              onClick={() => void model.logout()}
            >
              {t("Выйти из сохранённой сессии")}
            </button>
          )}
        </form>
      </main>
    );
  const files = state.files
    .filter((file) => /\.(md|markdown|canvas)$/i.test(file.path))
    .sort((a, b) => a.path.localeCompare(b.path, locale, { numeric: true }));
  return (
    <main className="browser-shell app-shell">
      <Titlebar
        leading={
          <div className="chrome-brand">
            <BrandMark />
            <span className="chrome-name">Aether</span>
          </div>
        }
        onError={(message) => model.report(message)}
      >
        <span className="browser-muted">{t("Веб-редактор")}</span>
        <span className="browser-server">{model.client.origin}</span>
        {state.vault && (
          <button
            disabled={state.busy || blocked}
            onClick={() => setConflictsOpen(true)}
          >
            {t("Конфликты синхронизации")}
          </button>
        )}
        <button
          aria-label={t("Сменить язык")}
          onClick={() => {
            if (!setLocale(locale === "ru" ? "en" : "ru"))
              model.report("Не удалось сохранить язык в браузере.");
          }}
        >
          {locale === "ru" ? "EN" : "RU"}
        </button>
        <button
          aria-label={t("Сменить тему")}
          onClick={() => {
            const next = theme === "dark" ? "light" : "dark";
            setTheme(next);
            try {
              localStorage.setItem("aether.browser.theme", next);
            } catch {
              model.report(t("Не удалось сохранить тему в браузере."));
            }
          }}
        >
          <SunMoon size={16} />
        </button>
        <button
          disabled={state.busy || blocked}
          onClick={() => void transition(() => model.logout())}
        >
          <LogOut size={16} />
          {t("Выйти")}{" "}
        </button>
      </Titlebar>
      {state.error && (
        <div role="alert" className="browser-error browser-banner">
          {t(state.error)}
          <button
            onClick={() => model.dismissError()}
            aria-label={t("Закрыть сообщение")}
          >
            ×
          </button>
        </div>
      )}
      {state.updatesError && (
        <p className="browser-banner" aria-live="polite">
          {t(state.updatesError)}
        </p>
      )}
      <div className="browser-body">
        <aside
          className="browser-sidebar"
          aria-label={t("Навигация по заметкам")}
        >
          <label>
            {t("Хранилище")}{" "}
            <select
              aria-label={t("Хранилище")}
              value={state.vault?.id ?? ""}
              disabled={state.busy || blocked}
              onChange={(event) =>
                void transition(() => model.selectVault(event.target.value))
              }
            >
              <option value="" disabled>
                {t("Выберите хранилище")}{" "}
              </option>
              {state.vaults.map((vault) => (
                <option key={vault.id} value={vault.id}>
                  {vault.name}
                </option>
              ))}
            </select>
          </label>
          {!state.vaults.length && (
            <p className="browser-muted">
              {t(
                "На сервере пока нет хранилищ. Загрузите папку из настроек синхронизации в приложении Aether, затем обновите этот список.",
              )}
            </p>
          )}
          <button
            type="button"
            disabled={state.busy || blocked}
            onClick={() => void model.refreshVaults()}
          >
            <RefreshCw size={16} />
            {t("Обновить список хранилищ")}
          </button>
          {state.vault && (
            <button
              disabled={state.busy}
              onClick={() => {
                const owner = state.identity?.ownerId,
                  vault = state.vault?.id;
                if (owner && vault)
                  void model.recoveries().then(() => {
                    const current = model.getSnapshot();
                    if (
                      current.identity?.ownerId === owner &&
                      current.vault?.id === vault
                    )
                      setRecovery({ owner, vault });
                  });
              }}
            >
              {t("Черновики хранилища")}{" "}
            </button>
          )}
          {state.vault && (
            <>
              <div className="browser-sidebar-tools">
                <button
                  disabled={state.busy}
                  onClick={() => setSettingsOpen(true)}
                >
                  {t("Общие настройки вложений")}
                </button>
                <button
                  disabled={state.busy}
                  onClick={() => setGraphOpen(true)}
                >
                  {t("Граф связей")}
                </button>
                <button
                  disabled={state.busy}
                  onClick={() => {
                    setCanvasCreate(false);
                    setPath(t("Новая заметка.md"));
                    setNewNote(true);
                  }}
                >
                  <FilePlus2 size={16} />
                  {t("Новая заметка")}{" "}
                </button>
                <button
                  disabled={state.busy}
                  onClick={() => {
                    setCanvasCreate(true);
                    setPath("Canvas.canvas");
                    setNewNote(true);
                  }}
                >
                  {t("Новая доска")}
                </button>
                <button
                  disabled={state.busy}
                  onClick={() => void model.refresh()}
                  aria-label={t("Обновить список")}
                >
                  <RefreshCw size={16} />
                </button>
              </div>
              <nav
                className="browser-file-tree"
                aria-label={t("Список заметок")}
              >
                <FileTree
                  vaultId={state.vault.id}
                  listEntries={listEntries}
                  active={active?.file.path ?? null}
                  refresh={indexRevision}
                  busy={state.busy}
                  fileLabel={(entry) => entry.path}
                  onFolder={() => {}}
                  onOpen={(path) => {
                    const file = state.files.find((file) => file.path === path);
                    if (file) void model.open(file);
                  }}
                />
              </nav>
              <KnowledgePanel
                key={state.vault.id}
                model={model}
                state={state}
                active={active}
              />
              {!files.length && (
                <p className="browser-muted">
                  {t("Markdown-заметок пока нет.")}
                </p>
              )}
            </>
          )}
        </aside>
        <section
          className="browser-main"
          aria-label={t("Рабочее пространство заметок")}
          inert={blocked || undefined}
        >
          {active && state.vault ? (
            <>
              <div
                className="browser-tabs workspace-tabs"
                role="tablist"
                aria-label={t("Открытые заметки")}
                onKeyDown={(event) => {
                  if (
                    state.busy ||
                    !["ArrowLeft", "ArrowRight", "Home", "End"].includes(
                      event.key,
                    )
                  )
                    return;
                  event.preventDefault();
                  const index = state.documents.findIndex(
                      (doc) => doc.file.fileId === state.active,
                    ),
                    count = state.documents.length;
                  const next =
                    event.key === "Home"
                      ? 0
                      : event.key === "End"
                        ? count - 1
                        : (index +
                            (event.key === "ArrowRight" ? 1 : count - 1)) %
                          count;
                  void model.open(state.documents[next].file);
                  event.currentTarget
                    .querySelectorAll<HTMLButtonElement>('[role="tab"]')
                    [next]?.focus();
                }}
              >
                {state.documents.map((doc) => (
                  <button
                    role="tab"
                    key={doc.file.fileId}
                    aria-selected={doc.file.fileId === state.active}
                    tabIndex={doc.file.fileId === state.active ? 0 : -1}
                    id={`browser-tab-${doc.file.fileId}`}
                    aria-controls="browser-editor-panel"
                    onClick={() => void model.open(doc.file)}
                    disabled={state.busy}
                  >
                    {doc.file.path}
                    {doc.merge || doc.text !== doc.savedText ? " •" : ""}
                  </button>
                ))}
              </div>
              <div className="browser-note-toolbar">
                <span title={active.file.path}>{active.file.path}</span>
                <button
                  disabled={state.busy}
                  onClick={() => void model.save(active.file.fileId)}
                >
                  <Save size={16} />
                  {state.busy ? t("Обработка…") : t("Сохранить")}
                </button>
                <button
                  disabled={state.busy}
                  onClick={() => void compare(active.file.fileId)}
                >
                  {t("Сравнить с сервером")}{" "}
                </button>
                <button
                  aria-pressed={preview}
                  onClick={() =>
                    activeCanvas
                      ? setCanvasSource(!canvasSource)
                      : setPreview(!preview)
                  }
                >
                  {activeCanvas
                    ? canvasSource
                      ? t("Доска")
                      : t("Исходник")
                    : preview
                      ? t("Исходник")
                      : t("Предпросмотр")}
                </button>
              </div>
              <div className="browser-status" role="status">
                {active.pending
                  ? t("Результат отправленного запроса ещё не подтверждён.")
                  : active.merge || active.text !== active.savedText
                    ? t("Есть несохранённые изменения.")
                    : t("Сохранено на сервере.")}{" "}
                {active.persisted < active.edit
                  ? t("Черновик сохраняется…")
                  : ""}
              </div>
              {active.serverChanged && (
                <p aria-live="polite">
                  {t(
                    "На сервере заметка изменилась или удалена. Ваш текст сохранён в редакторе. Сравните с сервером.",
                  )}
                </p>
              )}
              {state.unreadable > 0 && (
                <p role="alert">
                  {t(
                    "Некоторые черновики не удалось прочитать. Их исходные данные сохранены в браузере.",
                  )}{" "}
                </p>
              )}
              {active.copies.length > 0 && (
                <section
                  className="browser-recovery"
                  aria-label={t("Восстановление черновика")}
                >
                  <strong>{t("Найдены черновики этой заметки")}</strong>
                  {active.copies.map((copy) => (
                    <button
                      key={copy.id}
                      disabled={state.busy}
                      onClick={() =>
                        void transition(() =>
                          model.recover(active.file.fileId, copy),
                        )
                      }
                    >
                      {t("Восстановить черновик от")}{" "}
                      {new Date(copy.updatedAt).toLocaleString(locale)}
                    </button>
                  ))}
                </section>
              )}
              <div
                className="browser-editors"
                role="tabpanel"
                id="browser-editor-panel"
                aria-labelledby={`browser-tab-${active.file.fileId}`}
              >
                {state.documents.map((doc) => (
                  <div
                    className="browser-editor-panel"
                    key={doc.file.fileId}
                    hidden={
                      doc.file.fileId !== state.active ||
                      (/\.canvas$/i.test(doc.file.path)
                        ? !canvasSource
                        : preview)
                    }
                  >
                    <MarkdownEditor
                      sharedEditors={sharedEditors}
                      documentKey={browserEditorKey(state, doc)}
                      attachmentImporter={(
                        _vault,
                        _path,
                        uploads,
                        rootImages,
                        preferences,
                      ) =>
                        model
                          .importAttachments(
                            doc.file.fileId,
                            uploads,
                            rootImages ?? false,
                            preferences,
                          )
                          .catch((error: unknown) => {
                            throw new Error(browserMessage(error));
                          })
                      }
                      theme={theme}
                      content={doc.text}
                      onChange={(text) => model.change(doc.file.fileId, text)}
                      onSave={() => void model.save(doc.file.fileId)}
                      onWikiLink={(target) =>
                        void model.navigate(doc.file.fileId, target)
                      }
                      navigation={doc.navigation}
                      visible={
                        doc.file.fileId === state.active &&
                        (/\.canvas$/i.test(doc.file.path)
                          ? canvasSource
                          : !preview)
                      }
                      showLineNumbers
                      onError={(error) => model.report(error)}
                    />
                  </div>
                ))}
                {state.documents
                  .filter((doc) => /\.canvas$/i.test(doc.file.path))
                  .map((doc) => (
                    <div
                      className="browser-canvas-panel"
                      key={doc.file.fileId}
                      hidden={doc.file.fileId !== state.active || canvasSource}
                    >
                      <BrowserCanvasDocument
                        model={model}
                        state={state}
                        doc={doc}
                        theme={theme}
                        sharedEditors={sharedEditors}
                      />
                    </div>
                  ))}
                {preview && !activeCanvas && (
                  <BrowserPreview model={model} doc={active} theme={theme} />
                )}
              </div>
            </>
          ) : (
            <div className="browser-empty">
              <h1>
                {state.vault ? state.vault.name : t("Выберите хранилище")}
              </h1>
              <p>
                {state.vault
                  ? t("Откройте заметку из списка или создайте новую.")
                  : t("Доступные хранилища находятся слева.")}
              </p>
              <p className="browser-muted">
                {t(
                  "Доступны Markdown-заметки, Canvas, поиск, обратные ссылки, граф и предпросмотр вложений.",
                )}{" "}
              </p>
            </div>
          )}
        </section>
      </div>
      {newNote && (
        <Modal
          title={canvasCreate ? t("Новая доска") : t("Новая заметка")}
          onClose={() => {
            if (!state.busy) setNewNote(false);
          }}
        >
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void model.create(path, canvasCreate).then(() => {
                if (!model.getSnapshot().error) setNewNote(false);
              });
            }}
          >
            <label>
              {canvasCreate ? t("Путь доски") : t("Путь заметки")}{" "}
              <input
                autoFocus
                required
                value={path}
                disabled={state.busy}
                onChange={(event) => setPath(event.target.value)}
              />
            </label>
            {state.error && <p role="alert">{t(state.error)}</p>}
            <button type="submit" disabled={state.busy}>
              {t("Создать")}{" "}
            </button>
          </form>
        </Modal>
      )}
      {recovery &&
        recovery.owner === state.identity?.ownerId &&
        recovery.vault === state.vault?.id && (
          <RecoveryDialog model={model} onClose={() => setRecovery(null)} />
        )}
      {comparison && (
        <Modal
          title={t("Сравнение с сервером")}
          onClose={() => setComparison(null)}
        >
          <p>
            {t(
              "Локальный текст остаётся в редакторе. Проверьте серверную версию перед выбором новой базовой ревизии.",
            )}{" "}
          </p>
          <p>
            {t("Серверная ревизия")}: {comparison.note.state.revision} ·{" "}
            {t("Базовая ревизия")}: {compared?.file.revision}
          </p>
          <label>
            {t("Сохранённая локальная база")}
            <textarea
              className="browser-recovered-text"
              readOnly
              value={compared?.savedText ?? ""}
            />
          </label>
          <label>
            {t("Мой текущий текст")}
            <textarea
              className="browser-recovered-text"
              readOnly={!compared?.merge || state.busy}
              value={compared?.text ?? ""}
              onChange={(event) =>
                model.change(comparison.id, event.target.value)
              }
            />
          </label>
          {compared?.merge && (
            <p role="status">
              {t(
                compared.persisted < compared.edit
                  ? "Сохранение буфера…"
                  : "Буфер объединения сохранён. Оригинал не изменён.",
              )}
            </p>
          )}
          <p>{t("Серверная версия")}</p>
          <pre className="browser-comparison" tabIndex={0}>
            {comparison.note.text}
          </pre>
          {state.error && <p role="alert">{t(state.error)}</p>}
          <p>
            {t(
              "Перед выбором обе версии сохраняются в черновиках хранилища. Их можно открыть и скачать после закрытия сравнения.",
            )}
          </p>
          <div className="browser-recovery-actions">
            <button
              disabled={state.busy}
              onClick={() => void resolveComparison("server")}
            >
              {t("Использовать серверную версию")}
            </button>
            <button
              disabled={state.busy}
              onClick={() => void resolveComparison("local")}
            >
              {t("Сохранить мой текст для отправки")}
            </button>
            <button
              disabled={state.busy}
              onClick={() => void resolveComparison("both")}
            >
              {t("Сохранить обе версии")}
            </button>
            {!compared?.merge && (
              <button
                disabled={state.busy}
                onClick={() => void model.beginMerge(comparison.id)}
              >
                {t("Объединить вручную")}
              </button>
            )}
            {compared?.merge && (
              <button
                disabled={state.busy || compared.persisted < compared.edit}
                onClick={() => void resolveComparison("merge")}
              >
                {t("Сохранить объединённый результат")}
              </button>
            )}
          </div>
          <button
            disabled={state.busy}
            onClick={() =>
              void model.rebase(comparison.id, comparison.note).then(() => {
                if (!model.getSnapshot().error) setComparison(null);
              })
            }
          >
            {t("Использовать эту ревизию, сохранив мой текст")}{" "}
          </button>
        </Modal>
      )}
      {graphOpen && state.vault && (
        <Modal
          title="Граф связей"
          className="browser-graph-dialog"
          onClose={() => setGraphOpen(false)}
        >
          <Suspense fallback={<p>{t("Загрузка…")}</p>}>
            <KnowledgeGraph
              key={state.vault.id}
              vaultId={state.vault.id}
              revision={indexRevision}
              active={active?.file.path}
              persist={false}
              loadSnapshot={loadGraph}
              onClose={() => setGraphOpen(false)}
              onOpen={(path) => {
                const file = state.files.find((file) => file.path === path);
                if (file) {
                  setGraphOpen(false);
                  void model.open(file);
                }
              }}
            />
          </Suspense>
        </Modal>
      )}
      {settingsOpen && state.vault && settingsServices && (
        <Modal
          title="Общие настройки вложений"
          className="browser-settings-dialog"
          onClose={() => setSettingsOpen(false)}
        >
          <VaultAttachmentSettings
            heading={false}
            key={state.vault.id}
            vaultId={state.vault.id}
            services={settingsServices}
            message={browserMessage}
            onSaved={() => void model.refresh()}
          />
        </Modal>
      )}
      {conflictsOpen && (
        <Modal
          title="Конфликты синхронизации"
          onClose={() => setConflictsOpen(false)}
        >
          <p>
            {t(
              "Конфликт одной заметки не мешает редактировать другие. Зависимые изменения этого файла ожидают решения.",
            )}
          </p>
          {state.documents.filter((doc) => doc.serverChanged).length ? (
            state.documents
              .filter((doc) => doc.serverChanged)
              .map((doc) => (
                <button
                  key={doc.file.fileId}
                  disabled={state.busy}
                  onClick={() => {
                    setConflictsOpen(false);
                    void model
                      .open(doc.file)
                      .then(() => compare(doc.file.fileId));
                  }}
                >
                  {doc.file.path}
                </button>
              ))
          ) : (
            <p>{t("Нерешённых конфликтов нет.")}</p>
          )}
        </Modal>
      )}
      <footer
        className="status-bar"
        aria-live="polite"
        aria-label={t("Состояние обмена")}
      >
        <div>
          <span>
            {state.busy
              ? t("Выполняется обмен…")
              : state.updatesError
                ? t("Ошибка обмена")
                : state.error
                  ? t("Требуется внимание")
                  : t("Готово к обмену")}
          </span>
        </div>
        <div>
          <span>{state.vault?.name ?? t("Выберите хранилище")}</span>
        </div>
      </footer>
    </main>
  );
}
