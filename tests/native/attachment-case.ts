import {
  chromium,
  expect,
  test,
  type Browser,
  type Page,
} from "@playwright/test";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { multiClientFixture } from "./multi-client-fixture";
import { removeOwnedCredentials } from "./multi-client-cleanup";
import { assertManifests } from "./multi-client-manifest";
import type { SyncStatus } from "../../src/services/contracts";

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aO1cAAAAASUVORK5CYII=";

export function registerAttachmentCase<T extends { page: Page }>(
  launch: (data: string, profile: string, relations: boolean) => Promise<T>,
  stop: (app: T | undefined) => Promise<void>,
) {
  test("attachment exchange preserves files through undo, replay, restart and browser imports", async () => {
    const root = resolve(import.meta.dirname, "../..");
    const run = await mkdtemp(join(root, ".build-cache/native-attachments-"));
    let vault = join(run, "Native-MVP");
    const data = join(run, "data"),
      profile = join(run, "profile"),
      control = join(run, "control");
    await Promise.all([mkdir(vault), mkdir(data), mkdir(control)]);
    const original = "# Main\nAttachment journey\n";
    await writeFile(join(vault, "Main.md"), original);
    await writeFile(
      join(data, "settings.json"),
      JSON.stringify({ lastVault: vault }),
    );
    const { front, server, links } = await multiClientFixture(root, control);
    let app: T | undefined, browser: Browser | undefined;
    let primary: unknown;
    const current = () => {
      if (!app) throw Error("Owned app is stopped");
      return app.page;
    };
    const editor = () =>
      current().getByRole("textbox", {
        name: "Markdown-редактор",
        exact: true,
      });
    const settings = async () => {
      await current().keyboard.press("Control+,");
      const dialog = current().getByRole("dialog", {
        name: "Настройки",
        exact: true,
      });
      await dialog
        .getByRole("button", { name: "Синхронизация", exact: true })
        .click();
      return dialog;
    };
    const status = () =>
      current().evaluate(async (vaultId) => {
        const runtime = window as unknown as {
          __TAURI_INTERNALS__: {
            invoke: (
              command: string,
              input: { vaultId: string },
            ) => Promise<SyncStatus>;
          };
        };
        return runtime.__TAURI_INTERNALS__.invoke("sync_status", { vaultId });
      }, vault);
    const exchange = async () => {
      const menu = current().getByRole("button", {
        name: "Действия с заметкой",
        exact: true,
      });
      await expect(menu).toBeEnabled();
      await menu.click();
      await current()
        .getByRole("button", {
          name: "Обменять заметку с сервером",
          exact: true,
        })
        .click();
      await expect(menu).toBeEnabled();
    };
    const paste = async (page: Page, browserMode = false) => {
      const content = browserMode
        ? page.locator(".browser-editor-panel:not([hidden]) .cm-content")
        : page.getByRole("textbox", { name: "Markdown-редактор", exact: true });
      await content.evaluate((element, base64) => {
        const bytes = Uint8Array.from(atob(base64), (char) =>
          char.charCodeAt(0),
        );
        const clipboardData = new DataTransfer();
        clipboardData.items.add(
          new File([bytes], "fixture.png", { type: "image/png" }),
        );
        element.dispatchEvent(
          new ClipboardEvent("paste", {
            bubbles: true,
            cancelable: true,
            clipboardData,
          }),
        );
      }, png);
    };
    try {
      app = await launch(data, profile, false);
      await current()
        .getByRole("button", { name: "Main", exact: true })
        .click();
      const saved: unknown = JSON.parse(
        await readFile(join(data, "settings.json"), "utf8"),
      );
      if (
        !saved ||
        typeof saved !== "object" ||
        !("lastVault" in saved) ||
        typeof saved.lastVault !== "string"
      )
        throw Error("Missing owned canonical vault path");
      const canonical = saved.lastVault;
      const ordinary = canonical.startsWith("\\\\?\\")
        ? canonical.slice(4)
        : canonical;
      if (resolve(ordinary).toLowerCase() !== resolve(vault).toLowerCase())
        throw Error("Vault escaped owned fixture");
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
        .fill("Attachment acceptance");
      await dialog
        .getByRole("button", {
          name: "Загрузить локальное хранилище в новое серверное",
          exact: true,
        })
        .click();
      await expect(
        dialog.getByText("Начальная передача завершена. Файлов: 1", {
          exact: true,
        }),
      ).toBeVisible();
      await current().keyboard.press("Escape");
      const binding = (await status()).binding;
      if (!binding) throw Error("Missing owned binding");
      await editor().click();
      await current().keyboard.press("Control+End");
      await paste(current());
      await expect(editor()).toContainText("![[Новое изображение.png]]");
      expect(await readFile(join(vault, "Main.md"), "utf8")).toBe(original);
      expect(
        (await readFile(join(vault, "Новое изображение.png"))).toString(
          "base64",
        ),
      ).toBe(png);
      await editor().press("Control+z");
      await expect(editor()).not.toContainText("![[Новое изображение.png]]");
      expect(
        (await readFile(join(vault, "Новое изображение.png"))).toString(
          "base64",
        ),
      ).toBe(png);
      await editor().press("Control+y");
      await expect(editor()).toContainText("![[Новое изображение.png]]");
      await editor().press("Control+s");
      await expect
        .poll(() => readFile(join(vault, "Main.md"), "utf8"))
        .toContain("![[Новое изображение.png]]");
      links.A.dropReply();
      await exchange();
      await expect.poll(() => links.A.operations.length).toBe(2);
      expect(links.A.operations[1].operation.changes).toHaveLength(2);
      await stop(app);
      app = undefined;
      app = await launch(data, profile, false);
      await current()
        .getByRole("button", { name: "Main", exact: true })
        .click();
      const retry = await settings();
      await retry
        .getByRole("button", { name: "Разрешить повтор сейчас", exact: true })
        .click();
      await current().keyboard.press("Escape");
      await exchange();
      await expect.poll(async () => (await status()).pending).toBe(0);
      expect(links.A.operations).toHaveLength(3);
      expect(links.A.operations[2].body).toBe(links.A.operations[1].body);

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
        .getByRole("button", { name: "Main.md", exact: true })
        .click();
      const webEditor = web.locator(
        ".browser-editor-panel:not([hidden]) .cm-content",
      );
      await expect(webEditor).toContainText("![[Новое изображение.png]]");
      await webEditor.click();
      await web.keyboard.press("Control+End");
      await web.keyboard.insertText("\nWeb attachment\n");
      await paste(web, true);
      await expect(webEditor).toContainText("![[Новое изображение 1.png]]");
      const beforeWebSave = await readFile(join(vault, "Main.md"), "utf8");
      await web.getByRole("button", { name: "Сохранить", exact: true }).click();
      await expect(web.getByRole("status")).toContainText(
        "Сохранено на сервере",
      );
      expect(await readFile(join(vault, "Main.md"), "utf8")).toBe(
        beforeWebSave,
      );
      await exchange();
      await expect
        .poll(() => readFile(join(vault, "Main.md"), "utf8"))
        .toContain("![[Новое изображение 1.png]]");
      expect(
        (await readFile(join(vault, "Новое изображение 1.png"))).toString(
          "base64",
        ),
      ).toBe(png);
      await expect(editor()).toContainText("Web attachment");
      const authorization = links.A.authorization;
      if (!authorization) throw Error("Missing owned authorization");
      const manifests = await assertManifests(
        server.origin,
        authorization,
        binding.vaultId,
        [{ vault, data, binding, copies: [] }],
        web,
        ["Main.md", "Новое изображение.png", "Новое изображение 1.png"],
      );
      const count = links.A.operations.length;
      await exchange();
      await exchange();
      expect((await status()).pending).toBe(0);
      expect(links.A.operations).toHaveLength(count);
      await current().screenshot({ path: join(run, "native.png") });
      await writeFile(
        join(run, "acceptance.json"),
        JSON.stringify(
          {
            passed: true,
            immutableReplay: true,
            restarted: true,
            undoRetainsFile: true,
            quietCycles: 2,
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
      const cleanup = await Promise.allSettled([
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
      const failures = cleanup.filter(
        (result): result is PromiseRejectedResult =>
          result.status === "rejected",
      );
      if (failures.length)
        throw new AggregateError(
          [
            ...(primary ? [primary] : []),
            ...failures.map((result) => result.reason),
          ],
          "Owned attachment fixture cleanup failed",
        );
    }
  });
}
