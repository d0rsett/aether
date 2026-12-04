import { expect, test, type Page } from "@playwright/test";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { nativeServer } from "./server-fixture";

export function registerOfflineCase<T extends { page: Page }>(
  launch: (data: string, profile: string, relations: boolean) => Promise<T>,
  stop: (app: T | undefined) => Promise<void>,
) {
  test("offline saves survive restart and a lost recovery reply without sending the editor draft", async () => {
    const root = resolve(import.meta.dirname, "../..");
    const run = await mkdtemp(join(root, ".build-cache/native-offline-"));
    const vault = join(run, "Native-MVP"),
      data = join(run, "data"),
      control = join(run, "control"),
      profile = join(run, "profile");
    await Promise.all([mkdir(vault), mkdir(data), mkdir(control)]);
    await writeFile(join(vault, "Main.md"), "# Main\nOriginal saved\n");
    await writeFile(
      join(data, "settings.json"),
      JSON.stringify({ lastVault: vault }),
    );
    let offline = false,
      loseReply = false,
      recording = false,
      bearer = "",
      vaultId = "",
      fileId = "";
    const operations: string[] = [];
    const fixture = await nativeServer(
      root,
      control,
      async (req, res, upstream) => {
        if (req.headers.authorization) bearer = req.headers.authorization;
        if (req.url === "/api/operations" && upstream.statusCode === 200) {
          const chunks: Buffer[] = [];
          for await (const chunk of upstream) chunks.push(Buffer.from(chunk));
          const bytes = Buffer.concat(chunks),
            body = JSON.parse(bytes.toString("utf8"));
          vaultId = body.message.vaultId;
          if (body.message.outcome.status === "committed")
            fileId = body.message.outcome.group.files[0].fileId;
          if (recording) operations.push(body.message.operationId);
          if (loseReply) {
            loseReply = false;
            res.destroy();
            return true;
          }
          res.writeHead(upstream.statusCode, upstream.headers);
          res.end(bytes);
          return true;
        }
        return false;
      },
      "https://native.fixture.test",
      (req, res) => {
        if (!offline) return false;
        req.resume();
        res.destroy();
        return true;
      },
    );
    let app: T | undefined;
    try {
      app = await launch(data, profile, false);
      let page = app.page;
      await page.getByRole("button", { name: "Main", exact: true }).click();
      const settings = () => page.getByRole("dialog", { name: "Настройки" });
      const openSettings = async () => {
        await page.keyboard.press("Control+,");
        await settings()
          .getByRole("button", { name: "Синхронизация", exact: true })
          .click();
      };
      await openSettings();
      await settings()
        .getByLabel("Адрес сервера", { exact: true })
        .fill(fixture.origin);
      await settings()
        .getByLabel("Имя пользователя", { exact: true })
        .fill("fixture");
      await settings()
        .getByLabel("Пароль владельца сервера", { exact: true })
        .fill("synthetic-acceptance-password");
      await settings()
        .getByLabel("Название нового серверного хранилища", { exact: true })
        .fill("Offline recovery");
      await settings()
        .getByRole("button", {
          name: "Загрузить локальное хранилище в новое серверное",
          exact: true,
        })
        .click();
      await expect(
        settings().getByText("Начальная передача завершена. Файлов: 1"),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      const editor = () =>
        page.getByRole("textbox", { name: "Markdown-редактор" });
      const save = async (text: string) => {
        await editor().click();
        await editor().press("Control+A");
        await page.keyboard.insertText(text);
        await page.keyboard.press("Control+s");
        await expect
          .poll(() => readFile(join(vault, "Main.md"), "utf8"))
          .toBe(text);
      };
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
        await expect(
          page.getByRole("button", {
            name: "Действия с заметкой",
            exact: true,
          }),
        ).toBeEnabled();
      };
      offline = true;
      recording = true;
      await save("# Main\nFirst offline save\n");
      await exchange();
      await openSettings();
      await expect(
        settings().getByText("Нет сети", { exact: true }),
      ).toBeVisible();
      await expect(
        settings().getByText("Операций в очереди: 1", { exact: true }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      const latest = "# Main\nSecond offline save\n";
      await save(latest);
      await editor().press("Control+End");
      await page.keyboard.insertText("Unsaved offline draft");
      await expect
        .poll(() =>
          page.evaluate(() =>
            Object.keys(localStorage).some(
              (key) =>
                key.startsWith("aether.workspace.v1:") &&
                localStorage.getItem(key)?.includes("Unsaved offline draft"),
            ),
          ),
        )
        .toBe(true);
      await stop(app);
      app = undefined;
      app = await launch(data, profile, false);
      page = app.page;
      await expect(editor()).toContainText("Unsaved offline draft");
      await openSettings();
      await expect(
        settings().getByText("Нет сети", { exact: true }),
      ).toBeVisible();
      await expect(
        settings().getByText("Операций в очереди: 2", { exact: true }),
      ).toBeVisible();
      expect(operations).toEqual([]);
      await page.keyboard.press("Escape");
      offline = false;
      loseReply = true;
      await exchange();
      await expect.poll(() => operations.length).toBe(1);
      await openSettings();
      await settings()
        .getByRole("button", { name: "Разрешить повтор сейчас", exact: true })
        .click();
      await page.keyboard.press("Escape");
      await exchange();
      await openSettings();
      await expect(
        settings().getByText("Операций в очереди: 0", { exact: true }),
      ).toBeVisible();
      expect(operations).toHaveLength(3);
      expect(operations[1]).toBe(operations[0]);
      expect(operations[2]).not.toBe(operations[0]);
      const response = await fetch(
        `${fixture.origin}/api/vaults/${vaultId}/files/${fileId}/content`,
        { headers: { Authorization: bearer } },
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(latest);
      expect(await readFile(join(vault, "Main.md"), "utf8")).toBe(latest);
      await page.keyboard.press("Escape");
      await expect(editor()).toContainText("Unsaved offline draft");
      await page.screenshot({ path: join(run, "offline-recovered.png") });
      await expect(page.getByRole("alert")).toHaveCount(0);
      await editor().click();
      await editor().press("Control+End");
      await page.keyboard.insertText("Typed before denied save");
      await chmod(join(vault, "Main.md"), 0o444);
      await page.keyboard.press("Control+s");
      await expect(page.getByRole("alert")).toBeVisible();
      await expect(editor()).toContainText("Typed before denied save");
      expect(await readFile(join(vault, "Main.md"), "utf8")).toBe(latest);
      await editor().press("Control+z");
      await expect(editor()).not.toContainText("Typed before denied save");
      await editor().press("Control+y");
      await expect(editor()).toContainText("Typed before denied save");
      await chmod(join(vault, "Main.md"), 0o644);
      await page.keyboard.press("Control+s");
      await expect
        .poll(() => readFile(join(vault, "Main.md"), "utf8"))
        .toContain("Typed before denied save");
      const unchanged = await fetch(
        `${fixture.origin}/api/vaults/${vaultId}/files/${fileId}/content`,
        { headers: { Authorization: bearer } },
      );
      expect(unchanged.status).toBe(200);
      expect(await unchanged.text()).toBe(latest);
    } finally {
      offline = false;
      try {
        await chmod(join(vault, "Main.md"), 0o644).catch(() => {});
        if (app)
          await app.page.evaluate(async () => {
            const runtime = window as unknown as {
              __TAURI_INTERNALS__: {
                invoke: (
                  command: string,
                  input?: { vaultId: string },
                ) => Promise<unknown>;
              };
            };
            const rows =
              await runtime.__TAURI_INTERNALS__.invoke("list_vaults");
            if (
              !Array.isArray(rows) ||
              rows.length !== 1 ||
              typeof rows[0]?.id !== "string"
            )
              throw new Error("Unexpected isolated fixture vaults");
            await runtime.__TAURI_INTERNALS__.invoke("sync_disconnect", {
              vaultId: rows[0].id,
            });
          });
      } finally {
        try {
          await stop(app);
        } finally {
          await fixture.close();
        }
      }
    }
  });
}
