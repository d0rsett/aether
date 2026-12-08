import { expect } from "@playwright/test";
import { join } from "node:path";

export async function sharedSettingsAcceptance({ page, results }) {
  await page
    .getByRole("button", { name: "Общие настройки вложений", exact: true })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Общие настройки вложений",
    exact: true,
  });
  const folder = dialog.getByRole("textbox", {
    name: "Общая папка вложений",
    exact: true,
  });
  await expect(folder).toHaveValue("/");
  await folder.fill("Shared assets");
  await dialog
    .getByRole("button", { name: "Общий формат ссылки", exact: true })
    .click();
  await dialog
    .getByRole("listbox")
    .getByRole("option", { name: "Markdown-ссылка", exact: true })
    .click();
  await dialog
    .getByRole("button", { name: "Сохранить для всех устройств", exact: true })
    .click();
  await expect(dialog.getByRole("status")).toHaveText(
    "Общие настройки сохранены.",
  );
  await page.screenshot({ path: join(results, "shared-settings.png") });
  await dialog
    .getByRole("button", { name: "Закрыть диалог", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Общие настройки вложений", exact: true })
    .click();
  await expect(folder).toHaveValue("Shared assets");
  await folder.fill("/");
  await dialog
    .getByRole("button", { name: "Общий формат ссылки", exact: true })
    .click();
  await dialog
    .getByRole("listbox")
    .getByRole("option", { name: "Wiki-ссылка", exact: true })
    .click();
  await dialog
    .getByRole("button", { name: "Сохранить для всех устройств", exact: true })
    .click();
  await expect(dialog.getByRole("status")).toHaveText(
    "Общие настройки сохранены.",
  );
  await dialog
    .getByRole("button", { name: "Закрыть диалог", exact: true })
    .click();
}
