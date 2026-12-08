import { expect, test, type Page } from "@playwright/test";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export function registerPortableSettingsCase<T extends { page: Page }>(
  launch: (data: string, profile: string, relations: boolean) => Promise<T>,
  stop: (app: T | undefined) => Promise<void>,
) {
  test("shared attachment settings export only allowed fields and preserve revisions and note drafts", async () => {
    const root = resolve(import.meta.dirname, "../..");
    const run = await mkdtemp(
      join(root, ".build-cache/native-portable-settings-"),
    );
    const vault = join(run, "Native-MVP"),
      data = join(run, "data"),
      profile = join(run, "profile");
    await mkdir(vault);
    await mkdir(data);
    await mkdir(join(vault, ".obsidian"));
    const original =
      '\ufeff{"attachmentFolderPath":"./Old","useMarkdownLinks":false,"newLinkFormat":"shortest","private":"synthetic-private-excluded"}';
    await writeFile(join(vault, ".obsidian/app.json"), original);
    await writeFile(join(vault, "Main.md"), "# Main\nOriginal text\n");
    await writeFile(
      join(data, "settings.json"),
      JSON.stringify({ lastVault: vault }),
    );
    let app: T | undefined;
    try {
      app = await launch(data, profile, false);
      const page = app.page;
      await page.getByRole("button", { name: "Main", exact: true }).click();
      const editor = page.locator(".cm-content");
      await editor.click();
      await page.keyboard.press("Control+End");
      await page.keyboard.insertText("Unsaved while editing settings");
      await page.keyboard.press("Control+,");
      const dialog = page.getByRole("dialog", {
        name: "Настройки",
        exact: true,
      });
      await dialog
        .getByRole("button", { name: "Вложения", exact: true })
        .click();
      const settings = dialog.getByRole("region", {
        name: "Общие настройки вложений",
        exact: true,
      });
      const folder = settings.getByRole("textbox", {
        name: "Общая папка вложений",
        exact: true,
      });
      await expect(folder).toHaveValue("./Old");
      await folder.fill("Shared assets");
      await settings
        .getByRole("button", { name: "Общий формат ссылки", exact: true })
        .click();
      await dialog
        .getByRole("listbox")
        .getByRole("option", { name: "Markdown-ссылка", exact: true })
        .click();
      await settings
        .getByRole("button", {
          name: "Сохранить для всех устройств",
          exact: true,
        })
        .click();
      await expect(settings.getByRole("status")).toHaveText(
        "Общие настройки сохранены.",
      );
      const path = join(vault, "aether.settings.json");
      const saved = JSON.parse(await readFile(path, "utf8"));
      expect(saved).toEqual({
        schemaVersion: 1,
        attachmentFolderPath: "Shared assets",
        useMarkdownLinks: true,
        newLinkFormat: "shortest",
      });
      expect(await readFile(join(vault, ".obsidian/app.json"), "utf8")).toBe(
        original,
      );
      await folder.fill("My next settings");
      const external = { ...saved, attachmentFolderPath: "External settings" };
      await writeFile(path, JSON.stringify(external));
      await settings
        .getByRole("button", {
          name: "Сохранить для всех устройств",
          exact: true,
        })
        .click();
      await expect(settings.getByRole("alert")).toBeVisible();
      await expect(folder).toHaveValue("My next settings");
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual(external);
      await page.screenshot({
        path: test.info().outputPath("portable-settings-conflict.png"),
      });
      await page.keyboard.press("Escape");
      await expect(editor).toContainText("Unsaved while editing settings");
      expect(await readFile(join(vault, "Main.md"), "utf8")).toBe(
        "# Main\nOriginal text\n",
      );
    } finally {
      await stop(app);
    }
  });
}
