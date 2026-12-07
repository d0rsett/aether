import {
  chromium,
  expect,
  test,
  type Browser,
  type Page,
} from "@playwright/test";
import { mkdir, mkdtemp, readFile, writeFile, access } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { multiClientFixture } from "./multi-client-fixture";
import { removeOwnedCredentials } from "./multi-client-cleanup";
import { assertManifests } from "./multi-client-manifest";
import { filePage } from "../../src/services/browser/contracts";
import type { SyncStatus } from "../../src/services/contracts";

export function registerNamespaceCase<T extends { page: Page }>(
  launch: (data: string, profile: string, relations: boolean) => Promise<T>,
  stop: (app: T | undefined) => Promise<void>,
) {
  test("filesystem groups preserve folders, links and open tabs through replay, merge and browser exchange", async () => {
    const root = resolve(import.meta.dirname, "../..");
    const run = await mkdtemp(join(root, ".build-cache/native-filesystem-"));
    let vault = join(run, "Native-MVP");
    const data = join(run, "data"),
      profile = join(run, "profile"),
      control = join(run, "control");
    await Promise.all([
      mkdir(join(vault, "Old/Empty"), { recursive: true }),
      mkdir(join(vault, "Target"), { recursive: true }),
      mkdir(data),
      mkdir(control),
    ]);
    const note = "---\naliases: [Nick]\n---\n# Section\nSaved text ^block\n";
    await Promise.all([
      writeFile(join(vault, "Old/Note.md"), note),
      writeFile(join(vault, "Old/Replace.md"), "Selected content"),
      writeFile(
        join(vault, "Target/Replace.md"),
        "---\naliases: [Former]\n---\nDisplaced content",
      ),
      writeFile(
        join(vault, "Ref.md"),
        "[[Old/Note#Section|label]]\n[[Nick#^block]]\n[md](Old/Note.md#Section)\n![[Old/image.png]]\n[[Former|old alias]]\n",
      ),
      writeFile(
        join(vault, "Old/image.png"),
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aO1cAAAAASUVORK5CYII=",
          "base64",
        ),
      ),
      writeFile(
        join(data, "settings.json"),
        JSON.stringify({ lastVault: vault }),
      ),
    ]);
    const { front, server, links } = await multiClientFixture(root, control);
    let app: T | undefined, browser: Browser | undefined;
    let primary: unknown;
    const page = () => {
      if (!app) throw Error("Owned app stopped");
      return app.page;
    };
    const editor = () =>
      page().getByRole("textbox", { name: "Markdown-редактор", exact: true });
    const command = async (name: string) => {
      await page().keyboard.press("Control+p");
      const dialog = page().getByRole("dialog", {
        name: "Палитра команд",
        exact: true,
      });
      await dialog.getByLabel("Поиск команды", { exact: true }).fill(name);
      await dialog.getByRole("button", { name, exact: true }).click();
    };
    const settings = async () => {
      await page().keyboard.press("Control+,");
      const dialog = page().getByRole("dialog", {
        name: "Настройки",
        exact: true,
      });
      await dialog
        .getByRole("button", { name: "Синхронизация", exact: true })
        .click();
      return dialog;
    };
    const status = () =>
      page().evaluate(async (vaultId) => {
        const host = window as unknown as {
          __TAURI_INTERNALS__: {
            invoke: (
              command: string,
              input: { vaultId: string },
            ) => Promise<SyncStatus>;
          };
        };
        return host.__TAURI_INTERNALS__.invoke("sync_status", { vaultId });
      }, vault);
    const exchange = async () => {
      await command("Обменять файлы и папки с сервером");
      await expect.poll(async () => (await status()).pending).toBe(0);
    };
    const rename = async (from: string, to: string) => {
      await page()
        .getByRole("button", { name: from, exact: true })
        .click({ button: "right" });
      await page()
        .getByRole("menuitem", { name: "Переименовать", exact: true })
        .click();
      const input = page().getByRole("textbox", {
        name: "Имя папки",
        exact: true,
      });
      await input.fill(to);
      await input.press("Enter");
      await expect(
        page().getByRole("button", { name: to, exact: true }),
      ).toBeVisible();
    };
    try {
      app = await launch(data, profile, false);
      await page().getByRole("button", { name: "Ref", exact: true }).click();
      const saved: unknown = JSON.parse(
        await readFile(join(data, "settings.json"), "utf8"),
      );
      if (
        !saved ||
        typeof saved !== "object" ||
        !("lastVault" in saved) ||
        typeof saved.lastVault !== "string"
      )
        throw Error("Missing owned canonical path");
      const canonical = saved.lastVault;
      const ordinary = canonical.startsWith("\\\\?\\")
        ? canonical.slice(4)
        : canonical;
      if (resolve(ordinary).toLowerCase() !== resolve(vault).toLowerCase())
        throw Error("Vault escaped fixture");
      vault = canonical;
      const dialog = await settings();
      await dialog
        .getByLabel("Адрес сервера", { exact: true })
        .fill(links.A.origin);
      await dialog
        .getByLabel("Имя пользователя", { exact: true })
        .fill("fixture");
      await dialog
        .getByLabel("Пароль владельца сервера", { exact: true })
        .fill("synthetic-acceptance-password");
      await dialog
        .getByLabel("Название нового серверного хранилища", { exact: true })
        .fill("Filesystem acceptance");
      await dialog
        .getByRole("button", {
          name: "Загрузить локальное хранилище в новое серверное",
          exact: true,
        })
        .click();
      await expect(
        dialog.getByText("Начальная передача завершена. Файлов: 5", {
          exact: true,
        }),
      ).toBeVisible();
      await page().keyboard.press("Escape");
      const binding = (await status()).binding;
      if (!binding) throw Error("Missing owned binding");
      const authorization = links.A.authorization;
      if (!authorization) throw Error("Missing fixture authorization");
      const catalog = async () => {
        const r = await fetch(
          `${server.origin}/api/vaults/${binding.vaultId}/tree`,
          {
            method: "POST",
            headers: {
              Authorization: authorization,
              "Content-Type": "application/json",
            },
            body: "{}",
          },
        );
        expect(r.status).toBe(200);
        return filePage(await r.json());
      };
      const initial = (await catalog()).files;
      const noteId = initial.find((f) => f.path === "Old/Note.md")?.fileId;
      const targetId = initial.find(
        (f) => f.path === "Target/Replace.md",
      )?.fileId;
      expect(noteId).toBeTruthy();
      expect(targetId).toBeTruthy();
      await rename("Old", "Moved");
      await expect(editor()).toContainText("[[Moved/Note#Section|label]]");
      await expect(editor()).toContainText("![[Moved/image.png]]");
      expect(await readFile(join(vault, "Moved/Note.md"), "utf8")).toBe(note);
      await access(join(vault, "Moved/Empty"));
      links.A.dropReply();
      const count = links.A.operations.length;
      await command("Обменять файлы и папки с сервером");
      await expect.poll(() => links.A.operations.length).toBe(count + 1);
      await stop(app);
      app = undefined;
      app = await launch(data, profile, false);
      await page().getByRole("button", { name: "Ref", exact: true }).click();
      const retry = await settings();
      await retry
        .getByRole("button", { name: "Разрешить повтор сейчас", exact: true })
        .click();
      await page().keyboard.press("Escape");
      await exchange();
      expect(links.A.operations.at(-1)?.body).toBe(
        links.A.operations.at(-2)?.body,
      );
      await rename("Moved", "moved");
      await exchange();
      await access(join(vault, "moved/Empty"));
      await command("Предпросмотр объединения папок");
      let question = page().getByRole("dialog", {
        name: "Объединить папки",
        exact: true,
      });
      await question.getByRole("textbox").fill("moved");
      await question
        .getByRole("button", { name: "Далее", exact: true })
        .click();
      question = page().getByRole("dialog", {
        name: "Объединить папки",
        exact: true,
      });
      await question.getByRole("textbox").fill("Target");
      await question
        .getByRole("button", { name: "Предпросмотр", exact: true })
        .click();
      const merge = page().getByRole("dialog", {
        name: "Объединить папки",
        exact: true,
      });
      await expect(
        merge.getByText("Разное содержимое", { exact: true }),
      ).toBeVisible();
      const apply = merge.getByRole("button", {
        name: "Применить выбранное",
        exact: true,
      });
      await expect(apply).toBeDisabled();
      for (const box of await merge.getByRole("checkbox").all())
        await box.check();
      await apply.click();
      await expect(merge).toHaveCount(0);
      await exchange();
      expect(await readFile(join(vault, "Target/Replace.md"), "utf8")).toBe(
        "Selected content",
      );
      await access(join(vault, "Target/Empty"));
      expect(
        (await catalog()).files.find((f) => f.path === "Target/Note.md")
          ?.fileId,
      ).toBe(noteId);
      expect(
        (await catalog()).files.find((f) => f.path === "Target/Replace.md")
          ?.fileId,
      ).toBe(targetId);
      browser = await chromium.launch({
        channel: process.env.AETHER_BROWSER_CHANNEL ?? "chrome",
        headless: true,
      });
      const context = await browser.newContext({ ignoreHTTPSErrors: true });
      const web = await context.newPage();
      await web.goto(front.origin + "/?server=1");
      await web.getByLabel("Имя пользователя", { exact: true }).fill("fixture");
      await web
        .getByLabel("Пароль", { exact: true })
        .fill("synthetic-acceptance-password");
      await web.getByRole("button", { name: "Войти", exact: true }).click();
      await web
        .getByLabel("Хранилище", { exact: true })
        .selectOption(binding.vaultId);
      await web
        .getByRole("navigation", { name: "Список заметок" })
        .getByRole("button", { name: "Ref.md", exact: true })
        .click();
      const webEditor = web.locator(
        ".browser-editor-panel:not([hidden]) .cm-content",
      );
      await expect(webEditor).toContainText("[[Target/Note#Section|label]]");
      // A fixture peer supplies two already-committed moves; desktop must compose
      // the open Ref tab directly to Final, without trying to read the absent Mid.
      let ref = (await catalog()).files.find((f) => f.path === "Ref.md");
      if (!ref) throw Error("Missing reference note");
      for (const to of ["Middle.md", "Final.md"]) {
        const operationId = `op_${randomBytes(16).toString("hex")}`,
          groupId = `grp_${randomBytes(16).toString("hex")}`;
        const r = await fetch(`${server.origin}/api/operations`, {
          method: "POST",
          headers: {
            Authorization: authorization,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            protocolVersion: 2,
            message: {
              type: "operation",
              vaultId: binding.vaultId,
              deviceId: binding.deviceId,
              epoch: binding.epoch,
              operationId,
              groupId,
              changes: [
                {
                  kind: "rename",
                  fileId: ref.fileId,
                  expectedRevision: ref.revision,
                  path: to,
                },
              ],
            },
          }),
        });
        expect(r.status).toBe(200);
        ref = {
          ...ref,
          path: to,
          revision: (BigInt(ref.revision) + 1n).toString(),
        };
      }
      await exchange();
      await expect(
        page().getByRole("tab", { name: "Final", exact: true }),
      ).toBeVisible();
      await expect(editor()).toContainText("[[Target/Note#Section|label]]");
      await web
        .getByRole("button", { name: "Обновить список", exact: true })
        .click();
      await web
        .getByRole("navigation", { name: "Список заметок" })
        .getByRole("button", { name: "Final.md", exact: true })
        .click();
      const manifests = await assertManifests(
        server.origin,
        authorization,
        binding.vaultId,
        [{ vault, data, binding, copies: [] }],
        web,
        ["Final.md", "Target/Note.md", "Target/Replace.md", "Target/image.png"],
      );
      await page().screenshot({ path: join(run, "native.png") });
      await web.screenshot({ path: join(run, "browser.png") });
      await writeFile(
        join(run, "acceptance.json"),
        JSON.stringify(
          {
            passed: true,
            immutableReplay: true,
            caseOnly: true,
            mergeExplicit: true,
            composedRename: true,
            manifests,
          },
          null,
          2,
        ),
      );
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      Object.values(links).forEach((link) => link.releaseAll());
      const closed = await Promise.allSettled([
        (async () => {
          await stop(app);
          app = undefined;
          await removeOwnedCredentials(data, run, [links.A.origin]);
        })(),
        browser?.close(),
        ...Object.values(links).map((link) => link.close()),
        server.close(),
        front.close(),
      ]);
      const failures = closed.filter(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );
      if (failures.length)
        throw new AggregateError(
          [...(primary ? [primary] : []), ...failures.map((r) => r.reason)],
          "Owned filesystem fixture cleanup failed",
        );
    }
  });
}
