import { expect } from "@playwright/test";
import { join } from "node:path";

export async function canvasAcceptance({ page, results }) {
  const list = page.getByRole("navigation", {
    name: "Список заметок",
    exact: true,
  });
  await list.getByRole("button", { name: "Board.canvas", exact: true }).click();
  const board = page.locator(".browser-canvas-panel:not([hidden])");
  await expect(board).toContainText("Canvas fixture");
  const card = board.locator('[data-canvas-node="note"]');
  await expect(card).toContainText("keep-b");
  await card.dblclick({ position: { x: 10, y: 10 } });
  const embedded = card.locator('[data-canvas-note-editor="B.md"] .cm-content');
  await expect(embedded).toBeVisible();
  await embedded.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("\nShared Canvas draft");
  await page.getByRole("tab", { name: /B.md/ }).click();
  const source = page.locator(
    ".browser-editor-panel:not([hidden]) .cm-content",
  );
  await expect(source).toContainText("Shared Canvas draft");
  await source.click();
  await page.keyboard.press("Control+z");
  await expect(source).not.toContainText("Shared Canvas draft");
  await page.getByRole("tab", { name: /Board.canvas/ }).click();
  await expect(embedded).not.toContainText("Shared Canvas draft");
  await embedded.click();
  await page.keyboard.press("Control+y");
  await expect(embedded).toContainText("Shared Canvas draft");
  await page.keyboard.press("Control+z");
  await expect(embedded).not.toContainText("Shared Canvas draft");
  await card.getByRole("button", { name: "Готово", exact: true }).click();
  await board
    .getByRole("button", { name: "Добавить карточку", exact: true })
    .click();
  await board
    .getByRole("textbox", { name: "Текст карточки", exact: true })
    .fill("Browser Canvas card");
  await page.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Сохранено на сервере" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Исходник", exact: true }).click();
  await expect(source).toContainText("Browser Canvas card");
  await expect(source).toContainText('"keep": true');
  await page.getByRole("button", { name: "Доска", exact: true }).click();
  await page.screenshot({ path: join(results, "canvas.png") });
  await page.getByRole("button", { name: "Новая доска", exact: true }).click();
  const create = page.getByRole("dialog", { name: "Новая доска", exact: true });
  await create
    .getByRole("textbox", { name: "Путь доски", exact: true })
    .fill("New browser canvas");
  await create.getByRole("button", { name: "Создать", exact: true }).click();
  await expect(create).toHaveCount(0);
  await expect(
    page.getByRole("tab", { name: "New browser canvas.canvas", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(
    page
      .locator(".browser-canvas-panel:not([hidden])")
      .getByRole("button", { name: "Добавить карточку", exact: true }),
  ).toBeVisible();
  await list.getByRole("button", { name: "A.md", exact: true }).click();
}
