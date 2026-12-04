import { expect, test, type Page } from "@playwright/test";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { nativeServer } from "./server-fixture";

export function registerInitialCase<T extends { page: Page }>(
  launch: (data: string, profile: string, relations: boolean) => Promise<T>,
  stop: (app: T | undefined) => Promise<void>,
) {
  test("initial vault transfer retries lost receipts and catches edits while downloading without merging", async () => {
    const root = resolve(import.meta.dirname, "../..");
    const run = await mkdtemp(join(root, ".build-cache/native-initial-"));
    const vault = join(run, "Native-MVP"),
      data = join(run, "data"),
      control = join(run, "control"),
      downloads = join(run, "downloads");
    await Promise.all([
      mkdir(vault),
      mkdir(data),
      mkdir(control),
      mkdir(downloads),
    ]);
    const original = Buffer.from("\ufeff# Main\r\nSaved source\r\n");
    await writeFile(join(vault, "Main.md"), original);
    const binary = Buffer.alloc(1024 * 1024 + 20, 42);
    await mkdir(join(vault, "Assets"));
    await writeFile(join(vault, "Assets/data.bin"), binary);
    await mkdir(join(vault, ".obsidian"));
    await writeFile(
      join(vault, ".obsidian/private.json"),
      "private configuration",
    );
    await mkdir(join(downloads, "Existing"));
    await writeFile(join(downloads, "Existing/keep.md"), "Keep existing");
    await writeFile(
      join(data, "settings.json"),
      JSON.stringify({ lastVault: vault }),
    );
    let origin = "",
      lost = false,
      edit = false,
      edited = false,
      released = 0;
    let manifest: {
      snapshot: { vaultId: string; cursor: { epoch: string } };
      files: { kind: string; fileId: string; path: string; revision: string }[];
    } | null = null;
    const updated = Buffer.from(
      "\ufeff# Main\r\nChanged during snapshot download\r\n",
    );
    const fixture = await nativeServer(
      root,
      control,
      async (req, res, upstream) => {
        if (req.method === "DELETE" && req.url?.startsWith("/api/snapshots/"))
          released++;
        if (
          req.method === "POST" &&
          req.url === "/api/operations" &&
          !lost &&
          upstream.statusCode === 200
        ) {
          lost = true;
          for await (const _chunk of upstream) {
            /* Consume the committed reply before dropping it. */
          }
          res.destroy();
          return true;
        }
        if (req.url?.includes("/pages/") && upstream.statusCode === 200) {
          const chunks: Buffer[] = [];
          for await (const chunk of upstream) chunks.push(Buffer.from(chunk));
          const bytes = Buffer.concat(chunks);
          manifest = JSON.parse(bytes.toString("utf8"));
          res.writeHead(upstream.statusCode, upstream.headers);
          res.end(bytes);
          return true;
        }
        const main = manifest?.files.find((file) => file.path === "Main.md");
        if (
          edit &&
          !edited &&
          main &&
          req.url?.endsWith("/files/" + main.fileId) &&
          upstream.statusCode === 200 &&
          manifest
        ) {
          edited = true;
          const identity = await (
            await fetch(origin + "/api/auth/session", {
              headers: { Authorization: req.headers.authorization ?? "" },
            })
          ).json();
          const apply = await fetch(origin + "/api/operations", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: req.headers.authorization ?? "",
            },
            body: JSON.stringify({
              protocolVersion: 1,
              message: {
                type: "operation",
                vaultId: manifest.snapshot.vaultId,
                deviceId: identity.deviceId,
                epoch: manifest.snapshot.cursor.epoch,
                operationId: "op_" + randomUUID().replaceAll("-", ""),
                groupId: "grp_" + randomUUID().replaceAll("-", ""),
                changes: [
                  {
                    kind: "update",
                    fileId: main.fileId,
                    expectedRevision: main.revision,
                    content: {
                      kind: "inline",
                      base64: updated.toString("base64"),
                      sha256: createHash("sha256")
                        .update(updated)
                        .digest("hex"),
                      byteLength: updated.length,
                    },
                  },
                ],
              },
            }),
          });
          expect(apply.status).toBe(200);
          expect((await apply.json()).message.outcome.status).toBe("committed");
        }
        return false;
      },
    );
    origin = fixture.origin;
    let app: T | undefined;
    try {
      app = await launch(data, join(run, "profile"), false);
      const page = app.page;
      await page.getByRole("button", { name: "Main", exact: true }).click();
      const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
      await editor.press("Control+End");
      await page.keyboard.insertText("\nUnsaved editor sentinel");
      await page.keyboard.press("Control+,");
      const settings = page.getByRole("dialog", { name: "Настройки" });
      await settings
        .getByRole("button", { name: "Синхронизация", exact: true })
        .click();
      await settings.getByLabel("Адрес сервера", { exact: true }).fill(origin);
      await settings
        .getByLabel("Имя пользователя", { exact: true })
        .fill("fixture");
      await settings
        .getByLabel("Пароль владельца сервера", { exact: true })
        .fill("synthetic-acceptance-password");
      await settings
        .getByLabel("Название нового серверного хранилища", { exact: true })
        .fill("Native initial upload");
      await settings
        .getByRole("button", {
          name: "Загрузить локальное хранилище в новое серверное",
          exact: true,
        })
        .click();
      await expect(
        settings.getByRole("button", {
          name: "Продолжить передачу сохранённого снимка",
        }),
      ).toBeVisible();
      expect(lost).toBe(true);
      await settings
        .getByRole("button", { name: "Разрешить повтор сейчас", exact: true })
        .click();
      await settings
        .getByRole("button", {
          name: "Продолжить передачу сохранённого снимка",
        })
        .click();
      await expect(
        settings.getByText("Начальная передача завершена. Файлов: 2"),
      ).toBeVisible();
      await page.evaluate((parent) => {
        const original = window.fetch.bind(window);
        window.fetch = (input, options) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          if (url.includes("/choose_vault_parent"))
            return Promise.resolve(
              new Response(JSON.stringify(parent), {
                headers: {
                  "Content-Type": "application/json",
                  "Tauri-Response": "ok",
                },
              }),
            );
          return original(input, options);
        };
      }, downloads);
      await settings
        .getByLabel("Имя новой локальной папки", { exact: true })
        .fill("Existing");
      await settings
        .getByRole("button", {
          name: "Скачать серверное хранилище в новую папку",
          exact: true,
        })
        .click();
      await expect(settings.getByRole("alert")).toContainText(
        "Папка уже существует",
      );
      expect(await readFile(join(downloads, "Existing/keep.md"), "utf8")).toBe(
        "Keep existing",
      );
      edit = true;
      await settings
        .getByLabel("Имя новой локальной папки", { exact: true })
        .fill("Downloaded");
      await settings
        .getByRole("button", {
          name: "Скачать серверное хранилище в новую папку",
          exact: true,
        })
        .click();
      await expect(
        settings.getByText("Начальная передача завершена. Файлов: 2"),
      ).toBeVisible();
      expect(edited).toBe(true);
      expect(released).toBeGreaterThanOrEqual(1);
      expect(await readFile(join(downloads, "Downloaded/Main.md"))).toEqual(
        updated,
      );
      expect(
        await readFile(join(downloads, "Downloaded/Assets/data.bin")),
      ).toEqual(binary);
      expect(await readFile(join(vault, "Main.md"))).toEqual(original);
      await page.screenshot({
        path: join(root, ".build-cache/stage-4-2-native.png"),
      });
      await page.keyboard.press("Escape");
      await expect(editor).toContainText("Unsaved editor sentinel");
    } finally {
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
      await stop(app);
      await fixture.close();
    }
  });
}
