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

export function registerConnectionJourney<T extends { page: Page }>(
  launch: (
    data: string,
    profile: string,
    relations: boolean,
    language?: "ru" | "en",
    vaultName?: string,
  ) => Promise<T>,
  stop: (app: T | undefined) => Promise<void>,
) {
  test("selected local vault uploads and opens in browser after reload without another login", async () => {
    test.setTimeout(180000);
    const root = resolve(import.meta.dirname, "../..");
    const run = await mkdtemp(join(root, ".build-cache/connection-journey-"));
    const original = join(run, "Native-MVP"),
      chosen = join(run, "Selected-vault"),
      data = join(run, "data"),
      control = join(run, "control");
    await Promise.all([
      mkdir(original),
      mkdir(chosen),
      mkdir(data),
      mkdir(control),
    ]);
    await writeFile(
      join(original, "Main.md"),
      "# Original\nKeep this file unchanged\n",
    );
    const uploaded = Buffer.from(
      "\ufeff# Selected source\r\nChosen folder content\r\n",
    );
    await writeFile(join(chosen, "Chosen.md"), uploaded);
    await writeFile(join(chosen, "data.bin"), Buffer.from([0, 255, 42]));
    await writeFile(
      join(data, "settings.json"),
      JSON.stringify({ lastVault: original, recentVaults: [original, chosen] }),
    );
    const { front, server, links } = await multiClientFixture(root, control);
    let app: T | undefined, browser: Browser | undefined;
    try {
      app = await launch(data, join(run, "profile"), false);
      const page = app.page;
      await page.getByRole("button", { name: "Main", exact: true }).click();
      await page
        .getByRole("textbox", { name: "Markdown-редактор", exact: true })
        .press("Control+End");
      await page.keyboard.insertText("\nRetain this unsaved draft");
      await page.keyboard.press("Control+,");
      const settings = page.getByRole("dialog", {
        name: "Настройки",
        exact: true,
      });
      await settings
        .getByRole("button", { name: "Синхронизация", exact: true })
        .click();
      await settings
        .getByLabel("Адрес сервера", { exact: true })
        .fill(links.A.origin);
      await settings
        .getByLabel("Имя пользователя", { exact: true })
        .fill("fixture");
      await settings
        .getByLabel("Пароль владельца сервера", { exact: true })
        .fill("synthetic-acceptance-password");
      await settings
        .getByLabel("Запомнить пароль в системном хранилище", { exact: true })
        .uncheck();
      await page.screenshot({
        path: test.info().outputPath("source-picker-before.png"),
      });
      await settings
        .getByRole("button", { name: "Выбрать из недавних", exact: true })
        .click();
      await page.screenshot({
        path: test.info().outputPath("source-menu.png"),
      });
      await settings
        .getByRole("option", { name: "Selected-vault", exact: true })
        .click();
      await page
        .getByRole("dialog", { name: "Сменить хранилище?", exact: true })
        .getByRole("button", { name: "Продолжить", exact: true })
        .click();
      await expect(settings.locator(".sync-source strong")).toHaveText(
        "Selected-vault",
      );
      await expect(
        settings.getByLabel("Адрес сервера", { exact: true }),
      ).toHaveValue(links.A.origin);
      await expect(
        settings.getByLabel("Пароль владельца сервера", { exact: true }),
      ).toHaveValue("synthetic-acceptance-password");
      await settings
        .getByLabel("Название нового серверного хранилища", { exact: true })
        .fill("Selected vault journey");
      await page.screenshot({
        path: test.info().outputPath("choose-source.png"),
      });
      await settings
        .getByRole("button", {
          name: "Загрузить локальное хранилище в новое серверное",
          exact: true,
        })
        .click();
      await expect(
        settings.getByText("Начальная передача завершена. Файлов: 2", {
          exact: true,
        }),
      ).toBeVisible();
      browser = await chromium.launch({
        channel: process.env.AETHER_BROWSER_CHANNEL ?? "chrome",
        headless: true,
      });
      const context = await browser.newContext({ ignoreHTTPSErrors: true });
      const web = await context.newPage();
      await web.goto(`${front.origin}/?server=1`);
      await web.getByLabel("Имя пользователя", { exact: true }).fill("fixture");
      await web
        .getByLabel("Пароль", { exact: true })
        .fill("synthetic-acceptance-password");
      await web.getByRole("button", { name: "Войти", exact: true }).click();
      await web
        .getByLabel("Хранилище", { exact: true })
        .selectOption({ label: "Selected vault journey" });
      let remote = await web
        .getByLabel("Хранилище", { exact: true })
        .inputValue();
      await web
        .getByRole("navigation", { name: "Список заметок", exact: true })
        .getByRole("button", { name: "Chosen.md", exact: true })
        .click();
      await expect(
        web.getByRole("textbox", { name: "Markdown-редактор", exact: true }),
      ).toContainText("Chosen folder content");
      await expect(
        web
          .getByRole("navigation", { name: "Список заметок", exact: true })
          .getByRole("button", { name: "Main.md", exact: true }),
      ).toHaveCount(0);
      remote = await web.getByLabel("Хранилище", { exact: true }).inputValue();
      await web.reload();
      await expect(
        web.getByRole("button", { name: "Выйти", exact: true }),
      ).toBeVisible();
      await expect(
        web.getByRole("heading", { name: "Вход в веб-редактор", exact: true }),
      ).toHaveCount(0);
      await expect(web.getByLabel("Хранилище", { exact: true })).toHaveValue(
        remote,
      );
      await web
        .getByRole("navigation", { name: "Список заметок", exact: true })
        .getByRole("button", { name: "Chosen.md", exact: true })
        .click();
      await expect(
        web.getByRole("textbox", { name: "Markdown-редактор", exact: true }),
      ).toContainText("Chosen folder content");
      await web.screenshot({
        path: test.info().outputPath("browser-reloaded.png"),
      });
      await web.getByRole("button", { name: "Выйти", exact: true }).click();
      await web.reload();
      await expect(
        web.getByRole("heading", { name: "Вход в веб-редактор", exact: true }),
      ).toBeVisible();
      expect(await readFile(join(chosen, "Chosen.md"))).toEqual(uploaded);
      expect(await readFile(join(original, "Main.md"), "utf8")).toBe(
        "# Original\nKeep this file unchanged\n",
      );
      await settings
        .getByRole("button", { name: "Выбрать из недавних", exact: true })
        .click();
      await settings
        .getByRole("option", { name: "Native-MVP", exact: true })
        .click();
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Main", exact: true }).click();
      await expect(
        page.getByRole("textbox", { name: "Markdown-редактор", exact: true }),
      ).toContainText("Retain this unsaved draft");
    } finally {
      await browser?.close();
      await stop(app);
      await removeOwnedCredentials(data, run, [links.A.origin]);
      await Promise.all([
        front.close(),
        server.close(),
        links.A.close(),
        links.B.close(),
        links.W.close(),
      ]);
    }
  });
}
