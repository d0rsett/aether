// Real browser interaction on the caller's owned server/profile fixture.
import { expect } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function attachmentAcceptance({
  page,
  origin,
  vault,
  file,
  results,
  editor,
  snapshot,
  append,
}) {
  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aO1cAAAAASUVORK5CYII=";
  const original = await snapshot(page);
  const requests = [];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let observed;
  const ready = new Promise((resolve) => {
    observed = resolve;
  });
  const paste = () =>
    editor(page).evaluate((element, base64) => {
      const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
      const clipboardData = new DataTransfer();
      clipboardData.items.add(
        new File([bytes], "acceptance.png", { type: "image/png" }),
      );
      element.dispatchEvent(
        new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData,
        }),
      );
    }, png);
  const pattern = "**/api/operations";
  const handler = async (route) => {
    const body = route.request().postDataJSON();
    const changes = body?.message?.changes;
    if (
      !Array.isArray(changes) ||
      !changes.some(
        (change) => change.kind === "create" && change.path.endsWith(".png"),
      )
    ) {
      await route.continue();
      return;
    }
    requests.push(body);
    if (requests.length === 1) {
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      expect((await response.json()).message.outcome.status).toBe("committed");
      observed();
      await gate;
      await route.abort("failed");
    } else await route.continue();
  };
  await page.route(pattern, handler);
  try {
    await append(page, "\n");
    await paste();
    await Promise.race([
      ready,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(Error("Attachment publication did not arrive")),
          15000,
        ),
      ),
    ]);
    await append(page, "Typed during attachment upload\n");
    release();
    await expect(page.getByRole("alert")).toContainText(
      "Не удалось связаться с сервером",
    );
    await expect(editor(page)).not.toContainText("![[");
    await paste();
    await expect(editor(page)).toContainText("![[Новое изображение.png]]");
    await expect(editor(page)).toContainText("Typed during attachment upload");
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
    // Neither importing nor undoing markup implicitly writes the original note.
    expect(await snapshot(page)).toEqual(original);
    await editor(page).click();
    await page.keyboard.press("Control+z");
    await expect(editor(page)).not.toContainText("![[Новое изображение.png]]");
    await expect(editor(page)).toContainText("Typed during attachment upload");
    const csrf = (await page.context().cookies()).find(
      (cookie) => cookie.name === "__Host-aether_csrf",
    )?.value;
    expect(csrf).toBeTruthy();
    const tree = await page.request.post(`${origin}/api/vaults/${vault}/tree`, {
      headers: { Origin: origin, "X-CSRF-Token": csrf },
      data: {},
    });
    const files = (await tree.json()).files;
    const attachments = files.filter((state) => state.path.endsWith(".png"));
    expect(attachments).toHaveLength(1);
    const attachment = attachments[0];
    const content = await page.request.get(
      `${origin}/api/vaults/${vault}/files/${attachment.fileId}/content`,
    );
    expect((await content.body()).toString("base64")).toBe(png);
    expect(await snapshot(page)).toEqual(original);
    await page.keyboard.press(
      process.platform === "darwin" ? "Meta+Shift+z" : "Control+y",
    );
    await expect(editor(page)).toContainText("![[Новое изображение.png]]");
    await page.getByRole("button", { name: "Сохранить", exact: true }).click();
    await expect(page.getByRole("status")).toContainText(
      "Сохранено на сервере",
    );
    await page
      .getByRole("button", { name: "Предпросмотр", exact: true })
      .click();
    const preview = page.getByRole("article", { name: "Предпросмотр заметки" });
    const image = preview.locator("img");
    await expect(image).toBeVisible();
    await expect
      .poll(() => image.evaluate((element) => element.naturalWidth))
      .toBe(1);
    expect(await preview.locator("iframe,object,embed").count()).toBe(0);
    const range = await page.request.get(
      `${origin}/api/vaults/${vault}/files/${attachment.fileId}/media`,
      { headers: { Range: "bytes=0-7" } },
    );
    expect(range.status()).toBe(206);
    expect(
      (await range.body()).equals(Buffer.from(png, "base64").subarray(0, 8)),
    ).toBe(true);
    await preview.screenshot({ path: join(results, "attachment-preview.png") });
    await writeFile(
      join(results, "attachments.json"),
      JSON.stringify(
        {
          passed: true,
          file,
          attachment,
          immutableReplay: true,
          mappedTyping: true,
          undoRetainsFile: true,
          explicitNoteSave: true,
          imageWidth: 1,
          rangeStatus: range.status(),
        },
        null,
        2,
      ),
    );
    await page.getByRole("button", { name: "Исходник", exact: true }).click();
  } finally {
    release();
    await page.unroute(pattern, handler);
  }
}
