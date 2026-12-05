import { expect, test, type Page } from "@playwright/test";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { nativeServer } from "./server-fixture";

export function registerNoteCase<T extends { page: Page }>(
  launch: (data: string, profile: string, relations: boolean) => Promise<T>,
  stop: (app: T | undefined) => Promise<void>,
) {
  test("one-note exchange retries a lost reply and protects concurrent typing and conflict choices", async () => {
    const root = resolve(import.meta.dirname, "../..");
    const run = await mkdtemp(join(root, ".build-cache/native-note-"));
    const vault = join(run, "Native-MVP"),
      data = join(run, "data"),
      control = join(run, "control");
    await Promise.all([mkdir(vault), mkdir(data), mkdir(control)]);
    await writeFile(join(vault, "Main.md"), "\ufeff# Main\r\nInitial note\r\n");
    await writeFile(join(vault, "Other.md"), "# Other\nIndependent note\n");
    await writeFile(
      join(data, "settings.json"),
      JSON.stringify({ lastVault: vault }),
    );
    let bearer = "",
      vaultId = "",
      deviceId = "",
      fileId = "",
      drop = false,
      held = false;
    let release: () => void = () => {};
    let cancelledHeld = false;
    let injectedFailure: "quota_exceeded" | "epoch_mismatch" | null = null;
    let operationRequests = 0;
    let droppedOperation = "";
    let retryCount = 0;
    let failJournal = false,
      journalPages = 0,
      holdJournal = false,
      incomingHeld = false;
    let releaseJournal: () => void = () => {};
    const fixture = await nativeServer(
      root,
      control,
      async (req, res, upstream) => {
        if (req.headers.authorization) bearer = req.headers.authorization;
        if (
          req.url === "/api/journal" &&
          !req.headers["x-aether-sync-probe"] &&
          upstream.statusCode === 200 &&
          failJournal
        ) {
          const chunks: Buffer[] = [];
          for await (const chunk of upstream) chunks.push(Buffer.from(chunk));
          const bytes = Buffer.concat(chunks),
            body = JSON.parse(bytes.toString("utf8"));
          if (body.message.groups.length) {
            journalPages++;
            if (journalPages === 2) {
              failJournal = false;
              res.destroy();
              return true;
            }
            if (holdJournal) {
              holdJournal = false;
              incomingHeld = true;
              await new Promise<void>((done) => {
                releaseJournal = done;
              });
            }
          }
          res.writeHead(upstream.statusCode, upstream.headers);
          res.end(bytes);
          return true;
        }
        if (
          req.method === "POST" &&
          req.url === "/api/operations" &&
          upstream.statusCode === 200
        ) {
          const chunks: Buffer[] = [];
          for await (const chunk of upstream) chunks.push(Buffer.from(chunk));
          const bytes = Buffer.concat(chunks),
            body = JSON.parse(bytes.toString("utf8"));
          operationRequests++;
          if (body.message.outcome.status === "committed") {
            const group = body.message.outcome.group;
            vaultId = body.message.vaultId;
            deviceId = body.message.deviceId;
            fileId = group.files[0].fileId;
            if (body.message.operationId === droppedOperation) retryCount++;
            if (drop) {
              drop = false;
              droppedOperation = body.message.operationId;
              res.destroy();
              return true;
            }
            if (held) {
              held = false;
              cancelledHeld = false;
              res.once("close", () => {
                cancelledHeld = true;
              });
              await new Promise<void>((done) => {
                release = done;
              });
            }
          }
          res.writeHead(upstream.statusCode, upstream.headers);
          res.end(bytes);
          return true;
        }
        return false;
      },
      "https://native.fixture.test",
      (req, res) => {
        if (req.url !== "/api/operations" || !injectedFailure) return false;
        operationRequests++;
        const error =
          injectedFailure === "quota_exceeded"
            ? { code: injectedFailure }
            : { code: injectedFailure, currentEpoch: `epc_${"7".repeat(32)}` };
        req.resume();
        res.writeHead(injectedFailure === "quota_exceeded" ? 429 : 409, {
          "Content-Type": "application/json",
        });
        res.end(JSON.stringify({ requestId: "synthetic-stage-5-1", error }));
        injectedFailure = null;
        return true;
      },
    );
    const serverText = async () => {
      const response = await fetch(
        fixture.origin + `/api/vaults/${vaultId}/files/${fileId}/content`,
        { headers: { Authorization: bearer } },
      );
      expect(response.status).toBe(200);
      return response.text();
    };
    const serverEdit = async (text: string) => {
      const headers = { Authorization: bearer };
      const state = await (
        await fetch(fixture.origin + `/api/vaults/${vaultId}/files/${fileId}`, {
          headers,
        })
      ).json();
      const vaults = await (
        await fetch(fixture.origin + "/api/vaults", { headers })
      ).json();
      const selected = (Array.isArray(vaults) ? vaults : vaults.vaults).find(
        (v: { id: string }) => v.id === vaultId,
      );
      const bytes = Buffer.from(text);
      const response = await fetch(fixture.origin + "/api/operations", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          protocolVersion: 1,
          message: {
            type: "operation",
            vaultId,
            deviceId,
            epoch: selected.epoch,
            operationId: "op_" + randomUUID().replaceAll("-", ""),
            groupId: "grp_" + randomUUID().replaceAll("-", ""),
            changes: [
              {
                kind: "update",
                fileId,
                expectedRevision: state.revision,
                content: {
                  kind: "inline",
                  base64: bytes.toString("base64"),
                  sha256: createHash("sha256").update(bytes).digest("hex"),
                  byteLength: bytes.length,
                },
              },
            ],
          },
        }),
      });
      expect(response.status).toBe(200);
      expect((await response.json()).message.outcome.status).toBe("committed");
    };
    let app: T | undefined;
    try {
      app = await launch(data, join(run, "profile"), false);
      let page = app.page;
      await page.getByRole("button", { name: "Main", exact: true }).click();
      let editor = page.getByRole("textbox", { name: "Markdown-редактор" });
      await page.keyboard.press("Control+,");
      let settings = page.getByRole("dialog", { name: "Настройки" });
      await settings
        .getByRole("button", { name: "Синхронизация", exact: true })
        .click();
      await settings
        .getByLabel("Адрес сервера", { exact: true })
        .fill(fixture.origin);
      await settings
        .getByLabel("Имя пользователя", { exact: true })
        .fill("fixture");
      await settings
        .getByLabel("Пароль владельца сервера", { exact: true })
        .fill("synthetic-acceptance-password");
      await settings
        .getByLabel("Название нового серверного хранилища", { exact: true })
        .fill("Native note exchange");
      await settings
        .getByRole("button", {
          name: "Загрузить локальное хранилище в новое серверное",
          exact: true,
        })
        .click();
      await expect(
        settings.getByText("Начальная передача завершена. Файлов: 2"),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      const exchange = async () => {
        await page
          .getByRole("button", { name: "Действия с заметкой", exact: true })
          .click();
        await page
          .getByRole("button", {
            name: "Обменять заметку с сервером",
            exact: true,
          })
          .click();
      };
      const settled = () =>
        expect(
          page.getByRole("button", {
            name: "Действия с заметкой",
            exact: true,
          }),
        ).toBeEnabled();
      const replace = async (text: string) => {
        await editor.click();
        await editor.press("Control+A");
        await page.keyboard.insertText(text);
      };
      await replace("# Main\nLocal saved snapshot\n");
      await page.keyboard.press("Control+s");
      await expect
        .poll(async () =>
          (await readFile(join(vault, "Main.md"), "utf8")).replaceAll(
            "\r\n",
            "\n",
          ),
        )
        .toBe("# Main\nLocal saved snapshot\n");
      drop = true;
      await exchange();
      await settled();
      await expect(page.getByRole("alert")).toBeVisible();
      expect(await serverText()).toBe(
        await readFile(join(vault, "Main.md"), "utf8"),
      );
      await page.keyboard.press("Control+,");
      await settings
        .getByRole("button", { name: "Синхронизация", exact: true })
        .click();
      await settings
        .getByRole("button", { name: "Разрешить повтор сейчас", exact: true })
        .click();
      await page.keyboard.press("Escape");
      await exchange();
      await settled();
      await expect(
        page.getByText("Обмен заметкой завершён.", { exact: true }),
      ).toBeVisible();
      expect(retryCount).toBe(1);
      await replace("# Main\nSecond saved snapshot\n");
      await page.keyboard.press("Control+s");
      await expect
        .poll(async () =>
          (await readFile(join(vault, "Main.md"), "utf8")).replaceAll(
            "\r\n",
            "\n",
          ),
        )
        .toBe("# Main\nSecond saved snapshot\n");
      held = true;
      await exchange();
      await expect.poll(() => held).toBe(false);
      await editor.click();
      await editor.press("Control+End");
      await page.keyboard.insertText("Typed while sending");
      await expect(editor).toContainText("Typed while sending");
      await page.keyboard.press("Control+,");
      await settings
        .getByRole("button", { name: "Синхронизация", exact: true })
        .click();
      await settings
        .getByRole("button", { name: "Приостановить обмен", exact: true })
        .click();
      await expect.poll(() => cancelledHeld).toBe(true);
      await expect(settings.getByText(/Обмен приостановлен/)).toBeVisible();
      await page.screenshot({ path: join(run, "queue-paused.png") });
      release();
      await settled();
      await settings
        .getByRole("button", { name: "Возобновить обмен", exact: true })
        .click();
      await settings
        .getByRole("button", { name: "Разрешить повтор сейчас", exact: true })
        .click();
      await page.keyboard.press("Escape");
      await exchange();
      await settled();
      await expect(
        page.getByText("Обмен заметкой завершён.", { exact: true }),
      ).toBeVisible();
      await expect(editor).toContainText("Typed while sending");
      expect(await serverText()).not.toContain("Typed while sending");
      await page.keyboard.press("Control+s");
      await exchange();
      await settled();
      await expect.poll(serverText).toContain("Typed while sending");
      await replace("# Main\nSaving locally during network\n");
      await page.keyboard.press("Control+s");
      held = true;
      await exchange();
      await expect.poll(() => held).toBe(false);
      await editor.click();
      await editor.press("Control+End");
      await page.keyboard.insertText("New local save while exchanging");
      await page.keyboard.press("Control+s");
      await expect
        .poll(() => readFile(join(vault, "Main.md"), "utf8"))
        .toContain("New local save while exchanging");
      expect(await serverText()).not.toContain(
        "New local save while exchanging",
      );
      release();
      await settled();
      await expect
        .poll(serverText)
        .toContain("New local save while exchanging");
      await serverEdit("# Main\nClean incoming version\n");
      await exchange();
      await settled();
      await expect(editor).toContainText("Clean incoming version");
      expect(await readFile(join(vault, "Main.md"), "utf8")).toBe(
        "# Main\nClean incoming version\n",
      );
      await editor.press("Control+End");
      await page.keyboard.insertText("Unsaved competing draft");
      await serverEdit("# Main\nIndependent server version\n");
      await exchange();
      let conflict = page.getByRole("dialog", {
        name: "Версии заметки расходятся",
      });
      await expect(conflict).toBeVisible();
      const originalViewport = await page.evaluate(() => ({
        width: innerWidth,
        height: innerHeight,
      }));
      await page.setViewportSize({ width: 900, height: 700 });
      await page.screenshot({ path: join(run, "conflict-narrow.png") });
      await expect(
        conflict.getByRole("button", { name: "Решить позже", exact: true }),
      ).toBeInViewport();
      await page.setViewportSize(originalViewport);
      await expect(
        conflict.getByRole("textbox", {
          name: "Общая базовая версия",
          exact: true,
        }),
      ).toHaveValue("# Main\nClean incoming version\n");
      await expect(conflict.getByText(/Общая база сохранена/)).toBeVisible();
      await expect(conflict.getByLabel("Мой текущий текст")).toHaveValue(
        /Unsaved competing draft/,
      );
      await conflict
        .locator("section.sync-version")
        .filter({
          has: page.getByRole("textbox", {
            name: "Общая базовая версия",
            exact: true,
          }),
        })
        .getByRole("button", {
          name: "Сохранить эту версию отдельным файлом",
          exact: true,
        })
        .click();
      const historicalCopy = page.getByRole("dialog", {
        name: "Сохранить копию версии",
        exact: true,
      });
      await historicalCopy.getByRole("textbox").fill("Historical base.md");
      await historicalCopy
        .getByRole("button", { name: "Сохранить копию", exact: true })
        .click();
      await expect
        .poll(() =>
          readFile(join(vault, "Historical base.md"), "utf8").catch(() => null),
        )
        .toBe("# Main\nClean incoming version\n");
      const copy = conflict
        .locator("section.sync-version")
        .filter({
          has: page.getByRole("textbox", {
            name: "Серверная версия",
            exact: true,
          }),
        })
        .getByRole("button", {
          name: "Сохранить эту версию отдельным файлом",
          exact: true,
        });
      await copy.click();
      const copyDialog = page.getByRole("dialog", {
        name: "Сохранить копию версии",
        exact: true,
      });
      await copyDialog.getByRole("textbox").fill("Main.md");
      await copyDialog
        .getByRole("button", { name: "Сохранить копию", exact: true })
        .click();
      await expect(conflict.getByRole("alert")).toBeVisible();
      expect(await readFile(join(vault, "Main.md"), "utf8")).toBe(
        "# Main\nClean incoming version\n",
      );
      await copy.click();
      await copyDialog.getByRole("textbox").fill("Recovered server.md");
      await copyDialog
        .getByRole("button", { name: "Сохранить копию", exact: true })
        .click();
      await expect
        .poll(() =>
          readFile(join(vault, "Recovered server.md"), "utf8").catch(
            () => null,
          ),
        )
        .toBe("# Main\nIndependent server version\n");
      await page.screenshot({
        path: join(root, ".build-cache/stage-4-3-conflict.png"),
      });
      await conflict
        .getByRole("button", { name: "Объединить вручную", exact: true })
        .click();
      await conflict
        .getByRole("textbox", { name: "Результат объединения", exact: true })
        .fill("# Main\nPrepared recovered merge\nUnsaved competing draft\n");
      await expect(conflict.getByRole("status")).toHaveText(
        "Буфер объединения сохранён. Оригинал не изменён.",
      );
      expect(await readFile(join(vault, "Main.md"), "utf8")).toBe(
        "# Main\nClean incoming version\n",
      );
      await conflict
        .getByRole("button", { name: "Решить позже", exact: true })
        .click();
      await page.getByRole("button", { name: "Other", exact: true }).click();
      await editor.press("Control+End");
      await page.keyboard.insertText("Edited with Main conflict pending");
      await page.keyboard.press("Control+s");
      await expect
        .poll(() => readFile(join(vault, "Other.md"), "utf8"))
        .toContain("Edited with Main conflict pending");
      await stop(app);
      app = undefined;
      app = await launch(data, join(run, "profile"), false);
      page = app.page;
      editor = page.getByRole("textbox", { name: "Markdown-редактор" });
      settings = page.getByRole("dialog", { name: "Настройки" });
      await page.getByRole("button", { name: "Other", exact: true }).click();
      await page
        .getByRole("button", { name: "Действия с заметкой", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Конфликты синхронизации", exact: true })
        .click();
      const listing = page.getByRole("dialog", {
        name: "Конфликты синхронизации",
        exact: true,
      });
      await expect(listing).toBeVisible();
      await listing
        .getByRole("button", { name: "Main.md", exact: true })
        .click();
      conflict = page.getByRole("dialog", {
        name: "Версии заметки расходятся",
        exact: true,
      });
      await expect(conflict).toBeVisible();
      await conflict
        .getByRole("button", { name: "Объединить вручную", exact: true })
        .click();
      await expect(
        conflict.getByRole("textbox", {
          name: "Результат объединения",
          exact: true,
        }),
      ).toHaveValue(
        "# Main\nPrepared recovered merge\nUnsaved competing draft\n",
      );
      // An abrupt process restart has no previous CodeMirror undo stack. The
      // conflict's durable draft remains available independently of that stack.
      const retainedDraft = await conflict
        .getByRole("textbox", { name: "Сохранённый черновик", exact: true })
        .inputValue();
      expect(retainedDraft).toContain("Unsaved competing draft");
      await conflict
        .getByRole("button", { name: "Решить позже", exact: true })
        .click();
      await replace(retainedDraft);
      await exchange();
      await settled();
      await expect(conflict).toBeVisible();
      await conflict
        .getByRole("button", {
          name: "Использовать серверную версию",
          exact: true,
        })
        .click();
      await expect(conflict).toHaveCount(0);
      await expect(editor).toContainText("Independent server version");
      await editor.click();
      await editor.press("Control+z");
      await expect(editor).toContainText("Unsaved competing draft");
      await serverEdit("# Main\nAnother server version\n");
      await exchange();
      await settled();
      await expect(conflict).toBeVisible();
      await conflict
        .getByRole("button", { name: "Объединить вручную", exact: true })
        .click();
      await conflict
        .getByRole("textbox", { name: "Результат объединения", exact: true })
        .fill(
          "# Main\nCombined server and local result\nUnsaved competing draft\n",
        );
      await expect(conflict.getByRole("status")).toHaveText(
        "Буфер объединения сохранён. Оригинал не изменён.",
      );
      await conflict
        .getByRole("button", {
          name: "Сохранить объединённый результат",
          exact: true,
        })
        .click();
      await expect(conflict).toHaveCount(0);
      await exchange();
      await settled();
      await expect.poll(serverText).toContain("Unsaved competing draft");
      await expect(editor).toContainText("Unsaved competing draft");
      await editor.click();
      await editor.press("Control+z");
      await expect(editor).not.toContainText(
        "Combined server and local result",
      );
      await expect(editor).toContainText("Unsaved competing draft");
      await editor.press("Control+y");
      await expect(editor).toContainText("Combined server and local result");
      await replace("# Main\nKeep both local text\n");
      await serverEdit("# Main\nKeep both remote text\n");
      await exchange();
      await settled();
      await expect(conflict).toBeVisible();
      await conflict
        .getByRole("button", { name: "Сохранить обе версии", exact: true })
        .click();
      const both = page.getByRole("dialog", {
        name: "Сохранить обе версии",
        exact: true,
      });
      await both.getByRole("textbox").fill("Both server.md");
      await both
        .getByRole("button", { name: "Сохранить обе версии", exact: true })
        .click();
      await expect(conflict).toHaveCount(0);
      expect(await readFile(join(vault, "Both server.md"), "utf8")).toBe(
        "# Main\nKeep both remote text\n",
      );
      expect(await readFile(join(vault, "Main.md"), "utf8")).toBe(
        "# Main\nKeep both local text\n",
      );
      await exchange();
      await settled();
      await expect.poll(serverText).toBe("# Main\nKeep both local text\n");
      await page
        .getByRole("button", { name: "Действия с заметкой", exact: true })
        .click();
      await page
        .getByRole("button", {
          name: "История версий синхронизации",
          exact: true,
        })
        .click();
      const history = page.getByRole("dialog", {
        name: "История версий синхронизации",
        exact: true,
      });
      await history
        .getByRole("button", { name: "Main.md", exact: true })
        .click();
      await expect(conflict).toBeVisible();
      await expect(
        conflict.getByRole("button", {
          name: "Использовать серверную версию",
          exact: true,
        }),
      ).toBeDisabled();
      const archivedDraft = conflict.getByRole("textbox", {
        name: "Сохранённый черновик",
        exact: true,
      });
      const archivedText = await archivedDraft.inputValue();
      await conflict
        .locator("section.sync-version")
        .filter({
          has: page.getByRole("textbox", {
            name: "Сохранённый черновик",
            exact: true,
          }),
        })
        .getByRole("button", {
          name: "Сохранить эту версию отдельным файлом",
          exact: true,
        })
        .click();
      const archivedCopy = page.getByRole("dialog", {
        name: "Сохранить копию версии",
        exact: true,
      });
      await archivedCopy.getByRole("textbox").fill("After resolution draft.md");
      await archivedCopy
        .getByRole("button", { name: "Сохранить копию", exact: true })
        .click();
      await expect
        .poll(() =>
          readFile(join(vault, "After resolution draft.md"), "utf8").catch(
            () => null,
          ),
        )
        .toBe(archivedText);
      expect(await readFile(join(vault, "Main.md"), "utf8")).toBe(
        "# Main\nKeep both local text\n",
      );
      await conflict
        .getByRole("button", { name: "Решить позже", exact: true })
        .click();
      // Restoring exported history is an explicit ordinary save against today's
      // head. The server advances its revision and retains the displaced head.
      const contentState = async () => {
        const response = await fetch(
          fixture.origin + `/api/vaults/${vaultId}/files/${fileId}`,
          { headers: { Authorization: bearer } },
        );
        expect(response.status).toBe(200);
        return response.json();
      };
      const beforeRestore = await contentState();
      await page
        .getByRole("button", { name: "Historical base", exact: true })
        .click();
      await expect(editor).toContainText("Clean incoming version");
      await page.getByRole("tab", { name: "Main", exact: true }).click();
      await replace(await readFile(join(vault, "Historical base.md"), "utf8"));
      await page.keyboard.press("Control+s");
      await expect
        .poll(() => readFile(join(vault, "Main.md"), "utf8"))
        .toBe("# Main\nClean incoming version\n");
      await exchange();
      await settled();
      await expect.poll(serverText).toBe("# Main\nClean incoming version\n");
      expect(BigInt((await contentState()).revision)).toBe(
        BigInt(beforeRestore.revision) + 1n,
      );
      await serverEdit("# Main\nPartial incoming version\n");
      await serverEdit("# Main\nFinal incoming version\n");
      failJournal = true;
      holdJournal = true;
      await exchange();
      await expect.poll(() => incomingHeld).toBe(true);
      await editor.click();
      await editor.press("Control+End");
      await page.keyboard.insertText("Typed during partial receive");
      await expect(editor).toContainText("Typed during partial receive");
      releaseJournal();
      await settled();
      await expect(conflict).toBeVisible();
      await expect(conflict.getByRole("alert")).toContainText(
        "Часть изменений получена.",
      );
      await expect(editor).toContainText("Typed during partial receive");
      expect(await readFile(join(vault, "Main.md"), "utf8")).toBe(
        "# Main\nPartial incoming version\n",
      );
      await conflict
        .getByRole("button", { name: "Решить позже", exact: true })
        .click();
      await exchange();
      await settled();
      await expect(conflict).toBeVisible();
      await expect(
        conflict.getByRole("textbox", {
          name: "Серверная версия",
          exact: true,
        }),
      ).toHaveValue("# Main\nFinal incoming version\n");
      await conflict
        .getByRole("button", {
          name: "Использовать серверную версию",
          exact: true,
        })
        .click();
      await expect(conflict).toHaveCount(0);
      await expect(editor).toContainText("Final incoming version");
      for (const [code, label] of [
        ["quota_exceeded", "Исчерпан лимит сервера"],
        ["epoch_mismatch", "Несовместимая версия или состояние обмена"],
      ] as const) {
        await replace(`# Main\nClassify ${code}\n`);
        await page.keyboard.press("Control+s");
        injectedFailure = code;
        await exchange();
        await settled();
        const requests = operationRequests;
        await exchange();
        await settled();
        expect(operationRequests).toBe(requests);
        await page.keyboard.press("Control+,");
        await settings
          .getByRole("button", { name: "Синхронизация", exact: true })
          .click();
        await expect(settings.getByText(new RegExp(label))).toBeVisible();
        await settings
          .getByRole("button", { name: "Разрешить повтор сейчас", exact: true })
          .click();
        await page.keyboard.press("Escape");
        await exchange();
        await settled();
        expect(operationRequests).toBe(requests + 1);
      }
      // Re-entering the same directory creates a new host generation and must
      // cancel the previous request, even though its path has not changed.
      await replace("# Main\nCancel on vault reactivation\n");
      await page.keyboard.press("Control+s");
      held = true;
      await exchange();
      await expect.poll(() => held).toBe(false);
      await page.evaluate(async () => {
        const runtime = window as unknown as {
          __TAURI_INTERNALS__: {
            invoke: (
              command: string,
              args: Record<string, unknown>,
            ) => Promise<unknown>;
          };
        };
        const vaults = (await runtime.__TAURI_INTERNALS__.invoke(
          "list_vaults",
          {},
        )) as { id: string }[];
        await runtime.__TAURI_INTERNALS__.invoke("switch_vault", {
          vaultId: vaults[0].id,
        });
      });
      await expect.poll(() => cancelledHeld).toBe(true);
      release();
      await settled();
      await exchange();
      await settled();
      await page.keyboard.press("Control+,");
      await settings
        .getByRole("button", { name: "Синхронизация", exact: true })
        .click();
      await settings
        .getByRole("button", { name: "Приостановить обмен", exact: true })
        .click();
      await page.keyboard.press("Escape");
      await stop(app);
      app = undefined;
      app = await launch(data, join(run, "profile"), false);
      page = app.page;
      await page.keyboard.press("Control+,");
      settings = page.getByRole("dialog", { name: "Настройки" });
      await settings
        .getByRole("button", { name: "Синхронизация", exact: true })
        .click();
      await expect(settings.getByText(/Обмен приостановлен/)).toBeVisible();
      await settings
        .getByRole("button", { name: "Возобновить обмен", exact: true })
        .click();
      expect(await readFile(join(vault, "Main.md"), "utf8")).toContain(
        "Cancel on vault reactivation",
      );
    } finally {
      release();
      releaseJournal();
      if (app)
        await app.page
          .evaluate(async () => {
            const runtime = window as unknown as {
              __TAURI_INTERNALS__: {
                invoke: (
                  command: string,
                  args?: Record<string, unknown>,
                ) => Promise<unknown>;
              };
            };
            const vaults = (await runtime.__TAURI_INTERNALS__.invoke(
              "list_vaults",
            )) as { id: string }[];
            for (const vault of vaults) {
              await runtime.__TAURI_INTERNALS__.invoke("switch_vault", {
                vaultId: vault.id,
              });
              await runtime.__TAURI_INTERNALS__.invoke("sync_disconnect", {
                vaultId: vault.id,
              });
            }
          })
          .catch(() => {});
      await stop(app);
      await fixture.close();
    }
  });
}
