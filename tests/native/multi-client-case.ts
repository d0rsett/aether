import {
  chromium,
  expect,
  test,
  type Browser,
  type Page,
} from "@playwright/test";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { removeOwnedCredentials } from "./multi-client-cleanup";
import { multiClientFixture } from "./multi-client-fixture";
import type { SyncStatus } from "../../src/services/contracts";
import {
  assertManifests,
  retainedRequest,
  hash,
  type ExportedCopy,
} from "./multi-client-manifest";
import type { NoteVersions, NoteConflict } from "../../src/services/contracts";

type Native = { page: Page; child: { pid?: number; exitCode: number | null } };
type Client<T> = {
  app: T | undefined;
  data: string;
  profile: string;
  vault: string;
};
const initial = "# Main\nShared initial version\n";
const other = "# Other\nUntouched portable note\n";
const password = "synthetic-acceptance-password";
const orders = [
  ["A", "B", "W"],
  ["A", "W", "B"],
  ["B", "A", "W"],
  ["B", "W", "A"],
  ["W", "A", "B"],
  ["W", "B", "A"],
] as const;
const policies = [
  ["local", "server"],
  ["server", "local"],
  ["both", "merge"],
  ["merge", "both"],
  ["local", "merge"],
  ["merge", "server"],
] as const;

export function registerMultiClientCase<T extends Native>(
  launch: (data: string, profile: string, relations: boolean) => Promise<T>,
  stop: (app: T | undefined) => Promise<void>,
) {
  for (const [index, order] of orders.entries()) {
    test("three-client acceptance " + order.join("-"), async () => {
      test.setTimeout(180000);
      const root = resolve(import.meta.dirname, "../.."),
        run = await mkdtemp(join(root, ".build-cache/multi-client-"));
      const control = join(run, "control");
      await mkdir(control);
      const { front, server, links } = await multiClientFixture(root, control);
      const clients: Record<"A" | "B", Client<T>> = {
        A: {
          app: undefined,
          data: join(run, "A/data"),
          profile: join(run, "A/profile"),
          vault: join(run, "A/Native-MVP"),
        },
        B: {
          app: undefined,
          data: join(run, "B/data"),
          profile: join(run, "B/profile"),
          vault: join(run, "B/bootstrap/Native-MVP"),
        },
      };
      let browser: Browser | undefined;
      let primaryFailure: unknown;
      const inFlight: Promise<unknown>[] = [];
      const track = <V>(work: Promise<V>) => {
        inFlight.push(work);
        void work.catch(() => {});
        return work;
      };
      const copies: Record<"A" | "B", ExportedCopy[]> = { A: [], B: [] };
      const versionsWanted = new Set([initial]);
      const page = (name: "A" | "B") => {
        const app = clients[name].app;
        if (!app) throw Error("Client is stopped");
        return app.page;
      };
      const editor = (name: "A" | "B") =>
        page(name).getByRole("textbox", {
          name: "Markdown-редактор",
          exact: true,
        });
      const start = async (name: "A" | "B") => {
        const c = clients[name];
        c.app = await launch(c.data, c.profile, false);
      };
      const restart = async (name: "A" | "B") => {
        await stop(clients[name].app);
        clients[name].app = undefined;
        await start(name);
      };
      const settings = async (name: "A" | "B") => {
        const p = page(name);
        await p.keyboard.press("Control+,");
        const dialog = p.getByRole("dialog", {
          name: "Настройки",
          exact: true,
        });
        await dialog
          .getByRole("button", { name: "Синхронизация", exact: true })
          .click();
        return dialog;
      };
      const credentials = async (name: "A" | "B") => {
        const dialog = await settings(name);
        await dialog
          .getByLabel("Адрес сервера", { exact: true })
          .fill(links[name].origin);
        await dialog
          .getByLabel("Имя пользователя", { exact: true })
          .fill("fixture");
        await dialog
          .getByLabel("Пароль владельца сервера", { exact: true })
          .fill(password);
        await dialog
          .getByLabel("Название устройства", { exact: true })
          .fill(`Acceptance desktop ${name}`);
        return dialog;
      };
      const edit = async (name: "A" | "B", text: string, save = true) => {
        versionsWanted.add(text);
        const e = editor(name);
        await e.click();
        await e.press("Control+A");
        await page(name).keyboard.insertText(text);
        if (save) {
          await page(name).keyboard.press("Control+s");
          await expect
            .poll(() => readFile(join(clients[name].vault, "Main.md"), "utf8"))
            .toBe(text);
        }
      };
      const exchange = async (name: "A" | "B") => {
        const p = page(name),
          menu = p.getByRole("button", {
            name: "Действия с заметкой",
            exact: true,
          });
        await expect(menu).toBeEnabled();
        await menu.click();
        await p
          .getByRole("button", {
            name: "Обменять заметку с сервером",
            exact: true,
          })
          .click();
        await expect(menu).toBeEnabled();
      };
      const status = async (name: "A" | "B") =>
        page(name).evaluate(async (vaultId) => {
          const runtime = window as unknown as {
            __TAURI_INTERNALS__: {
              invoke: (
                command: string,
                input: { vaultId: string },
              ) => Promise<SyncStatus>;
            };
          };
          return runtime.__TAURI_INTERNALS__.invoke("sync_status", { vaultId });
        }, clients[name].vault);
      const retry = async (name: "A" | "B") => {
        const dialog = await settings(name),
          button = dialog.getByRole("button", {
            name: "Разрешить повтор сейчас",
            exact: true,
          });
        if ((await button.isVisible()) && (await button.isEnabled()))
          await button.click();
        await page(name).keyboard.press("Escape");
      };
      const conflict = (name: "A" | "B") =>
        page(name).getByRole("dialog", {
          name: "Версии заметки расходятся",
          exact: true,
        });
      const resolveLocal = async (name: "A" | "B") => {
        const dialog = conflict(name);
        await expect(dialog).toBeVisible();
        await dialog
          .getByRole("button", {
            name: "Сохранить мой текст для отправки",
            exact: true,
          })
          .click();
        await expect(dialog).toHaveCount(0);
        await exchange(name);
      };
      const resolveChoice = async (
        name: "A" | "B",
        choice: "local" | "server" | "both" | "merge",
        tag: string,
      ) => {
        const dialog = conflict(name);
        await expect(dialog).toBeVisible();
        const local = await dialog
          .getByRole("textbox", { name: "Мой текущий текст", exact: true })
          .inputValue();
        const remote = await dialog
          .getByRole("textbox", { name: "Серверная версия", exact: true })
          .inputValue();
        if (choice === "local") {
          await resolveLocal(name);
          return local;
        }
        if (choice === "server") {
          await dialog
            .getByRole("button", {
              name: "Использовать серверную версию",
              exact: true,
            })
            .click();
          await expect(dialog).toHaveCount(0);
          return remote;
        }
        if (choice === "both") {
          const path = `Server copy ${tag}.md`;
          await dialog
            .getByRole("button", { name: "Сохранить обе версии", exact: true })
            .click();
          const ask = page(name).getByRole("dialog", {
            name: "Сохранить обе версии",
            exact: true,
          });
          await ask.getByRole("textbox").fill(path);
          await ask
            .getByRole("button", { name: "Сохранить обе версии", exact: true })
            .click();
          await expect(dialog).toHaveCount(0);
          expect(await readFile(join(clients[name].vault, path), "utf8")).toBe(
            remote,
          );
          copies[name].push({ path, sha256: hash(Buffer.from(remote)) });
          await exchange(name);
          return local;
        }
        const merged = `# Main\nMerged ${tag}\n\n${local}\n${remote}`;
        versionsWanted.add(merged);
        await dialog
          .getByRole("button", { name: "Объединить вручную", exact: true })
          .click();
        await dialog
          .getByRole("textbox", { name: "Результат объединения", exact: true })
          .fill(merged);
        await expect(dialog.getByRole("status")).toHaveText(
          "Буфер объединения сохранён. Оригинал не изменён.",
        );
        await dialog
          .getByRole("button", {
            name: "Сохранить объединённый результат",
            exact: true,
          })
          .click();
        await expect(dialog).toHaveCount(0);
        await exchange(name);
        return merged;
      };
      try {
        for (const client of Object.values(clients)) {
          await mkdir(client.data, { recursive: true });
          await mkdir(client.vault, { recursive: true });
          await writeFile(
            join(client.data, "settings.json"),
            JSON.stringify({ lastVault: client.vault }),
          );
        }
        await writeFile(join(clients.A.vault, "Main.md"), initial);
        await writeFile(join(clients.A.vault, "Other.md"), other);
        await start("A");
        await page("A")
          .getByRole("button", { name: "Main", exact: true })
          .click();
        const a = await credentials("A");
        await a
          .getByLabel("Название нового серверного хранилища", { exact: true })
          .fill("Three clients");
        await a
          .getByRole("button", {
            name: "Загрузить локальное хранилище в новое серверное",
            exact: true,
          })
          .click();
        await expect(
          a.getByText("Начальная передача завершена. Файлов: 2", {
            exact: true,
          }),
        ).toBeVisible();
        await page("A").keyboard.press("Escape");
        clients.A.vault = JSON.parse(
          await readFile(join(clients.A.data, "settings.json"), "utf8"),
        ).lastVault;
        await start("B");
        expect(clients.A.app?.child.pid).toBeDefined();
        expect(clients.B.app?.child.pid).toBeDefined();
        expect(clients.A.app?.child.pid).not.toBe(clients.B.app?.child.pid);
        const b = await credentials("B");
        await b
          .getByRole("button", {
            name: "Получить список хранилищ",
            exact: true,
          })
          .click();
        await b
          .getByRole("button", { name: "Серверное хранилище", exact: true })
          .click();
        await b
          .getByRole("option", { name: "Three clients", exact: true })
          .click();
        await b
          .getByRole("button", { name: "Подключить хранилище", exact: true })
          .click();
        await expect(
          b.getByRole("status").filter({ hasText: "Подключено к серверу" }),
        ).toBeVisible();
        const parent = join(run, "B/downloads");
        await mkdir(parent);
        await page("B").evaluate((parent) => {
          const original = window.fetch.bind(window);
          window.fetch = (input, options) => {
            const url =
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.href
                  : input.url;
            return url.includes("/choose_vault_parent")
              ? Promise.resolve(
                  new Response(JSON.stringify(parent), {
                    headers: {
                      "Content-Type": "application/json",
                      "Tauri-Response": "ok",
                    },
                  }),
                )
              : original(input, options);
          };
        }, parent);
        await b
          .getByLabel("Имя новой локальной папки", { exact: true })
          .fill("Native-MVP");
        await b
          .getByRole("button", {
            name: "Скачать серверное хранилище в новую папку",
            exact: true,
          })
          .click();
        await expect(
          b.getByText("Начальная передача завершена. Файлов: 2", {
            exact: true,
          }),
        ).toBeVisible();
        await stop(clients.B.app);
        clients.B.app = undefined;
        clients.B.vault = join(parent, "Native-MVP");
        const saved = JSON.parse(
          await readFile(join(clients.B.data, "settings.json"), "utf8"),
        );
        await writeFile(
          join(clients.B.data, "settings.json"),
          JSON.stringify({ ...saved, lastVault: clients.B.vault }),
        );
        await start("B");
        await page("B")
          .getByRole("button", { name: "Main", exact: true })
          .click();
        clients.B.vault = JSON.parse(
          await readFile(join(clients.B.data, "settings.json"), "utf8"),
        ).lastVault;
        const sa = await status("A"),
          sb = await status("B");
        expect(sa.binding?.vaultId).toBe(sb.binding?.vaultId);
        expect(sa.binding?.deviceId).not.toBe(sb.binding?.deviceId);
        browser = await chromium.launch({
          channel: process.env.AETHER_BROWSER_CHANNEL ?? "chrome",
          headless: true,
        });
        const context = await browser.newContext({ ignoreHTTPSErrors: true }),
          web = await context.newPage();
        await web.goto(front.origin + "/?server=1");
        await web
          .getByLabel("Имя пользователя", { exact: true })
          .fill("fixture");
        await web.getByLabel("Пароль", { exact: true }).fill(password);
        await web.getByRole("button", { name: "Войти", exact: true }).click();
        await web
          .getByLabel("Хранилище", { exact: true })
          .selectOption({ label: "Three clients" });
        await web
          .getByRole("navigation", { name: "Список заметок", exact: true })
          .getByRole("button", { name: "Main.md", exact: true })
          .click();
        const webEditor = web.locator(
          ".browser-editor-panel:not([hidden]) .cm-content",
        );
        await expect(webEditor).toContainText("Shared initial version");
        // Real sequential propagation establishes independent identities and baselines.
        if (index === 0) links.A.dropReply();
        await edit("A", "# Main\nSequential A\n");
        await exchange("A");
        await exchange("B");
        await expect(editor("B")).toContainText("Sequential A");
        await expect(webEditor).toContainText("Sequential A");
        if (index === 0) {
          await retry("A");
          await exchange("A");
          const attempts = links.A.operations.filter((row) =>
            row.operation.changes.some((change) => change.kind === "update"),
          );
          expect(attempts.length).toBeGreaterThanOrEqual(2);
          expect(attempts[0].body).toBe(attempts[1].body);
        }
        links.A.offline(true);
        await edit("A", "# Main\nOffline A candidate\n");
        await exchange("A");
        await expect
          .poll(async () => (await status("A")).pending)
          .toBeGreaterThan(0);
        await edit("B", "# Main\nIndependent B candidate\n");
        await exchange("B");
        await expect(webEditor).toContainText("Independent B candidate");
        await webEditor.click();
        await webEditor.press("Control+A");
        await web.keyboard.insertText("# Main\nLater web candidate\n");
        versionsWanted.add("# Main\nLater web candidate\n");
        await web
          .getByRole("button", { name: "Сохранить", exact: true })
          .click();
        await expect(web.getByRole("status")).toContainText(
          "Сохранено на сервере",
        );
        await restart("A");
        await page("A")
          .getByRole("button", { name: "Main", exact: true })
          .click();
        links.A.offline(false);
        await retry("A");
        await exchange("A");
        await resolveLocal("A");
        await exchange("B");
        await expect(editor("B")).toContainText("Offline A candidate");
        await expect(webEditor).toContainText("Offline A candidate");
        expect((await status("A")).pending).toBe(0);
        expect((await status("B")).pending).toBe(0);

        if (!sa.binding || !sb.binding)
          throw Error("Independent bindings missing");
        const bindingA = sa.binding,
          bindingB = sb.binding;
        const vaultId = sa.binding.vaultId;
        const webWrite = async (text: string) => {
          versionsWanted.add(text);
          await webEditor.click();
          await webEditor.press("Control+A");
          await web.keyboard.insertText(text);
          await web
            .getByRole("button", { name: "Сохранить", exact: true })
            .click();
          await expect(web.getByRole("status")).toContainText(
            "Сохранено на сервере",
          );
        };
        const converge = async (text: string) => {
          for (const who of ["A", "B"] as const) {
            await exchange(who);
            await expect(editor(who)).toContainText(text.split("\n")[1]);
            expect(
              await readFile(join(clients[who].vault, "Main.md"), "utf8"),
            ).toBe(text);
          }
          await expect(webEditor).toContainText(text.split("\n")[1]);
          for (const who of ["A", "B"] as const) {
            const queue = (await status(who)).queue;
            expect(queue?.pending).toBe(0);
            expect(queue?.held).toBe(0);
            expect(queue?.prepared).toBe(0);
          }
        };
        // All clients are offline at the reconnect boundary; the web commit is
        // newer than both independently saved desktop candidates.
        links.A.offline(true);
        links.B.offline(true);
        await edit("A", "# Main\nPermutation A\n");
        await exchange("A");
        await edit("B", "# Main\nPermutation B\n");
        await exchange("B");
        await webWrite("# Main\nPermutation web\n");
        links.W.offline(true);
        await restart("A");
        await restart("B");
        for (const who of ["A", "B"] as const)
          await page(who)
            .getByRole("button", { name: "Main", exact: true })
            .click();
        let chosen = "# Main\nPermutation web\n";
        const reconnectTrace: { client: string; journalOrdinal?: number }[] =
          [];
        for (const who of order) {
          const before = links[who].requestOrdinal;
          links[who].offline(false);
          if (who !== "W") {
            await retry(who);
            await exchange(who);
            chosen = await resolveChoice(
              who,
              policies[index][who === "A" ? 0 : 1],
              order.join("") + who,
            );
            reconnectTrace.push({ client: who });
          } else {
            await expect
              .poll(
                () =>
                  links.W.requests.find(
                    (request) =>
                      request.ordinal > before &&
                      request.path === "/api/journal" &&
                      request.status === 200,
                  )?.ordinal ?? 0,
              )
              .toBeGreaterThan(before);
            reconnectTrace.push({
              client: who,
              journalOrdinal: links.W.requests.find(
                (request) =>
                  request.ordinal > before &&
                  request.path === "/api/journal" &&
                  request.status === 200,
              )?.ordinal,
            });
          }
        }
        expect(reconnectTrace.map((entry) => entry.client)).toEqual(order);
        await converge(chosen);
        let simultaneous = false,
          repeated = false,
          revoked = false;
        if (index === 0) {
          await edit("A", "# Main\nSimultaneous A\n");
          await edit("B", "# Main\nSimultaneous B\n");
          versionsWanted.add("# Main\nSimultaneous web\n");
          await webEditor.click();
          await webEditor.press("Control+A");
          await web.keyboard.insertText("# Main\nSimultaneous web\n");
          const ga = links.A.holdOperation(),
            gb = links.B.holdOperation(),
            gw = links.W.holdOperation();
          const pa = track(exchange("A")),
            pb = track(exchange("B")),
            pw = track(
              web
                .getByRole("button", { name: "Сохранить", exact: true })
                .click(),
            );
          const requests = await Promise.all([ga.ready, gb.ready, gw.ready]);
          await pw;
          const expectations = requests.map((row) => {
            const change = row.operation.changes[0];
            if (change.kind !== "update")
              throw Error("Expected simultaneous updates");
            return change.expectedRevision;
          });
          expect(new Set(expectations).size).toBe(1);
          expect(
            new Set(requests.map((row) => row.operation.deviceId)).size,
          ).toBe(3);
          ga.release();
          await pa;
          gb.release();
          await pb;
          gw.release();
          await expect(web.getByRole("alert")).toContainText(
            "На сервере уже другая версия",
          );
          await resolveChoice("B", "server", "simultaneous");
          await web
            .getByRole("button", { name: "Сравнить с сервером", exact: true })
            .click();
          const comparison = web.getByRole("dialog", {
            name: "Сравнение с сервером",
            exact: true,
          });
          await comparison
            .getByRole("button", {
              name: "Сохранить мой текст для отправки",
              exact: true,
            })
            .click();
          await expect(comparison).toHaveCount(0);
          chosen = "# Main\nSimultaneous web\n";
          await converge(chosen);
          simultaneous = true;
          // The prepared merge is saved against B1, then rejected after B2 wins.
          const unsaved = "# Main\nUnsaved before repeated conflict\n";
          await edit("A", unsaved, false);
          await edit("B", "# Main\nRemote before selection\n");
          await exchange("B");
          await exchange("A");
          await conflict("A")
            .getByRole("button", { name: "Объединить вручную", exact: true })
            .click();
          const prepared = "# Main\nPrepared repeated merge\n";
          versionsWanted.add(prepared);
          await conflict("A")
            .getByRole("textbox", {
              name: "Результат объединения",
              exact: true,
            })
            .fill(prepared);
          await expect(conflict("A").getByRole("status")).toHaveText(
            "Буфер объединения сохранён. Оригинал не изменён.",
          );
          await edit("B", "# Main\nRemote changed during selection\n");
          await exchange("B");
          await expect(conflict("A")).toBeVisible();
          await expect(
            conflict("A").getByRole("textbox", {
              name: "Результат объединения",
              exact: true,
            }),
          ).toHaveValue(prepared);
          await conflict("A")
            .getByRole("button", {
              name: "Сохранить объединённый результат",
              exact: true,
            })
            .click();
          await expect(conflict("A")).toHaveCount(0);
          await exchange("A");
          await expect(conflict("A")).toBeVisible();
          await restart("A");
          await page("A")
            .getByRole("button", { name: "Main", exact: true })
            .click();
          await exchange("A");
          await expect(conflict("A")).toBeVisible();
          await conflict("A")
            .getByRole("button", { name: "Объединить вручную", exact: true })
            .click();
          await expect(
            conflict("A").getByRole("textbox", {
              name: "Результат объединения",
              exact: true,
            }),
          ).toHaveValue(prepared);
          await expect(
            conflict("A").getByRole("textbox", {
              name: "Серверная версия",
              exact: true,
            }),
          ).toHaveValue("# Main\nRemote changed during selection\n");
          chosen = "# Main\nFinal repeated merge\n";
          versionsWanted.add(chosen);
          await conflict("A")
            .getByRole("textbox", {
              name: "Результат объединения",
              exact: true,
            })
            .fill(chosen);
          await expect(conflict("A").getByRole("status")).toHaveText(
            "Буфер объединения сохранён. Оригинал не изменён.",
          );
          await conflict("A")
            .getByRole("button", {
              name: "Сохранить объединённый результат",
              exact: true,
            })
            .click();
          await expect(conflict("A")).toHaveCount(0);
          await exchange("A");
          await converge(chosen);
          repeated = true;
        }
        const localManifests = () => [
          { ...clients.A, binding: bindingA, copies: copies.A },
          { ...clients.B, binding: bindingB, copies: copies.B },
        ];
        const beforeRecovery = await assertManifests(
          server.origin,
          links.B.authorization,
          vaultId,
          localManifests(),
          web,
        );
        const main = beforeRecovery.server.find(
          (file) => file.path === "Main.md",
        );
        if (!main) throw Error("Missing shared file");
        const serverTexts = new Set<string>(),
          history = [];
        const revisions = new Map<
          string,
          { sha256: string; byteLength: number }
        >();
        for (const link of Object.values(links))
          for (const row of link.operations) {
            if (row.result?.outcome.status !== "committed") continue;
            for (const file of row.result.outcome.group.files)
              if (file.fileId === main.fileId) {
                if (file.kind !== "live")
                  throw Error("Expected live note history");
                const expected = {
                  sha256: file.sha256,
                  byteLength: file.byteLength,
                };
                const prior = revisions.get(file.revision);
                if (prior) expect(expected).toEqual(prior);
                revisions.set(file.revision, expected);
              }
          }
        for (const [revision, expected] of revisions) {
          const response = await fetch(
            server.origin +
              "/api/vaults/" +
              vaultId +
              "/files/" +
              main.fileId +
              "/revisions/" +
              revision +
              "/content",
            { headers: { Authorization: links.B.authorization } },
          );
          expect(response.status).toBe(200);
          const bytes = Buffer.from(await response.arrayBuffer());
          expect(hash(bytes)).toBe(expected.sha256);
          expect(bytes.length).toBe(expected.byteLength);
          serverTexts.add(bytes.toString("utf8"));
          await writeFile(
            join(run, "server-history-" + revision + ".md"),
            bytes,
          );
          history.push({ revision, sha256: hash(bytes) });
        }
        const recovered: { client: "A" | "B"; path: string; sha256: string }[] =
          [];
        for (const text of versionsWanted) {
          if (serverTexts.has(text)) continue;
          let found = false;
          for (const who of ["A", "B"] as const) {
            await page(who)
              .getByRole("button", { name: "Действия с заметкой", exact: true })
              .click();
            await page(who)
              .getByRole("button", {
                name: "История версий синхронизации",
                exact: true,
              })
              .click();
            await page(who)
              .getByRole("dialog", {
                name: "История версий синхронизации",
                exact: true,
              })
              .getByRole("button", { name: "Main.md", exact: true })
              .click();
            const currentId = await page(who).evaluate(async (vaultId) => {
              const runtime = window as unknown as {
                __TAURI_INTERNALS__: {
                  invoke: (
                    command: string,
                    input: unknown,
                  ) => Promise<NoteConflict[]>;
                };
              };
              const rows = await runtime.__TAURI_INTERNALS__.invoke(
                "sync_conflicts",
                { vaultId, history: true },
              );
              const current = rows.find((row) => row.path === "Main.md");
              if (!current) throw Error("Retained comparison missing");
              return current.id;
            }, clients[who].vault);
            const retained = await page(who).evaluate(
              async ({ vaultId, path, id }) => {
                const runtime = window as unknown as {
                  __TAURI_INTERNALS__: {
                    invoke: (
                      command: string,
                      input: unknown,
                    ) => Promise<NoteVersions>;
                  };
                };
                return runtime.__TAURI_INTERNALS__.invoke(
                  "sync_note_versions",
                  { vaultId, path, id },
                );
              },
              {
                vaultId: clients[who].vault,
                path: "Main.md",
                id: currentId,
              },
            );
            for (const entry of retained.retained) {
              const version = await page(who).evaluate(
                async ({ vaultId, id }) => {
                  const runtime = window as unknown as {
                    __TAURI_INTERNALS__: {
                      invoke: (
                        command: string,
                        input: unknown,
                      ) => Promise<NoteVersions>;
                    };
                  };
                  return runtime.__TAURI_INTERNALS__.invoke(
                    "sync_note_versions",
                    { vaultId, path: "Main.md", id },
                  );
                },
                { vaultId: clients[who].vault, id: entry.id },
              );
              const sides = [
                ["localText", "Сохранённая локальная версия"],
                ["draftText", "Сохранённый черновик"],
                ["observedText", "Локальная версия после внешней правки"],
                ["serverText", "Серверная версия"],
              ] as const;
              const side = sides.find(([key]) => version[key] === text);
              if (!side) continue;
              const selector = conflict(who).getByRole("combobox", {
                name: "Сохранённые варианты конфликта",
                exact: true,
              });
              if (await selector.count()) await selector.selectOption(entry.id);
              else expect(entry.id).toBe(currentId);
              const value = page(who).getByRole("textbox", {
                name: side[1],
                exact: true,
              });
              await expect(value).toHaveValue(text);
              const path = "Recovered proof " + recovered.length + ".md";
              await conflict(who)
                .locator("section.sync-version")
                .filter({ has: value })
                .getByRole("button", {
                  name: "Сохранить эту версию отдельным файлом",
                  exact: true,
                })
                .click();
              const ask = page(who).getByRole("dialog", {
                name: "Сохранить копию версии",
                exact: true,
              });
              await ask.getByRole("textbox").fill(path);
              await ask
                .getByRole("button", { name: "Сохранить копию", exact: true })
                .click();
              await expect
                .poll(() =>
                  readFile(join(clients[who].vault, path), "utf8").catch(
                    () => null,
                  ),
                )
                .toBe(text);
              copies[who].push({ path, sha256: hash(Buffer.from(text)) });
              recovered.push({
                client: who,
                path,
                sha256: hash(Buffer.from(text)),
              });
              found = true;
              break;
            }
            await conflict(who)
              .getByRole("button", { name: "Решить позже", exact: true })
              .click();
            if (found) break;
          }
          expect(found, "Every noncommitted candidate remains exportable").toBe(
            true,
          );
        }
        const manifests = await assertManifests(
          server.origin,
          links.B.authorization,
          vaultId,
          localManifests(),
          web,
        );
        expect(manifests.server).toEqual(beforeRecovery.server);
        const counts = Object.values(links).map(
          (link) => link.operations.length,
        );
        for (let cycle = 0; cycle < 3; cycle++) await converge(chosen);
        expect(
          Object.values(links).map((link) => link.operations.length),
        ).toEqual(counts);
        if (index === 0) {
          await edit("A", "# Main\nSaved before device revocation\n");
          const gate = links.A.holdOperation(),
            sending = track(exchange("A")),
            request = await gate.ready;
          expect((await status("A")).queue?.head?.phase).toBe("sending");
          expect(request.operation.deviceId).toBe(sa.binding.deviceId);
          await editor("A").click();
          await editor("A").press("Control+End");
          await page("A").keyboard.insertText(
            "Unsaved after device revocation",
          );
          const revokedStatus = await web.evaluate(async (device) => {
            const csrf = document.cookie
              .split(";")
              .map((value) => value.trim())
              .find((value) => value.startsWith("__Host-aether_csrf="))
              ?.split("=")[1];
            if (!csrf || !/^[a-f0-9]{64}$/.test(csrf))
              throw Error("Missing isolated owner token");
            const response = await fetch("/api/devices/" + device, {
              method: "DELETE",
              headers: { "X-CSRF-Token": csrf },
            });
            return response.status;
          }, sa.binding.deviceId);
          expect(revokedStatus).toBe(204);
          gate.release();
          await sending;
          await expect
            .poll(async () => (await status("A")).connectionFailure)
            .toBe("authentication");
          expect((await status("A")).queue?.paused).toBe(true);
          expect((await status("A")).queue?.head?.operationId).toBe(
            request.operation.operationId,
          );
          expect(
            retainedRequest(clients.A.data, request.operation.operationId),
          ).toBe(request.body);
          expect(await readFile(join(clients.A.vault, "Main.md"), "utf8")).toBe(
            "# Main\nSaved before device revocation\n",
          );
          await expect
            .poll(() =>
              page("A").evaluate(
                (id) => localStorage.getItem("aether.workspace.v1:" + id),
                clients.A.vault,
              ),
            )
            .toContain("Unsaved after device revocation");
          await restart("A");
          await expect(editor("A")).toContainText(
            "Unsaved after device revocation",
          );
          expect((await status("A")).queue?.paused).toBe(true);
          expect(
            retainedRequest(clients.A.data, request.operation.operationId),
          ).toBe(request.body);
          const attempts = links.A.operations.length;
          await exchange("A");
          expect(links.A.operations.length).toBe(attempts);
          revoked = true;
        }
        for (const link of Object.values(links)) {
          const bodies = new Map<string, string>();
          for (const row of link.operations) {
            const previous = bodies.get(row.operation.operationId);
            if (previous !== undefined) expect(row.body).toBe(previous);
            bodies.set(row.operation.operationId, row.body);
          }
        }
        await writeFile(
          join(run, "acceptance.json"),
          JSON.stringify({
            order,
            reconnectTrace,
            policies: policies[index],
            clients: { A: sa.binding.deviceId, B: sb.binding.deviceId },
            sequential: true,
            offlineRestart: true,
            simultaneous,
            repeated,
            revoked,
            logicalVersions: versionsWanted.size,
            history,
            recovered,
            manifests,
            quiescentCycles: 3,
          }),
        );
      } catch (error) {
        primaryFailure = error;
        throw error;
      } finally {
        for (const link of Object.values(links)) link.releaseAll();
        const settled = await Promise.allSettled(inFlight);
        const cleanup = await Promise.allSettled(
          (["A", "B"] as const).map(async (name) => {
            const c = clients[name];
            try {
              if (c.app)
                await c.app.page.evaluate(async (root) => {
                  const runtime = window as unknown as {
                    __TAURI_INTERNALS__: {
                      invoke: (
                        command: string,
                        input?: { vaultId: string },
                      ) => Promise<unknown>;
                    };
                  };
                  const rows =
                    await runtime.__TAURI_INTERNALS__.invoke("list_vaults");
                  if (!Array.isArray(rows))
                    throw Error("Invalid isolated vault list");
                  const normal = (value: string) => {
                    const path = value.replaceAll("\\", "/");
                    return (
                      path.startsWith("//?/") ? path.slice(4) : path
                    ).toLowerCase();
                  };
                  for (const row of rows) {
                    if (
                      typeof row.id !== "string" ||
                      !normal(row.id).startsWith(normal(root) + "/")
                    )
                      throw Error("Vault outside owned fixture");
                    await runtime.__TAURI_INTERNALS__.invoke("switch_vault", {
                      vaultId: row.id,
                    });
                    await runtime.__TAURI_INTERNALS__.invoke(
                      "sync_disconnect",
                      {
                        vaultId: row.id,
                      },
                    );
                  }
                }, run);
            } finally {
              await stop(c.app);
              c.app = undefined;
              await removeOwnedCredentials(c.data, run, [
                links.A.origin,
                links.B.origin,
              ]);
            }
          }),
        );
        const closed = await Promise.allSettled([
          browser?.close(),
          ...Object.values(links).map((link) => link.close()),
          server.close(),
          front.close(),
        ]);
        const failures = [...settled, ...cleanup, ...closed].filter(
          (result): result is PromiseRejectedResult =>
            result.status === "rejected",
        );
        if (failures.length)
          throw new AggregateError(
            [
              ...(primaryFailure ? [primaryFailure] : []),
              ...failures.map((result) => result.reason),
            ],
            "Owned fixture cleanup failed",
          );
      }
    });
  }
}
