import {
  chromium,
  expect,
  test,
  type Page,
  type Browser,
} from "@playwright/test";
import type { ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { nativeServer } from "./server-fixture";
import { browserFront } from "./browser-front";

type NativeApp = { page: Page; child: ChildProcess; exited: Promise<unknown> };
export function registerAcceptanceCase<T extends NativeApp>(
  launch: (data: string, profile: string, relations: boolean) => Promise<T>,
  stop: (app: T | undefined) => Promise<void>,
) {
  test("desktop-browser exchange survives abrupt restarts at durable boundaries", async () => {
    test.setTimeout(180000);
    const root = resolve(import.meta.dirname, "../.."),
      run = await mkdtemp(join(root, ".build-cache/acceptance-4-4-"));
    const vault = join(run, "Native-MVP"),
      data = join(run, "data"),
      profile = join(run, "profile"),
      control = join(run, "control"),
      faults = join(run, "faults");
    await Promise.all([
      mkdir(vault),
      mkdir(data),
      mkdir(control),
      mkdir(faults),
    ]);
    await writeFile(join(vault, "Main.md"), "# Main\nInitial acceptance\n");
    await writeFile(
      join(data, "settings.json"),
      JSON.stringify({ lastVault: vault }),
    );
    const front = await browserFront(root, control);
    let hold: "send" | "receive" | null = null,
      held = false;
    let release: () => void = () => {};
    const fixture = await nativeServer(
      root,
      control,
      async (req, _res, response) => {
        if (
          req.headers.authorization &&
          response.statusCode === 200 &&
          ((hold === "send" && req.url === "/api/operations") ||
            (hold === "receive" && req.url?.includes("/revisions/")))
        ) {
          hold = null;
          held = true;
          await new Promise<void>((done) => {
            release = done;
          });
        }
        return false;
      },
      front.origin,
    ).catch(async (error: unknown) => {
      await front.close();
      throw error;
    });
    front.attach(fixture.origin);
    let app: T | undefined, browser: Browser | undefined;
    const start = async () => {
      const previous = process.env.AETHER_SYNC_CHECKPOINT_DIR;
      try {
        process.env.AETHER_SYNC_CHECKPOINT_DIR = faults;
        app = await launch(data, profile, false);
      } finally {
        if (previous === undefined)
          delete process.env.AETHER_SYNC_CHECKPOINT_DIR;
        else process.env.AETHER_SYNC_CHECKPOINT_DIR = previous;
      }
      await app.page.getByRole("button", { name: "Main", exact: true }).click();
    };
    const editor = () =>
      app!.page.getByRole("textbox", { name: "Markdown-редактор" });
    const type = async (text: string) => {
      await editor().click();
      await editor().press("Control+A");
      await app!.page.keyboard.insertText(text);
    };
    const exchange = async () => {
      await app!.page
        .getByRole("button", { name: "Действия с заметкой", exact: true })
        .click();
      await app!.page
        .getByRole("button", {
          name: "Обменять заметку с сервером",
          exact: true,
        })
        .click();
    };
    const settled = () =>
      expect(
        app!.page.getByRole("button", {
          name: "Действия с заметкой",
          exact: true,
        }),
      ).toBeEnabled();
    const crashed = async (stage: string) => {
      await expect.poll(() => app!.child.exitCode, { timeout: 15000 }).toBe(86);
      await app!.exited;
      expect(await readFile(join(faults, "reached"), "utf8")).toBe(stage);
      await stop(app);
      app = undefined;
    };
    const arm = async (stage: string) => writeFile(join(faults, "arm"), stage);
    try {
      await start();
      await app!.page.keyboard.press("Control+,");
      const settings = app!.page.getByRole("dialog", { name: "Настройки" });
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
        .fill("Acceptance vault");
      await settings
        .getByRole("button", {
          name: "Загрузить локальное хранилище в новое серверное",
          exact: true,
        })
        .click();
      await expect(
        settings.getByText("Начальная передача завершена. Файлов: 1"),
      ).toBeVisible();
      await app!.page.keyboard.press("Escape");
      await type("# Main\nDesktop to browser\n");
      await app!.page.keyboard.press("Control+s");
      hold = "send";
      held = false;
      await exchange();
      await expect.poll(() => held).toBe(true);
      await editor().click();
      await editor().press("Control+End");
      await app!.page.keyboard.insertText("Typed while sending");
      release();
      await settled();
      await expect(editor()).toContainText("Typed while sending");
      await editor().press("Control+z");
      await expect(editor()).not.toContainText("Typed while sending");
      await editor().press("Control+y");
      await expect(editor()).toContainText("Typed while sending");
      await app!.page.keyboard.press("Control+s");
      await exchange();
      await settled();
      browser = await chromium.launch({
        channel: process.env.AETHER_BROWSER_CHANNEL ?? "chrome",
        headless: true,
      });
      const context = await browser.newContext({
          ignoreHTTPSErrors: true,
          viewport: { width: 1280, height: 800 },
        }),
        page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(front.origin + "/?server=1");
      await page.waitForLoadState("networkidle");
      await page
        .getByLabel("Имя пользователя", { exact: true })
        .fill("fixture");
      await page
        .getByLabel("Пароль", { exact: true })
        .fill("synthetic-acceptance-password");
      await page.getByRole("button", { name: "Войти", exact: true }).click();
      await page
        .getByLabel("Хранилище", { exact: true })
        .selectOption({ label: "Acceptance vault" });
      await page
        .getByRole("navigation", { name: "Список заметок" })
        .getByRole("button", { name: "Main.md", exact: true })
        .click();
      const web = page.locator(
        ".browser-editor-panel:not([hidden]) .cm-content",
      );
      await expect(web).toContainText("Desktop to browser");
      await expect(web).toContainText("Typed while sending");
      const webWrite = async (text: string) => {
        await web.click();
        await web.press("Control+A");
        await page.keyboard.insertText(text);
        await page
          .getByRole("button", { name: "Сохранить", exact: true })
          .click();
        await expect(page.getByRole("status")).toContainText(
          "Сохранено на сервере",
        );
      };
      await webWrite("# Main\nBrowser to desktop\n");
      hold = "receive";
      held = false;
      await exchange();
      await expect.poll(() => held).toBe(true);
      await editor().click();
      await editor().press("Control+End");
      await app!.page.keyboard.insertText("Typed during browser receive");
      release();
      await settled();
      const receiveConflict = app!.page.getByRole("dialog", {
        name: "Версии заметки расходятся",
      });
      await expect(receiveConflict).toBeVisible();
      await expect(
        receiveConflict.getByRole("textbox", {
          name: "Мой текущий текст",
          exact: true,
        }),
      ).toHaveValue(/Typed during browser receive/);
      await receiveConflict
        .getByRole("button", {
          name: "Использовать серверную версию",
          exact: true,
        })
        .click();
      await expect(receiveConflict).toHaveCount(0);
      await expect(editor()).toContainText("Browser to desktop");
      await editor().click();
      await editor().press("Control+z");
      await expect(editor()).toContainText("Typed during browser receive");
      await editor().press("Control+y");
      await expect(editor()).toContainText("Browser to desktop");
      expect(
        (await readFile(join(vault, "Main.md"), "utf8")).replaceAll(
          "\r\n",
          "\n",
        ),
      ).toBe("# Main\nBrowser to desktop\n");
      // The already durable save intent must retain an unwritten candidate across process exit.
      await type("# Main\nCandidate before original write\n");
      await arm("save_prepared");
      await app!.page.keyboard.press("Control+s").catch(() => {});
      await crashed("save_prepared");
      expect(
        (await readFile(join(vault, "Main.md"), "utf8")).replaceAll(
          "\r\n",
          "\n",
        ),
      ).toBe("# Main\nBrowser to desktop\n");
      await start();
      await exchange();
      await settled();
      const conflict = () =>
        app!.page.getByRole("dialog", { name: "Версии заметки расходятся" });
      await expect(conflict()).toBeVisible();
      await expect(
        conflict().getByRole("textbox", {
          name: "Сохранённая локальная версия",
          exact: true,
        }),
      ).toHaveValue(/Candidate before original write/);
      await conflict()
        .getByRole("button", {
          name: "Использовать серверную версию",
          exact: true,
        })
        .click();
      await expect(conflict()).toHaveCount(0);
      // Original replacement without save finalization, then queued request without its link.
      await type("# Main\nSaved before process exit\n");
      await arm("save_written");
      await app!.page.keyboard.press("Control+s").catch(() => {});
      await crashed("save_written");
      expect(await readFile(join(vault, "Main.md"), "utf8")).toContain(
        "Saved before process exit",
      );
      await start();
      await arm("operation_queued");
      await exchange().catch(() => {});
      await crashed("operation_queued");
      await start();
      await exchange();
      await settled();
      await expect(web).toContainText("Saved before process exit");
      // Actual browser edits drive both incoming crash boundaries; no direct operation API.
      for (const stage of ["incoming_prepared", "incoming_written"]) {
        const message = `# Main\nBrowser update at ${stage}\n`;
        await webWrite(message);
        const before = await readFile(join(vault, "Main.md"), "utf8");
        await arm(stage);
        await exchange().catch(() => {});
        await crashed(stage);
        const after = await readFile(join(vault, "Main.md"), "utf8");
        if (stage === "incoming_prepared") expect(after).toBe(before);
        else expect(after.replaceAll("\r\n", "\n")).toBe(message);
        await start();
        await exchange();
        await settled();
        await expect(editor()).toContainText(`Browser update at ${stage}`);
      }
      await editor().press("Control+End");
      await app!.page.keyboard.insertText("Unsaved desktop conflict");
      await webWrite("# Main\nBrowser conflict version\n");
      await exchange();
      await settled();
      await expect(conflict()).toBeVisible();
      await expect(
        conflict().getByRole("textbox", {
          name: "Мой текущий текст",
          exact: true,
        }),
      ).toHaveValue(/Unsaved desktop conflict/);
      await conflict()
        .getByRole("button", {
          name: "Использовать серверную версию",
          exact: true,
        })
        .click();
      await expect(conflict()).toHaveCount(0);
      await editor().click();
      await editor().press("Control+z");
      await expect(editor()).toContainText("Unsaved desktop conflict");
      await app!.page.keyboard.press("Control+s");
      await exchange();
      await settled();
      await expect(web).toContainText("Unsaved desktop conflict");
      await web.click();
      await web.press("Control+End");
      await page.keyboard.insertText("Unsaved browser conflict");
      await type("# Main\nDesktop comparison head\n");
      await app!.page.keyboard.press("Control+s");
      await exchange();
      await settled();
      await expect(
        page.getByText(/На сервере заметка изменилась или удалена/),
      ).toBeVisible();
      await page
        .getByRole("button", { name: "Конфликты синхронизации", exact: true })
        .click();
      await page
        .getByRole("dialog", { name: "Конфликты синхронизации", exact: true })
        .getByRole("button", { name: "Main.md", exact: true })
        .click();
      const comparison = page.getByRole("dialog", {
        name: "Сравнение с сервером",
        exact: true,
      });
      await comparison
        .getByRole("button", { name: "Объединить вручную", exact: true })
        .click();
      await comparison
        .getByRole("textbox", { name: "Мой текущий текст", exact: true })
        .fill("# Main\nMerged browser result\nUnsaved browser conflict\n");
      await expect(comparison.getByRole("status")).toHaveText(
        "Буфер объединения сохранён. Оригинал не изменён.",
      );
      await page.setViewportSize({ width: 900, height: 700 });
      await page.screenshot({ path: join(run, "browser-merge.png") });
      await page.setViewportSize({ width: 1280, height: 800 });
      await comparison
        .getByRole("button", {
          name: "Сохранить объединённый результат",
          exact: true,
        })
        .click();
      await expect(comparison).toHaveCount(0);
      await expect(web).toContainText("Merged browser result");
      await exchange();
      await settled();
      await expect(editor()).toContainText("Merged browser result");
      expect(await readFile(join(vault, "Main.md"), "utf8")).toContain(
        "Merged browser result",
      );
      expect(errors).toEqual([]);
      await page.screenshot({ path: join(run, "browser-acceptance.png") });
    } finally {
      release();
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
      try {
        await browser?.close();
      } finally {
        try {
          await stop(app);
        } finally {
          try {
            await fixture.close();
          } finally {
            await front.close();
          }
        }
      }
    }
  });
}
