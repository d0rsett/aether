import { expect, test, type Page } from "@playwright/test";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { nativeServer } from "./server-fixture";

export function registerSavedScanCase<T extends { page: Page }>(
  launch: (data: string, profile: string, relations: boolean) => Promise<T>,
  stop: (app: T | undefined) => Promise<void>,
) {
  test("external saved-file scan retains queue across restart without saving editor drafts", async () => {
    const root = resolve(import.meta.dirname, "../..");
    const run = await mkdtemp(join(root, ".build-cache/native-scan-"));
    const vault = join(run, "Native-MVP"),
      data = join(run, "data"),
      control = join(run, "control");
    await Promise.all([mkdir(vault), mkdir(data), mkdir(control)]);
    const original = "\ufeff# Main\r\nOriginal saved text\r\n";
    await writeFile(join(vault, "Main.md"), original);
    await writeFile(
      join(data, "settings.json"),
      JSON.stringify({ lastVault: vault }),
    );
    const fixture = await nativeServer(root, control);
    let app: T | undefined;
    try {
      app = await launch(data, join(run, "profile"), false);
      let page = app.page;
      await page.getByRole("button", { name: "Main", exact: true }).click();
      const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
      await editor.press("Control+End");
      await page.keyboard.insertText("Unsaved sentinel");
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
        .fill("External saved changes");
      await settings
        .getByRole("button", {
          name: "Загрузить локальное хранилище в новое серверное",
          exact: true,
        })
        .click();
      await expect(
        settings.getByText("Начальная передача завершена. Файлов: 1"),
      ).toBeVisible();
      await expect(
        settings.getByText("Операций в очереди: 0", { exact: true }),
      ).toBeVisible();
      // Observe a truncated write first, then complete it before the quiet window.
      const persisted: unknown = JSON.parse(
        await readFile(join(data, "settings.json"), "utf8"),
      );
      if (
        !persisted ||
        typeof persisted !== "object" ||
        !("lastVault" in persisted) ||
        typeof persisted.lastVault !== "string"
      )
        throw new Error("Missing canonical test vault identity");
      const canonicalVault = persisted.lastVault;
      await writeFile(join(vault, "Main.md"), "");
      // Observe the first sample directly: settings polls every two seconds,
      // which can outlast the 1.5-second quiet window and turn the empty fixture
      // into a genuinely stable saved version before this test completes it.
      await expect
        .poll(
          () =>
            page.evaluate(async (vaultId) => {
              const runtime = window as unknown as {
                __TAURI_INTERNALS__: {
                  invoke: (
                    command: string,
                    input: Record<string, unknown>,
                  ) => Promise<{ scan: { settling: number } | null }>;
                };
              };
              return (
                (
                  await runtime.__TAURI_INTERNALS__.invoke("sync_status", {
                    vaultId,
                  })
                ).scan?.settling ?? 0
              );
            }, canonicalVault),
          { intervals: [25, 50, 100] },
        )
        .toBeGreaterThan(0);
      const saved = "\ufeff# Main\r\nExternal completed text\r\n";
      await writeFile(join(vault, "Main.md"), saved);
      await expect(
        settings.getByText("Операций в очереди: 1", { exact: true }),
      ).toBeVisible();
      expect(await readFile(join(vault, "Main.md"), "utf8")).toBe(saved);
      await page.screenshot({ path: join(run, "external-queue.png") });
      await page.keyboard.press("Escape");
      await expect(editor).toContainText("Unsaved sentinel");
      await editor.press("Control+z");
      await expect(editor).not.toContainText("Unsaved sentinel");
      await editor.press("Control+y");
      await expect(editor).toContainText("Unsaved sentinel");
      expect(await readFile(join(vault, "Main.md"), "utf8")).toBe(saved);
      await stop(app);
      app = undefined;
      app = await launch(data, join(run, "profile"), false);
      page = app.page;
      await page.keyboard.press("Control+,");
      settings = page.getByRole("dialog", { name: "Настройки" });
      await settings
        .getByRole("button", { name: "Синхронизация", exact: true })
        .click();
      await expect(
        settings.getByText("Операций в очереди: 1", { exact: true }),
      ).toBeVisible();
      expect(await readFile(join(vault, "Main.md"), "utf8")).toBe(saved);
    } finally {
      await stop(app);
      await fixture.close();
    }
  });
}
