import {
  chromium,
  expect,
  test,
  type Browser,
  type Page,
  type Locator,
} from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { resolve, join } from "node:path";
import { createHash } from "node:crypto";

const root = resolve(import.meta.dirname, "../..");
const executable = resolve(root, "src-tauri/target/e2e/release/aether.exe");

test("workspace keyboard regressions: save, search, palette, panels and formatting", async () => {
  const run = await mkdtemp(join(root, ".build-cache/native-focus-")),
    vault = join(run, "Native-MVP"),
    data = join(run, "data");
  await mkdir(vault);
  await mkdir(data);
  const file = join(vault, "Probe.md");
  await writeFile(file, "one one one\nNext");
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  const app = await launch(data, join(run, "profile"), true),
    p = app.page,
    k = p.keyboard;
  try {
    await p.getByRole("button", { name: "Probe", exact: true }).click();
    await setMode(p, "Исходник");
    const e = p.locator(".cm-content:visible").first();
    const disk = () => readFile(file, "utf8");
    await e.press("Control+Home");
    await k.press("Shift+End");
    for (const [input, closing] of [
      ["_", "_"],
      ["~", "~"],
      ["'", "'"],
      ['"', '"'],
      ["(", ")"],
      ["[", "]"],
      ["{", "}"],
      ["==", "=="],
    ]) {
      await k.type(input);
      await expect(e).toContainText(input + "one one one" + closing);
      for (const _ of input) await k.press("Control+z");
      await e.press("Control+Home");
      await k.press("Shift+End");
    }
    await k.type("*");
    await expect(e).toContainText("*one one one*");
    await k.type("*");
    await expect(e).toContainText("**one one one**");
    await k.press("Control+z");
    await expect(e).toContainText("*one one one*");
    await k.press("Control+z");
    await e.press("Control+Home");
    await k.press("Shift+End");
    await k.type("`");
    await expect(e).toContainText("`one one one`");
    await k.press("Control+z");
    await e.press("Control+End");
    await k.type("X");
    await k.press("Control+s");
    await expect.poll(disk).toContain("NextX");
    await expect(e).toBeFocused();
    await k.type("Y");
    await expect(e).toContainText("NextXY");
    expect(await disk()).toBe("one one one\nNextX");
    await k.press("Control+b");
    await k.press("Control+b");
    await k.press("Control+s");
    await expect.poll(disk).toBe("one one one\nNextXY");
    await k.press("Control+h");
    await expect(p.locator(".note-search input[name=replace]")).toBeFocused();
    await k.press("Escape");
    await e.press("Control+p");
    const q = p.locator(".palette-search input");
    await q.fill("zzzzz");
    await expect(p.locator(".command-list [role=status]")).toHaveText(
      "Совпадений нет",
    );
    await q.fill(" Номера строк ");
    await expect(p.locator(".command-list button")).toHaveCount(1);
    await q.press("ArrowDown");
    await expect(p.locator(".command-list button")).toBeFocused();
    await k.press("Enter");
    await expect(q).toBeHidden();
    await e.press("Control+p");
    await q.fill("Номера строк");
    await q.press("Enter");
    await expect(q).toBeHidden();
    await e.press("Control+Shift+f");
    const search = p.locator(".vault-search-input input");
    await search.fill("old");
    await e.press("Control+a");
    await k.press("Control+Shift+f");
    await expect(search).toBeFocused();
    await k.type("QQ");
    await expect(search).toHaveValue("QQ");
    await expect(e).toContainText("NextXY");
    await e.press("Control+Home");
    await e.press("Control+f");
    await p.locator(".note-search input[name=search]").fill("one");
    await p.locator(".note-search button[name=select]").click();
    await k.press("Control+b");
    await k.press("Control+s");
    await expect.poll(disk).toBe("**one** **one** **one**\nNextXY");
    await k.press("Control+z");
    await expect(e.locator(".cm-line").first()).toHaveText("one one one");
    const left = p.locator(".pane-resizer.left");
    const width = () =>
      left.evaluate((el) => el.parentElement!.getBoundingClientRect().width);
    const before = await width();
    await p.setViewportSize({ width: 800, height: 560 });
    await expect
      .poll(() =>
        p
          .locator(".pane-resizer")
          .evaluateAll(
            (els) =>
              els.filter(
                (el) =>
                  Number(el.getAttribute("aria-valuenow")) ===
                  Math.round(el.parentElement!.getBoundingClientRect().width),
              ).length,
          ),
      )
      .toBe(2);
    await left.press("ArrowRight");
    await p.setViewportSize({ width: 1320, height: 860 });
    await expect.poll(width).toBe(before);
    await left.press("Home");
    await expect(
      p.getByRole("button", { name: "Переключить левую панель" }),
    ).toBeFocused();
  } finally {
    await stop(app);
  }
});

test("editor regression audit: nested formatting, CRLF clipboard and all search matches", async () => {
  const run = await mkdtemp(
    join(root, ".build-cache/native-editor-regressions-"),
  );
  const vault = join(run, "Native-MVP"),
    data = join(run, "data");
  await mkdir(vault);
  await mkdir(data);
  const file = join(vault, "Audit.md");
  const source = "**word**\r\none one one\r\n";
  await writeFile(file, source);
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, join(run, "profile"), false);
    const page = app.page;
    await page.getByRole("button", { name: "Audit", exact: true }).click();
    await setMode(page, "Исходник");
    const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
    await editor.press("Control+Home");
    await editor.press("ArrowRight");
    await editor.press("ArrowRight");
    for (let i = 0; i < 4; i++) await editor.press("Shift+ArrowRight");
    await editor.press("Control+i");
    await editor.press("Control+s");
    await expect
      .poll(() => readFile(file, "utf8"))
      .toBe(source.replace("**word**", "***word***"));
    await editor.press("Control+i");
    await editor.press("Control+s");
    await expect.poll(() => readFile(file, "utf8")).toBe(source);

    await editor.press("Control+f");
    const search = page.getByRole("search");
    await search
      .getByRole("textbox", { name: "Найти", exact: true })
      .fill("one");
    await search
      .getByRole("button", { name: "Выделить всё", exact: true })
      .click();
    // CodeMirror focuses the document after selecting all occurrences.
    await page.keyboard.type("two");
    await editor.press("Control+s");
    await expect
      .poll(() => readFile(file, "utf8"))
      .toBe(source.replaceAll("one", "two"));
    await search.getByRole("button", { name: "Закрыть", exact: true }).click();

    // Keep the user's real system clipboard untouched.
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { readText: async () => "x\ny" },
      });
    });
    await editor.press("Control+a");
    await editor.click({ button: "right" });
    await page.getByRole("menuitem", { name: /^Вставить\s+Ctrl V$/ }).click();
    await expect(editor.locator(".cm-line")).toHaveCount(2);
    await editor.press("Control+s");
    await expect.poll(() => readFile(file, "utf8")).toBe("x\r\ny");
  } finally {
    await stop(app);
  }
});

test("canvas labels edit on the connection and persist through undo and restart", async () => {
  const run = await mkdtemp(join(root, ".build-cache/native-canvas-label-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data"),
    profile = join(run, "profile");
  await mkdir(vault);
  await mkdir(data);
  const path = join(vault, "Board.canvas");
  await writeFile(
    path,
    JSON.stringify({
      nodes: [
        {
          id: "a",
          type: "text",
          text: "First",
          x: 20,
          y: 60,
          width: 180,
          height: 100,
        },
        {
          id: "b",
          type: "text",
          text: "Second",
          x: 540,
          y: 220,
          width: 180,
          height: 100,
        },
      ],
      edges: [{ id: "link", fromNode: "a", toNode: "b" }],
    }),
  );
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, profile, false);
    let page = app.page;
    await page.locator('.tree-item[data-tooltip="Board.canvas"]').click();
    const line = page.locator(".canvas-edge-hit");
    await line.dblclick();
    const label = page.getByRole("textbox", { name: "Подпись связи" });
    await expect(label).toBeFocused();
    await label.fill("Связь с пробелами");
    const lineBox = await line.boundingBox(),
      labelBox = await label.boundingBox();
    if (!lineBox || !labelBox)
      throw new Error("Missing canvas connection bounds");
    expect(
      Math.abs(labelBox.x + labelBox.width / 2 - lineBox.x - lineBox.width / 2),
    ).toBeLessThan(3);
    expect(
      Math.abs(
        labelBox.y + labelBox.height / 2 - lineBox.y - lineBox.height / 2,
      ),
    ).toBeLessThan(3);
    await page.screenshot({
      path: test.info().outputPath("inline-canvas-label.png"),
    });
    await label.press("Enter");
    await expect(page.locator(".canvas-edge")).toBeFocused();
    expect(
      JSON.parse(await readFile(path, "utf8")).edges[0].label,
    ).toBeUndefined();
    const boardMenu = page.getByLabel("Полотно доски");
    await boardMenu.click({ button: "right", position: { x: 400, y: 400 } });
    await page
      .getByRole("menuitem", { name: "Сохранить", exact: true })
      .click();
    await expect
      .poll(async () => JSON.parse(await readFile(path, "utf8")).edges[0].label)
      .toBe("Связь с пробелами");
    await page.locator(".canvas-edge-hit").click();
    await page.getByLabel("Полотно доски").focus();
    await page.keyboard.press("Control+z");
    await expect(
      page.getByRole("button", { name: "Связь", exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Control+s");
    await expect
      .poll(
        async () =>
          JSON.parse(await readFile(path, "utf8")).edges[0].label ?? "",
      )
      .toBe("");
    await page.getByLabel("Полотно доски").focus();
    await page.keyboard.press("Control+y");
    await expect(
      page.getByRole("button", { name: "Связь с пробелами", exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Control+s");
    await expect
      .poll(async () => JSON.parse(await readFile(path, "utf8")).edges[0].label)
      .toBe("Связь с пробелами");
    await expect(page.locator(".banner.error")).toHaveCount(0);
    await closeNative(
      app,
      page.getByRole("button", { name: "Закрыть окно", exact: true }),
    );
    app = await launch(data, profile, false);
    page = app.page;
    await expect(page.locator(".canvas-edge text")).toHaveText(
      "Связь с пробелами",
    );
    await page
      .locator(".explorer-scroll")
      .click({ button: "right", position: { x: 80, y: 200 } });
    await page
      .getByRole("menuitem", { name: "Новая доска", exact: true })
      .click();
    const filename = page.getByRole("textbox", {
      name: "Имя файла",
      exact: true,
    });
    await expect(filename).toBeFocused();
    await filename.fill("Планы");
    await filename.press("Enter");
    await expect(
      page.locator('.tree-item[data-tooltip="Планы.canvas"]'),
    ).toBeVisible();
    expect(
      JSON.parse(await readFile(join(vault, "Планы.canvas"), "utf8")).nodes,
    ).toEqual([]);
  } finally {
    await stop(app);
  }
});

test("advanced vault search: scopes, Boolean queries, regex errors and original files", async () => {
  const run = await mkdtemp(join(root, ".build-cache/native-advanced-search-")),
    vault = join(run, "Native-MVP"),
    data = join(run, "data");
  await mkdir(vault);
  await mkdir(data);
  await mkdir(join(vault, "Projects"));
  const source =
    "---\nstatus: Draft\ntags: [work]\n---\n# First\nalpha\nbeta\n\n- [ ] buy fresh milk\n- [x] send mail\n# Second\ngamma\n";
  await writeFile(join(vault, "Projects/Plan.md"), source);
  await writeFile(join(vault, "Other.md"), "hello world\n- [x] buy milk\n");
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, join(run, "profile"), false);
    const page = app.page;
    await page
      .getByRole("button", { name: "Поиск по хранилищу", exact: true })
      .click();
    const panel = page.locator(".search-panel"),
      input = panel.getByRole("textbox", { name: "Поиск по содержимому" });
    await expect(panel.locator(".search-hit")).toHaveCount(2);
    for (const query of [
      "task-todo:milk",
      "line:(buy fresh milk)",
      "block:(alpha beta)",
      "section:(alpha beta)",
      "path:Projects tag:work [status:Draft]",
      "/fresh.*milk/i",
    ]) {
      await input.fill(query);
      await expect(panel.locator(".spin")).toHaveCount(0);
      await expect(panel.locator(".search-hit")).toHaveCount(1);
      await expect(panel.locator(".search-hit small")).toHaveText(
        "Projects/Plan.md",
      );
    }
    await input.fill('task-todo:milk OR "hello world"');
    await expect(panel.locator(".spin")).toHaveCount(0);
    await expect(panel.locator(".search-hit")).toHaveCount(2);
    await input.fill("line:(alpha beta)");
    await expect(panel.locator(".spin")).toHaveCount(0);
    await expect(panel.locator(".search-hit")).toHaveCount(0);
    await input.fill("/(broken/");
    await expect(panel.getByRole("alert")).toContainText(
      "Ошибка поискового запроса",
    );
    await expect(panel.locator(".search-hit")).toHaveCount(0);
    await input.fill("task-done:milk");
    await expect(panel.locator(".spin")).toHaveCount(0);
    await expect(panel.locator(".search-hit small")).toHaveText("Other.md");
    await page.screenshot({
      path: test.info().outputPath("advanced-search.png"),
    });
    expect(await readFile(join(vault, "Projects/Plan.md"), "utf8")).toBe(
      source,
    );
  } finally {
    await stop(app);
  }
});

test("code blocks match across modes and preserve visible text selection", async () => {
  const run = await mkdtemp(join(root, ".build-cache/native-code-blocks-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data"),
    profile = join(run, "profile");
  await mkdir(vault);
  await mkdir(data);
  await writeFile(
    join(vault, "Code.md"),
    ["```ts", "const answer = 42;", "```", "", "const answer = 42;", ""].join(
      "\n",
    ),
  );
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, profile, false);
    const { page } = app;
    await page.getByRole("button", { name: "Code", exact: true }).click();
    await setMode(page, "Live Preview");
    const editor = page.locator(".cm-content");
    const line = editor.locator(".editor-code-line").nth(1);
    const color = (element: Locator) =>
      element.evaluate((node) => getComputedStyle(node).color);
    const alpha = (element: Locator) =>
      element.evaluate((node) => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 1;
        const context = canvas.getContext("2d");
        if (!context) throw new Error("Canvas is unavailable");
        context.fillStyle = getComputedStyle(node).backgroundColor;
        context.fillRect(0, 0, 1, 1);
        return context.getImageData(0, 0, 1, 1).data[3] / 255;
      });
    const selection = page.locator(".cm-selectionBackground").first();
    const matchingText = editor.locator(".cm-selectionMatch");
    const background = (element: Locator) =>
      element.evaluate((node) => getComputedStyle(node).backgroundColor);
    const selectCode = async () => {
      await editor.press("Control+Home");
      await editor.press("ArrowDown");
      await editor.press("Home");
      await editor.press("Shift+End");
      await expect(page.locator(".cm-editor")).toHaveClass(/cm-focused/);
      await expect(selection).toBeVisible();
      return background(selection);
    };
    const defaultSelection = await selectCode();
    await expect(line).toHaveClass(/cm-activeLine/);
    expect(await alpha(line)).toBeLessThan(0.3);
    expect(await alpha(selection)).toBeGreaterThan(0.3);
    await expect(matchingText).toHaveText("const answer = 42;");
    const defaultMatch = await background(matchingText);
    expect(await alpha(matchingText)).toBeLessThan(await alpha(selection));

    await page.keyboard.press("Control+,");
    const settings = page.getByRole("dialog", { name: "Настройки" });
    await settings
      .getByRole("button", { name: "Оформление", exact: true })
      .click();
    await settings.getByText("Лаванда", { exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute(
      "data-palette",
      "custom",
    );
    await page.keyboard.press("Escape");
    await expect(settings).toBeHidden();
    const lavenderSelection = await selectCode();
    expect(lavenderSelection).not.toBe(defaultSelection);
    expect(await background(matchingText)).not.toBe(defaultMatch);

    await toggleTheme(page);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    expect(await selectCode()).not.toBe(lavenderSelection);
    expect(await alpha(selection)).toBeGreaterThan(0.3);
    const keyword = await color(line.locator(".syntax-keyword"));
    await page.screenshot({
      path: test.info().outputPath("code-selection.png"),
    });

    await setMode(page, "Чтение");
    const reading = page.locator(".reading-code");
    await expect(reading.locator("code")).toHaveText("const answer = 42;");
    expect(await color(reading.locator(".syntax-keyword"))).toBe(keyword);
    await page.screenshot({ path: test.info().outputPath("code-reading.png") });
  } finally {
    await stop(app);
  }
});

test("workspace preferences apply to links, attachments, shortcuts and startup", async () => {
  const run = await mkdtemp(
    join(root, ".build-cache/native-workspace-preferences-"),
  );
  const vault = join(run, "Native-MVP"),
    data = join(run, "data"),
    profile = join(run, "profile");
  await mkdir(vault);
  await mkdir(data);
  await writeFile(join(vault, "A.md"), "# A\n\n[[B]]\n");
  await writeFile(join(vault, "B.md"), "# B\n");
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, profile, false);
    let page = app.page;
    await page.getByRole("button", { name: "A", exact: true }).click();
    const settings = () => page.getByRole("dialog", { name: "Настройки" });
    const section = (name: string) =>
      settings().getByRole("button", { name, exact: true }).click();
    await page.keyboard.press("Control+,");
    await section("Рабочее пространство");
    await chooseSetting(settings(), "При запуске", "Выбранная заметка");
    await settings()
      .getByRole("textbox", { name: /^Стартовая заметка/ })
      .fill("B.md");
    await chooseSetting(settings(), "Открывать ссылки", "В текущей вкладке");
    await page.screenshot({
      path: test.info().outputPath("workspace-preferences.png"),
    });
    await section("Редактор");
    await chooseSetting(settings(), "Режим открытия заметок", "Режим чтения");
    await section("Вложения");
    await chooseSetting(settings(), "Папка вложений", "Своя папка");
    await settings()
      .getByRole("textbox", { name: /^Путь папки вложений/ })
      .fill("Media");
    await chooseSetting(
      settings(),
      "Формат ссылки на вложение",
      "Markdown-ссылка",
    );
    await section("Горячие клавиши");
    const save = settings().getByRole("button", {
      name: "Изменить сочетание: Сохранить",
      exact: true,
    });
    await save.click();
    await save.press("Control+n");
    await expect(settings().getByRole("alert")).toContainText("Новая заметка");
    await save.press("Control+Shift+s");
    await expect(save).toHaveText("Ctrl Shift S");
    const bold = settings().getByRole("button", {
      name: "Изменить сочетание: Жирный",
      exact: true,
    });
    await bold.click();
    await bold.press("Control+Shift+b");
    await expect(bold).toHaveText("Ctrl Shift B");
    await page.screenshot({
      path: test.info().outputPath("editable-shortcuts.png"),
    });
    await page.keyboard.press("Escape");
    await page
      .locator(".reading-document")
      .getByRole("link", { name: "B", exact: true })
      .click();
    await expect(page.getByRole("tab", { name: "A", exact: true })).toHaveCount(
      0,
    );
    await expect(
      page.getByRole("tab", { name: "B", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await setMode(page, "Исходник");
    const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
    await editor.press("Control+Home");
    await editor.press("End");
    await editor.press("Shift+ArrowLeft");
    await editor.press("Control+Shift+b");
    await expect(editor).toContainText("**B**");
    await editor.press("Control+z");
    await expect(editor).not.toContainText("**B**");
    await editor.press("Control+End");
    await editor.evaluate((element) => {
      const transfer = new DataTransfer();
      transfer.items.add(
        new File(["%PDF-1.4\nfixture"], "Fixture.pdf", {
          type: "application/pdf",
        }),
      );
      element.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData: transfer,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await expect(editor).toContainText("![](Media/Fixture.pdf)");
    expect(await readFile(join(vault, "Media/Fixture.pdf"), "utf8")).toContain(
      "%PDF",
    );
    await editor.press("Control+s");
    expect(await readFile(join(vault, "B.md"), "utf8")).toBe("# B\n");
    await editor.press("Control+Shift+s");
    await expect
      .poll(() => readFile(join(vault, "B.md"), "utf8"))
      .toContain("Media/Fixture.pdf");
    await page.getByRole("button", { name: "A", exact: true }).click();
    await closeNative(
      app,
      page.getByRole("button", { name: "Закрыть окно", exact: true }),
    );
    app = await launch(data, profile, false);
    page = app.page;
    await expect(
      page.getByRole("tab", { name: "B", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(page.locator(".reading-document")).toBeVisible();
    await page.keyboard.press("Control+,");
    await section("Горячие клавиши");
    await settings()
      .getByRole("button", {
        name: "Сбросить сочетание: Сохранить",
        exact: true,
      })
      .click();
    await expect(
      settings().getByRole("button", {
        name: "Изменить сочетание: Сохранить",
        exact: true,
      }),
    ).toHaveText("Ctrl S");
    await section("Рабочее пространство");
    await chooseSetting(settings(), "При запуске", "Недавние файлы");
    await page.keyboard.press("Escape");
    await closeNative(
      app,
      page.getByRole("button", { name: "Закрыть окно", exact: true }),
    );
    app = await launch(data, profile, false);
    page = app.page;
    const recent = page.getByRole("region", {
      name: "Недавние файлы",
      exact: true,
    });
    await expect(recent.getByRole("button", { name: /A.md/ })).toBeVisible();
    await recent.getByRole("button", { name: /A.md/ }).click();
    await expect(
      page.getByRole("tab", { name: "A", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
  } finally {
    await stop(app);
  }
});

test("settings preserve drafts, editor history and preferences", async () => {
  const run = await mkdtemp(join(root, ".build-cache/native-language-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data"),
    profile = join(run, "profile");
  await mkdir(vault);
  await mkdir(data);
  const source = "# Русский заголовок\nСписок\n";
  await writeFile(join(vault, "Main.md"), source);
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, profile, false);
    let page = app.page;
    await page.getByRole("button", { name: "Main", exact: true }).click();
    await setMode(page, "Исходник");
    let editor = page.getByRole("textbox", { name: "Markdown-редактор" });
    await editor.press("Control+End");
    await editor.pressSequentially("Unsaved text");
    await editor.evaluate((element) => {
      element.setAttribute("data-language-identity", "original");
    });
    await page.setViewportSize({ width: 680, height: 650 });
    await editor.press("Control+,");
    const settings = page.getByRole("dialog", { name: "Настройки" });
    await page.emulateMedia({ colorScheme: "light" });
    await settings
      .getByRole("button", { name: "Оформление", exact: true })
      .click();
    await settings.getByRole("radio", { name: "Тёмная" }).press("ArrowRight");
    await expect(
      settings.getByRole("radio", { name: "Как в системе" }),
    ).toBeChecked();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await settings.getByText("Лаванда", { exact: true }).click();
    await settings.getByText("Компактный", { exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute(
      "data-density",
      "compact",
    );
    await expect(
      settings.getByRole("radio", { name: "Лаванда" }),
    ).toBeChecked();
    await page.screenshot({
      path: test.info().outputPath("appearance-narrow.png"),
    });
    await settings
      .getByRole("button", { name: "Редактор", exact: true })
      .click();
    const fontSize = settings.getByRole("slider", { name: "Размер шрифта" });
    await fontSize.press("End");
    await expect(fontSize).toHaveValue("24");
    await page.keyboard.press("Escape");
    await expect(settings).toBeHidden();
    await expect(editor).toBeFocused();
    await editor.press("Control+,");
    await chooseSetting(settings, "Язык интерфейса", "English");
    await page.keyboard.press("Escape");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    editor = page.getByRole("textbox", { name: "Markdown editor" });
    await expect(editor).toHaveAttribute("data-language-identity", "original");
    await expect(editor).toContainText("Список");
    await expect(editor).toContainText("Unsaved text");
    expect(await readFile(join(vault, "Main.md"), "utf8")).toBe(source);
    await editor.press("Control+z");
    await expect(editor).not.toContainText("Unsaved text");
    await editor.press("Control+y");
    await expect(editor).toContainText("Unsaved text");
    await editor.press("Control+s");
    await expect
      .poll(() => readFile(join(vault, "Main.md"), "utf8"))
      .toContain("Unsaved text");
    await closeNative(
      app,
      page.getByRole("button", { name: "Close window", exact: true }),
    );
    app = await launch(data, profile, false, "en");
    page = app.page;
    await page.keyboard.press("Control+,");
    const restored = page.getByRole("dialog", { name: "Settings" });
    await expect(restored.locator(".settings-select-trigger")).toHaveText(
      "English",
    );
    await restored
      .getByRole("button", { name: "Appearance", exact: true })
      .click();
    await expect(
      restored.getByRole("radio", { name: "Follow system" }),
    ).toBeChecked();
    await expect(
      restored.getByRole("radio", { name: "Lavender" }),
    ).toBeChecked();
    await expect(
      restored.getByRole("radio", { name: "Compact" }),
    ).toBeChecked();
    await restored.getByRole("button", { name: "Editor", exact: true }).click();
    await expect(
      restored.getByRole("slider", { name: "Font size" }),
    ).toHaveValue("24");
    await restored
      .getByRole("button", { name: "General", exact: true })
      .click();
    await chooseSetting(restored, "Interface language", "Русский");
    await page.keyboard.press("Escape");
    await expect(
      page.getByRole("textbox", { name: "Markdown-редактор" }),
    ).toContainText("Русский заголовок");
  } finally {
    await stop(app);
  }
});

for (const language of ["en", "ru"] as const)
  test(`documentation screenshots ${language}`, async () => {
    test.skip(
      process.env.AETHER_DOC_SCREENSHOTS !== "1",
      "Run the documentation capture command explicitly",
    );
    test.setTimeout(60000);
    const run = await mkdtemp(join(root, ".build-cache/docs-capture-"));
    const vaultName = language === "en" ? "Aether Demo" : "Демо Aether";
    const vault = join(run, vaultName),
      data = join(run, "data");
    const en = language === "en";
    await mkdir(vault);
    await mkdir(data);
    await mkdir(join(vault, en ? "Templates" : "Шаблоны"));
    await mkdir(join(vault, ".obsidian"));
    const title = en ? "Aether overview" : "Обзор Aether",
      other = en ? "Project Atlas" : "Проект Атлас";
    const content = en
      ? `---\nproject: Aether\nstatus: Writing\ntags: [notes, local-first]\n---\n# Ideas, connected.\n\nA calm place to write, follow a connection, and turn a thought into something useful. Your notes stay yours: ordinary Markdown files in a local folder.\n\n## A small plan for today\n\n- [x] Capture a thought\n- [ ] Connect it to [[${other}|Project Atlas]]\n- [ ] Make room for the next idea\n\n> [!tip] Keep the context close\n> Tables, properties and attachments belong beside your writing.\n>\n> | Focus | Next step |\n> | --- | --- |\n> | A clear question | Write a short note |\n> | A useful connection | Add a wiki link |\n\n## Sources and small details\n\nHighlights ==make a thought stand out==. Footnotes keep a source nearby.[^source]\n\n[^source]: A reference worth returning to.\n`
      : `---\nпроект: Aether\nстатус: Работаю\ntags: [заметки, локально]\n---\n# Мысли становятся связями\n\nСпокойное место, чтобы писать, следовать за связями и превращать мысль во что-то полезное. Заметки остаются вашими: обычные Markdown-файлы в локальной папке.\n\n## Небольшой план на сегодня\n\n- [x] Записать мысль\n- [ ] Связать её с [[${other}|проектом «Атлас»]]\n- [ ] Оставить место следующей идее\n\n> [!tip] Контекст всегда рядом\n> Таблицы, свойства и вложения находятся прямо в заметке.\n>\n> | Фокус | Следующий шаг |\n> | --- | --- |\n> | Чёткий вопрос | Написать короткую заметку |\n> | Полезная связь | Добавить wiki-ссылку |\n\n## Источники и детали\n\nВыделение ==помогает заметить главное==. Сноски сохраняют источник рядом.[^source]\n\n[^source]: Ссылка, к которой стоит вернуться.\n`;
    await writeFile(join(vault, title + ".md"), content);
    await writeFile(
      join(vault, other + ".md"),
      en
        ? `# Project Atlas\n\nA small collection of ideas, sources and next steps.\n\n## Next step\nWrite one clear paragraph, then return to [[${title}]].\n`
        : `# Проект Атлас\n\nНебольшая коллекция идей, источников и следующих шагов.\n\n## Следующий шаг\nНаписать один ясный абзац и вернуться к [[${title}]].\n`,
    );
    await writeFile(
      join(vault, en ? "Templates/Daily note.md" : "Шаблоны/Заметка дня.md"),
      en
        ? "---\ndate: '{{date}}'\n---\n## {{title}}\n\nToday: {{date:DD.MM.YYYY}}\n\n- [ ] One useful thought\n"
        : "---\nдата: '{{date}}'\n---\n## {{title}}\n\nСегодня: {{date:DD.MM.YYYY}}\n\n- [ ] Одна полезная мысль\n",
    );
    await writeFile(
      join(vault, ".obsidian/templates.json"),
      JSON.stringify({ folder: en ? "Templates" : "Шаблоны" }),
    );
    await writeFile(
      join(data, "settings.json"),
      JSON.stringify({ lastVault: vault }),
    );
    const destination = join(root, "docs/screenshots", language);
    await mkdir(destination, { recursive: true });
    let app: RunningApp | undefined;
    try {
      app = await launch(data, join(run, "profile"), false, "ru", vaultName);
      const page = app.page;
      await page.setViewportSize({ width: 1440, height: 1150 });
      if (en) {
        await page.keyboard.press("Control+,");
        await page
          .getByRole("dialog", { name: "Настройки" })
          .getByRole("button", { name: /Язык интерфейса/ })
          .click();
        await page
          .getByRole("option", { name: "English", exact: true })
          .click();
        await page.keyboard.press("Escape");
      }
      await page.getByRole("button", { name: title, exact: true }).click();
      const mode = async (label: string) => {
        const name = en ? "Note mode" : "Режим заметки";
        await page.getByRole("button", { name, exact: true }).click();
        await page
          .getByRole("group", { name, exact: true })
          .getByRole("button", { name: label, exact: true })
          .click();
      };
      const audit = async () => {
        await expect(page.locator(".status-bar > div").last()).toContainText(
          String(content.length),
        );
        const text = await page.locator("body").innerText();
        expect(text).not.toMatch(/[A-Z]:[\\/]|\/(?:Users|home)\//i);
        const privateValues = [
          root,
          run,
          process.env.USERNAME,
          process.env.USERPROFILE,
          process.env.COMPUTERNAME,
        ].filter((value): value is string =>
          Boolean(value && value.length > 2),
        );
        for (const value of privateValues)
          expect(text.toLowerCase()).not.toContain(value.toLowerCase());
        if (en) {
          expect(text).not.toMatch(/[А-Яа-яЁё]/);
        }
      };
      await mode("Live Preview");
      await expect(
        page.getByRole("group", {
          name: en ? "Table editor" : "Редактор таблицы",
        }),
      ).toBeVisible();
      await page.mouse.move(0, 0);
      await audit();
      await page.screenshot({ path: join(destination, "workspace-dark.png") });
      await toggleTheme(page, en);
      await expect(
        page.getByRole("group", {
          name: en ? "Table editor" : "Редактор таблицы",
        }),
      ).toBeVisible();
      await page.mouse.move(0, 0);
      await audit();
      await page.screenshot({ path: join(destination, "workspace-light.png") });
      await toggleTheme(page, en);
      await mode(en ? "Reading" : "Чтение");
      await page
        .getByRole("link", {
          name: en ? "Project Atlas" : "проектом «Атлас»",
          exact: true,
        })
        .hover();
      await expect(
        page.getByRole("region", {
          name: en ? "Link preview" : "Предпросмотр ссылки",
        }),
      ).toContainText(en ? "small collection" : "коллекция");
      await audit();
      await page.screenshot({ path: join(destination, "link-preview.png") });
      await page.keyboard.press("Escape");
      await page
        .getByRole("region", { name: en ? "Note preview" : "Просмотр заметки" })
        .focus();
      await page.keyboard.press("Control+p");
      await page
        .getByRole("button", {
          name: en ? "Insert template" : "Вставить шаблон",
          exact: true,
        })
        .click();
      await expect(
        page.getByRole("button", {
          name: en ? "Daily note.md" : "Заметка дня.md",
          exact: true,
        }),
      ).toBeVisible();
      await audit();
      await page.screenshot({ path: join(destination, "templates.png") });
      await page.keyboard.press("Escape");
      await page.keyboard.press("Control+,");
      await page
        .getByRole("dialog", { name: en ? "Settings" : "Настройки" })
        .getByRole("button", {
          name: en ? "Appearance" : "Оформление",
          exact: true,
        })
        .click();
      await expect(
        page.getByRole("radio", { name: en ? "Graphite" : "Графит" }),
      ).toBeChecked();
      await page.mouse.move(0, 0);
      await audit();
      await page.screenshot({ path: join(destination, "appearance.png") });
      expect(await readFile(join(vault, title + ".md"), "utf8")).toBe(content);
    } finally {
      await stop(app);
    }
  });

test("writing workflows: folding, hover, property chips, callout tables and templates", async () => {
  test.setTimeout(60000);
  const run = await mkdtemp(join(root, ".build-cache/native-writing-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data");
  await mkdir(vault);
  await mkdir(data);
  await mkdir(join(vault, ".obsidian"));
  await mkdir(join(vault, "MyTemplates"));
  const source =
    "\uFEFF---\r\n# Keep\r\nproject: Existing\r\nidentifier: 9007199254740993\r\ntags: [one, two]\r\n---\r\n# Section\r\nSection body\r\n## Child\r\nChild text\r\n\r\n- Parent\r\n  - Child item\r\n\r\n[[Other]]\r\n\r\n> [!warning] Check\r\n> [[Other#Details|Ссылка внутри выноски]]\r\n>\r\n> | Name | Value |\r\n> | --- | --- |\r\n> | Alpha | 1 |\r\n>\r\n> > [!tip] Inner\r\n> > | Item | Number |\r\n> > | --- | --- |\r\n> > | Beta | 2 |\r\n\r\n# End\r\nTail\r\n";
  await writeFile(join(vault, "Main.md"), source);
  await writeFile(
    join(vault, "Other.md"),
    "---\ncategory: Work\n---\n## Details\nOther preview body",
  );
  const templateSettings = JSON.stringify({
    folder: "MyTemplates",
    other: true,
  });
  await writeFile(join(vault, ".obsidian/templates.json"), templateSettings);
  await writeFile(
    join(vault, "MyTemplates/Daily.markdown"),
    "---\nnewIdentifier: 9007199254740995\narea: Template\ncreated: '{{date}}'\n---\n\n## {{title}} {{date:DD.MM.YYYY}}\nAt {{time}}\n",
  );
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, join(run, "profile"), false);
    const page = app.page;
    await page.getByRole("button", { name: "Other", exact: true }).click();
    await setMode(page, "Исходник");
    let editor = page.getByRole("textbox", { name: "Markdown-редактор" });
    await editor.press("Control+End");
    await editor.pressSequentially(" UNSAVED PREVIEW");
    await page.getByRole("button", { name: "Main", exact: true }).click();
    await setMode(page, "Исходник");
    editor = page.getByRole("textbox", { name: "Markdown-редактор" });
    await editor.press("Control+End");
    await editor.press("Control+p");
    await page
      .getByRole("button", { name: "Номера строк", exact: true })
      .click();
    await page
      .locator(".editor-tab-panel:not([hidden]) .cm-lineNumbers")
      .waitFor();
    const marker = page
      .locator(
        '.editor-tab-panel:not([hidden]) .fold-toggle[data-fold-state="open"]:visible',
      )
      .first();
    const markerBounds = await marker.boundingBox();
    const numberBounds = await page
      .locator(".editor-tab-panel:not([hidden]) .cm-lineNumbers")
      .boundingBox();
    expect(markerBounds!.x).toBeGreaterThanOrEqual(
      numberBounds!.x + numberBounds!.width,
    );
    await page.screenshot({
      path: test.info().outputPath("folding-placement.png"),
    });
    await page
      .locator(
        '.editor-tab-panel:not([hidden]) .cm-foldGutter .fold-toggle[data-fold-state="open"]:visible',
      )

      .first()
      .click();
    await expect(page.locator(".cm-foldPlaceholder")).toHaveCount(1);
    await expect(page.locator(".cm-foldPlaceholder")).toHaveText("…");
    await expect(page.locator(".cm-foldPlaceholder")).toHaveCSS(
      "border-top-width",
      "0px",
    );
    await expect(page.locator(".cm-foldPlaceholder")).toHaveCSS(
      "background-color",
      "rgba(0, 0, 0, 0)",
    );
    await page
      .locator(
        '.editor-tab-panel:not([hidden]) .cm-foldGutter .fold-toggle[data-fold-state="closed"]:visible',
      )

      .first()
      .click();
    await expect(page.locator(".cm-foldPlaceholder")).toHaveCount(0);
    await setMode(page, "Live Preview");
    await page
      .locator(
        '.editor-tab-panel:not([hidden]) .fold-toggle[data-fold-state="open"]:visible',
      )
      .first()
      .click();
    await expect(page.locator(".cm-foldPlaceholder")).toHaveText("…");
    await page.screenshot({
      path: test.info().outputPath("folding-live-collapsed.png"),
    });
    await page
      .locator(
        '.editor-tab-panel:not([hidden]) .fold-toggle[data-fold-state="closed"]:visible',
      )
      .first()
      .click();
    await page
      .locator(".editor-tab-panel:not([hidden]) .live-wiki-link")
      .first()
      .hover();
    await expect(
      page.getByRole("region", { name: "Предпросмотр ссылки" }),
    ).toContainText("UNSAVED PREVIEW");
    await page
      .getByRole("region", { name: "Предпросмотр ссылки" })
      .screenshot({ path: test.info().outputPath("hover-editor.png") });
    const previewContainer = page.locator(
      ".cm-tooltip-hover:has(> .note-hover)",
    );
    await expect(previewContainer).toHaveCSS(
      "background-color",
      "rgba(0, 0, 0, 0)",
    );
    await expect(previewContainer).toHaveCSS("border-top-width", "0px");
    await previewContainer.screenshot({
      path: test.info().outputPath("hover-container.png"),
    });
    await editor.press("Escape");
    await expect(
      page.getByRole("region", { name: "Предпросмотр ссылки" }),
    ).toHaveCount(0);
    const tables = page.getByRole("group", { name: "Редактор таблицы" });
    await expect(tables).toHaveCount(2);
    await page
      .locator(".editor-tab-panel:not([hidden]) .cm-line")
      .filter({ hasText: "Section" })
      .first()
      .scrollIntoViewIfNeeded();
    await page.screenshot({
      path: test.info().outputPath("folding-live-placement.png"),
    });
    const alignment = await page
      .locator(".editor-tab-panel:not([hidden]) .cm-editor")
      .evaluate((editor) => {
        const line = [...editor.querySelectorAll(".cm-line.live-heading")].find(
          (element) => element.textContent?.includes("Section"),
        );
        if (!line) throw new Error("Missing live heading");
        const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
        let node = walker.nextNode();
        while (node && !node.textContent?.includes("Section"))
          node = walker.nextNode();
        if (!node) throw new Error("Missing heading text");
        const range = document.createRange();
        const start = node.textContent!.indexOf("Section");
        range.setStart(node, start);
        range.setEnd(node, start + 1);
        const text = range.getBoundingClientRect();
        const middle = text.top + text.height / 2;
        const icons = [...editor.querySelectorAll(".fold-toggle")]
          .map((element) => element.getBoundingClientRect())
          .filter((rect) => rect.height > 0);
        return Math.min(
          ...icons.map((rect) => Math.abs(rect.top + rect.height / 2 - middle)),
        );
      });
    expect(alignment).toBeLessThan(2);
    await page.mouse.move(0, 0);
    await page
      .getByRole("link", { name: "Ссылка внутри выноски", exact: true })
      .hover();
    await expect(
      page.getByRole("region", { name: "Предпросмотр ссылки" }),
    ).toHaveCount(1);
    await expect(
      page.getByRole("region", { name: "Предпросмотр ссылки" }),
    ).toContainText("UNSAVED PREVIEW");
    await expect(page.locator(".note-hover-title small")).toHaveText(
      "Раздел: Details",
    );
    await page
      .getByRole("region", { name: "Предпросмотр ссылки" })
      .screenshot({ path: test.info().outputPath("hover-section.png") });
    await expect(page.locator(".note-hover-content")).toHaveCSS(
      "border-left-width",
      "0px",
    );
    await page.keyboard.press("Escape");
    await expect(
      page.getByRole("region", { name: "Предпросмотр ссылки" }),
    ).toHaveCount(0);
    const alpha = tables
      .nth(0)
      .getByLabel("Строка 2, столбец 1", { exact: true });
    await alpha.fill("Alpha edited");
    await alpha.pressSequentially(" slowly", { delay: 40 });
    await expect(alpha).toBeFocused();
    await expect(alpha).toHaveValue("Alpha edited slowly");
    await tables
      .nth(1)
      .getByLabel("Строка 2, столбец 1", { exact: true })
      .fill("Beta edited");
    await tables
      .nth(0)
      .getByRole("button", { name: "Добавить строку", exact: true })
      .click();
    const newCell = tables
      .nth(0)
      .getByLabel("Строка 3, столбец 1", { exact: true });
    await expect(newCell).toBeFocused();
    await newCell.press("Control+z");
    await expect(
      tables.nth(0).getByLabel("Строка 3, столбец 1", { exact: true }),
    ).toHaveCount(0);
    await expect(
      tables.nth(0).getByLabel("Строка 2, столбец 1", { exact: true }),
    ).toBeFocused();
    await expect(
      tables.nth(1).getByLabel("Строка 2, столбец 1", { exact: true }),
    ).toHaveValue("Beta edited");
    await page.getByLabel("Имя свойства project", { exact: true }).focus();
    await expect(
      page
        .locator(".reading-callout")
        .first()
        .locator(".table-cell-preview")
        .filter({ hasText: "Alpha edited slowly" }),
    ).toBeVisible();
    await page
      .locator(".reading-callout")
      .first()
      .screenshot({ path: test.info().outputPath("callout-tables-dark.png") });
    const properties = page.getByRole("region", { name: "Свойства заметки" });
    await properties
      .getByLabel("Имя свойства project", { exact: true })
      .fill("area");
    await properties
      .getByLabel("Имя свойства project", { exact: true })
      .press("Enter");
    await expect(
      properties.getByLabel("Имя свойства area", { exact: true }),
    ).toHaveValue("area");
    await properties
      .getByRole("button", {
        name: "Удалить элемент 1 свойства tags",
        exact: true,
      })
      .click();
    await properties.getByLabel("Значение tags", { exact: true }).fill("three");
    await properties
      .getByLabel("Значение tags", { exact: true })
      .press("Enter");
    await expect(
      properties.getByLabel("Элемент 2 свойства tags", { exact: true }),
    ).toHaveValue("three");
    await properties
      .getByRole("button", { name: "Добавить свойство", exact: true })
      .click();
    await expect(page.locator('datalist option[value="category"]')).toHaveCount(
      1,
    );
    await properties.getByLabel("Имя нового свойства").fill("category");
    await expect(page.locator('datalist option[value="Work"]')).toHaveCount(1);
    await properties
      .getByRole("button", { name: "Отмена", exact: true })
      .click();
    await setMode(page, "Чтение");
    await page.getByRole("link", { name: "Other", exact: true }).hover();
    await expect(
      page.getByRole("region", { name: "Предпросмотр ссылки" }),
    ).toContainText("UNSAVED PREVIEW");
    await page.keyboard.press("Escape");
    await expect(
      page.getByRole("region", { name: "Предпросмотр ссылки" }),
    ).toHaveCount(0);
    await page.screenshot({
      path: test.info().outputPath("callouts-dark.png"),
    });
    await setMode(page, "Исходник");
    await editor.press("Control+End");
    await editor.press("Control+p");
    await page
      .getByRole("button", { name: "Вставить шаблон", exact: true })
      .click();
    const modal = page.getByRole("dialog", { name: "Шаблоны заметок" });
    await expect(modal.getByLabel("Папка шаблонов")).toHaveValue("MyTemplates");
    await modal.screenshot({
      path: test.info().outputPath("templates-dark.png"),
    });
    await modal
      .getByRole("button", { name: "Daily.markdown", exact: true })
      .click();
    await expect(modal).toHaveCount(0);
    await setMode(page, "Исходник");
    await expect(editor).toContainText("## Main");
    await expect(editor).not.toContainText("{{date");
    await expect(editor).toContainText("Existing");
    await expect(editor).toContainText("> | Alpha edited slowly | 1 |");
    await expect(editor).toContainText("> > | Beta edited | 2 |");
    expect(await readFile(join(vault, "Main.md"), "utf8")).toBe(source);
    await editor.press("Control+z");
    await expect(editor).not.toContainText("## Main");
    await editor.press("Control+y");
    await editor.press("Control+s");
    await expect
      .poll(() => readFile(join(vault, "Main.md"), "utf8"))
      .toContain("## Main");
    const saved = await readFile(join(vault, "Main.md"), "utf8");
    expect(saved).toContain("identifier: 9007199254740993");
    expect(saved).toContain("newIdentifier: 9007199254740995");
    expect(saved.startsWith("\uFEFF---\r\n")).toBe(true);
    expect(saved.replace(/\r\n/g, "")).not.toContain("\n");
    expect(
      await readFile(join(vault, ".obsidian/templates.json"), "utf8"),
    ).toBe(templateSettings);
    await editor.press("Control+p");
    await page
      .getByRole("button", { name: "Вставить шаблон", exact: true })
      .click();
    await modal.getByLabel("Имя шаблона").fill("Saved");
    await modal
      .getByRole("button", { name: "Сохранить шаблон", exact: true })
      .click();
    await expect(
      modal.getByRole("button", { name: "Saved.md", exact: true }),
    ).toBeVisible();
    expect(await readFile(join(vault, "MyTemplates/Saved.md"), "utf8")).toBe(
      saved,
    );
    await modal
      .getByRole("button", { name: "Закрыть диалог", exact: true })
      .click();
    await toggleTheme(page);
    await setMode(page, "Live Preview");
    await page
      .locator(".reading-callout")
      .first()
      .screenshot({ path: test.info().outputPath("callout-tables-light.png") });
  } finally {
    await stop(app);
  }
});

test("editor compatibility: tables, footnotes, media and passive HTML", async () => {
  const run = await mkdtemp(join(root, ".build-cache/native-editor-rich-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data");
  await mkdir(vault);
  await mkdir(data);
  const source =
    '\uFEFF# Main 😀\r\n\r\n| Name | Count |\r\n| --- | ---: |\r\n| **Zed** | 2 |\r\n| Alpha | 1 |\r\n\r\nReference[^one] and again[^one].\r\n\r\n[^one]: Footnote content.\r\n\r\n<details open>\r\n<summary>HTML details</summary>\r\n<b onclick="window.htmlExecuted=true">Safe HTML</b>\r\n<script>window.htmlExecuted=true</script>\r\n<iframe src="https://example.com/blocked"></iframe>\r\n</details>\r\n\r\nInline <u>underlined</u> text.\r\n\r\n![[sample.pdf#page=2&height=320]]\r\n\r\n![[sound.wav]]\r\n\r\n![[clip.webm]]\r\n';
  const note = join(vault, "Main.md");
  await writeFile(note, source);
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  // Two-page synthetic PDF with a complete cross-reference table.
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 5 0 R /Resources << /Font << /F1 7 0 R >> >> >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 6 0 R /Resources << /Font << /F1 7 0 R >> >> >>",
    ...["FIRST PAGE", "SECOND PAGE"].map((label) => {
      const stream = `BT /F1 20 Tf 30 100 Td (${label}) Tj ET`;
      return `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
    }),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 8\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  await writeFile(join(vault, "sample.pdf"), pdf);
  await writeFile(
    join(vault, "protected.pdf"),
    Buffer.from(
      await readFile(join(root, "tests/fixtures/protected-pdf.base64"), "utf8"),
      "base64",
    ),
  );
  const wav = Buffer.alloc(44 + 1600);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(1600, 40);
  await writeFile(join(vault, "sound.wav"), wav);
  let app: RunningApp | undefined;
  try {
    app = await launch(data, join(run, "profile"), false);
    const page = app.page;
    const errors: string[] = [];
    const externalRequests: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (request) => {
      if (request.url().includes("example.com"))
        externalRequests.push(request.url());
    });
    const clip = await page.evaluate(async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 64;
      canvas.height = 64;
      const stream = canvas.captureStream(10),
        recorder = new MediaRecorder(stream, {
          mimeType: "video/webm;codecs=vp8",
        });
      const chunks: Blob[] = [];
      const stopped = new Promise<Blob>((done) => {
        recorder.ondataavailable = (event) => chunks.push(event.data);
        recorder.onstop = () => done(new Blob(chunks, { type: "video/webm" }));
      });
      recorder.start();
      for (let frame = 0; frame < 8; frame++) {
        const brush = canvas.getContext("2d")!;
        brush.fillStyle = frame % 2 ? "#4e7256" : "#a4bea2";
        brush.fillRect(0, 0, 64, 64);
        await new Promise((done) => setTimeout(done, 80));
      }
      recorder.stop();
      const bytes = [...new Uint8Array(await (await stopped).arrayBuffer())];
      stream.getTracks().forEach((track) => track.stop());
      return bytes;
    });
    await writeFile(join(vault, "clip.webm"), Buffer.from(clip));
    await page.getByRole("button", { name: "Main", exact: true }).click();
    await setMode(page, "Live Preview");
    const tableEditor = page.getByRole("group", { name: "Редактор таблицы" });
    await expect(
      tableEditor.locator(".table-cell-preview strong").first(),
    ).toHaveText("Zed");
    await tableEditor.getByLabel("Строка 2, столбец 1").fill("Changed");
    const editedCell = tableEditor.getByLabel("Строка 2, столбец 1");
    await expect(editedCell).toBeFocused();
    await page.waitForTimeout(400);
    await expect(editedCell).toBeFocused();
    await editedCell.press("End");
    await editedCell.pressSequentially("!");
    await expect(editedCell).toHaveValue("Changed!");
    await editedCell.press("Control+z");
    await expect(editedCell).toHaveValue("Changed");
    await expect(editedCell).toBeFocused();
    await editedCell.press("Control+y");
    await expect(editedCell).toHaveValue("Changed!");
    const longCell = tableEditor.getByLabel("Строка 3, столбец 1");
    const longValue = "**Длинный текст** ".repeat(9) + "`код`";
    await longCell.fill(longValue);
    await expect
      .poll(() =>
        longCell.evaluate((element) => element.getBoundingClientRect().height),
      )
      .toBeGreaterThan(45);
    await editedCell.focus();
    await expect(
      longCell.locator("..").locator(".table-cell-preview strong").first(),
    ).toHaveText("Длинный текст");
    await expect(
      longCell.locator("..").locator(".table-cell-preview code"),
    ).toHaveText("код");
    await tableEditor
      .getByRole("button", { name: "Добавить столбец", exact: true })
      .click();
    const appendedColumn = tableEditor.getByLabel("Строка 2, столбец 3");
    await expect(appendedColumn).toBeFocused();
    await appendedColumn.press("Shift+F10");
    await expect(
      page.getByRole("menu", { name: "Действия с ячейкой" }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(appendedColumn).toBeFocused();
    await appendedColumn.click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "Удалить столбец", exact: true })
      .click();
    await expect(tableEditor.getByLabel("Строка 2, столбец 3")).toHaveCount(0);
    await editedCell.focus();
    await tableEditor
      .getByRole("button", { name: "Добавить строку", exact: true })
      .click();
    const appendedRow = tableEditor.getByLabel("Строка 4, столбец 1");
    await expect(appendedRow).toBeFocused();
    await appendedRow.fill("Inserted");
    await page.screenshot({ path: test.info().outputPath("table-dark.png") });
    expect(await readFile(note, "utf8")).toBe(source);
    await setMode(page, "Исходник");
    const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
    await expect(editor).toContainText("Changed");
    await expect(editor).toContainText("Inserted");
    await editor.press("Control+z");
    await expect(editor).not.toContainText("Inserted");
    await editor.press("Control+y");
    await editor.press("Control+s");
    await expect.poll(() => readFile(note, "utf8")).toContain("Changed");
    const saved = await readFile(note, "utf8");
    expect(saved.startsWith("\uFEFF")).toBe(true);
    expect(saved.replace(/\r\n/g, "")).not.toContain("\n");
    await setMode(page, "Чтение");
    const reading = page.getByRole("region", { name: "Просмотр заметки" });
    const refs = reading.getByRole("button", {
      name: "Перейти к сноске one",
      exact: true,
    });
    await refs.nth(1).click();
    await expect(reading.locator(".reading-footnote")).toBeFocused();
    await reading
      .getByRole("button", { name: "Вернуться из сноски one", exact: true })
      .click();
    await expect(refs.nth(1)).toBeFocused();
    await expect(
      reading.locator(".reading-document > details summary"),
    ).toHaveText("HTML details");
    await expect(reading.locator(".reading-document > details b")).toHaveText(
      "Safe HTML",
    );
    await expect(reading.locator("u")).toHaveText("underlined");
    await expect(
      reading.getByRole("cell", { name: "2", exact: true }),
    ).toHaveCSS("text-align", "right");
    await expect(reading.locator("script,iframe,[onclick]")).toHaveCount(0);
    expect(
      await page.evaluate(() => Object.hasOwn(window, "htmlExecuted")),
    ).toBe(false);
    await reading
      .locator(".reading-document > details")
      .scrollIntoViewIfNeeded();
    await page.screenshot({
      path: test.info().outputPath("html-footnotes-dark.png"),
    });
    await reading
      .getByRole("button", { name: "Показать PDF", exact: true })
      .click();
    await expect(reading.locator(".pdf-view")).toContainText("2 / 2");
    await expect(reading.locator(".pdf-view [role=status]")).toHaveCount(0);
    await expect(reading.locator(".textLayer")).toContainText("SECOND PAGE");
    await reading.getByRole("textbox", { name: "Поиск в PDF" }).fill("FIRST");
    await expect(reading.locator(".pdf-view")).toContainText("1 / 2");
    await expect(reading.locator(".textLayer mark")).toHaveText("FIRST");
    await reading.getByRole("textbox", { name: "Поиск в PDF" }).fill("");
    await reading
      .getByRole("button", { name: "Следующая страница", exact: true })
      .click();
    await expect(reading.locator(".pdf-view [role=status]")).toHaveCount(0);
    await reading
      .locator(".pdf-pages")
      .screenshot({ path: test.info().outputPath("pdf-text-layer.png") });
    expect(
      await reading.locator("canvas").evaluate((canvas) => {
        const image = (canvas as HTMLCanvasElement)
          .getContext("2d")!
          .getImageData(0, 0, 300, 200).data;
        return image.some((value, index) => index % 4 !== 3 && value < 100);
      }),
    ).toBe(true);
    await reading
      .getByRole("button", { name: "Предыдущая страница", exact: true })
      .click();
    await expect(reading.locator(".pdf-view")).toContainText("1 / 2");
    await setMode(page, "Исходник");
    const pdfEditor = page.getByRole("textbox", { name: "Markdown-редактор" });
    await pdfEditor.press("Control+End");
    await pdfEditor.pressSequentially("\n\n![[protected.pdf]]\n");
    await setMode(page, "Чтение");
    await reading
      .getByRole("button", { name: "Показать PDF", exact: true })
      .last()
      .click();
    await reading.getByLabel("Пароль PDF").fill("wrong");
    await reading
      .getByRole("button", { name: "Открыть PDF", exact: true })
      .click();
    await expect(reading.getByRole("alert")).toContainText("Неверный пароль");
    await reading.getByLabel("Пароль PDF").fill("test-password");
    await reading
      .getByRole("button", { name: "Открыть PDF", exact: true })
      .click();
    await expect(reading.getByLabel("Пароль PDF")).toHaveCount(0);
    await reading.getByText("Аннотации страницы (1)", { exact: true }).click();
    await expect(reading.locator(".pdf-note")).toContainText(
      "Synthetic PDF annotation",
    );
    await expect
      .poll(() =>
        reading
          .locator("audio")
          .evaluate((element) => (element as HTMLAudioElement).readyState),
      )
      .toBeGreaterThan(0);
    await reading.locator("audio").evaluate((element) => {
      const audio = element as HTMLAudioElement;
      audio.muted = true;
    });
    await reading
      .getByRole("button", { name: "Воспроизвести", exact: true })
      .click();
    await expect
      .poll(() =>
        reading
          .locator("audio")
          .evaluate((element) => (element as HTMLAudioElement).currentTime),
      )
      .toBeGreaterThan(0);
    await reading.locator(".media-video").scrollIntoViewIfNeeded();
    await expect
      .poll(() =>
        reading
          .locator("video")
          .evaluate((element) => (element as HTMLVideoElement).readyState),
      )
      .toBeGreaterThan(0);
    await reading.locator("video").evaluate(async (element) => {
      const video = element as HTMLVideoElement;
      video.muted = true;
      await video.play();
      video.pause();
    });
    await page.screenshot({
      path: test.info().outputPath("media-html-dark.png"),
    });
    await toggleTheme(page);
    await page.setViewportSize({ width: 900, height: 650 });
    await page.evaluate(
      () =>
        new Promise((done) =>
          requestAnimationFrame(() => requestAnimationFrame(done)),
        ),
    );
    await page.screenshot({
      path: test.info().outputPath("media-html-light-narrow.png"),
    });
    await setMode(page, "Live Preview");
    await expect(tableEditor).toBeVisible();
    const headingCell = tableEditor.getByLabel("Строка 1, столбец 2");
    await headingCell.fill(
      "Очень длинный заголовок, который занимает несколько строк в таблице",
    );
    await tableEditor.getByLabel("Строка 2, столбец 1").focus();
    await expect(
      headingCell.locator("..").locator(".table-cell-preview"),
    ).toContainText("Очень длинный заголовок");
    const headerBackgrounds = await tableEditor
      .locator("tr:first-child td")
      .evaluateAll((cells) =>
        cells.map((cell) => getComputedStyle(cell).backgroundColor),
      );
    expect(headerBackgrounds[0]).toBe(headerBackgrounds[1]);
    expect(headerBackgrounds[0]).not.toBe("rgba(0, 0, 0, 0)");
    await expect(
      page.getByRole("button", { name: "Изменить таблицу", exact: true }),
    ).toHaveCount(0);
    await page.screenshot({
      path: test.info().outputPath("table-light-narrow.png"),
    });
    await page.setViewportSize({ width: 700, height: 650 });
    const tableGrid = tableEditor.locator(".table-editor-grid");
    await tableEditor.getByLabel("Строка 1, столбец 1").focus();
    for (let i = 0; i < 5; i++) {
      await tableEditor
        .getByRole("button", { name: "Добавить столбец", exact: true })
        .click();
    }
    const wideCell = tableEditor.getByLabel("Строка 1, столбец 7");
    await expect(wideCell).toBeFocused();
    await wideCell.fill("Новый столбец");
    const widths = await tableGrid.evaluate((grid) => {
      const content = grid.closest(".cm-content")!.getBoundingClientRect();
      const bounds = grid.getBoundingClientRect();
      const cell = grid
        .querySelector<HTMLTextAreaElement>(
          'textarea[data-row="0"][data-column="6"]',
        )!
        .getBoundingClientRect();
      return {
        left: bounds.left,
        right: bounds.right,
        contentLeft: content.left,
        contentRight: content.right,
        client: grid.clientWidth,
        scroll: grid.scrollWidth,
        cellLeft: cell.left,
        cellRight: cell.right,
      };
    });
    expect(widths.left).toBeGreaterThanOrEqual(widths.contentLeft - 1);
    expect(widths.right).toBeLessThanOrEqual(widths.contentRight + 1);
    expect(widths.scroll).toBeGreaterThan(widths.client);
    expect(widths.cellLeft).toBeGreaterThanOrEqual(widths.left - 1);
    expect(widths.cellRight).toBeLessThanOrEqual(widths.right + 1);
    await page.screenshot({
      path: test.info().outputPath("table-wide-narrow.png"),
    });
    await expect(
      page.locator('.live-block-preview[data-live-kind="literalHtml"] details'),
    ).toBeVisible();
    const liveRefs = page.getByRole("button", {
      name: "Перейти к сноске one",
      exact: true,
    });
    await liveRefs.nth(1).click();
    await expect(editor.locator(".cm-activeLine")).toContainText("[^one]:");
    expect(externalRequests).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await stop(app);
  }
});

test("Obsidian inline footnotes, property types and explicit external media", async () => {
  const run = await mkdtemp(join(root, ".build-cache/native-compat-details-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data");
  await mkdir(join(vault, ".obsidian"), { recursive: true });
  await mkdir(data);
  const settings = '{"types":{"created":"datetime","project":"text"}}';
  await writeFile(join(vault, ".obsidian", "types.json"), settings);
  const source =
    "\uFEFF---\r\ncreated: 2026-10-28T14:30:12.123+03:00\r\nproject: Example\r\n---\r\n# Main\r\n\r\nТекст ^[Встроенная **сноска**] и ещё ^[Вторая].\r\n\r\n![Локальный адрес](http://127.0.0.1:12345/image.png)\r\n";
  const note = join(vault, "Main.md");
  await writeFile(note, source);
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, join(run, "profile"), false);
    const page = app.page;
    await page.getByRole("button", { name: "Main", exact: true }).click();
    await setMode(page, "Чтение");
    const reading = page.getByRole("region", { name: "Просмотр заметки" });
    const footnote = reading.getByRole("button", {
      name: "Показать встроенную сноску 1",
      exact: true,
    });
    await footnote.click();
    await expect(reading.getByRole("note")).toContainText("Встроенная сноска");
    await expect(reading.getByRole("note").locator("strong")).toHaveText(
      "сноска",
    );
    await expect(reading.locator("img")).toHaveCount(0);
    await reading
      .getByRole("button", { name: "Загрузить изображение", exact: true })
      .click();
    await expect(reading.getByRole("alert")).toBeVisible();
    const properties = page.getByRole("region", { name: "Свойства заметки" });
    const created = properties.getByLabel("Значение created");
    await expect(created).toHaveValue("2026-10-28T14:30:12.123+03:00");
    await created.fill("2026-10-28T15:40:12.456+03:00");
    expect(await readFile(note, "utf8")).toBe(source);
    await page.keyboard.press("Control+s");
    await expect
      .poll(() => readFile(note, "utf8"))
      .toContain("2026-10-28T15:40:12.456+03:00");
    expect(await readFile(join(vault, ".obsidian", "types.json"), "utf8")).toBe(
      settings,
    );
  } finally {
    await stop(app);
  }
});

test("nested tables: quote prefixes and list indentation survive editing and undo", async () => {
  const run = await mkdtemp(join(root, ".build-cache/native-nested-tables-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data");
  await mkdir(vault);
  await mkdir(data);
  const source =
    "\uFEFF# Nested\r\n\r\n> | A | B |\r\n>  | --- | --- |\r\n> | Old | 2 |\r\n\r\n- Item\r\n\r\n  | X | Y |\r\n  | --- | --- |\r\n  | Before | 9 |\r\n\r\nTail remains unchanged.\r\n";
  const note = join(vault, "Nested.md");
  await writeFile(note, source);
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, join(run, "profile"), false);
    const page = app.page;
    await page.getByRole("button", { name: "Nested", exact: true }).click();
    await setMode(page, "Live Preview");
    const tables = page.getByRole("group", {
      name: "Редактор таблицы",
      exact: true,
    });
    await expect(tables).toHaveCount(2);
    const quote = tables.nth(0),
      list = tables.nth(1);
    const value = quote.getByLabel("Строка 2, столбец 1");
    await value.fill("New");
    await value.press("Control+z");
    await expect(value).toHaveValue("Old");
    await value.press("Control+y");
    await expect(value).toHaveValue("New");
    await quote
      .getByRole("button", { name: "Добавить строку", exact: true })
      .click();
    await quote.getByLabel("Строка 3, столбец 1").fill("Extra");
    const listValue = list.getByLabel("Строка 2, столбец 1");
    await listValue.fill("Done");
    expect(await readFile(note, "utf8")).toBe(source);
    await listValue.press("Control+s");
    const expected = source
      .replace("> | Old | 2 |", "> | New | 2 |\r\n> | Extra |  |")
      .replace("  | Before | 9 |", "  | Done | 9 |");
    await expect.poll(() => readFile(note, "utf8")).toBe(expected);
  } finally {
    await stop(app);
  }
});

test("note properties: inline edits, drafts, undo, preservation and explicit save", async () => {
  const run = await mkdtemp(join(root, ".build-cache/native-properties-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data");
  await mkdir(vault);
  await mkdir(data);
  const source =
    "\uFEFF---\r\n# Keep comment\r\ntitle: 'Old' # title note\r\ncount: 1\r\ndone: false\r\ndue: 2026-10-27\r\ntags: [old]\r\naliases: [Old Alias]\r\nplugin:\r\n  nested: {keep: true}\r\n---\r\n# Body 😀\r\nOriginal text\r\n";
  await writeFile(join(vault, "Main.md"), source);
  await writeFile(join(vault, "Other.md"), "Plain body");
  await writeFile(join(vault, "Broken.md"), "---\nbad: [oops\n---\nBody");
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, join(run, "profile"), false);
    const page = app.page;
    await page.getByRole("button", { name: "Main", exact: true }).click();
    await setMode(page, "Live Preview");
    const visualProperties = page.getByRole("region", {
      name: "Свойства заметки",
    });
    const firstEditor = page.getByRole("textbox", {
      name: "Markdown-редактор",
    });
    await expect(visualProperties).toBeVisible();
    await firstEditor.press("Control+Home");
    await expect(firstEditor).toContainText("Keep comment");
    await expect(visualProperties).toHaveCount(0);
    await firstEditor.press("Control+End");
    await expect(visualProperties).toBeVisible();
    await setMode(page, "Исходник");
    const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
    await editor.press("Control+End");
    await editor.pressSequentially("Unsaved body");
    await setMode(page, "Live Preview");
    const properties = page.getByRole("region", { name: "Свойства заметки" });
    await expect(properties).toBeVisible();
    await expect(page.locator(".inspector .inline-properties")).toHaveCount(0);
    const title = properties.getByLabel("Значение title");
    await title.fill("Draft title");
    await expect(title).toHaveValue("Draft title");
    expect(await readFile(join(vault, "Main.md"), "utf8")).toBe(source);
    await title.press("Control+z");
    await expect(title).toHaveValue("Old");
    await title.press("Control+y");
    await expect(title).toHaveValue("Draft title");
    await properties.getByLabel("Значение count").fill("не число");
    await expect(properties.getByRole("alert")).toContainText("Введите число");
    await setMode(page, "Исходник");
    await setMode(page, "Live Preview");
    await expect(properties.getByLabel("Значение count")).toHaveValue(
      "не число",
    );
    await properties.getByLabel("Значение count").fill("2.5");
    await properties.getByLabel("Значение done").check();
    await properties
      .getByRole("button", {
        name: "Удалить элемент 1 свойства aliases",
        exact: true,
      })
      .click();
    await properties.getByLabel("Значение aliases", { exact: true }).fill("ИИ");
    await properties
      .getByLabel("Значение aliases", { exact: true })
      .press("Enter");
    await properties
      .getByLabel("Значение aliases", { exact: true })
      .fill("First, Last");
    await properties
      .getByLabel("Значение aliases", { exact: true })
      .press("Enter");
    await properties
      .getByRole("button", {
        name: "Удалить элемент 1 свойства tags",
        exact: true,
      })
      .click();
    await properties
      .getByLabel("Значение tags", { exact: true })
      .fill("#работа");
    await properties
      .getByLabel("Значение tags", { exact: true })
      .press("Enter");
    await properties
      .getByLabel("Значение tags", { exact: true })
      .fill("project/test");
    await properties
      .getByLabel("Значение tags", { exact: true })
      .press("Enter");
    await properties
      .getByRole("button", { name: "Удалить свойство due" })
      .click();
    await expect(properties.getByLabel("Значение due")).toHaveCount(0);
    await properties
      .getByRole("button", { name: "Добавить свойство", exact: true })
      .click();
    await properties.getByLabel("Имя нового свойства").fill("custom: key");
    await properties.getByLabel("Значение нового свойства").fill("true");
    await page.screenshot({
      path: test.info().outputPath("properties-add-dark.png"),
    });
    await properties
      .getByRole("button", { name: "Тип нового свойства" })
      .click();
    await expect(
      page.getByRole("menu", { name: "Тип нового свойства" }),
    ).toBeVisible();
    await page.screenshot({
      path: test.info().outputPath("properties-type-menu-dark.png"),
    });
    await page.keyboard.press("Escape");
    await properties
      .getByRole("button", { name: "Добавить", exact: true })
      .click();
    await expect(properties.getByLabel("Значение custom: key")).toHaveValue(
      "true",
    );
    await setMode(page, "Чтение");
    const readingTitle = properties.getByLabel("Значение title");
    await readingTitle.focus();
    await readingTitle.press("End");
    await readingTitle.pressSequentially(" XYZ", { delay: 30 });
    await expect(readingTitle).toHaveValue("Draft title XYZ");
    await readingTitle.press("Control+z");
    await expect(readingTitle).toHaveValue("Draft title XY");
    await readingTitle.press("Control+y");
    await expect(readingTitle).toHaveValue("Draft title XYZ");
    await setMode(page, "Live Preview");
    await expect(properties.getByLabel("Значение title")).toHaveValue(
      "Draft title XYZ",
    );
    await page.screenshot({
      path: test.info().outputPath("properties-inline-dark.png"),
    });
    await toggleTheme(page);
    await page.setViewportSize({ width: 900, height: 650 });
    await page.screenshot({
      path: test.info().outputPath("properties-inline-light.png"),
    });
    await properties.getByRole("button", { name: /Сложное значение/ }).click();
    await expect(editor).toContainText("plugin:");
    await expect(editor).toContainText("nested: {keep: true}");
    await expect(editor).toContainText("# Keep comment");
    expect(await readFile(join(vault, "Main.md"), "utf8")).toBe(source);
    await editor.press("Control+s");
    await expect
      .poll(() => readFile(join(vault, "Main.md"), "utf8"))
      .toContain('title: "Draft title XYZ" # title note');
    const saved = await readFile(join(vault, "Main.md"), "utf8");
    expect(saved.startsWith("\uFEFF---\r\n")).toBe(true);
    expect(saved.replace(/\r\n/g, "")).not.toContain("\n");
    expect(saved).toContain("plugin:\r\n  nested: {keep: true}\r\n");
    expect(saved).toContain("Unsaved body");
    expect(saved).toContain('aliases: ["ИИ","First, Last"]');
    expect(saved).toContain("count: 2.5");
    expect(saved).toContain("done: true");
    expect(saved).not.toContain("due:");
    await page.getByRole("button", { name: "Other", exact: true }).click();
    await setMode(page, "Live Preview");
    await properties
      .getByRole("button", { name: "Добавить свойство", exact: true })
      .click();
    await properties.getByLabel("Имя нового свойства").fill("due");
    await properties
      .getByRole("button", { name: "Тип нового свойства" })
      .click();
    await page
      .getByRole("menuitemcheckbox", { name: "Дата", exact: true })
      .click();
    await properties.getByLabel("Значение нового свойства").fill("2028-02-29");
    await page.screenshot({
      path: test.info().outputPath("properties-add-light-narrow.png"),
    });
    await setMode(page, "Исходник");
    await setMode(page, "Live Preview");
    await expect(properties.getByLabel("Имя нового свойства")).toHaveValue(
      "due",
    );
    await expect(properties.getByLabel("Значение нового свойства")).toHaveValue(
      "2028-02-29",
    );
    await properties
      .getByRole("button", { name: "Добавить", exact: true })
      .click();
    await expect(properties.getByLabel("Значение due")).toHaveValue(
      "2028-02-29",
    );
    await properties.getByRole("button", { name: "Тип свойства due" }).click();
    await page
      .getByRole("menuitemcheckbox", { name: "Текст", exact: true })
      .click();
    await expect(properties.getByLabel("Значение due")).toHaveAttribute(
      "type",
      "text",
    );
    await expect
      .poll(
        async () =>
          JSON.parse(
            await readFile(join(vault, ".obsidian/types.json"), "utf8"),
          ).types.due,
      )
      .toBe("text");
    expect(await readFile(join(vault, "Other.md"), "utf8")).toBe("Plain body");
    await properties.getByLabel("Значение due").press("Control+s");
    await expect
      .poll(() => readFile(join(vault, "Other.md"), "utf8"))
      .toContain("2028-02-29");
    await page.getByRole("button", { name: "Broken", exact: true }).click();
    await expect(properties.getByRole("alert")).toContainText("исходнике");
  } finally {
    await stop(app);
  }
});

test("YAML aliases: navigation, embeds, duplicate suggestions and portable insertion", async () => {
  const run = await mkdtemp(join(root, ".build-cache/native-aliases-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data");
  await mkdir(join(vault, "Notes"), { recursive: true });
  await mkdir(data);
  const source =
    "\uFEFF---\r\naliases: [ИИ, Общий]\r\n---\r\n# Topic\r\n\r\n## Раздел\r\nТекст назначения ^block\r\n";
  const main =
    "# Main\n\n[[ИИ#Раздел|Открыть раздел]]\n\n![[ИИ#^block|Фрагмент]]\n";
  await writeFile(join(vault, "Notes", "Topic.md"), source);
  await writeFile(join(vault, "Other.md"), "---\naliases: [Общий]\n---\nOther");
  await writeFile(join(vault, "Main.md"), main);
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, join(run, "profile"), false);
    const page = app.page;
    await page.getByRole("button", { name: "Main", exact: true }).click();
    await setMode(page, "Чтение");
    await expect(
      page.getByRole("region", {
        name: "Встроенная заметка: Фрагмент",
        exact: true,
      }),
    ).toContainText("Текст назначения");
    await page
      .getByRole("link", { name: "Открыть раздел", exact: true })
      .click();
    await expect(
      page.getByRole("tab", { name: "Topic", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await page.getByRole("tab", { name: "Main", exact: true }).click();
    await setMode(page, "Исходник");
    const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
    await editor.press("Control+End");
    await editor.press("Enter");
    await editor.pressSequentially("[[Общ");
    const popup = page.locator(".cm-tooltip-autocomplete");
    await expect(popup.getByRole("option")).toHaveCount(2);
    await expect(popup).toContainText("→ Notes/Topic.md");
    await expect(popup).toContainText("→ Other.md");
    await page.mouse.move(10, 10);
    await page.screenshot({ path: test.info().outputPath("aliases-dark.png") });
    await toggleTheme(page);
    await expect(popup).toBeHidden();
    await editor.press("Control+Space");
    await expect(popup.getByRole("option")).toHaveCount(2);
    await page.screenshot({
      path: test.info().outputPath("aliases-light.png"),
    });
    await popup
      .getByRole("option")
      .filter({ hasText: "→ Notes/Topic.md" })
      .click();
    await expect(editor.locator(".cm-line").last()).toHaveText(
      "[[Notes/Topic|Общий]]",
    );
    await editor.press("Control+z");
    await expect(editor.locator(".cm-line").last()).toHaveText("[[Общ]]");
    expect(await readFile(join(vault, "Main.md"), "utf8")).toBe(main);
    expect(await readFile(join(vault, "Notes", "Topic.md"), "utf8")).toBe(
      source,
    );
    await writeFile(
      join(vault, "Notes", "Topic.md"),
      source.replace("ИИ, Общий", "ИИ, Общий, Новый псевдоним"),
    );
    await editor.press("Escape");
    await editor.press("End");
    await editor.press("Enter");
    await editor.pressSequentially("[[Новый");
    await expect(async () => {
      await editor.press("Control+Space");
      await expect(popup).toContainText("Новый псевдоним");
    }).toPass();
  } finally {
    await stop(app);
  }
});

test("note embeds: fragments, live buffers, source links, relative assets and cycles", async () => {
  const run = await mkdtemp(join(root, ".build-cache/native-note-embeds-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data");
  await mkdir(join(vault, "Notes", "Assets"), { recursive: true });
  await mkdir(data);
  const source =
    "\uFEFF# Источник\r\nПредисловие\r\n\r\n## Раздел\r\nВыбранный текст\r\n\r\n### Дочерний\r\nДетали\r\n\r\n## Следующий\r\nДругой раздел\r\n\r\nАбзац блока ^block\r\n\r\n[К соседней](./Sibling.md)\r\n\r\n![Схема](Assets/Pic.png)\r\n\r\n![[../Main]]\r\n";
  const main =
    "# Главное\r\n\r\n![[Notes/Source#Раздел|Выдержка]]\r\n\r\n![[Notes/Source#^block|Блок]]\r\n\r\n![[Notes/Source|Полная заметка]]\r\n\r\n![Markdown](Notes/Source.md#Раздел)\r\n\r\n![[Missing]]\r\n";
  await writeFile(join(vault, "Notes", "Source.md"), source);
  await writeFile(
    join(vault, "Notes", "Sibling.md"),
    "Правильная соседняя заметка",
  );
  await writeFile(join(vault, "Main.md"), main);
  await writeFile(
    join(vault, "Notes", "Assets", "Pic.png"),
    await readFile(join(root, "src-tauri/icons/icon.png")),
  );
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, join(run, "profile"), false);
    const page = app.page;
    await page.getByRole("button", { name: "Main", exact: true }).click();
    await setMode(page, "Чтение");
    const excerpt = page.getByRole("region", {
      name: "Встроенная заметка: Выдержка",
      exact: true,
    });
    const block = page.getByRole("region", {
      name: "Встроенная заметка: Блок",
      exact: true,
    });
    const full = page.getByRole("region", {
      name: "Встроенная заметка: Полная заметка",
      exact: true,
    });
    await expect(excerpt).toContainText("Выбранный текст");
    await expect(excerpt).toContainText("Детали");
    await expect(excerpt).not.toContainText("Другой раздел");
    await expect(block).toContainText("Абзац блока");
    await expect(block).not.toContainText("^block");
    await expect(
      page.getByRole("region", {
        name: "Встроенная заметка: Markdown",
        exact: true,
      }),
    ).toContainText("Выбранный текст");
    await expect(full).toContainText("Предисловие");
    await expect(full).toContainText("Циклическое встраивание");
    await full.locator(".reading-image").scrollIntoViewIfNeeded();
    await expect(full.locator("img")).toBeVisible();
    await expect(page.getByText(/Заметка не найдена/)).toBeVisible();
    await full.getByRole("link", { name: "К соседней", exact: true }).click();
    await setMode(page, "Чтение");
    await expect(
      page.getByRole("region", { name: "Просмотр заметки" }),
    ).toContainText("Правильная соседняя заметка");
    await page.getByRole("tab", { name: "Main", exact: true }).click();
    await excerpt
      .getByRole("button", { name: "Открыть оригинал: Выдержка", exact: true })
      .click();
    await setMode(page, "Исходник");
    const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
    // Append through ordinary editor input, leaving the original file untouched.
    await editor.press("Control+End");
    await editor.press("Enter");
    await editor.pressSequentially("Несохранённый текст");
    await page.getByRole("tab", { name: "Main", exact: true }).click();
    await setMode(page, "Чтение");
    await expect(full).toContainText("Несохранённый текст");
    expect(await readFile(join(vault, "Notes", "Source.md"), "utf8")).toBe(
      source,
    );
    await setMode(page, "Live Preview");
    await expect(
      page
        .locator(".live-block-preview .note-transclusion")
        .filter({ hasText: "Несохранённый текст" }),
    ).toBeVisible();
    await expect(
      editor
        .locator(".cm-line")
        .filter({ hasText: "![[Notes/Source#Раздел|Выдержка]]" }),
    ).toBeVisible();
    await page.mouse.move(10, 10);
    await page.screenshot({
      path: test.info().outputPath("note-embeds-live.png"),
    });
    await setMode(page, "Исходник");
    await expect(editor).toContainText("![[Notes/Source#Раздел|Выдержка]]");
    expect(await readFile(join(vault, "Main.md"), "utf8")).toBe(main);
  } finally {
    await stop(app);
  }
});

test("Obsidian syntax: comments, highlights, callouts and undoable tasks", async () => {
  const run = await mkdtemp(join(root, ".build-cache/native-obsidian-syntax-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data");
  await mkdir(vault);
  await mkdir(data);
  const content =
    "# Совместимость 😀\r\n\r\n==Важный **текст**==\r\n\r\n%%Секрет [[Скрытая]] #hidden%%\r\n\r\n> [!warning]- **Внимание**\r\n> Содержимое выноски\r\n\r\n- [ ] Проверить\r\n";
  const note = join(vault, "Заметка.md");
  await writeFile(note, content);
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, join(run, "profile"), false);
    const page = app.page;
    await page.getByRole("button", { name: "Заметка", exact: true }).click();
    await setMode(page, "Чтение");
    const reading = page.getByRole("region", { name: "Просмотр заметки" });
    await expect(reading.locator("mark")).toHaveText("Важный текст");
    await expect(reading.locator("mark strong")).toHaveText("текст");
    await expect(reading).not.toContainText("Секрет");
    const callout = reading.locator("details.reading-callout");
    await expect(callout).not.toHaveAttribute("open");
    await callout.locator("summary").click();
    await expect(callout).toContainText("Содержимое выноски");
    // The checkbox is controlled by an asynchronously rendered Markdown preview.
    await expect(reading.getByRole("checkbox")).not.toBeChecked();
    await reading.getByRole("checkbox").click();
    await expect(reading.getByRole("checkbox")).toBeChecked();
    expect(await readFile(note, "utf8")).toBe(content);
    await setMode(page, "Исходник");
    const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
    await expect(editor).toContainText("[x]");
    await editor.press("Control+z");
    await expect(editor).toContainText("[ ]");
    await setMode(page, "Live Preview");
    await expect(
      page.locator('.live-inline-preview[data-live-kind="highlight"] mark'),
    ).toHaveText("Важный текст");
    await expect(
      page.locator('.live-block-preview[data-live-kind="callout"]'),
    ).toBeVisible();
    await page
      .locator('.live-inline-preview[data-live-kind="task"] input')
      .click({ noWaitAfter: true });
    await expect(
      page.locator('.live-inline-preview[data-live-kind="task"] input'),
    ).toBeChecked();
    await setMode(page, "Исходник");
    await expect(editor).toContainText("[x]");
    await editor.press("Control+s");
    await expect
      .poll(() => readFile(note, "utf8"))
      .toBe(content.replace("[ ]", "[x]"));
    await setMode(page, "Чтение");
    await expect(reading.getByRole("checkbox")).toBeChecked();
    await page.screenshot({
      path: test.info().outputPath("obsidian-syntax-dark.png"),
    });
    await toggleTheme(page);
    await page.screenshot({
      path: test.info().outputPath("obsidian-syntax-light.png"),
    });
  } finally {
    await stop(app);
  }
});

test("live attachments: source paths stay above all cards while typing and selecting", async () => {
  const run = await mkdtemp(
    join(root, ".build-cache/native-live-attachments-"),
  );
  const vault = join(run, "Native-MVP"),
    data = join(run, "data");
  await mkdir(join(vault, "Media"), { recursive: true });
  await mkdir(data);
  for (const name of ["Report.pdf", "Sound.wav", "Data.csv", "Archive.zip"])
    await writeFile(join(vault, "Media", name), "test attachment");
  await writeFile(join(vault, "Other.md"), "Other note");
  const examples = [
    ["![[Media/Report.pdf|Отчёт]]", "Report.pdf"],
    ["![Звук](Media/Sound.wav)", "Sound.wav"],
    ["![[Media/Data.csv]]", "Media/Data.csv"],
    ["![[Media/Archive.zip]]", "Media/Archive.zip"],
    ["![[Other]]", "Other"],
  ];
  await writeFile(
    join(vault, "Заметка.md"),
    examples.map(([source]) => source).join("\n\n") + "\n",
  );
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, join(run, "profile"), false);
    const page = app.page;
    await page.getByRole("button", { name: "Заметка", exact: true }).click();
    await setMode(page, "Live Preview");
    const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
    await expect(
      page.locator(".live-block-preview[data-source-visible]"),
    ).toHaveCount(5);
    for (const [source, label] of examples) {
      const line = editor.locator(".cm-line").filter({ hasText: source });
      const preview = page
        .locator(".live-block-preview")
        .filter({ hasText: label });
      await expect(line).toBeVisible();
      await expect(preview).toBeVisible();
      const bounds = (await line.boundingBox())!;
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(
        (await preview.boundingBox())!.y,
      );
    }
    const report = page
      .locator(".live-block-preview .local-media.media-pdf")
      .filter({ hasText: "Report.pdf" });
    await report.evaluate((button) =>
      button.setAttribute("data-edit-check", "persistent"),
    );
    await editor.press("Control+Home");
    await editor.press("End");
    await editor.press("ArrowLeft");
    await editor.press("ArrowLeft");
    for (const character of " дополнение") {
      await editor.pressSequentially(character);
      await expect(
        page.locator('[data-edit-check="persistent"]'),
      ).toBeVisible();
    }
    await expect(editor).toContainText(
      "![[Media/Report.pdf|Отчёт дополнение]]",
    );
    await editor.press("Control+a");
    await expect(
      page.locator(".live-block-preview[data-source-visible]"),
    ).toHaveCount(5);
    await page.screenshot({
      path: test.info().outputPath("live-attachment-sources.png"),
    });
  } finally {
    await stop(app);
  }
});

test("attachment sidebar: unique files, live aliases, note-only outgoing links and opening image tabs", async () => {
  const run = await mkdtemp(
    join(root, ".build-cache/native-attachment-sidebar-"),
  );
  const vault = join(run, "Native-MVP"),
    data = join(run, "data");
  await mkdir(vault);
  await mkdir(data);
  await writeFile(
    join(vault, "Photo.png"),
    await readFile(join(root, "src-tauri/icons/icon.png")),
  );
  await writeFile(join(vault, "Report.pdf"), "%PDF-1.4\nfixture");
  await writeFile(
    join(vault, "Other.md"),
    "Other note\n[[Список]]\n[[Список|Обратно]]\n",
  );
  const source =
    "![[Photo.png|Моя подпись|64]]\n\n![[Photo.png|Другая подпись|64]]\n\n![Markdown](Photo.png)\n\n![[Report.pdf]]\n\n[[Other]] [[Other|Other alias]] [[./Other.md|Ещё имя]]\n";
  await writeFile(join(vault, "Список.md"), source);
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, join(run, "profile"), true);
    const page = app.page;
    await page.getByRole("button", { name: "Список", exact: true }).click();
    const attachments = page.locator(".note-attachments");
    await expect(attachments.locator(".attachment-link")).toHaveCount(2);
    await expect(
      attachments.getByRole("button", {
        name: "Вложение: Моя подпись",
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      attachments.getByRole("button", {
        name: "Вложение: Report.pdf",
        exact: true,
      }),
    ).toBeVisible();
    const outgoing = page.locator(".relations-section").filter({
      has: page.locator("summary").filter({ hasText: "Исходящие ссылки" }),
    });
    await expect(outgoing.locator(".relation-link")).toHaveCount(1);
    await expect(outgoing.locator(".relation-link")).toContainText("Other");
    await expect(outgoing.locator(".relation-repeat-count")).toHaveText("×3");
    const incoming = page.locator(".relations-section").filter({
      has: page.locator("summary").filter({ hasText: "Обратные ссылки" }),
    });
    await expect(incoming.locator(".relation-link")).toHaveCount(1);
    await expect(incoming.locator(".relation-repeat-count")).toHaveText("×2");
    await setMode(page, "Исходник");
    const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
    await editor.press("Control+Home");
    await editor.press("Shift+End");
    await editor.pressSequentially("![[Photo.png|Изменённая подпись|64]]");
    await expect(
      attachments.getByRole("button", {
        name: "Вложение: Изменённая подпись",
        exact: true,
      }),
    ).toBeVisible();
    await expect(attachments.locator(".attachment-link")).toHaveCount(2);
    expect(await readFile(join(vault, "Список.md"), "utf8")).toBe(source);
    await attachments.locator("summary").click();
    await expect(
      attachments.locator(".attachment-link").first(),
    ).not.toBeVisible();
    await attachments.locator("summary").click();
    await page.screenshot({
      path: test.info().outputPath("attachment-sidebar.png"),
    });
    await attachments
      .getByRole("button", {
        name: "Вложение: Изменённая подпись",
        exact: true,
      })
      .click();
    await expect(
      page.getByRole("tab", { name: "Photo.png", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    expect(
      (await readdir(vault)).filter((name) => name.endsWith(".png.md")),
    ).toEqual([]);
  } finally {
    await stop(app);
  }
});

test("Obsidian vault: paste/drop attachments, preserve config and CRLF, preview short names and use Markdown links", async () => {
  const run = await mkdtemp(join(root, ".build-cache/native-attachments-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data");
  await mkdir(join(vault, "Notes"), { recursive: true });
  await mkdir(join(vault, "Media"));
  await mkdir(join(vault, ".obsidian"));
  await mkdir(data);
  const png = await readFile(join(root, "src-tauri/icons/icon.png"));
  await writeFile(join(vault, "Media/Old.png"), png);
  const config = {
    attachmentFolderPath: "./assets",
    newLinkFormat: "shortest",
    useMarkdownLinks: false,
    unrelated: "preserve",
  };
  const configPath = join(vault, ".obsidian/app.json");
  await writeFile(configPath, JSON.stringify(config));
  const notePath = join(vault, "Notes/Заметка.md");
  const seed =
    "\uFEFF# Вложения\r\n\r\n![[Old.png|120]]\r\n\r\nМесто вставки\r\n";
  await writeFile(notePath, seed);
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, join(run, "profile"), false);
    const page = app.page;
    await expect(
      page.getByRole("button", { name: ".obsidian", exact: true }),
    ).toHaveCount(0);
    await page.getByRole("button", { name: "Notes", exact: true }).click();
    await page.getByRole("button", { name: "Заметка", exact: true }).click();
    await setMode(page, "Чтение");
    const reading = page.getByRole("region", { name: "Просмотр заметки" });
    await expect(
      reading.getByRole("img", { name: "Old.png", exact: true }),
    ).toBeVisible();
    expect(
      (await reading
        .getByRole("img", { name: "Old.png", exact: true })
        .boundingBox())!.width,
    ).toBe(120);
    await reading
      .getByRole("button", {
        name: "Открыть изображение: Old.png",
        exact: true,
      })
      .click();
    const lightbox = page.getByRole("dialog", {
      name: "Просмотр изображения: Old.png",
    });
    await expect(lightbox).toBeVisible();
    await expect(lightbox.locator(".modal-header")).toHaveCount(0);
    await expect(
      lightbox.getByRole("img", { name: "Old.png", exact: true }),
    ).toBeVisible();
    await page.screenshot({
      path: test.info().outputPath("image-lightbox.png"),
    });
    await page.keyboard.press("Escape");
    await expect(lightbox).toHaveCount(0);
    await expect(
      reading.getByRole("button", {
        name: "Открыть изображение: Old.png",
        exact: true,
      }),
    ).toBeFocused();
    await reading
      .getByRole("button", {
        name: "Открыть изображение: Old.png",
        exact: true,
      })
      .click();
    await lightbox.click({ position: { x: 8, y: 8 } });
    await expect(lightbox).toHaveCount(0);
    await setMode(page, "Исходник");
    const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
    await editor.press("Control+End");
    const send = async (type: "paste" | "drop", names: string[]) => {
      await editor.evaluate(
        (element, payload) => {
          const transfer = new DataTransfer();
          const bytes = Uint8Array.from(atob(payload.png), (char) =>
            char.charCodeAt(0),
          );
          for (const name of payload.names)
            transfer.items.add(
              new File(
                [
                  name.endsWith(".pdf")
                    ? new TextEncoder().encode("%PDF-1.4\nfixture")
                    : bytes,
                ],
                name,
                {
                  type: name.endsWith(".pdf") ? "application/pdf" : "image/png",
                },
              ),
            );
          if (payload.type === "paste")
            element.dispatchEvent(
              new ClipboardEvent("paste", {
                clipboardData: transfer,
                bubbles: true,
                cancelable: true,
              }),
            );
          else {
            const rect = element.getBoundingClientRect();
            element.dispatchEvent(
              new DragEvent("drop", {
                dataTransfer: transfer,
                clientX: rect.left + 20,
                clientY: rect.bottom - 5,
                bubbles: true,
                cancelable: true,
              }),
            );
          }
        },
        { type, names, png: png.toString("base64") },
      );
    };
    await send("paste", ["image.png"]);
    let pasted = "";
    await expect
      .poll(async () => {
        try {
          pasted =
            (await readdir(vault)).find(
              (name) => name === "Новое изображение.png",
            ) ?? "";
          return !!pasted;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw error;
        }
      })
      .toBe(true);
    await expect(editor).toContainText(`![[${pasted}]]`);
    expect(await readFile(join(vault, pasted))).toEqual(png);
    await editor.press("Control+s");
    await expect
      .poll(() => readFile(notePath, "utf8"))
      .toContain(`![[${pasted}]]`);
    const saved = await readFile(notePath, "utf8");
    expect(saved.startsWith("\uFEFF")).toBe(true);
    expect(saved).not.toMatch(/[^\r]\n/);
    await editor.press("Control+z");
    await expect(editor).not.toContainText(pasted);
    expect(await readFile(join(vault, pasted))).toEqual(png);
    const imageRow = page.getByRole("button", { name: pasted, exact: true });
    await expect(imageRow).toBeVisible();
    await expect(imageRow.locator(".tree-file-type")).toHaveText("PNG");
    await imageRow.click();
    const imageDocument = page.getByRole("region", {
      name: `Изображение: ${pasted}`,
    });
    await expect(
      imageDocument.getByRole("img", { name: pasted, exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("tab", { name: pasted, exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Режим заметки", exact: true }),
    ).toHaveCount(0);
    await page.screenshot({
      path: test.info().outputPath("image-document-tab.png"),
    });
    await page.getByRole("tab", { name: "Заметка", exact: true }).click();
    await expect(editor).toBeVisible();
    await page.getByRole("tab", { name: pasted, exact: true }).click();
    await expect(imageDocument).toBeVisible();
    await imageRow.click();
    await expect(
      page.getByRole("tab", { name: pasted, exact: true }),
    ).toHaveCount(1);
    await page.keyboard.press("Control+w");
    await expect(
      page.getByRole("tab", { name: pasted, exact: true }),
    ).toHaveCount(0);
    await expect(editor).toBeVisible();
    await editor.press("Control+Home");
    const dropLine = editor
      .locator(".cm-line")
      .filter({ hasText: "Место вставки" });
    await imageRow.dragTo(dropLine, { targetPosition: { x: 180, y: 8 } });
    await expect(dropLine).toContainText(`![[${pasted}]]`);
    expect((await dropLine.textContent())!.replace(`![[${pasted}]]`, "")).toBe(
      "Место вставки",
    );
    expect(
      (await readdir(vault)).filter((name) =>
        /^Новое изображение.*\.png$/.test(name),
      ),
    ).toEqual([pasted]);
    await page.screenshot({
      path: test.info().outputPath("image-tree-drag.png"),
    });
    await editor.press("Control+z");
    await expect(editor).not.toContainText(pasted);
    await send("drop", ["photo.png", "photo.png", "Report.pdf"]);
    await expect(editor).toContainText("![[photo 1.png]]");
    await expect(editor).toContainText("![[Report.pdf]]");
    expect(await readFile(join(vault, "Notes/assets/photo.png"))).toEqual(png);
    expect(await readFile(join(vault, "Notes/assets/photo 1.png"))).toEqual(
      png,
    );
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual(config);
    const markdownConfig = {
      ...config,
      attachmentFolderPath: "Media",
      useMarkdownLinks: true,
      newLinkFormat: "relative",
    };
    await writeFile(configPath, JSON.stringify(markdownConfig));
    await editor.press("Control+End");
    await send("paste", ["новое фото.png"]);
    await expect(editor).toContainText("![](../%D0");
    expect(await readFile(join(vault, "Новое изображение 1.png"))).toEqual(png);
    await editor.press("Control+s");
    await setMode(page, "Live Preview");
    await editor.press("Control+Home");
    await expect(page.locator(".live-block-preview img").first()).toBeVisible();
    const sourceLine = editor
      .locator(".cm-line")
      .filter({ hasText: "![[Old.png|120]]" });
    await expect(sourceLine).toBeVisible();
    const oldPreview = page.locator('.live-block-preview img[alt="Old.png"]');
    const sourceBounds = (await sourceLine.boundingBox())!;
    expect(sourceBounds.y + sourceBounds.height).toBeLessThanOrEqual(
      (await oldPreview.boundingBox())!.y,
    );
    await sourceLine.click();
    await editor.press("Home");
    await editor.press("Shift+End");
    await editor.pressSequentially("![[Old.png|160]]");
    await expect
      .poll(async () => (await oldPreview.boundingBox())?.width)
      .toBe(160);
    await expect(
      editor.locator(".cm-line").filter({ hasText: "![[Old.png|160]]" }),
    ).toBeVisible();
    await editor.press("Home");
    await editor.press("Shift+End");
    await editor.pressSequentially("![[Old.png|Фото из хранилища|160]]");
    const caption = page.locator(".live-block-preview .image-caption").filter({
      hasText: "Фото из хранилища",
    });
    await expect(caption).toBeVisible();
    const captionImage = page.locator(
      '.live-block-preview img[alt="Фото из хранилища"]',
    );
    await expect
      .poll(async () => (await captionImage.boundingBox())?.width)
      .toBe(160);
    const imageBounds = (await captionImage.boundingBox())!;
    expect((await caption.boundingBox())!.y).toBeGreaterThanOrEqual(
      imageBounds.y + imageBounds.height,
    );
    const captionBounds = (await caption.boundingBox())!;
    expect(
      Math.abs(
        captionBounds.x +
          captionBounds.width / 2 -
          imageBounds.x -
          imageBounds.width / 2,
      ),
    ).toBeLessThan(2);
    await captionImage.evaluate((image) =>
      image.setAttribute("data-edit-check", "stable"),
    );
    const persistentImage = page.locator('img[data-edit-check="stable"]');
    await editor.press("End");
    for (let i = 0; i < 6; i++) await editor.press("ArrowLeft");
    for (const character of " дополнение") {
      await editor.pressSequentially(character);
      await expect(persistentImage).toBeVisible();
      expect(
        await persistentImage.evaluate(
          (image) => (image as HTMLImageElement).complete,
        ),
      ).toBe(true);
    }
    await expect(caption).toHaveText("Фото из хранилища дополнение");
    await expect(persistentImage).toBeVisible();
    await expect(
      editor.locator(".cm-line").filter({ hasText: "![](../%D0" }),
    ).toBeVisible();
    await page.screenshot({
      path: test.info().outputPath("live-image-source.png"),
    });
    await editor.press("Control+s");
    await setMode(page, "Чтение");
    await expect(
      reading
        .locator(".image-caption")
        .filter({ hasText: "Фото из хранилища" }),
    ).toBeVisible();
    await expect(
      reading
        .locator(".local-media.media-pdf")
        .filter({ hasText: "Report.pdf" }),
    ).toBeVisible();
    await reading.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await expect
      .poll(() =>
        reading
          .locator("img")
          .evaluateAll(
            (images) =>
              images.filter(
                (image) =>
                  (image as HTMLImageElement).complete &&
                  (image as HTMLImageElement).naturalWidth > 0,
              ).length,
          ),
      )
      .toBeGreaterThanOrEqual(4);
    await page.screenshot({
      path: test.info().outputPath("obsidian-attachments.png"),
    });
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual(
      markdownConfig,
    );
    expect(await readFile(join(vault, "Media/Old.png"))).toEqual(png);
    const noteBeforeImage = await readFile(notePath);
    await imageRow.click();
    await expect(imageDocument).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(() =>
          Object.keys(localStorage)
            .filter((key) => key.startsWith("aether.workspace.v1:"))
            .map((key) => JSON.parse(localStorage.getItem(key)!).active),
        ),
      )
      .toContain(pasted);
    await stop(app);
    app = await launch(data, join(run, "profile"), false);
    await expect(
      app.page.getByRole("tab", { name: pasted, exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(
      app.page
        .getByRole("region", { name: `Изображение: ${pasted}` })
        .getByRole("img", { name: pasted, exact: true }),
    ).toBeVisible();
    await expect(app.page.locator("dialog[open]")).toHaveCount(0);
    expect(await readFile(notePath)).toEqual(noteBeforeImage);
    expect(await readFile(join(vault, pasted))).toEqual(png);
  } finally {
    await stop(app);
  }
});

test("editor modes toggle reading/live, active line number follows the caret and formatting preserves selection", async () => {
  const run = await mkdtemp(join(root, ".build-cache/native-editor-controls-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data");
  await mkdir(vault);
  await mkdir(data);
  const content = "Первая строка\nВторая строка\nТретья строка\n";
  await writeFile(join(vault, "Редактор.md"), content);
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, join(run, "profile"), false);
    const page = app.page;
    await page.getByRole("button", { name: "Редактор", exact: true }).click();
    const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
    const toggle = page.getByRole("button", {
      name: "Переключить режим чтения",
    });
    await expect(page.locator(".is-live")).toBeVisible();
    await toggle.click();
    await expect(
      page.getByRole("region", { name: "Просмотр заметки" }),
    ).toBeVisible();
    await toggle.click();
    await expect(page.locator(".is-live")).toBeVisible();
    await setMode(page, "Исходник");
    await expect(page.locator(".is-live")).toHaveCount(0);
    await page.keyboard.press("Control+e");
    await page.keyboard.press("Control+e");
    await expect(page.locator(".is-live")).toBeVisible();
    await setMode(page, "Исходник");
    await noteAction(page, "Номера строк");
    await editor.press("Control+Home");
    const activeLine = page.locator(".cm-lineNumbers .cm-activeLineGutter");
    await expect(activeLine).toHaveText("1");
    await editor.press("ArrowDown");
    await expect(activeLine).toHaveText("2");
    const currentRowAlignment = () =>
      page.locator(".cm-editor").evaluate((element) => {
        const digit = document.createRange(),
          text = document.createRange();
        digit.selectNodeContents(
          element.querySelector(".cm-lineNumbers .cm-activeLineGutter")!,
        );
        text.selectNodeContents(element.querySelector(".cm-activeLine")!);
        const a = digit.getClientRects()[0],
          b = text.getClientRects()[0];
        return Math.abs((a.top + a.bottom - b.top - b.bottom) / 2);
      });
    await expect.poll(currentRowAlignment).toBeLessThan(3);
    await setMode(page, "Live Preview");
    await expect.poll(currentRowAlignment).toBeLessThan(3);
    await setMode(page, "Исходник");

    expect(
      await activeLine.evaluate(
        (element) => getComputedStyle(element).backgroundColor,
      ),
    ).not.toBe("rgba(0, 0, 0, 0)");
    await noteAction(page, "Панель форматирования");
    const toolbar = page.getByRole("toolbar", { name: "Форматирование" });
    await expect(toolbar.getByRole("group")).toHaveCount(3);
    await editor.press("Control+Home");
    await editor.press("Shift+End");
    const selectionAlignment = async () =>
      page.evaluate(() => {
        const selection = window.getSelection();
        if (!selection?.rangeCount) return 1000;
        const text = selection.getRangeAt(0).getBoundingClientRect();
        const background = [
          ...document.querySelectorAll(".cm-selectionBackground"),
        ]
          .map((element) => element.getBoundingClientRect())
          .find((rect) => rect.width > 2 && rect.height > 2);
        return background
          ? Math.max(
              Math.abs(background.left - text.left),
              Math.abs(background.right - text.right),
            )
          : 1000;
      });
    await expect.poll(selectionAlignment).toBeLessThan(2);
    await toolbar.getByRole("button", { name: "Жирный", exact: true }).click();
    await expect(
      toolbar.getByRole("button", { name: "Жирный", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    await editor.press("Control+s");
    await expect
      .poll(() => readFile(join(vault, "Редактор.md"), "utf8"))
      .toBe("**Первая строка**\nВторая строка\nТретья строка\n");
    const columnGap = await page.locator(".cm-editor").evaluate((element) => {
      const line = element.querySelector(".cm-line")!;
      const range = document.createRange();
      range.selectNodeContents(line);
      return (
        range.getBoundingClientRect().left -
        element.querySelector(".cm-gutters")!.getBoundingClientRect().right
      );
    });
    expect(columnGap).toBeGreaterThanOrEqual(0);
    expect(columnGap).toBeLessThan(24);
    await expect(page.locator(".breadcrumbs")).toHaveText("");
    await editor.hover();
    await toolbar.getByRole("button", { name: "Жирный", exact: true }).hover();
    await expect(page.getByRole("tooltip")).toContainText("Ctrl+B");
    await expect(
      toolbar.getByRole("button", { name: "Жирный", exact: true }),
    ).not.toHaveAttribute("title");
    await editor.press("Control+Home");
    await editor.press("ArrowDown");
    await editor.press("Home");
    await editor.press("Shift+End");
    await expect.poll(selectionAlignment).toBeLessThan(2);
    const dragText = async () => {
      await editor.press("ArrowLeft");
      const bounds = await editor
        .locator(".cm-line")
        .nth(1)
        .evaluate((line) => {
          const text = line.firstChild!;
          const range = document.createRange();
          range.setStart(text, 2);
          range.setEnd(text, 6);
          const rect = range.getBoundingClientRect();
          return {
            from: rect.left + 0.1,
            to: rect.right - 0.1,
            y: (rect.top + rect.bottom) / 2,
          };
        });
      await page.mouse.move(bounds.from, bounds.y);
      await page.mouse.down();
      await page.mouse.move(bounds.to, bounds.y, { steps: 5 });
      await page.mouse.up();
      await expect
        .poll(() => editor.evaluate(() => window.getSelection()?.toString()))
        .toBe("орая");
      await expect.poll(selectionAlignment).toBeLessThan(2);
    };
    await dragText();
    await editor.press("Home");
    await editor.press("Shift+End");
    await expect(
      toolbar.getByRole("button", { name: "Жирный", exact: true }),
    ).toHaveAttribute("aria-pressed", "false");
    await editor
      .locator(".cm-line")
      .nth(1)
      .click({ button: "right", position: { x: 24, y: 10 } });
    const menu = page.getByRole("menu", { name: "Действия редактора" });
    await expect(menu).toContainText("Форматирование");
    await menu
      .getByRole("menuitemcheckbox", { name: "Цитата", exact: true })
      .click();
    await expect(
      toolbar.getByRole("button", { name: "Цитата", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    await editor.press("Control+z");
    await expect(
      toolbar.getByRole("button", { name: "Цитата", exact: true }),
    ).toHaveAttribute("aria-pressed", "false");
    await setMode(page, "Live Preview");
    await dragText();
    await page.screenshot({
      path: test.info().outputPath("editor-toolbar-dark.png"),
    });
    await toggleTheme(page);
    await page.screenshot({
      path: test.info().outputPath("editor-toolbar-light.png"),
    });
    await page.setViewportSize({ width: 800, height: 650 });
    await editor.focus();
    await expect.poll(selectionAlignment).toBeLessThan(2);
    expect(
      await toolbar.evaluate(
        (element) => element.scrollWidth <= element.clientWidth,
      ),
    ).toBe(true);
    await page
      .getByRole("button", { name: "Переключить правую панель" })
      .click();
    const linkBox = (await toolbar
      .getByRole("button", { name: "Wiki-ссылка" })
      .boundingBox())!;
    const closeBox = (await toolbar
      .getByRole("button", { name: "Скрыть панель форматирования" })
      .boundingBox())!;
    const boldBox = (await toolbar
      .getByRole("button", { name: "Жирный", exact: true })
      .boundingBox())!;
    expect(linkBox.y).toBe(closeBox.y);
    expect(linkBox.y).toBeGreaterThan(boldBox.y);
    await page.screenshot({
      path: test.info().outputPath("editor-toolbar-narrow.png"),
    });
    await page
      .getByRole("button", { name: "Переключить правую панель" })
      .click();
    await toolbar
      .getByRole("button", { name: "Скрыть панель форматирования" })
      .click();
    await expect(toolbar).toHaveCount(0);
    await setMode(page, "Исходник");
    await page
      .getByRole("button", { name: "Переключить правую панель" })
      .click();
    await editor.fill(
      Array.from(
        { length: 8 },
        (_, index) =>
          `${index + 1} ${"длиннаястрока".repeat(25)} [[Без названия]]`,
      ).join("\n"),
    );
    const scroller = page.locator(".cm-scroller");
    const gutterClearance = () =>
      page.locator(".cm-editor").evaluate((element) => {
        const gutter = element
          .querySelector(".cm-gutters")!
          .getBoundingClientRect();
        return (
          element.querySelector(".cm-content")!.getBoundingClientRect().left -
          gutter.right
        );
      });
    await expect.poll(gutterClearance).toBeGreaterThanOrEqual(0);
    await expect
      .poll(() =>
        scroller.evaluate(
          (element) => element.scrollWidth - element.clientWidth,
        ),
      )
      .toBeLessThan(2);
    await noteAction(page, "Перенос строк");
    await expect(editor).not.toHaveClass(/cm-lineWrapping/);
    await expect
      .poll(() =>
        scroller.evaluate(
          (element) => element.scrollWidth - element.clientWidth,
        ),
      )
      .toBeGreaterThan(100);
    expect(
      await page.evaluate(() => localStorage.getItem("aether.ui.lineWrapping")),
    ).toBe("false");
    const horizontalBar = page.getByRole("region", {
      name: "Горизонтальная прокрутка редактора",
    });
    await expect(horizontalBar).toBeVisible();
    expect(
      await horizontalBar.evaluate((element) => {
        const bar = element.getBoundingClientRect();
        const panel = element
          .closest(".editor-tab-panel")!
          .getBoundingClientRect();
        return Math.abs(bar.bottom - panel.bottom);
      }),
    ).toBeLessThan(2);
    await horizontalBar.evaluate((element) => {
      element.scrollLeft = 150;
    });
    await expect
      .poll(() => scroller.evaluate((element) => element.scrollLeft))
      .toBe(150);
    await scroller.evaluate((element) => {
      element.scrollLeft = 150;
    });
    await expect
      .poll(() =>
        scroller.evaluate((element) => {
          const viewport = element.getBoundingClientRect();
          const gutter = element
            .querySelector(".cm-gutters")!
            .getBoundingClientRect();
          return Math.abs(gutter.left - viewport.left);
        }),
      )
      .toBeLessThan(2);
    expect(
      await page.locator(".cm-gutters").evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const viewport = element.parentElement!.getBoundingClientRect();
        return !!document
          .elementFromPoint(
            rect.left + rect.width / 2,
            (viewport.top + viewport.bottom) / 2,
          )
          ?.closest(".cm-gutters");
      }),
    ).toBe(true);
    await noteAction(page, "Перенос строк");
    await expect(editor).toHaveClass(/cm-lineWrapping/);
    await expect.poll(gutterClearance).toBeGreaterThanOrEqual(0);
    await expect
      .poll(() => scroller.evaluate((element) => element.scrollLeft))
      .toBe(0);
    const numberAlignment = await page
      .locator(".cm-editor")
      .evaluate((element) => {
        const number = [
          ...element.querySelectorAll(".cm-lineNumbers .cm-gutterElement"),
        ].find(
          (entry) =>
            entry.textContent === "1" &&
            entry.getBoundingClientRect().height > 0,
        )!;
        const glyph = document.createRange();
        glyph.selectNodeContents(number);
        const text = document.createRange();
        text.selectNodeContents(element.querySelector(".cm-line")!);
        return Math.abs(
          (glyph.getClientRects()[0].top + glyph.getClientRects()[0].bottom) /
            2 -
            (text.getClientRects()[0].top + text.getClientRects()[0].bottom) /
              2,
        );
      });
    // Small gutter digits and editor text should share the first visual row center.
    expect(numberAlignment).toBeLessThan(3);
    await page.screenshot({
      path: test.info().outputPath("narrow-editor-wrapping.png"),
    });
  } finally {
    await stop(app);
  }
});

test("welcome creates notes immediately and vault creation uses a single name/location form", async () => {
  const temporary = await mkdtemp(join(root, ".build-cache/native-welcome-"));
  const vault = join(temporary, "Native-MVP");
  const data = join(temporary, "data");
  await mkdir(vault);
  await mkdir(data);
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, join(temporary, "profile"), false);
    const page = app.page;
    const welcome = page.locator(".quiet-welcome");
    const noteButton = welcome.getByRole("button", { name: /Создать заметку/ });
    const vaultButton = welcome.getByRole("button", {
      name: "Создать хранилище",
      exact: true,
    });
    expect((await noteButton.boundingBox())!.width).toBe(
      (await vaultButton.boundingBox())!.width,
    );
    const actionButtons = welcome.locator(".button");
    await expect(actionButtons).toHaveCount(3);
    const bounds = await actionButtons.evaluateAll((buttons) =>
      buttons.map((button) => {
        const label = button
          .querySelector(".welcome-action-label")!
          .getBoundingClientRect();
        const shortcut = button.querySelector("kbd")!.getBoundingClientRect();
        return { left: label.left, right: shortcut.right };
      }),
    );
    expect(new Set(bounds.map((value) => value.left)).size).toBe(1);
    expect(new Set(bounds.map((value) => value.right)).size).toBe(1);
    const pageCount = page.context().pages().length;
    expect(
      await page.evaluate(() => {
        window.open("about:blank", "_blank");
        window.alert("Native browser dialog should be suppressed");
        return window.confirm(
          "Native browser confirmation should be suppressed",
        );
      }),
    ).toBe(false);
    expect(page.context().pages().length).toBe(pageCount);
    await page.screenshot({
      path: test.info().outputPath("welcome-actions.png"),
    });
    await noteButton.click();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await expect(
      page.getByRole("textbox", { name: "Название заметки" }),
    ).toHaveValue("Новая заметка");
    expect(await readFile(join(vault, "Новая заметка.md"), "utf8")).toBe("");
    await page.keyboard.press("Control+w");
    await page.keyboard.press("Control+Shift+n");
    let dialog = page.getByRole("dialog");
    await expect(
      dialog.getByRole("button", { name: "Создать хранилище", exact: true }),
    ).toBeDisabled();
    await dialog
      .getByRole("textbox", { name: "Название хранилища" })
      .fill("Новый архив");
    await dialog
      .getByRole("textbox", { name: "Расположение", exact: true })
      .fill(temporary);
    await expect(dialog).toHaveAccessibleName("Новое хранилище");
    await page.screenshot({
      path: test.info().outputPath("redesigned-vault-dialog.png"),
    });
    await page.screenshot({ path: test.info().outputPath("create-vault.png") });
    await dialog.getByRole("button", { name: "Отмена", exact: true }).click();
    expect(await readdir(temporary)).not.toContain("Новый архив");
    await page.keyboard.press("Control+p");
    await expect(
      page.getByRole("dialog", { name: "Палитра команд" }),
    ).toBeVisible();
    await page.screenshot({
      path: test.info().outputPath("redesigned-command-palette.png"),
    });
    await page.keyboard.press("Escape");
    await vaultButton.click();
    dialog = page.getByRole("dialog");
    await dialog
      .getByRole("textbox", { name: "Название хранилища" })
      .fill("Новый архив");
    await dialog
      .getByRole("textbox", { name: "Расположение", exact: true })
      .fill(temporary);
    await dialog
      .getByRole("button", { name: "Создать хранилище", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "Хранилище: Новый архив" }),
    ).toBeVisible();
    expect(await readdir(temporary)).toContain("Новый архив");
    await page.keyboard.press("Control+n");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await expect(
      page.getByRole("textbox", { name: "Название заметки" }),
    ).toHaveValue("Новая заметка");
    expect(
      await readFile(
        join(temporary, "Новый архив", "Новая заметка.md"),
        "utf8",
      ),
    ).toBe("");
    await page.keyboard.press("Control+Shift+f");
    await expect(page.locator(".search-pagination")).toHaveCount(0);
  } finally {
    await stop(app);
  }
});
type RunningApp = {
  child: ChildProcess;
  browser: Browser;
  page: Page;
  exited: Promise<unknown>;
};

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", done);
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("No test CDP port");
  await new Promise<void>((done, reject) =>
    server.close((error) => (error ? reject(error) : done())),
  );
  return address.port;
}

async function chooseSetting(settings: Locator, label: string, option: string) {
  const row = settings
    .locator(".settings-row")
    .filter({ has: settings.page().getByText(label, { exact: true }) });
  await row.getByRole("button").click();
  await settings.getByRole("option", { name: option, exact: true }).click();
}

async function toggleTheme(page: Page, en = false) {
  const theme = await page.locator("html").getAttribute("data-theme");
  await page.keyboard.press("Control+,");
  const settings = page.getByRole("dialog", {
    name: en ? "Settings" : "Настройки",
  });
  await settings
    .getByRole("button", {
      name: en ? "Appearance" : "Оформление",
      exact: true,
    })
    .click();
  await settings
    .getByText(
      theme === "dark" ? (en ? "Light" : "Светлая") : en ? "Dark" : "Тёмная",
      { exact: true },
    )
    .click();
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
}

async function launch(
  data: string,
  profile: string,
  showRelations = true,
  language: "ru" | "en" = "ru",
  vaultName = "Native-MVP",
  restoredTab?: string,
): Promise<RunningApp> {
  const port = await freePort();
  const child = spawn(executable, [], {
    cwd: root,
    windowsHide: true,
    stdio: "ignore",
    env: {
      ...process.env,
      AETHER_E2E_DATA_DIR: data,
      WEBVIEW2_USER_DATA_FOLDER: profile,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1 --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows`,
    },
  });
  let startupError: Error | undefined;
  child.once("error", (error) => {
    startupError = error;
  });
  const exited = new Promise((done) => child.once("exit", done));
  try {
    await expect
      .poll(
        async () => {
          if (startupError) throw startupError;
          if (child.exitCode !== null)
            throw new Error(
              `Native app exited before WebView2 started: ${child.exitCode}`,
            );
          try {
            return (
              await fetch(`http://127.0.0.1:${port}/json/version`, {
                signal: AbortSignal.timeout(800),
              })
            ).ok;
          } catch {
            return false;
          }
        },
        { timeout: 30_000, message: "Real WebView2 CDP endpoint starts" },
      )
      .toBe(true);
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    await expect
      .poll(
        () => browser.contexts().flatMap((context) => context.pages()).length,
      )
      .toBeGreaterThan(0);
    const page = browser.contexts().flatMap((context) => context.pages())[0];
    if (restoredTab)
      await page.getByRole("tab", { name: restoredTab }).waitFor();
    else
      await page
        .getByRole("button", {
          name: `${language === "en" ? "Vault" : "Хранилище"}: ${vaultName}`,
        })
        .waitFor();
    if (
      showRelations &&
      (await page
        .getByRole("button", {
          name:
            language === "en"
              ? "Toggle right sidebar"
              : "Переключить правую панель",
        })
        .getAttribute("aria-expanded")) === "false"
    )
      await page
        .getByRole("button", {
          name:
            language === "en"
              ? "Toggle right sidebar"
              : "Переключить правую панель",
        })
        .click();
    return { child, browser, page, exited };
  } catch (error) {
    child.kill();
    throw error;
  }
}

async function stop(app: RunningApp | undefined): Promise<void> {
  if (!app) return;
  await app.browser.close().catch(() => {});
  if (app.child.exitCode === null) app.child.kill();
  await app.exited;
}

async function closeNative(app: RunningApp, button: Locator): Promise<void> {
  await button.click({ noWaitAfter: true }).catch((error: unknown) => {
    // WebView2 may disappear before Chromium acknowledges the successful click.
    if (!app.page.isClosed()) throw error;
  });
  await expect.poll(() => app.child.exitCode, { timeout: 15_000 }).toBe(0);
  await app.exited;
}

async function noteAction(page: Page, label: string) {
  if (
    ["Номера строк", "Перенос строк", "Панель форматирования"].includes(label)
  ) {
    await page.keyboard.press("Control+,");
    const settings = page.getByRole("dialog", { name: "Настройки" });
    await settings
      .getByRole("button", { name: "Редактор", exact: true })
      .click();
    await settings.getByRole("switch", { name: new RegExp(label) }).click();
    await page.keyboard.press("Escape");
    return;
  }
  if (label === "Переименовать") {
    await page.keyboard.press("Control+p");
    await page
      .getByRole("textbox", { name: "Поиск команды" })
      .fill("Предпросмотр переименования");
    await page
      .getByRole("button", { name: "Предпросмотр переименования", exact: true })
      .click();
    return;
  }
  await page
    .getByRole("button", { name: "Действия с заметкой", exact: true })
    .click();
  await page
    .getByRole("group", { name: "Действия с заметкой", exact: true })
    .getByRole("button", { name: label, exact: true })
    .click();
}
async function setMode(page: Page, label: string) {
  await page
    .getByRole("button", { name: "Режим заметки", exact: true })
    .click();
  await page
    .getByRole("group", { name: "Режим заметки", exact: true })
    .getByRole("button", { name: label, exact: true })
    .click();
}
async function setDefaultNoteMode(page: Page, mode: "source" | "reading") {
  await page.keyboard.press("Control+,");
  const settings = page.getByRole("dialog", { name: "Настройки" });
  await settings.getByRole("button", { name: "Редактор", exact: true }).click();
  await settings
    .locator(".settings-row")
    .filter({ hasText: "Режим открытия заметок" })
    .getByRole("button")
    .click();
  await page
    .getByRole("option", {
      name: mode === "source" ? "Исходник" : "Режим чтения",
      exact: true,
    })
    .click();
  await page.keyboard.press("Escape");
}
async function formatAction(page: Page, label: string) {
  if (
    !(await page.getByRole("toolbar", { name: "Форматирование" }).isVisible())
  )
    await noteAction(page, "Панель форматирования");
  await page
    .getByRole("toolbar", { name: "Форматирование" })
    .getByRole("button", { name: label, exact: true })
    .click();
}
async function create(page: Page, path: string, directory = false) {
  await expect(
    page
      .locator(".sidebar-toolbar")
      .getByRole("button", { name: "Новая заметка", exact: true }),
  ).toBeEnabled();
  const slash = path.lastIndexOf("/");
  const parent = slash < 0 ? "" : path.slice(0, slash);
  if (parent && !directory) {
    await page
      .locator('.tree-item[data-tooltip="' + parent + '"]')
      .click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "Новая заметка", exact: true })
      .click();
  } else {
    await page
      .locator(".sidebar-toolbar")
      .getByRole("button", {
        name: directory ? "Новая папка" : "Новая заметка",
        exact: true,
      })
      .click();
  }
  const name = page.getByRole("textbox", {
    name: directory ? "Имя папки" : "Название заметки",
    exact: true,
  });
  if (!directory) await expect(name).toHaveValue(/^Новая заметка/);
  await name.fill(
    directory ? path : path.slice(slash + 1).replace(/\.md$/, ""),
  );
  await name.press("Enter");
  if (parent && !directory) {
    const folder = page.locator('.tree-item[data-tooltip="' + parent + '"]');
    if ((await folder.getAttribute("aria-expanded")) === "false")
      await folder.click();
  }
  await expect(
    page.locator('.tree-item[data-tooltip="' + path + '"]'),
  ).toBeVisible();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await expect(
    page
      .locator(".sidebar-toolbar")
      .getByRole("button", { name: "Новая заметка", exact: true }),
  ).toBeEnabled();
}

test("native MVP: real files, Unicode, conflicts, trash, tabs, close guard and restart recovery", async () => {
  test.skip(
    process.platform !== "win32",
    "Native WebView2 acceptance runs on Windows",
  );
  await access(executable);
  await mkdir(resolve(root, ".build-cache"), { recursive: true });
  const run = await mkdtemp(resolve(root, ".build-cache/native-mvp-"));
  const vault = join(run, "Native-MVP");
  const data = join(run, "app-data");
  const profile = join(run, "webview-profile");
  await mkdir(join(vault, "Заметки"), { recursive: true });
  await mkdir(data, { recursive: true });
  const seed =
    "---\r\ntags: [Работа]\r\nstatus: draft\r\n---\r\n# Начало\r\n\r\nПроверка UTF-8 и CRLF. knowledge\r\n[[Заметки/Вторая|Связь]] [[Новая связанная]]\r\n";
  await writeFile(join(vault, "Начало.md"), seed, "utf8");
  await writeFile(join(vault, "Заметки", "Вторая.md"), "# Вторая\n", "utf8");
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  await test
    .info()
    .attach("isolated-vault", { body: vault, contentType: "text/plain" });
  let app: RunningApp | undefined;

  try {
    app = await launch(data, profile);
    let page = app.page;
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));

    await test.step("open nested Markdown and preserve CRLF through actual IPC save", async () => {
      await page.getByRole("button", { name: "Начало", exact: true }).click();
      const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
      await expect(editor).toContainText("Проверка UTF-8");
      await editor.press("Control+End");
      await editor.pressSequentially("Сохранено из WebView2.");
      await page
        .getByRole("button", { name: "Сохранить", exact: true })
        .click();
      await expect
        .poll(() => readFile(join(vault, "Начало.md"), "utf8"))
        .toBe(seed + "Сохранено из WebView2.");
      await page.getByRole("button", { name: "Заметки", exact: true }).click();
      await page.getByRole("button", { name: "Вторая", exact: true }).click();
      await expect(page.getByRole("tab")).toHaveCount(2);
    });

    await test.step("wiki navigation, backlinks, missing-link creation, filtered FTS and external watcher", async () => {
      await expect(page.locator(".note-relations")).toContainText("Начало");
      await page
        .locator(".relation-link")
        .filter({ hasText: "Начало" })
        .click();
      await expect(
        page.getByRole("tab", { name: "Начало", exact: true }),
      ).toHaveAttribute("aria-selected", "true");
      await expect(page.locator(".note-tags")).toContainText("работа");
      await page
        .locator(".relation-link")
        .filter({ hasText: "Новая связанная" })
        .click();
      await page
        .locator("dialog[open]")
        .getByRole("button", { name: "Создать", exact: true })
        .click();
      await expect
        .poll(() =>
          readFile(join(vault, "Новая связанная.md"), "utf8").catch((error) => {
            if (error.code === "ENOENT") return null;
            throw error;
          }),
        )
        .toBe("");
      await page
        .getByRole("button", { name: "Закрыть Новая связанная", exact: true })
        .click();
      await page.getByRole("tab", { name: "Начало", exact: true }).click();
      await page
        .getByRole("button", { name: "Поиск по хранилищу", exact: true })
        .click();
      await page
        .getByRole("textbox", { name: "Поиск по содержимому" })
        .fill("know");
      await page.locator(".search-filters > summary").click();
      await page.getByRole("textbox", { name: "Фильтр тега" }).fill("работа");
      await page
        .getByRole("textbox", { name: "Имя свойства", exact: true })
        .fill("status");
      await page
        .getByRole("textbox", { name: "Значение свойства", exact: true })
        .fill("draft");
      await expect(page.locator(".search-hit")).toHaveCount(1);
      await expect(page.locator(".search-hit")).toContainText("Начало.md");
      await expect(page.locator(".search-hit mark").first()).toBeVisible();
      await writeFile(
        join(vault, "Наблюдение.md"),
        "# Наблюдение\nвнешнийпоиск",
        "utf8",
      );
      await page.getByRole("textbox", { name: "Фильтр тега" }).fill("");
      await page
        .getByRole("textbox", { name: "Имя свойства", exact: true })
        .fill("");
      await page
        .getByRole("textbox", { name: "Значение свойства", exact: true })
        .fill("");
      await page
        .getByRole("textbox", { name: "Поиск по содержимому" })
        .fill("внешнийпоиск");
      await expect(page.locator(".search-hit")).toHaveCount(1);
      await expect(page.locator(".search-hit")).toContainText("Наблюдение.md");
      await page.screenshot({
        path: test.info().outputPath("knowledge-search.png"),
      });
      await page
        .getByRole("button", { name: "Показать проводник", exact: true })
        .click();
    });

    await test.step("create a folder and Unicode note, rename without overwriting", async () => {
      await create(page, "Создано", true);
      await create(page, "Создано/Юникод.md");
      const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
      await editor.press("Control+a");
      await editor.press("Backspace");
      await editor.fill("# Юникод\n\nМой текст.");
      await page
        .getByRole("button", { name: "Сохранить", exact: true })
        .click();
      await expect
        .poll(() => readFile(join(vault, "Создано/Юникод.md"), "utf8"))
        .toBe("# Юникод\n\nМой текст.");
      await noteAction(page, "Переименовать");
      const dialog = page.locator("dialog[open]");
      await dialog.getByLabel("Имя и путь").fill("Создано/Переименовано.md");
      await dialog
        .getByRole("button", { name: "Предпросмотр", exact: true })
        .click();
      await dialog
        .getByRole("button", { name: "Применить переименование", exact: true })
        .click();
      await expect(
        page.getByRole("tab", { name: "Переименовано", exact: true }),
      ).toHaveAttribute("aria-selected", "true");
      await expect
        .poll(() => readFile(join(vault, "Создано/Переименовано.md"), "utf8"))
        .toContain("Мой текст.");
      await expect(access(join(vault, "Создано/Юникод.md"))).rejects.toThrow();
    });

    await test.step("preserve an external edit and save the editor version as a new copy", async () => {
      await writeFile(
        join(vault, "Создано/Переименовано.md"),
        "Внешняя версия",
        "utf8",
      );
      const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
      await editor.press("Control+a");
      await editor.press("Backspace");
      await editor.pressSequentially("Версия редактора");
      await expect(editor.locator(".cm-line")).toHaveText("Версия редактора");
      await page
        .getByRole("button", { name: "Сохранить", exact: true })
        .click();
      await expect(page.getByRole("alert")).toContainText(
        "Файл изменился на диске",
      );
      expect(
        await readFile(join(vault, "Создано/Переименовано.md"), "utf8"),
      ).toBe("Внешняя версия");
      await noteAction(page, "Сохранить копию");
      const dialog = page.locator("dialog[open]");
      await dialog.getByLabel("Имя и путь").fill("Создано/Копия.md");
      await dialog
        .getByRole("button", { name: "Создать", exact: true })
        .click();
      await expect
        .poll(async () => {
          try {
            return await readFile(join(vault, "Создано/Копия.md"), "utf8");
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw error;
          }
        })
        .toBe("Версия редактора");
      await page
        .getByRole("button", { name: "Закрыть Переименовано", exact: true })
        .click();
      await page
        .locator("dialog[open]")
        .getByRole("button", { name: "Отбросить изменения", exact: true })
        .click();
    });

    await test.step("trash the test copy with a recoverable original, reject path traversal", async () => {
      await noteAction(page, "Переместить в корзину");
      await expect(
        page
          .locator("dialog[open]")
          .getByRole("button", { name: "Отмена", exact: true }),
      ).toBeFocused();
      await page
        .locator("dialog[open]")
        .getByRole("button", { name: "В корзину", exact: true })
        .click();
      await expect
        .poll(
          async () =>
            (await readdir(join(vault, ".aether/trash"))).filter((name) =>
              name.endsWith(".md"),
            ).length,
        )
        .toBe(1);
      const [trashed] = await readdir(join(vault, ".aether/trash"));
      expect(
        await readFile(join(vault, ".aether/trash", trashed), "utf8"),
      ).toBe("Версия редактора");
      await expect
        .poll(async () => {
          try {
            await access(join(vault, "Создано/Копия.md"));
            return false;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
            throw error;
          }
        })
        .toBe(true);
      await noteAction(page, "Сохранить копию");
      await page
        .locator("dialog[open]")
        .getByLabel("Имя и путь")
        .fill("../outside.md");
      await page
        .locator("dialog[open]")
        .getByRole("button", { name: "Создать", exact: true })
        .click();
      await expect(page.getByRole("alert")).toBeVisible();
      await expect(access(join(run, "outside.md"))).rejects.toThrow();
    });

    await test.step("cancel close with unsaved text, then close and restore the draft and theme", async () => {
      await page.getByRole("tab", { name: "Начало", exact: true }).click();
      const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
      await editor.press("Control+a");
      await editor.press("Backspace");
      await editor.pressSequentially(
        "Несохранённый черновик после перезапуска.",
      );
      await toggleTheme(page);
      const theme = await page.locator("html").getAttribute("data-theme");
      await page
        .getByRole("button", { name: "Закрыть окно", exact: true })
        .click();
      await expect(page.locator("dialog[open]")).toContainText(
        "Закрыть приложение?",
      );
      await page
        .locator("dialog[open]")
        .getByRole("button", { name: "Отмена", exact: true })
        .click();
      await expect(
        page.getByRole("textbox", { name: "Markdown-редактор" }),
      ).toContainText("Несохранённый черновик");
      expect(await readFile(join(vault, "Начало.md"), "utf8")).toBe(
        seed + "Сохранено из WebView2.",
      );
      await page
        .getByRole("button", { name: "Закрыть окно", exact: true })
        .click();
      await closeNative(
        app!,
        page
          .locator("dialog[open]")
          .getByRole("button", { name: "Закрыть", exact: true }),
      );
      app = await launch(data, profile);
      page = app.page;
      await expect(page.getByRole("tab")).toHaveCount(2);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme!);
      await expect(
        page.getByRole("textbox", { name: "Markdown-редактор" }),
      ).toContainText("Несохранённый черновик после перезапуска.");
      expect(await readFile(join(vault, "Начало.md"), "utf8")).toBe(
        seed + "Сохранено из WebView2.",
      );
      await page
        .getByRole("button", { name: "Сохранить", exact: true })
        .click();
      await expect
        .poll(() => readFile(join(vault, "Начало.md"), "utf8"))
        .toBe("Несохранённый черновик после перезапуска.");
      await page.screenshot({ path: test.info().outputPath("native-mvp.png") });
    });
    await test.step("a damaged SQLite cache cannot disable editing Markdown", async () => {
      await closeNative(
        app!,
        page.getByRole("button", { name: "Закрыть окно", exact: true }),
      );
      const caches = (await readdir(join(data, "indexes"))).filter((name) =>
        name.endsWith(".sqlite"),
      );
      expect(caches).toHaveLength(1);
      await writeFile(
        join(data, "indexes", caches[0]),
        "damaged test cache",
        "utf8",
      );
      app = await launch(data, profile);
      page = app.page;
      await expect(page.locator(".inspector .tree-error")).toContainText(
        "Сведения индекса недоступны",
      );
      await create(page, "Кеш не мешает.md");
      const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
      await editor.press("Control+a");
      await editor.press("Backspace");
      await editor.pressSequentially("Файл остаётся источником истины.");
      await page
        .getByRole("button", { name: "Сохранить", exact: true })
        .click();
      await expect
        .poll(() => readFile(join(vault, "Кеш не мешает.md"), "utf8"))
        .toBe("Файл остаётся источником истины.");
    });
    expect(errors).toEqual([]);
  } catch (error) {
    if (app && !app.page.isClosed())
      await test.info().attach("native-runtime-banners", {
        body: JSON.stringify(
          await app.page.locator(".banner").allTextContents(),
        ),
        contentType: "application/json",
      });
    throw error;
  } finally {
    await stop(app);
  }
});

test("stage 2: native anchor navigation, rename preview, dirty guards, undo, conflicts and journal recovery", async () => {
  test.skip(process.platform !== "win32", "Native WebView2 runs on Windows");
  const run = await mkdtemp(resolve(root, ".build-cache/native-stage2-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data"),
    profile = join(run, "profile");
  await mkdir(join(vault, "A"), { recursive: true });
  await mkdir(join(vault, "B"));
  await mkdir(data);
  const source =
    "\uFEFF# Цель\r\n\r\n## **Секция**\r\n\r\nАбзац для блока ^block\r\n\r\n[[./Other#Раздел|Исходящая]]\r\n";
  const original =
    "\uFEFF---\r\nexample: '[[A/Target]]'\r\n---\r\n# Ссылки\r\n[[A/Target#Секция|К заголовку]]\r\n![[A/Target#^block|К блоку]]\r\n`[[A/Target]]`\r\n";
  await writeFile(join(vault, "A/Target.md"), source);
  await writeFile(join(vault, "A/Other.md"), "# Раздел\n");
  await writeFile(join(vault, "Ref.md"), original);
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, profile);
    let page = app.page;
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const editor = () =>
      page.getByRole("textbox", { name: "Markdown-редактор" });
    const caretLine = () =>
      editor().evaluate(
        () =>
          window.getSelection()?.anchorNode?.parentElement?.closest(".cm-line")
            ?.textContent ?? "",
      );
    const link = (alias: string) =>
      page.locator(".relation-link").filter({ hasText: alias });
    const startPreview = async () => {
      await noteAction(page, "Переименовать");
      const dialog = page.locator("dialog[open]");
      await dialog.getByLabel("Имя и путь").fill("B/New.md");
      await dialog
        .getByRole("button", { name: "Предпросмотр", exact: true })
        .click();
      await expect(dialog).toContainText("Изменений ссылок: 3");
      return dialog;
    };
    await test.step("headings and blocks navigate in existing dirty buffers and preserve undo", async () => {
      await page.getByRole("button", { name: "Ref", exact: true }).click();
      // This scenario inspects literal Markdown around the caret.
      await setDefaultNoteMode(page, "source");
      await link("К заголовку").click();
      await expect.poll(caretLine).toBe("## **Секция**");
      await editor().fill(
        source.replace("# Цель", "# Цель\r\n😀 Несохранённая строка"),
      );
      await page.getByRole("tab", { name: /^Ref(?: |$)/ }).click();
      await link("К блоку").click();
      await expect.poll(caretLine).toBe("Абзац для блока ^block");
      await expect(editor()).toContainText("Несохранённая строка");
      await editor().press("Control+z");
      await expect(editor()).not.toContainText("Несохранённая строка");
      expect(await readFile(join(vault, "A/Target.md"), "utf8")).toBe(source);
    });
    await test.step("dirty related tabs block apply, and cancelling a clean preview changes no files", async () => {
      await page.getByRole("tab", { name: /^Ref(?: |$)/ }).click();
      await editor().press("Control+End");
      await editor().pressSequentially("draft");
      await page.getByRole("tab", { name: "Target", exact: true }).click();
      let dialog = await startPreview();
      await expect(
        dialog.getByRole("button", {
          name: "Применить переименование",
          exact: true,
        }),
      ).toBeDisabled();
      await dialog.getByRole("button", { name: "Отмена", exact: true }).click();
      await page.getByRole("tab", { name: /^Ref(?: |$)/ }).click();
      await noteAction(page, "Перечитать с диска");
      await page
        .locator("dialog[open]")
        .getByRole("button", { name: "Перечитать", exact: true })
        .click();
      await page.getByRole("tab", { name: "Target", exact: true }).click();
      dialog = await startPreview();
      await expect(dialog.locator(".rename-after")).toContainText([
        "[[A/Other#Раздел|Исходящая]]",
        "[[B/New#Секция|К заголовку]]",
        "![[B/New#^block|К блоку]]",
      ]);
      await page.screenshot({
        path: test.info().outputPath("rename-preview.png"),
      });
      await dialog.getByRole("button", { name: "Отмена", exact: true }).click();
      expect(await readFile(join(vault, "Ref.md"), "utf8")).toBe(original);
      await expect(access(join(vault, "B/New.md"))).rejects.toThrow();
    });
    await test.step("apply rewrites only real links, refreshes tabs, and undo restores byte-identical files", async () => {
      const dialog = await startPreview();
      await dialog
        .getByRole("button", { name: "Применить переименование", exact: true })
        .click();
      await expect(
        page.getByRole("tab", { name: "New", exact: true }),
      ).toHaveAttribute("aria-selected", "true");
      await expect
        .poll(() => readFile(join(vault, "Ref.md"), "utf8"))
        .toBe(original.replaceAll("A/Target#", "B/New#"));
      expect(await readFile(join(vault, "B/New.md"), "utf8")).toBe(
        source.replace("./Other", "A/Other"),
      );
      await page.getByRole("tab", { name: /^Ref(?: |$)/ }).click();
      await expect(editor()).toContainText("B/New#Секция");
      await expect(link("К заголовку")).toHaveAttribute(
        "data-tooltip",
        "B/New.md\nК заголовку",
      );
      await link("К заголовку").click();
      await page.screenshot({
        path: test.info().outputPath("after-rename-navigation.png"),
      });
      await expect.poll(caretLine).toBe("## **Секция**");
      await noteAction(page, "Отменить переименование");
      await page
        .locator("dialog[open]")
        .getByRole("button", { name: "Отменить переименование", exact: true })
        .click();
      await expect
        .poll(() => readFile(join(vault, "Ref.md"), "utf8"))
        .toBe(original);
      await expect(
        page.getByRole("tab", { name: "Target", exact: true }),
      ).toHaveAttribute("aria-selected", "true");
      expect(await readFile(join(vault, "A/Target.md"), "utf8")).toBe(source);
    });
    await test.step("changes after preview refuse all writes", async () => {
      const dialog = await startPreview();
      await writeFile(join(vault, "Added.md"), "external");
      await dialog
        .getByRole("button", { name: "Применить переименование", exact: true })
        .click();
      await expect(page.getByRole("alert")).toContainText(
        "изменилось после предпросмотра",
      );
      expect(await readFile(join(vault, "A/Target.md"), "utf8")).toBe(source);
      expect(await readFile(join(vault, "Ref.md"), "utf8")).toBe(original);
    });
    await test.step("restart detects a partially applied durable journal and recovers only on request", async () => {
      await closeNative(
        app!,
        page.getByRole("button", { name: "Закрыть окно", exact: true }),
      );
      const id = "r-999-1",
        journal = join(vault, ".aether/renames", id);
      await mkdir(journal, { recursive: true });
      const afterSource = source.replace("./Other", "A/Other"),
        afterRef = original.replaceAll("A/Target#", "B/New#");
      const sha = (value: string) =>
        createHash("sha256").update(value).digest("hex");
      for (const [i, before, after] of [
        [0, source, afterSource],
        [1, original, afterRef],
      ] as const) {
        await writeFile(join(journal, `${i}-before.txt`), before);
        await writeFile(join(journal, `${i}-after.txt`), after);
      }
      await writeFile(
        join(journal, "manifest.json"),
        JSON.stringify({
          version: 1,
          id,
          from: "A/Target.md",
          to: "B/New.md",
          state: "prepared",
          previous: null,
          unresolved: 0,
          files: [
            {
              path: "A/Target.md",
              afterPath: "B/New.md",
              before: sha(source),
              after: sha(afterSource),
            },
            {
              path: "Ref.md",
              afterPath: "Ref.md",
              before: sha(original),
              after: sha(afterRef),
            },
          ],
        }),
      );
      await writeFile(
        join(vault, ".aether/rename.json"),
        JSON.stringify({ id }),
      );
      // Simulate a crash after one related file was written. The source still has its old name.
      await writeFile(join(vault, "Ref.md"), afterRef);
      app = await launch(data, profile);
      page = app.page;
      await expect(page.getByRole("alert").first()).toContainText(
        "незавершённое переименование",
      );
      expect(await readFile(join(vault, "Ref.md"), "utf8")).toBe(afterRef);
      await page
        .getByRole("button", { name: "Восстановить", exact: true })
        .click();
      await page
        .locator("dialog[open]")
        .getByRole("button", { name: "Восстановить", exact: true })
        .click();
      await expect
        .poll(() => readFile(join(vault, "Ref.md"), "utf8"))
        .toBe(original);
      expect(await readFile(join(vault, "A/Target.md"), "utf8")).toBe(source);
      await expect(
        page
          .getByRole("alert")
          .filter({ hasText: "незавершённое переименование" }),
      ).toHaveCount(0);
    });
    expect(errors).toEqual([]);
  } finally {
    await stop(app);
  }
});

test("stage 3: reading, local images, KaTeX, sandboxed Mermaid, live editing, completion and formatting", async () => {
  test.skip(process.platform !== "win32", "Native WebView2 runs on Windows");
  const run = await mkdtemp(resolve(root, ".build-cache/native-stage3-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data"),
    profile = join(run, "profile");
  await mkdir(join(vault, "assets"), { recursive: true });
  await mkdir(data);
  const content =
    "---\r\ntags: [Проверка]\r\n---\r\n# Пространство для идей\r\n\r\nЗаметка с **важными мыслями**, *акцентами* и `кодом`.\r\n\r\n> Сначала идея. Затем ясный план.\r\n\r\n## План работы\r\n\r\n- [x] Собрать материалы\r\n- [ ] Подготовить черновик\r\n\r\n| Этап | Состояние |\r\n| --- | --- |\r\n| База знаний | Готово |\r\n| Редактор | В работе |\r\n\r\n[Перейти к разделу](Target.md#Раздел) · [[Target#^block|Перейти к блоку]]\r\n\r\n![Пиксель](assets/pixel.png)\r\n\r\nФормула: $x^2+y^2=z^2$\r\n\r\n```mermaid\r\nflowchart LR\r\n  A[Идея] --> B[Заметка]\r\n  B --> C[Связи]\r\n```\r\n\r\n<script>window.__noteExecuted=true</script>\r\n\r\n[Плохая ссылка](javascript:alert(1))\r\n\r\n![Внешняя картинка](https://example.invalid/pixel.png)\r\n";
  await writeFile(join(vault, "Guide.md"), content);
  await writeFile(
    join(vault, "Target.md"),
    "# Цель\n\n## Раздел\n\nНужный блок ^block\n",
  );
  await writeFile(
    join(vault, "assets/pixel.png"),
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB1kAAAAASUVORK5CYII=",
      "base64",
    ),
  );
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, profile);
    const page = app.page;
    const errors: string[] = [];
    const remote: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("request", (r) => {
      if (r.url().includes("example.invalid")) remote.push(r.url());
    });
    await page.getByRole("button", { name: "Guide", exact: true }).click();
    const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
    await editor.press("Control+End");
    await editor.pressSequentially("Несохранённый текст.");
    await setMode(page, "Чтение");
    const reading = page.getByRole("region", { name: "Просмотр заметки" });
    await expect(
      reading.getByRole("heading", { name: "Пространство для идей" }),
    ).toBeVisible();
    await expect(reading.locator("table")).toContainText("База знаний");
    await expect(reading.locator("strong")).toHaveText("важными мыслями");
    await page.screenshot({ path: test.info().outputPath("reading-mode.png") });
    await expect(reading).toContainText("Несохранённый текст.");
    expect(await readFile(join(vault, "Guide.md"), "utf8")).toBe(content);
    const image = reading.getByAltText("Пиксель");
    await reading.locator(".reading-image").first().scrollIntoViewIfNeeded();
    await expect(image).toHaveAttribute("src", /^data:image\/png;base64,/);
    await expect
      .poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBe(1);
    await expect(reading.locator(".katex")).toHaveCount(1);
    const diagram = reading.getByTitle("Диаграмма Mermaid");
    await expect(diagram).toHaveAttribute("sandbox", "");
    await expect(
      page.frameLocator('iframe[title="Диаграмма Mermaid"]').locator("svg"),
    ).toHaveCount(1);
    await diagram.scrollIntoViewIfNeeded();
    const canvas = diagram.contentFrame().locator("body > svg");
    await expect(canvas).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    const nodeShape = canvas.locator(".node > rect.label-container").first();
    await expect(nodeShape).toHaveCSS("rx", "7px");
    await expect(nodeShape).toHaveCSS("filter", "none");
    expect(
      await canvas.evaluate((element) => {
        const svg = element as SVGSVGElement;
        const bounds = svg.getBoundingClientRect();
        const box = svg.viewBox.baseVal;
        const doc = svg.ownerDocument.documentElement;
        return (
          Math.abs(bounds.height - (bounds.width * box.height) / box.width) <=
            1 &&
          doc.scrollHeight === doc.clientHeight &&
          doc.scrollWidth === doc.clientWidth
        );
      }),
    ).toBe(true);
    await page.screenshot({ path: test.info().outputPath("math-mermaid.png") });
    await page.evaluate(() =>
      document.documentElement.style.setProperty("--hover", "#73427a"),
    );
    try {
      await expect(nodeShape).toHaveCSS("fill", "rgb(115, 66, 122)");
    } finally {
      await page.evaluate(() =>
        document.documentElement.style.removeProperty("--hover"),
      );
    }
    expect(await page.evaluate(() => "__noteExecuted" in window)).toBe(false);
    await expect(reading.locator("script")).toHaveCount(0);
    await expect(
      reading.getByRole("link", { name: "Плохая ссылка" }),
    ).toHaveCount(0);
    expect(remote).toEqual([]);
    await setDefaultNoteMode(page, "reading");
    await reading.getByRole("link", { name: "Перейти к разделу" }).click();
    await expect(
      reading.getByRole("heading", { name: "Раздел" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", {
        name: "Переключить режим чтения",
        exact: true,
      }),
    ).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("tab", { name: /^Guide(?: |$)/ }).click();
    await reading.getByRole("link", { name: "Перейти к блоку" }).click();
    await expect(reading).toContainText("Нужный блок ^block");
    await page.getByRole("tab", { name: /^Guide(?: |$)/ }).click();
    await setMode(page, "Исходник");
    await expect(editor).toContainText("Несохранённый текст.");
    await editor.press("Control+z");
    await expect(editor).not.toContainText("Несохранённый текст.");
    await setMode(page, "Live Preview");
    await editor.press("Control+End");
    await expect(page.locator(".live-heading").first()).toBeVisible();
    await editor.press("Control+Home");
    await editor.press("Control+End");
    await editor.press("Enter");
    await editor.pressSequentially("[[Tar");
    await expect(page.getByRole("option", { name: /Target/ })).toBeVisible();
    await editor.press("Enter");
    await expect(editor).toContainText("[[Target]]");
    await editor.press("End");
    await editor.press("Enter");
    await editor.pressSequentially("[[Target#");
    await expect(page.getByRole("option", { name: /Раздел/ })).toBeVisible();
    await expect(page.getByRole("option", { name: /\^block/ })).toBeVisible();
    await editor.press("Escape");
    await editor.press("Control+a");
    await formatAction(page, "Жирный");
    await expect(editor).toContainText("**---");
    await editor.press("Control+z");
    await editor.fill(
      "# Ошибки отображения\n\n$\\href{javascript:alert(1)}{bad}$\n\n```mermaid\nnot valid diagram syntax\n```\n\nОстальной текст доступен.",
    );
    await setMode(page, "Чтение");
    await expect(reading).toContainText("Не удалось построить диаграмму");
    await expect(reading).toContainText("Остальной текст доступен.");
    await expect(reading.locator(".katex a")).toHaveCount(0);
    expect(await readFile(join(vault, "Guide.md"), "utf8")).toBe(content);
    expect(errors).toEqual([]);
  } finally {
    await stop(app);
  }
});

test("live rich blocks: inline/display math, table, image, Mermaid, source editing and byte-safe undo", async () => {
  test.skip(process.platform !== "win32", "Native WebView2 runs on Windows");
  const run = await mkdtemp(resolve(root, ".build-cache/native-live-blocks-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data"),
    profile = join(run, "profile");
  await mkdir(vault);
  await mkdir(data);
  const content =
    "\uFEFF# Живой документ 😀\r\n\r\nТекст и формула $x+1$.\r\n\r\n![Пиксель](pixel.png)\r\n\r\n| Колонка | Значение |\r\n|---|---|\r\n| Строка | 42 |\r\n\r\n$$a^2$$\r\n\r\n```mermaid\r\nflowchart LR\r\n A[Заметка] --> B[Идея]\r\n```\r\n\r\nКонец документа.\r\n";
  await writeFile(join(vault, "Live.md"), content);
  await writeFile(
    join(vault, "pixel.png"),
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB1kAAAAASUVORK5CYII=",
      "base64",
    ),
  );
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, profile);
    const page = app.page;
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.getByRole("button", { name: "Live", exact: true }).click();
    const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
    await setMode(page, "Live Preview");
    await expect(
      page
        .locator('.live-block-preview[data-live-kind="table"]')
        .getByLabel("Строка 2, столбец 2"),
    ).toHaveValue("42");
    await expect(page.locator(".live-inline-preview .katex")).toHaveCount(1);
    const display = () =>
      page.locator('.live-block-preview[data-live-kind="math"]');
    await expect(display().locator(".katex")).toHaveCount(1);
    await expect(
      page.locator('.live-block-preview img[alt="Пиксель"]'),
    ).toHaveAttribute("src", /^data:image\/png;base64,/);
    await expect(
      page.frameLocator('iframe[title="Диаграмма Mermaid"]').locator("svg"),
    ).toHaveCount(1);
    expect(await readFile(join(vault, "Live.md"), "utf8")).toBe(content);
    await page.screenshot({
      path: test.info().outputPath("live-rich-blocks.png"),
    });
    await toggleTheme(page);
    await expect(page.getByTitle("Диаграмма Mermaid")).toHaveCSS(
      "color-scheme",
      "light",
    );
    await expect(
      page.frameLocator('iframe[title="Диаграмма Mermaid"]').locator("body"),
    ).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(display().locator(".katex")).toHaveCount(1);
    await display()
      .getByRole("button", { name: "Изменить формулу", exact: true })
      .click();
    const sourceFormula = editor
      .locator(".cm-line")
      .filter({ hasText: "$$a^2$$" });
    await expect(sourceFormula).toBeVisible();
    await editor.press("End");
    await editor.press("ArrowLeft");
    await editor.press("ArrowLeft");
    await editor.pressSequentially("+1");
    await expect(editor).toContainText("$$a^2+1$$");
    await editor.press("Control+End");
    await expect(
      display().locator('annotation[encoding="application/x-tex"]'),
    ).toHaveText("a^2+1");
    await page.getByRole("button", { name: "Сохранить", exact: true }).click();
    await expect
      .poll(() => readFile(join(vault, "Live.md"), "utf8"))
      .toBe(content.replace("$$a^2$$", () => "$$a^2+1$$"));
    await expect(
      page.getByRole("button", { name: "Изменить таблицу", exact: true }),
    ).toHaveCount(0);
    await expect(
      page
        .locator('.live-block-preview[data-live-kind="table"]')
        .getByLabel("Строка 2, столбец 2"),
    ).toHaveValue("42");
    await setMode(page, "Исходник");
    await expect(
      editor.locator(".cm-line").filter({ hasText: "| Колонка | Значение |" }),
    ).toBeVisible();
    await expect(page.locator(".live-block-preview")).toHaveCount(0);
    await editor.press("Control+z");
    await editor.press("Control+s");
    await expect
      .poll(() => readFile(join(vault, "Live.md"), "utf8"))
      .toBe(content);
    await setMode(page, "Live Preview");
    await editor.press("Control+End");
    await expect(display().locator(".katex")).toHaveCount(1);
    await editor.press("Control+a");
    await expect(
      page.locator(
        ".live-block-preview:not([data-source-visible]),.live-inline-preview",
      ),
    ).toHaveCount(0);
    await expect(editor).toContainText("```mermaid");
    expect(await readFile(join(vault, "Live.md"), "utf8")).toBe(content);
    expect(errors).toEqual([]);
  } finally {
    await stop(app);
  }
});

test("quiet workspace: default layout, discoverable menus, optional panels, persistence and narrow window", async () => {
  test.skip(process.platform !== "win32", "Native WebView2 runs on Windows");
  const run = await mkdtemp(resolve(root, ".build-cache/native-quiet-ui-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data"),
    profile = join(run, "profile");
  await mkdir(join(vault, "Проекты"), { recursive: true });
  await mkdir(join(vault, "Личное"));
  await mkdir(data);
  const note =
    "# Место для хороших идей\n\nНе нужно записывать всё. Достаточно сохранить то, к чему хочется вернуться.\n\n## На этой неделе\n\n- Дочитать книгу и выписать главное\n- Собрать материалы для нового проекта\n- Оставить время на прогулку без телефона\n\n> Самое полезное в заметках — связи, которые появляются со временем.\n\n## Следующая мысль\n\nНачать с малого. Одна заметка, один вопрос, одна новая связь.\n\n[[Входящие|Открыть входящие]]\n";
  await writeFile(join(vault, "Идеи.md"), note);
  await writeFile(join(vault, "Входящие.md"), "# Входящие\n");
  await writeFile(join(vault, "Чтение.md"), "# Список чтения\n");
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, profile, false);
    const page = app.page;
    await expect(page.locator(".inspector")).toHaveCount(0);
    await expect(
      page.getByRole("toolbar", { name: "Форматирование" }),
    ).toHaveCount(0);
    await page
      .getByRole("button", { name: "Создать хранилище", exact: true })
      .click();
    await expect(
      page
        .getByRole("dialog")
        .getByRole("heading", { name: "Новое хранилище" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Отмена", exact: true }).click();
    await page.screenshot({
      path: test.info().outputPath("quiet-welcome.png"),
    });
    await page.getByRole("button", { name: "Идеи", exact: true }).click();
    await setMode(page, "Live Preview");
    const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
    await editor.press("Control+End");
    await expect(page.locator(".cm-lineNumbers")).toHaveCount(0);
    await page.screenshot({
      path: test.info().outputPath("quiet-workspace.png"),
    });
    await page
      .getByRole("button", { name: "Действия с заметкой", exact: true })
      .click();
    await expect(
      page.getByRole("group", { name: "Действия с заметкой" }),
    ).toContainText("Переименовать");
    await page.keyboard.press("Escape");
    await noteAction(page, "Панель форматирования");
    await expect(
      page.getByRole("toolbar", { name: "Форматирование" }),
    ).toBeVisible();
    await noteAction(page, "Панель форматирования");
    await noteAction(page, "Номера строк");
    await expect(page.locator(".cm-lineNumbers")).toBeVisible();
    await noteAction(page, "Номера строк");
    await page
      .getByRole("button", { name: "Переключить правую панель" })
      .click();
    await expect(page.locator(".inspector")).toBeVisible();
    await expect(
      page.locator(
        ".inspector .properties,.inspector .note-actions,.inspector-document",
      ),
    ).toHaveCount(0);
    await page
      .getByRole("button", { name: "Переключить правую панель" })
      .click();
    await setMode(page, "Чтение");
    await expect(
      page
        .getByRole("region", { name: "Просмотр заметки" })
        .getByRole("heading", { name: "Место для хороших идей" }),
    ).toBeVisible();
    await page.screenshot({
      path: test.info().outputPath("quiet-reading.png"),
    });
    await page.setViewportSize({ width: 900, height: 650 });
    await page.screenshot({ path: test.info().outputPath("quiet-narrow.png") });
    await page
      .getByRole("button", { name: "Переключить левую панель" })
      .click();
    await expect(page.locator(".sidebar")).toHaveCount(0);
    await page
      .getByRole("button", { name: "Переключить левую панель" })
      .click();
    expect(await readFile(join(vault, "Идеи.md"), "utf8")).toBe(note);
    await closeNative(app, page.getByRole("button", { name: "Закрыть окно" }));
    app = await launch(data, profile, false);
    await expect(app.page.locator(".inspector")).toHaveCount(0);
    await expect(
      app.page.getByRole("toolbar", { name: "Форматирование" }),
    ).toHaveCount(0);
  } finally {
    await stop(app);
  }
});

test("vault menu and workspace refinements: switching, drafts, registry guard and editor-only footer", async () => {
  test.skip(process.platform !== "win32", "Native WebView2 runs on Windows");
  const run = await mkdtemp(resolve(root, ".build-cache/native-vault-menu-"));
  const vault = join(run, "Native-MVP"),
    other = join(run, "Работа"),
    data = join(run, "data"),
    profile = join(run, "profile");
  await mkdir(join(vault, "Пустая"), { recursive: true });
  await mkdir(other);
  await mkdir(data);
  const original = "# Личные заметки\n\nПервая запись.\n";
  await writeFile(join(vault, "Начало.md"), original);
  await writeFile(
    join(other, "Проект.md"),
    "# Рабочий проект\n\nДругая папка.\n",
  );
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault, recentVaults: [vault, other] }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, profile, false);
    const page = app.page;
    await expect(
      page
        .getByRole("group", { name: "Боковые панели" })
        .getByRole("button", { name: /Переключить (левую|правую) панель/ }),
    ).toHaveCount(2);
    await expect(
      page.getByRole("img", { name: "Логотип Aether" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Начало", exact: true }).click();
    await page.getByRole("button", { name: "Пустая", exact: true }).click();
    await expect(page.getByText("Папка пуста", { exact: true })).toBeVisible();
    await expect(page.locator(".selected-folder")).toHaveCount(0);
    await page
      .getByRole("button", { name: "Переключить правую панель" })
      .click();
    const [status, main, left, right] = await Promise.all([
      page.locator(".status-bar").boundingBox(),
      page.locator(".main-pane").boundingBox(),
      page.locator(".sidebar").boundingBox(),
      page.locator(".inspector").boundingBox(),
    ]);
    if (!status || !main || !left || !right)
      throw new Error("Missing workspace geometry");
    const height = await page.evaluate(() => innerHeight);
    expect(status.x).toBeCloseTo(main.x, 0);
    expect(status.width).toBeCloseTo(main.width, 0);
    expect(left.y + left.height).toBeCloseTo(height, 0);
    expect(right.y + right.height).toBeCloseTo(height, 0);
    await page.getByRole("button", { name: "Хранилище: Native-MVP" }).click();
    await expect(
      page.getByRole("button", { name: "Переключиться на Native-MVP" }),
    ).toHaveCount(1);
    await expect(
      page.getByRole("button", { name: "Переключиться на Работа" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Открыть хранилище…" }),
    ).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("vault-menu.png") });
    await page.getByRole("button", { name: "Создать хранилище…" }).click();
    await expect(page.locator("dialog[open]")).toContainText("Новое хранилище");
    await page
      .locator("dialog[open]")
      .getByRole("button", { name: "Отмена", exact: true })
      .click();
    const code = await page.evaluate(async () => {
      const native = window as unknown as Window & {
        __TAURI_INTERNALS__: {
          invoke: (
            command: string,
            args: Record<string, unknown>,
          ) => Promise<unknown>;
        };
      };
      try {
        await native.__TAURI_INTERNALS__.invoke("switch_vault", {
          vaultId: "C:/not-a-registered-vault",
        });
        return "allowed";
      } catch (error) {
        return typeof error === "object" && error !== null && "code" in error
          ? String(error.code)
          : String(error);
      }
    });
    expect(code).toBe("InvalidPath");
    const editor = () =>
      page.getByRole("textbox", { name: "Markdown-редактор" });
    await editor().press("Control+End");
    await editor().pressSequentially("Ценный черновик.");
    const switchTo = async (name: string) => {
      await page.locator(".vault-switcher").click();
      await page
        .getByRole("button", { name: `Переключиться на ${name}`, exact: true })
        .click();
    };
    await switchTo("Работа");
    await page
      .locator("dialog[open]")
      .getByRole("button", { name: "Отмена", exact: true })
      .click();
    await expect(editor()).toContainText("Ценный черновик.");
    await switchTo("Работа");
    await page
      .locator("dialog[open]")
      .getByRole("button", { name: "Продолжить", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "Хранилище: Работа" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Проект", exact: true }).click();
    await expect(editor()).toContainText("Рабочий проект");
    await switchTo("Native-MVP");
    await expect(editor()).toContainText("Ценный черновик.");
    expect(await readFile(join(vault, "Начало.md"), "utf8")).toBe(original);
    await page.getByRole("button", { name: "Сохранить", exact: true }).click();
    await expect
      .poll(() => readFile(join(vault, "Начало.md"), "utf8"))
      .toBe(original + "Ценный черновик.");
    await expect(
      page.getByRole("button", { name: "Сохранить", exact: true }),
    ).toHaveCount(0);
    await closeNative(app, page.getByRole("button", { name: "Закрыть окно" }));
    app = await launch(data, profile, false);
    await app.page.locator(".vault-switcher").click();
    await expect(
      app.page.getByRole("button", { name: "Переключиться на Работа" }),
    ).toBeVisible();
  } catch (error) {
    if (app && !app.page.isClosed()) {
      const state = {
        banners: await app.page.locator(".banner").allTextContents(),
        notice: await app.page.locator(".status-bar").innerText(),
        text: await app.page
          .getByRole("textbox", { name: "Markdown-редактор" })
          .allTextContents(),
      };
      await test.info().attach("vault-switch-runtime", {
        body: JSON.stringify(state),
        contentType: "application/json",
      });
      await app.page.screenshot({
        path: test.info().outputPath("vault-switch-failure.png"),
      });
    }
    throw error;
  } finally {
    await stop(app);
  }
});

test("resizable sidebars, rounded tabs and theme-aware caret", async () => {
  test.skip(process.platform !== "win32", "Native WebView2 runs on Windows");
  const run = await mkdtemp(resolve(root, ".build-cache/native-resize-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data"),
    profile = join(run, "profile");
  await mkdir(vault);
  await mkdir(data);
  const text =
    "# Спокойное рабочее место\n\nПанели подстраиваются под ваши заметки.\n";
  await writeFile(join(vault, "Начало.md"), text);
  await writeFile(join(vault, "Идеи.md"), "# Идеи\n");
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, profile);
    const page = app.page;
    await expect(
      page.getByRole("button", { name: "Показать поиск", exact: true }),
    ).toHaveCount(0);
    await expect(
      page
        .locator(".activity-rail")
        .getByRole("button", { name: "Показать проводник" }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".sidebar-view-title")).toHaveText("Файлы");
    await page
      .getByRole("button", { name: "Поиск по хранилищу", exact: true })
      .click();
    await expect(page.locator(".search-panel")).toBeVisible();
    await expect(page.locator(".sidebar-view-title")).toHaveText("Поиск");
    await page.getByRole("button", { name: "Показать проводник" }).click();
    await expect(page.locator(".sidebar-view-title")).toHaveText("Файлы");
    await page.getByRole("button", { name: "Идеи", exact: true }).click();
    await page.getByRole("button", { name: "Начало", exact: true }).click();
    const drag = async (side: string, delta: number) => {
      const handle = page.getByRole("separator", {
        name: `Ширина ${side} панели`,
      });
      const box = (await handle.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + 160);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 + delta, box.y + 160, {
        steps: 8,
      });
      await page.mouse.up();
    };
    const width = async (selector: string) =>
      (await page.locator(selector).boundingBox())!.width;
    await drag("левой", 65);
    expect(await width(".sidebar")).toBeCloseTo(305, 0);
    await drag("правой", -50);
    expect(await width(".right-pane")).toBeCloseTo(310, 0);
    await drag("левой", -200);
    await expect(page.locator(".sidebar")).toHaveCount(0);
    await page.getByRole("button", { name: "Показать проводник" }).click();
    expect(await width(".sidebar")).toBeCloseTo(305, 0);
    await drag("правой", 180);
    await expect(page.locator(".right-pane")).toHaveCount(0);
    await page
      .getByRole("button", { name: "Переключить правую панель" })
      .click();
    expect(await width(".right-pane")).toBeCloseTo(310, 0);
    const leftHandle = page.getByRole("separator", {
      name: "Ширина левой панели",
    });
    await leftHandle.focus();
    await leftHandle.press("ArrowRight");
    expect(await width(".sidebar")).toBeCloseTo(315, 0);
    await leftHandle.press("ArrowLeft");
    const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
    const colors: string[] = [];
    for (const theme of ["light", "dark"]) {
      if ((await page.locator("html").getAttribute("data-theme")) !== theme)
        await toggleTheme(page);
      await editor.click();
      await editor.press("Control+End");
      await expect(page.locator(".cm-cursor").first()).toBeAttached();
      const color = await page
        .locator(".cm-cursor")
        .first()
        .evaluate((node) => getComputedStyle(node).borderLeftColor);
      expect(color).toBe(
        await editor.evaluate((node) => getComputedStyle(node).color),
      );
      colors.push(color);
      await page.screenshot({
        path: test.info().outputPath(`resizable-${theme}.png`),
      });
    }
    expect(colors[0]).not.toBe(colors[1]);
    const viewport = await page.evaluate(() => ({
      width: innerWidth,
      height: innerHeight,
    }));
    await page.setViewportSize({ width: 800, height: 650 });
    expect(await width(".main-pane")).toBeGreaterThanOrEqual(319);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(800);
    await page.setViewportSize(viewport);
    expect(
      await page
        .locator(".tab.active")
        .evaluate((node) =>
          Number.parseFloat(getComputedStyle(node).borderBottomLeftRadius),
        ),
    ).toBeGreaterThan(0);
    expect(await readFile(join(vault, "Начало.md"), "utf8")).toBe(text);
    await closeNative(app, page.getByRole("button", { name: "Закрыть окно" }));
    app = await launch(data, profile);
    expect(
      (await app.page.locator(".sidebar").boundingBox())!.width,
    ).toBeCloseTo(305, 0);
    expect(
      (await app.page.locator(".right-pane").boundingBox())!.width,
    ).toBeCloseTo(310, 0);
  } finally {
    await stop(app);
  }
});

test("responsive property tags stay readable in narrow panes", async () => {
  const run = await mkdtemp(join(root, ".build-cache/native-property-size-")),
    vault = join(run, "Native-MVP"),
    data = join(run, "data");
  await mkdir(vault);
  await mkdir(data);
  const longTag = "длинный-тег-для-проверки-границ-редактора-свойств";
  const source = `---\ntags: [проект, идеи, ${longTag}]\n---\nТекст`;
  const file = join(vault, "MOC - Идеи.md");
  await writeFile(file, source);
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  const app = await launch(data, join(run, "profile"), true),
    page = app.page;
  try {
    await page.getByRole("button", { name: "MOC - Идеи", exact: true }).click();
    const row = page.locator(".inline-property-row:visible").first();
    await expect(row.locator(".property-chip")).toHaveCount(3);
    for (const [width, height] of [
      [1320, 860],
      [800, 560],
      [900, 650],
      [1024, 768],
      [1320, 860],
    ]) {
      await page.setViewportSize({ width, height });
      await expect
        .poll(() =>
          row.evaluate((el) => {
            const name = el
              .querySelector(".inline-property-name")!
              .getBoundingClientRect();
            const value = el
              .querySelector(".inline-property-value")!
              .getBoundingClientRect();
            return value.y >= name.bottom - 1;
          }),
        )
        .toBe(width <= 900);
      await expect(row.locator(".property-chip input").last()).toHaveAttribute(
        "title",
        longTag,
      );
      expect(
        await row.evaluate(
          (el) =>
            el.scrollWidth <= el.clientWidth &&
            Array.from(el.querySelectorAll(".property-chip input"))
              .slice(0, 2)
              .every((input) => input.scrollWidth <= input.clientWidth + 1),
        ),
      ).toBe(true);
      await page.screenshot({
        path: test.info().outputPath(`tags-${width}.png`),
      });
    }
    await page
      .getByRole("button", { name: "Разделить рабочую область", exact: true })
      .click();
    await page.setViewportSize({ width: 800, height: 560 });
    await expect(page.locator(".inline-property-row:visible")).toHaveCount(2);
    await expect
      .poll(() => row.evaluate((el) => el.scrollWidth - el.clientWidth))
      .toBe(0);
    await page.screenshot({ path: test.info().outputPath("tags-split.png") });
    expect(await readFile(file, "utf8")).toBe(source);
  } finally {
    await stop(app);
  }
});

test("responsive split panes preserve sidebar widths and usable tabs", async () => {
  const run = await mkdtemp(join(root, ".build-cache/native-resize-")),
    vault = join(run, "Native-MVP"),
    data = join(run, "data");
  await mkdir(vault);
  await mkdir(data);
  await writeFile(join(vault, "Example.md"), "Short");
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  const app = await launch(data, join(run, "profile"), true),
    page = app.page;
  try {
    await page.getByRole("button", { name: "Example", exact: true }).click();
    const widths = () =>
      page
        .locator(".sidebar,.right-pane")
        .evaluateAll((nodes) =>
          nodes.map((n) => n.getBoundingClientRect().width),
        );
    await page.setViewportSize({ width: 1320, height: 860 });
    const original = await widths();
    await page.setViewportSize({ width: 800, height: 560 });
    for (const side of ["left", "right"]) {
      const box = (await page.locator(".pane-resizer." + side).boundingBox())!;
      const x = box.x + box.width / 2,
        y = box.y + 120;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + (side === "left" ? 55 : -55), y, { steps: 5 });
      await page.mouse.up();
    }
    await page.setViewportSize({ width: 1320, height: 860 });
    await expect.poll(widths).toEqual(original);
    await page
      .getByRole("button", { name: "Разделить рабочую область", exact: true })
      .click();
    const divider = page.locator(".split-divider");
    await divider.press("ArrowRight");
    await expect(divider).toHaveAttribute("aria-valuenow", "55");
    for (const [width, height] of [
      [800, 560],
      [850, 600],
      [900, 650],
      [1024, 768],
      [1280, 720],
      [1920, 1080],
      [800, 560],
      [1320, 860],
    ]) {
      await page.setViewportSize({ width, height });
      if (width === 800) {
        await expect(divider).toHaveAttribute("aria-valuenow", "50");
        await divider.press("ArrowLeft");
      }
      await expect
        .poll(() =>
          page.locator(".group-tab-strip").evaluateAll(
            (nodes) =>
              nodes.filter((node) => {
                const close = node.querySelector(".tab.active .tab-close");
                if (!close || node.clientWidth < 155) return false;
                const r = close.getBoundingClientRect();
                return close.contains(
                  document.elementFromPoint(
                    r.x + r.width / 2,
                    r.y + r.height / 2,
                  ),
                );
              }).length,
          ),
        )
        .toBe(2);
      await expect
        .poll(() =>
          page
            .locator(".editor-tab-panel:visible .inline-property-add")
            .evaluateAll(
              (nodes) =>
                nodes.filter(
                  (n) => n.clientHeight < 70 && n.scrollWidth <= n.clientWidth,
                ).length,
            ),
        )
        .toBe(2);
      expect(
        await page
          .locator(".editor-tab-panel:visible")
          .evaluateAll((nodes) =>
            nodes.every((n) => n.scrollWidth <= n.clientWidth),
          ),
      ).toBe(true);
    }
    await expect(divider).toHaveAttribute("aria-valuenow", "55");
  } finally {
    await stop(app);
  }
});

test("editor tabs, truncated tree labels and unclipped contextual menus", async () => {
  test.skip(process.platform !== "win32", "Native WebView2 runs on Windows");
  const run = await mkdtemp(resolve(root, ".build-cache/native-editor-tabs-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data"),
    profile = join(run, "profile");
  const folder =
    "Очень длинное название папки с материалами для нового проекта";
  await mkdir(join(vault, folder), { recursive: true });
  await mkdir(data);
  await writeFile(
    join(
      vault,
      folder,
      "Заметка с длинным названием для проверки прокрутки.md",
    ),
    "# Заметка\n",
  );
  await writeFile(join(vault, "Начало.md"), "# Начало\n");
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, profile, false);
    const page = app.page;
    await page.getByRole("button", { name: "Начало", exact: true }).click();
    await expect(page.locator(".titlebar .workspace-tabs")).toHaveCount(0);
    await expect(page.locator(".main-pane .workspace-tabs")).toBeVisible();
    const main = (await page.locator(".main-pane").boundingBox())!;
    const tabs = (await page.locator(".workspace-tabs").boundingBox())!;
    expect(tabs.x).toBeCloseTo(main.x, 0);
    expect(tabs.width).toBeCloseTo(main.width, 0);
    const handle = page.getByRole("separator", { name: "Ширина левой панели" });
    await handle.focus();
    for (let step = 0; step < 6; step++) await handle.press("ArrowLeft");
    expect((await page.locator(".sidebar").boundingBox())!.width).toBeCloseTo(
      180,
      0,
    );
    await page.getByRole("button", { name: folder, exact: true }).click();
    const scroll = page.locator(".explorer-scroll");
    const longNote = scroll.getByRole("button", {
      name: /Заметка с длинным названием/,
    });
    await expect(longNote).toBeVisible();
    await expect(longNote).toHaveAttribute("data-tooltip", /прокрутки\.md$/);
    for (const item of [
      longNote,
      scroll.getByRole("button", { name: folder, exact: true }),
    ]) {
      expect(
        await item
          .locator(".tree-entry-name")
          .evaluate(
            (el) =>
              el.clientWidth > 0 &&
              el.scrollWidth > el.clientWidth &&
              getComputedStyle(el).textOverflow === "ellipsis",
          ),
      ).toBe(true);
    }
    expect(await scroll.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(
      0,
    );
    await scroll.evaluate((node) => {
      node.scrollLeft = node.scrollWidth;
    });
    expect(await scroll.evaluate((node) => node.scrollLeft)).toBe(0);
    await page
      .getByRole("button", { name: "Действия с файлами", exact: true })
      .click();
    const menu = page.getByRole("group", {
      name: "Действия с файлами",
      exact: true,
    });
    const menuBox = (await menu.boundingBox())!;
    const sidebar = (await page.locator(".sidebar").boundingBox())!;
    expect(menuBox.x + menuBox.width).toBeGreaterThan(
      sidebar.x + sidebar.width,
    );
    expect(
      await menu.evaluate((node) => {
        const r = node.getBoundingClientRect();
        return node.contains(
          document.elementFromPoint(r.right - 12, r.top + 16),
        );
      }),
    ).toBe(true);
    await menu.getByRole("button", { name: "Обновить дерево" }).click();
    await expect(menu).toHaveCount(0);
    await page.locator(".vault-switcher").click();
    const vaultMenu = page.getByRole("group", {
      name: "Хранилище: Native-MVP",
    });
    expect((await vaultMenu.boundingBox())!.width).toBeGreaterThan(180);
    await expect(
      vaultMenu.getByRole("button", { name: "Создать хранилище…" }),
    ).toBeVisible();
    await page.screenshot({
      path: test.info().outputPath("editor-tabs-vault-menu.png"),
    });
    const viewport = await page.evaluate(() => ({
      width: innerWidth,
      height: innerHeight,
    }));
    await page.setViewportSize({ width: 800, height: 650 });
    await expect
      .poll(() =>
        vaultMenu.evaluate((node) => {
          const r = node.getBoundingClientRect();
          return (
            r.left >= 8 &&
            r.right <= innerWidth - 8 &&
            r.top >= 8 &&
            r.bottom <= innerHeight - 8
          );
        }),
      )
      .toBe(true);
    await page.setViewportSize(viewport);
    await page.keyboard.press("Escape");
    await page
      .getByRole("button", { name: "Поиск по хранилищу", exact: true })
      .click();
    await expect(
      page
        .locator(".sidebar-toolbar")
        .getByRole("button", { name: "Новая заметка" }),
    ).toHaveCount(0);
    await expect(
      page
        .locator(".sidebar-toolbar")
        .getByRole("button", { name: "Новая папка" }),
    ).toHaveCount(0);
    const input = page.getByRole("textbox", { name: "Поиск по содержимому" });
    await input.fill("запрос");
    await page.locator(".search-filters summary").click();
    await page.getByRole("textbox", { name: "Фильтр пути" }).fill("Проект");
    const action = async (name: string) => {
      await page
        .getByRole("button", { name: "Действия поиска", exact: true })
        .click();
      await expect(
        page.getByRole("group", { name: "Действия поиска" }),
      ).not.toContainText("Открыть хранилище");
      await page.getByRole("button", { name, exact: true }).click();
    };
    await action("Сбросить фильтры");
    await expect(input).toHaveValue("запрос");
    await expect(
      page.getByRole("textbox", { name: "Фильтр пути" }),
    ).toHaveValue("");
    await action("Очистить запрос");
    await expect(input).toHaveValue("");
    await action("Обновить результаты");
    await page
      .getByRole("button", { name: "Действия поиска", exact: true })
      .click();
    await page.screenshot({
      path: test.info().outputPath("search-actions.png"),
    });
  } finally {
    await stop(app);
  }
});

test("tab strip scrolls with the wheel and reveals the active note", async () => {
  test.skip(process.platform !== "win32", "Native WebView2 runs on Windows");
  const run = await mkdtemp(resolve(root, ".build-cache/native-tab-scroll-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data"),
    profile = join(run, "profile");
  await mkdir(vault);
  await mkdir(data);
  const names = Array.from(
    { length: 12 },
    (_, i) => `Заметка ${String(i + 1).padStart(2, "0")}`,
  );
  for (const name of names)
    await writeFile(join(vault, `${name}.md`), `# ${name}\n`);
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, profile, false);
    const page = app.page;
    for (const name of names)
      await page.getByRole("button", { name, exact: true }).click();
    const strip = page.getByRole("tablist", { name: "Открытые заметки" });
    expect(
      await strip.evaluate((node) => node.scrollWidth > node.clientWidth),
    ).toBe(true);
    const visibleActive = () =>
      strip.evaluate((node) => {
        const active = node
          .querySelector('[aria-selected="true"]')!
          .closest(".tab")!
          .getBoundingClientRect();
        const box = node.getBoundingClientRect();
        return active.left >= box.left - 1 && active.right <= box.right + 1;
      });
    await expect.poll(visibleActive).toBe(true);
    await strip.hover();
    await page.mouse.wheel(0, -9000);
    await expect.poll(() => strip.evaluate((node) => node.scrollLeft)).toBe(0);
    await page.mouse.wheel(0, 300);
    await expect
      .poll(() => strip.evaluate((node) => node.scrollLeft))
      .toBeGreaterThan(100);
    await page.mouse.wheel(-9000, 0);
    await expect.poll(() => strip.evaluate((node) => node.scrollLeft)).toBe(0);
    await page.mouse.wheel(9000, 0);
    await expect.poll(visibleActive).toBe(true);
    await page.getByRole("button", { name: names[0], exact: true }).click();
    await expect
      .poll(() => strip.evaluate((node) => node.scrollLeft))
      .toBeLessThan(5);
    await expect.poll(visibleActive).toBe(true);
    await page
      .getByRole("button", { name: names.at(-1)!, exact: true })
      .click();
    await expect.poll(visibleActive).toBe(true);
    await page.setViewportSize({ width: 800, height: 650 });
    await expect.poll(visibleActive).toBe(true);
    const lastTab = strip.getByRole("tab", { name: names[11], exact: true });
    const previousTab = strip.getByRole("tab", {
      name: names[10],
      exact: true,
    });
    await lastTab.dragTo(previousTab, { targetPosition: { x: 4, y: 12 } });
    await expect(strip.getByRole("tab").nth(10)).toContainText(names[11]);
    await expect(lastTab).toHaveAttribute("aria-selected", "true");
    await lastTab.press("Alt+Shift+ArrowRight");
    await expect(strip.getByRole("tab").nth(11)).toContainText(names[11]);
    await expect(
      page.getByRole("button", { name: "Открыть новую заметку", exact: true }),
    ).toBeVisible();
    await page.screenshot({
      path: test.info().outputPath("scrolling-tabs.png"),
    });
    await page.keyboard.press("Control+Shift+f");
    await page
      .getByRole("textbox", { name: "Поиск по содержимому" })
      .fill("Заметка");
    await expect(page.locator(".search-hit").first()).toBeVisible();
    await page.screenshot({
      path: test.info().outputPath("search-hierarchy.png"),
    });
    const tabList = page.getByRole("button", {
      name: "Список вкладок",
      exact: true,
    });
    await tabList.click();
    await page
      .getByRole("group", { name: "Список вкладок", exact: true })
      .getByRole("button", { name: names[0], exact: true })
      .click();
    await expect(
      strip.getByRole("tab", { name: names[0], exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Control+,");
    const preferences = page.getByRole("dialog", { name: "Настройки" });
    await preferences
      .getByRole("button", { name: "Рабочее пространство", exact: true })
      .click();
    await preferences.getByRole("switch", { name: /^Список вкладок/ }).click();
    await page.keyboard.press("Escape");
    await expect(tabList).toHaveCount(0);
    expect(await readFile(join(vault, `${names.at(-1)}.md`), "utf8")).toBe(
      `# ${names.at(-1)}\n`,
    );
  } finally {
    await stop(app);
  }
});

test("styled context menus: editor clipboard, inactive files, folders and tabs", async () => {
  test.skip(process.platform !== "win32", "Native WebView2 runs on Windows");
  const run = await mkdtemp(resolve(root, ".build-cache/native-context-menu-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data"),
    profile = join(run, "profile");
  await mkdir(join(vault, "Проект"), { recursive: true });
  await mkdir(data);
  const original = "# Начало\n\nТекст для контекстного меню.\n";
  await writeFile(join(vault, "Начало.md"), original);
  await writeFile(join(vault, "Другая.md"), "# Другая\n");
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, profile, false);
    const page = app.page;
    // Isolate clipboard tests from the user's system clipboard.
    await page.evaluate(() => {
      let text = "";
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (value: string) => {
            text = value;
          },
          readText: async () => text,
        },
      });
    });
    await page.getByRole("button", { name: "Начало", exact: true }).click();
    const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
    await editor.press("Control+End");
    await editor.pressSequentially("Дополнение");
    const expected = original + "Дополнение";
    await page
      .getByRole("button", { name: "Другая", exact: true })
      .click({ button: "right" });
    await expect(
      page.getByRole("menu", { name: "Действия с файлом" }),
    ).toBeVisible();
    await page
      .getByRole("menuitem", { name: "Переименовать", exact: true })
      .click();
    await expect(page.getByRole("textbox", { name: "Имя файла" })).toHaveValue(
      "Другая",
    );
    await page.getByRole("textbox", { name: "Имя файла" }).press("Escape");
    await expect(editor).toContainText("Дополнение");
    await page
      .getByRole("button", { name: "Другая", exact: true })
      .click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "Переместить в корзину", exact: true })
      .click();
    await expect(page.locator("dialog[open]")).toContainText("Другая.md");
    await page
      .locator("dialog[open]")
      .getByRole("button", { name: "Отмена", exact: true })
      .click();
    expect(await readFile(join(vault, "Другая.md"), "utf8")).toBe("# Другая\n");
    await page
      .getByRole("button", { name: "Проект", exact: true })
      .click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "Новая заметка", exact: true })
      .click();
    await expect(
      page.getByRole("textbox", { name: "Название заметки" }),
    ).toHaveValue("Новая заметка");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    expect(
      await readFile(join(vault, "Проект", "Новая заметка.md"), "utf8"),
    ).toBe("");
    await page.getByRole("tab", { name: "Начало", exact: true }).click();
    await editor.press("Control+a");
    await editor.click({ button: "right" });
    await expect(
      page.getByRole("menu", { name: "Действия редактора" }),
    ).toBeVisible();
    await page
      .getByRole("menuitem", { name: "Копировать", exact: false })
      .click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      expected,
    );
    await editor.click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "Вырезать", exact: false })
      .click();
    await expect(editor.locator(".cm-line")).toHaveText("");
    await editor.click({ button: "right" });
    await page.getByRole("menuitem", { name: /^Вставить\s+Ctrl V$/ }).click();
    await expect(editor).toContainText("Дополнение");
    await editor.click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "Отменить", exact: false })
      .click();
    await expect(editor.locator(".cm-line")).toHaveText("");
    await editor.click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "Повторить", exact: false })
      .click();
    await expect(editor).toContainText("Дополнение");
    await page
      .getByRole("button", { name: "Действия с заметкой", exact: true })
      .click();
    const skin = await page
      .getByRole("group", { name: "Действия с заметкой" })
      .evaluate((node) => getComputedStyle(node).backgroundColor);
    await editor.click({ button: "right", position: { x: 100, y: 120 } });
    await expect(
      page.getByRole("group", { name: "Действия с заметкой" }),
    ).toHaveCount(0);
    const menu = page.getByRole("menu", { name: "Действия редактора" });
    expect(
      await menu.evaluate((node) => getComputedStyle(node).backgroundColor),
    ).toBe(skin);
    expect(
      await menu.evaluate((node) => {
        const r = node.getBoundingClientRect();
        return r.right <= innerWidth - 8 && r.bottom <= innerHeight - 8;
      }),
    ).toBe(true);
    await page.screenshot({
      path: test.info().outputPath("editor-context-menu.png"),
    });
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await editor.click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "Сохранить заметку", exact: false })
      .click();
    await expect
      .poll(() => readFile(join(vault, "Начало.md"), "utf8"))
      .toBe(expected);
    await page.getByRole("button", { name: "Другая", exact: true }).click();
    await page
      .getByRole("tab", { name: "Начало", exact: true })
      .click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "Закрыть вкладку", exact: false })
      .click();
    await expect(
      page.getByRole("tab", { name: "Начало", exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("tab", { name: "Другая", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
  } finally {
    await stop(app);
  }
});

test("inline title rename, clean tabs and caret-scoped Live Preview", async () => {
  test.skip(process.platform !== "win32", "Native WebView2 runs on Windows");
  const run = await mkdtemp(resolve(root, ".build-cache/native-inline-title-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data"),
    profile = join(run, "profile");
  await mkdir(vault);
  await mkdir(data);
  const text =
    "Обычный **жирный** и *курсив* и [[Другая|ссылка]] и [сайт](https://example.com) и ~~пункт~~.\n\nКонец\n";
  await writeFile(join(vault, "Начало.md"), text);
  await writeFile(join(vault, "Другая.md"), "# Другая\n");
  await writeFile(join(vault, "Связь.md"), "[[Начало]]\n");
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, profile);
    const page = app.page;
    await expect(page.locator(".new-tab")).toHaveCount(0);
    await page.getByRole("button", { name: "Начало", exact: true }).click();
    await expect(page.locator(".new-tab")).toBeVisible();
    const title = page.getByRole("textbox", { name: "Название заметки" });
    await expect(title).toHaveValue("Начало");
    expect(
      await title.evaluate((node) =>
        parseFloat(getComputedStyle(node).fontSize),
      ),
    ).toBeGreaterThanOrEqual(28);
    await setMode(page, "Live Preview");
    const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
    const move = async (position: number) => {
      await editor.press("Control+Home");
      for (let index = 0; index < position; index++)
        await editor.press("ArrowRight");
    };
    await move(0);
    await expect(editor).not.toContainText("**");
    await expect(editor).not.toContainText("[[");
    await expect(editor).not.toContainText("https://");
    await move(text.indexOf("жирный") + 2);
    await expect(editor).toContainText("**жирный**");
    await expect(editor).not.toContainText("*курсив*");
    await move(text.indexOf("курсив") + 2);
    await expect(editor).toContainText("*курсив*");
    await expect(editor).not.toContainText("**жирный**");
    await move(text.indexOf("Другая") + 2);
    await expect(page.locator(".live-wiki-link")).toHaveText(
      "[[Другая|ссылка]]",
    );
    await move(text.indexOf("сайт") + 1);
    await expect(editor).toContainText("[сайт](https://example.com)");
    await expect(editor).not.toContainText("[[");
    await move(text.indexOf("пункт") + 1);
    await expect(editor).toContainText("~~пункт~~");
    expect(await readFile(join(vault, "Начало.md"), "utf8")).toBe(text);
    await editor.press("Control+End");
    await editor.pressSequentially("!");
    const dot = page.locator(".tab.active .dirty-dot");
    await expect(dot).toBeVisible();
    const nameBox = (await page
      .locator(".tab.active .tab-name")
      .boundingBox())!;
    const dotBox = (await dot.boundingBox())!;
    expect(dotBox.x).toBeGreaterThanOrEqual(nameBox.x + nameBox.width);
    await move(text.indexOf("Другая") + 1);
    await page.screenshot({
      path: test.info().outputPath("live-caret-fragments.png"),
    });
    await editor.press("Control+s");
    await expect
      .poll(() => readFile(join(vault, "Начало.md"), "utf8"))
      .toBe(text + "!");
    await title.fill("Новая заметка");
    await title.press("Enter");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await expect(
      page.getByRole("tab", { name: "Новая заметка", exact: true }),
    ).toBeVisible();
    await expect(title).toHaveValue("Новая заметка");
    expect(await readFile(join(vault, "Новая заметка.md"), "utf8")).toBe(
      text + "!",
    );
    expect(await readFile(join(vault, "Связь.md"), "utf8")).toBe(
      "[[Новая заметка]]\n",
    );
    const section = page.locator(".relations-section").first();
    await expect(section).toBeVisible();
    await section.locator("summary").click();
    await expect(section).not.toHaveAttribute("open", "");
    const outgoing = page.locator(".relations-section").nth(1);
    await outgoing.locator("summary").click();
    await expect(outgoing).not.toHaveAttribute("open", "");
    const incomingBounds = (await section.boundingBox())!;
    const outgoingBounds = (await outgoing.boundingBox())!;
    expect(incomingBounds.height).toBe(outgoingBounds.height);
    expect(outgoingBounds.y - incomingBounds.y).toBe(incomingBounds.height);
    await page.screenshot({
      path: test.info().outputPath("collapsed-inspector.png"),
    });
    await outgoing.locator("summary").click();
    await section.locator("summary").click();
    await page.screenshot({
      path: test.info().outputPath("inline-title-and-inspector.png"),
    });
    await page
      .getByRole("button", { name: "Закрыть Новая заметка", exact: true })
      .click();
    await expect(page.locator(".new-tab")).toHaveCount(0);
  } finally {
    await stop(app);
  }
});

test("instant new note and inline rename without dialog or input chrome", async () => {
  test.skip(process.platform !== "win32", "Native WebView2 runs on Windows");
  const run = await mkdtemp(resolve(root, ".build-cache/native-instant-note-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data"),
    profile = join(run, "profile");
  await mkdir(vault);
  await mkdir(data);
  await writeFile(join(vault, "Новая заметка.md"), "existing content\n");
  await writeFile(join(vault, "Связь.md"), "[[Новая заметка 1]]\n");
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, profile, false);
    const page = app.page;
    await page
      .locator(".file-tree")
      .getByRole("button", { name: "Новая заметка", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Открыть новую заметку", exact: true })
      .click();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    const title = page.getByRole("textbox", { name: "Название заметки" });
    await expect(title).toHaveValue("Новая заметка 1");
    await expect(title).toBeFocused();
    expect(await readFile(join(vault, "Новая заметка.md"), "utf8")).toBe(
      "existing content\n",
    );
    expect(await readFile(join(vault, "Новая заметка 1.md"), "utf8")).toBe("");
    const skin = await title.evaluate((node) => {
      const style = getComputedStyle(node);
      return {
        background: style.backgroundColor,
        shadow: style.boxShadow,
        border: style.borderTopWidth,
      };
    });
    expect(skin.background).toBe("rgba(0, 0, 0, 0)");
    expect(skin.shadow).toBe("none");
    expect(skin.border).toBe("0px");
    await page.getByRole("button", { name: "Связь", exact: true }).click();
    const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
    await expect(
      page.getByRole("tab", { name: "Связь", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(editor.locator(".cm-line")).toHaveCount(2);
    await editor.press("Control+End");
    await editor.pressSequentially("[[Новая заметка 1]]");
    await editor.press("Control+s");
    await expect
      .poll(() => readFile(join(vault, "Связь.md"), "utf8"))
      .toBe("[[Новая заметка 1]]\n[[Новая заметка 1]]");
    await page
      .getByRole("tab", { name: "Новая заметка 1", exact: true })
      .click();
    await editor.locator(".cm-line").click();
    await editor.pressSequentially("Текст черновика");
    await expect(editor.locator(".cm-line")).toContainText("Текст черновика");
    await title.fill("Идея");
    await title.press("Enter");
    await expect(page.locator(".banner.error")).toContainText(
      "Сохраните изменения перед переименованием",
    );
    expect(await readFile(join(vault, "Новая заметка 1.md"), "utf8")).toBe("");
    await title.press("Escape");
    await editor.press("Control+s");
    await expect
      .poll(() => readFile(join(vault, "Новая заметка 1.md"), "utf8"))
      .toBe("Текст черновика");
    await title.fill("Идея");
    await title.press("Enter");
    await expect(
      page.getByRole("tab", { name: "Идея", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Идея", exact: true }),
    ).toBeVisible();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    expect(await readFile(join(vault, "Идея.md"), "utf8")).toBe(
      "Текст черновика",
    );
    const renamedLinks = await readFile(join(vault, "Связь.md"), "utf8");
    expect(renamedLinks.match(/\[\[Идея\]\]/g)).toHaveLength(2);
    expect(renamedLinks.replaceAll("[[Идея]]", "")).toBe("\n");
    await page.getByRole("tab", { name: "Связь", exact: true }).click();
    await expect(editor).toContainText("[[Идея]]");
    await expect(editor).not.toContainText("Новая заметка 1");
    await page.getByRole("tab", { name: "Идея", exact: true }).click();
    await title.fill("Мысль");
    await editor.click();
    await expect(
      page.getByRole("tab", { name: "Мысль", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Мысль", exact: true }),
    ).toBeVisible();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await page.screenshot({
      path: test.info().outputPath("instant-rename.png"),
    });
  } finally {
    await stop(app);
  }
});

test("wiki completion styling, uniform brackets and automatic closing", async () => {
  test.skip(process.platform !== "win32", "Native WebView2 runs on Windows");
  const run = await mkdtemp(resolve(root, ".build-cache/native-wiki-input-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data"),
    profile = join(run, "profile");
  await mkdir(join(vault, "Проект"), { recursive: true });
  await mkdir(data);
  await writeFile(join(vault, "Редактор.md"), "[[Цель]]\n\nКонец");
  await writeFile(join(vault, "Цель.md"), "# Лишний заголовок\n");
  await writeFile(
    join(vault, "Проект", "Цель 2.md"),
    "# Дублирующий заголовок\n",
  );
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, profile, false);
    const page = app.page;
    await page.getByRole("button", { name: "Редактор", exact: true }).click();
    const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
    const uniform = async () => {
      const colors = await editor
        .locator(".cm-line")
        .first()
        .evaluate((line) => {
          const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
          const found: string[] = [];
          while (walker.nextNode()) {
            const text = walker.currentNode;
            for (const char of text.textContent ?? "")
              if (char === "[" || char === "]")
                found.push(getComputedStyle(text.parentElement!).color);
          }
          return found;
        });
      expect(colors).toHaveLength(4);
      expect(new Set(colors).size).toBe(1);
      expect(colors[0]).toBe(
        await page
          .locator(".wiki-link")
          .first()
          .evaluate((node) => getComputedStyle(node).color),
      );
    };
    await editor.press("Control+Home");
    await editor.press("ArrowRight");
    await uniform();
    await editor.press("ArrowRight");
    await uniform();
    await setMode(page, "Live Preview");
    await editor.press("Control+Home");
    await editor.press("ArrowRight");
    await uniform();
    await editor.press("ArrowRight");
    await uniform();
    await editor.press("Control+End");
    await editor.press("Enter");
    await editor.pressSequentially("[");
    await expect(editor.locator(".cm-line").last()).toHaveText("[]");
    await editor.pressSequentially("[");
    await expect(editor.locator(".cm-line").last()).toHaveText("[[]]");
    await editor.pressSequentially("Це");
    const popup = page.locator(".cm-tooltip-autocomplete");
    await expect(popup).toBeVisible();
    await expect(popup).not.toContainText("Лишний заголовок");
    await expect(popup).not.toContainText("Дублирующий заголовок");
    await expect(
      popup.locator(".cm-completionDetail").filter({ hasText: "Проект" }),
    ).toHaveCount(1);
    expect(
      await popup.evaluate((node) => getComputedStyle(node).borderRadius),
    ).toBe("8px");
    expect(
      await popup
        .locator("ul")
        .evaluate((node) => getComputedStyle(node).paddingTop),
    ).toBe("5px");
    await page.screenshot({
      path: test.info().outputPath("wiki-completion-dark.png"),
    });
    await toggleTheme(page);
    await setMode(page, "Исходник");
    await editor.press("Control+Space");
    await expect(popup).toBeVisible();
    await page.screenshot({
      path: test.info().outputPath("wiki-completion-light.png"),
    });
    await page.getByRole("option", { name: "Цель", exact: true }).click();
    await expect(editor.locator(".cm-line").last()).toHaveText("[[Цель]]");
    await editor.press("End");
    await editor.press("Enter");
    await editor.pressSequentially("[[");
    await expect(editor.locator(".cm-line").last()).toHaveText("[[]]");
    await editor.press("Backspace");
    await expect(editor.locator(".cm-line").last()).toHaveText("[]");
    await editor.press("Backspace");
    await expect(editor.locator(".cm-line").last()).toHaveText("");
    expect(await readFile(join(vault, "Редактор.md"), "utf8")).toBe(
      "[[Цель]]\n\nКонец",
    );
  } finally {
    await stop(app);
  }
});

test("move notes by dragging, update links, reveal menus and root-only plus", async () => {
  test.skip(process.platform !== "win32", "Native WebView2 runs on Windows");
  const run = await mkdtemp(resolve(root, ".build-cache/native-file-move-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data"),
    profile = join(run, "profile");
  await mkdir(join(vault, "A"), { recursive: true });
  await mkdir(join(vault, "B", "Nested"), { recursive: true });
  await mkdir(data);
  const note = "# Note\n\n[[./Other#anchor|alias]]\n![image](image.png)\n";
  await writeFile(join(vault, "A", "Note.md"), note);
  await writeFile(join(vault, "A", "Other.md"), "# Other\n\n## anchor\n");
  await writeFile(
    join(vault, "A", "image.png"),
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j4l8AAAAASUVORK5CYII=",
      "base64",
    ),
  );
  const reference =
    "# Ref\n\n[[Note#anchor|short]]\n[[A/Note#anchor|explicit]]\n[markdown](A/Note.md)\n";
  await writeFile(join(vault, "Ref.md"), reference);
  await writeFile(join(vault, "Clash.md"), "root collision\n");
  await writeFile(join(vault, "B", "Clash.md"), "destination collision\n");
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, profile);
    const page = app.page;
    const file = (path: string) =>
      page.locator(`.tree-item[data-tooltip="${path}"]`);
    const expand = async (path: string) => {
      if ((await file(path).getAttribute("aria-expanded")) !== "true")
        await file(path).click();
    };
    await expand("A");
    await file("A/Note.md").click();
    await file("A/Note.md").dragTo(file("B"));
    await expect(
      page.getByRole("tab", { name: "Note", exact: true }),
    ).toHaveAttribute("data-tooltip", "B/Note.md");
    expect(await readFile(join(vault, "B", "Note.md"), "utf8")).toContain(
      "![image](../A/image.png)",
    );
    expect(await readFile(join(vault, "B", "Note.md"), "utf8")).toContain(
      "[[A/Other#anchor|alias]]",
    );
    let ref = await readFile(join(vault, "Ref.md"), "utf8");
    expect(ref).toContain("[[Note#anchor|short]]");
    expect(ref).toContain("[[B/Note#anchor|explicit]]");
    expect(ref).toContain("[markdown](B/Note.md)");
    await expand("B");
    await file("B/Note.md").dragTo(file("B/Nested"));
    await expect(
      page.getByRole("tab", { name: "Note", exact: true }),
    ).toHaveAttribute("data-tooltip", "B/Nested/Note.md");
    expect(
      await readFile(join(vault, "B", "Nested", "Note.md"), "utf8"),
    ).toContain("../../A/image.png");
    await expand("B/Nested");
    await file("B/Nested/Note.md").dragTo(page.locator(".explorer-scroll"), {
      targetPosition: { x: 15, y: 600 },
    });
    await expect(
      page.getByRole("tab", { name: "Note", exact: true }),
    ).toHaveAttribute("data-tooltip", "Note.md");
    expect(await readFile(join(vault, "Note.md"), "utf8")).toContain(
      "![image](A/image.png)",
    );
    ref = await readFile(join(vault, "Ref.md"), "utf8");
    expect(ref).toContain("[markdown](Note.md)");
    expect(ref).toContain("[[Note#anchor|short]]");
    await file("Clash.md").dragTo(file("B"));
    await expect(page.locator(".banner.error")).toContainText("существует");
    expect(await readFile(join(vault, "Clash.md"), "utf8")).toBe(
      "root collision\n",
    );
    expect(await readFile(join(vault, "B", "Clash.md"), "utf8")).toBe(
      "destination collision\n",
    );
    await page.getByRole("button", { name: "Скрыть ошибку" }).click();
    // Record only OS-reveal invocations, without opening windows on the user's desktop.
    const scope = await page.evaluate(async () => {
      const runtime = window as unknown as {
        __TAURI_INTERNALS__: {
          invoke: (
            command: string,
            args?: Record<string, unknown>,
            options?: unknown,
          ) => Promise<unknown>;
        };
        __revealCalls: unknown[];
      };
      const original = runtime.__TAURI_INTERNALS__.invoke.bind(
        runtime.__TAURI_INTERNALS__,
      );
      const vaults = (await original("list_vaults", {})) as { id: string }[];
      let rejected = "";
      try {
        await original("reveal_in_explorer", {
          vaultId: vaults[0].id,
          path: "../outside",
        });
      } catch (error) {
        rejected = (error as { code: string }).code;
      }
      runtime.__revealCalls = [];
      const fetchOriginal = window.fetch.bind(window);
      window.fetch = async (input, options) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.includes("/reveal_in_explorer")) {
          runtime.__revealCalls.push(JSON.parse(String(options?.body)));
          return new Response("null", {
            headers: {
              "Content-Type": "application/json",
              "Tauri-Response": "ok",
            },
          });
        }
        return fetchOriginal(input, options);
      };
      return rejected;
    });
    expect(scope).toBe("InvalidPath");
    await file("Note.md").click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "Открыть в проводнике", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Действия с файлами", exact: true })
      .click();
    const filesMenu = page.getByRole("group", {
      name: "Действия с файлами",
      exact: true,
    });
    await expect(filesMenu).not.toContainText("Новые файлы в корне");
    await filesMenu
      .getByRole("button", { name: "Открыть хранилище в проводнике" })
      .click();
    const backlink = page
      .locator('.inspector .relation-link[data-tooltip^="Ref.md:"]')
      .first();
    await expect(backlink).toBeVisible();
    await backlink.click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "Открыть в проводнике", exact: true })
      .click();
    const calls = await page.evaluate(() =>
      (
        window as unknown as { __revealCalls: { path: string }[] }
      ).__revealCalls.map((call) => call.path),
    );
    expect(calls).toEqual(["Note.md", "", "Ref.md"]);
    await file("A").click();
    await page
      .getByRole("button", { name: "Открыть новую заметку", exact: true })
      .click();
    await expect(
      page.getByRole("textbox", { name: "Название заметки" }),
    ).toHaveValue("Новая заметка");
    expect(await readFile(join(vault, "Новая заметка.md"), "utf8")).toBe("");
    expect(
      await access(join(vault, "A", "Новая заметка.md")).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    await page.screenshot({
      path: test.info().outputPath("drag-drop-files.png"),
    });
  } finally {
    await stop(app);
  }
});

test("instant folders and inline tree file renaming without path dialogs", async () => {
  test.skip(process.platform !== "win32", "Native WebView2 runs on Windows");
  const run = await mkdtemp(resolve(root, ".build-cache/native-inline-tree-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data"),
    profile = join(run, "profile");
  await mkdir(join(vault, "Родитель"), { recursive: true });
  await mkdir(join(vault, "Новая папка"));
  await mkdir(data);
  await writeFile(join(vault, "Родитель", "Заметка.md"), "# Текст\n");
  await writeFile(join(vault, "Связь.md"), "[[Родитель/Заметка]]\n");
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, profile, false);
    const page = app.page;
    const file = (path: string) =>
      page.locator(`.tree-item[data-tooltip="${path}"]`);
    await page
      .locator(".sidebar-toolbar")
      .getByRole("button", { name: "Новая папка", exact: true })
      .click();
    const folderName = page.getByRole("textbox", { name: "Имя папки" });
    await expect(folderName).toHaveValue("Новая папка 1");
    await expect(folderName).toBeFocused();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await folderName.fill("Планы");
    await folderName.press("Enter");
    await expect(file("Планы")).toBeVisible();
    expect(await readdir(join(vault, "Планы"))).toEqual([]);
    await file("Родитель").click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "Новая папка", exact: true })
      .click();
    await expect(folderName).toHaveValue("Новая папка");
    await expect(folderName).toBeFocused();
    await expect(file("Родитель")).toHaveAttribute("aria-expanded", "true");
    await folderName.fill("Материалы");
    await page.locator(".sidebar-view-title").click();
    await expect(file("Родитель/Материалы")).toBeVisible();
    expect(await readdir(join(vault, "Родитель", "Материалы"))).toEqual([]);
    await page.getByRole("button", { name: "Связь", exact: true }).click();
    const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
    await editor.press("Control+End");
    await editor.pressSequentially("!");
    await editor.press("Control+s");
    await expect
      .poll(() => readFile(join(vault, "Связь.md"), "utf8"))
      .toBe("[[Родитель/Заметка]]\n!");
    await file("Родитель/Заметка.md").click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "Переименовать", exact: true })
      .click();
    const fileName = page.getByRole("textbox", { name: "Имя файла" });
    await expect(fileName).toHaveValue("Заметка");
    await expect(fileName).toBeFocused();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await page.screenshot({
      path: test.info().outputPath("inline-file-name.png"),
    });
    await fileName.fill("Идея");
    await fileName.press("Enter");
    await expect(file("Родитель/Идея.md")).toBeVisible();
    expect(await readFile(join(vault, "Родитель", "Идея.md"), "utf8")).toBe(
      "# Текст\n",
    );
    expect(await readFile(join(vault, "Связь.md"), "utf8")).toBe(
      "[[Родитель/Идея]]\n!",
    );
    await expect(editor).toContainText("Родитель/Идея");
    await page
      .getByRole("button", { name: "Действия с заметкой", exact: true })
      .click();
    await page
      .getByRole("group", { name: "Действия с заметкой" })
      .getByRole("button", { name: "Переименовать", exact: true })
      .click();
    await expect(
      page.getByRole("textbox", { name: "Название заметки" }),
    ).toBeFocused();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page
      .locator(".sidebar-toolbar")
      .getByRole("button", { name: "Новая папка", exact: true })
      .click();
    await expect(folderName).toHaveValue("Новая папка 1");
    await expect(page.locator(".tree-item.selected")).toHaveCount(0);
    await expect(page.locator(".tree-item.is-editing")).toHaveCount(1);
    await folderName.fill("Новая папка");
    await folderName.press("Enter");
    await expect(page.locator(".banner.error")).toContainText("существует");
    await expect(folderName).toBeVisible();
    await folderName.press("Escape");
    expect(await readdir(join(vault, "Новая папка"))).toEqual([]);
    expect(await readdir(join(vault, "Новая папка 1"))).toEqual([]);
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await page
      .locator(".sidebar-toolbar")
      .getByRole("button", { name: "Новая заметка", exact: true })
      .click();
    await expect(
      page.getByRole("textbox", { name: "Название заметки" }),
    ).toHaveValue("Новая заметка");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await file("Родитель").click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "Новая заметка", exact: true })
      .click();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await expect
      .poll(async () => {
        try {
          return await readFile(
            join(vault, "Родитель", "Новая заметка.md"),
            "utf8",
          );
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
          throw error;
        }
      })
      .toBe("");
  } finally {
    await stop(app);
  }
});

test("folder context rename and trash preserve contents and refresh nested tabs", async () => {
  test.skip(process.platform !== "win32", "Native WebView2 runs on Windows");
  const run = await mkdtemp(
    resolve(root, ".build-cache/native-folder-actions-"),
  );
  const vault = join(run, "Native-MVP"),
    data = join(run, "data"),
    profile = join(run, "profile");
  await mkdir(join(vault, "Проект", "Вложено"), { recursive: true });
  await mkdir(data);
  const note = "# Заметка\n\n![image](../image.png)\n";
  await writeFile(join(vault, "Проект", "Вложено", "Заметка.md"), note);
  await writeFile(
    join(vault, "Проект", "image.png"),
    Buffer.from([1, 2, 3, 4]),
  );
  await writeFile(
    join(vault, "Связь.md"),
    "[[Проект/Вложено/Заметка]]\n[markdown](Проект/Вложено/Заметка.md)\n",
  );
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, profile, false);
    const page = app.page;
    const entry = (path: string) =>
      page.locator(`.tree-item[data-tooltip="${path}"]`);
    await entry("Проект").click();
    await entry("Проект/Вложено").click();
    await entry("Проект/Вложено/Заметка.md").click();
    const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
    await editor.press("Control+End");
    await editor.pressSequentially("черновик");
    expect(
      await readFile(join(vault, "Проект", "Вложено", "Заметка.md"), "utf8"),
    ).toBe(note);
    await editor.press("Control+s");
    await expect
      .poll(() =>
        readFile(join(vault, "Проект", "Вложено", "Заметка.md"), "utf8"),
      )
      .toBe(note + "черновик");
    await entry("Связь.md").click();
    const rename = async (path: string, name: string) => {
      await entry(path).click({ button: "right" });
      await expect(
        page.getByRole("menuitem", {
          name: "Переместить в корзину",
          exact: true,
        }),
      ).toBeVisible();
      await page
        .getByRole("menuitem", { name: "Переименовать", exact: true })
        .click();
      const input = page.getByRole("textbox", { name: "Имя папки" });
      await input.fill(name);
      await input.press("Enter");
      await expect(entry(name)).toBeVisible();
    };
    await rename("Проект", "Архив");
    await expect(
      page.getByRole("tab", { name: "Заметка", exact: true }),
    ).toHaveAttribute("data-tooltip", "Архив/Вложено/Заметка.md");
    await expect(editor).toContainText("Архив/Вложено/Заметка");
    expect(
      await readFile(join(vault, "Архив", "Вложено", "Заметка.md"), "utf8"),
    ).toBe(note + "черновик");
    expect(await readFile(join(vault, "Архив", "image.png"))).toEqual(
      Buffer.from([1, 2, 3, 4]),
    );
    await noteAction(page, "Отменить переименование");
    await page
      .locator("dialog[open]")
      .getByRole("button", { name: "Отменить переименование", exact: true })
      .click();
    await expect(entry("Проект")).toBeVisible();
    await expect(
      page.getByRole("tab", { name: "Заметка", exact: true }),
    ).toHaveAttribute("data-tooltip", "Проект/Вложено/Заметка.md");
    await expect(editor).toContainText("Проект/Вложено/Заметка");
    await rename("Проект", "Архив");
    await entry("Архив").click({ button: "right" });
    await page.screenshot({
      path: test.info().outputPath("folder-context-actions.png"),
    });
    await page
      .getByRole("menuitem", { name: "Переместить в корзину", exact: true })
      .click();
    await page
      .locator("dialog[open]")
      .getByRole("button", { name: "Отмена", exact: true })
      .click();
    expect(
      await readFile(join(vault, "Архив", "Вложено", "Заметка.md"), "utf8"),
    ).toBe(note + "черновик");
    await entry("Архив").click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "Переместить в корзину", exact: true })
      .click();
    await page
      .locator("dialog[open]")
      .getByRole("button", { name: "В корзину", exact: true })
      .click();
    await expect(entry("Архив")).toHaveCount(0);
    await expect(
      page.getByRole("tab", { name: "Заметка", exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("tab", { name: "Связь", exact: true }),
    ).toBeVisible();
    const trash = join(vault, ".aether", "trash");
    const holder = (await readdir(trash)).find((name) =>
      name.startsWith("folder-"),
    )!;
    expect(
      await readFile(
        join(trash, holder, "Архив", "Вложено", "Заметка.md"),
        "utf8",
      ),
    ).toBe(note + "черновик");
    expect(await readFile(join(trash, holder, "Архив", "image.png"))).toEqual(
      Buffer.from([1, 2, 3, 4]),
    );
  } finally {
    await stop(app);
  }
});

test("graph view: navigation, filters, dragging and preserved draft", async () => {
  const run = await mkdtemp(join(root, ".build-cache/native-graph-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data");
  await mkdir(vault);
  await mkdir(data);
  await writeFile(join(vault, "Alpha.md"), "# Alpha\n[[Beta]]\n");
  await writeFile(join(vault, "Beta.md"), "# Beta\n[[Gamma]]\n");
  await writeFile(join(vault, "Gamma.md"), "# Gamma\n");
  await writeFile(join(vault, "Orphan.md"), "# Orphan\n");
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, join(run, "profile"), false);
    const page = app.page;
    await page.getByRole("button", { name: "Alpha", exact: true }).click();
    const editor = page.getByRole("textbox", { name: "Markdown-редактор" });
    await editor.press("Control+End");
    await editor.pressSequentially("Draft");
    await page
      .getByRole("button", { name: "Граф связей", exact: true })
      .click();
    const graph = page.getByRole("region", {
      name: "Граф связей",
      exact: true,
    });
    await expect(graph.locator(".graph-node")).toHaveCount(4);
    const graphTab = page.getByRole("tab", {
      name: "Граф связей",
      exact: true,
    });
    await expect(graphTab).toHaveCount(1);
    await expect(graphTab).toHaveAttribute("aria-selected", "true");
    await page.getByRole("tab", { name: "Alpha", exact: true }).click();
    await expect(graph).toBeHidden();
    await expect(editor).toContainText("Draft");
    await graphTab.click();
    await expect(graph).toBeVisible();
    await page
      .getByRole("button", { name: "Граф связей", exact: true })
      .click();
    await expect(graphTab).toHaveCount(1);

    await graph.getByLabel("Локальный граф", { exact: true }).check();
    await expect(graph.locator(".graph-node")).toHaveCount(2);
    await graph.getByLabel("Глубина", { exact: true }).fill("2");
    await expect(graph.locator(".graph-node")).toHaveCount(3);
    await graph.getByLabel("Локальный граф", { exact: true }).uncheck();
    await graph.getByLabel("Заметки без связей", { exact: true }).uncheck();
    await expect(graph.locator(".graph-node")).toHaveCount(3);
    const canvas = graph.getByLabel("Полотно графа", { exact: true });
    const transform = canvas.locator(":scope > g");
    const zoom = async () =>
      Number(
        (await transform.getAttribute("transform"))?.match(
          /scale\(([^)]+)\)/,
        )?.[1],
      );
    const initialZoom = await zoom();
    await canvas.focus();
    await canvas.press("+");
    await expect.poll(zoom).toBeGreaterThan(initialZoom);
    const beforePan = await transform.getAttribute("transform");
    const box = await canvas.boundingBox();
    if (!box) throw new Error("Graph canvas missing");
    await page.mouse.move(box.x + 40, box.y + 60);
    await page.mouse.down();
    await page.mouse.move(box.x + 100, box.y + 100, { steps: 5 });
    await page.mouse.up();
    await expect(transform).not.toHaveAttribute("transform", beforePan!);
    const beta = graph.getByRole("button", { name: "Beta.md", exact: true });
    const nodeBox = await beta.locator("circle").boundingBox();
    if (!nodeBox) throw new Error("Graph node missing");
    await page.mouse.move(
      nodeBox.x + nodeBox.width / 2,
      nodeBox.y + nodeBox.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(nodeBox.x + 90, nodeBox.y + 70, { steps: 5 });
    await page.mouse.up();
    await expect(graph).toBeVisible();
    await page.screenshot({ path: join(run, "graph.png") });
    await graph.getByText("Силы", { exact: true }).click();
    await page.screenshot({ path: join(run, "graph-settings-dark.png") });
    await toggleTheme(page);
    await page.setViewportSize({ width: 850, height: 650 });
    await page.screenshot({
      path: join(run, "graph-settings-light-narrow.png"),
    });
    await graph.getByLabel("Поиск заметок", { exact: true }).fill("Beta");
    await expect(graph.locator(".graph-node")).toHaveCount(1);
    await graph
      .getByRole("button", { name: "Очистить поиск", exact: true })
      .click();
    await expect(graph.locator(".graph-counts")).toHaveText("3 · 2");
    await graph
      .getByRole("button", { name: "Вписать граф", exact: true })
      .click();
    await graph
      .getByRole("button", { name: "Настройки графа", exact: true })
      .click();
    await expect(
      graph.getByRole("complementary", {
        name: "Настройки графа",
        exact: true,
      }),
    ).toHaveCount(0);

    await page
      .getByRole("button", { name: "Закрыть граф", exact: true })
      .click();
    await expect(editor).toContainText("Draft");
    expect(await readFile(join(vault, "Alpha.md"), "utf8")).not.toContain(
      "Draft",
    );
    await page
      .getByRole("button", { name: "Граф связей", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Beta.md", exact: true })
      .press("Enter");
    await expect(editor).toContainText("# Beta");
  } finally {
    await stop(app);
  }
});

test("graph tab shares ordering, keyboard actions and restart restoration with notes", async () => {
  const run = await mkdtemp(join(root, ".build-cache/native-graph-tab-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data"),
    profile = join(run, "profile");
  await mkdir(vault);
  await mkdir(data);
  await writeFile(join(vault, "A.md"), "# A\n[[B]]\n");
  await writeFile(join(vault, "B.md"), "# B\n");
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, profile, false);
    let page = app.page;
    await page.getByRole("button", { name: "A", exact: true }).click();
    await page.getByRole("button", { name: "B", exact: true }).click();
    await page
      .getByRole("button", { name: "Граф связей", exact: true })
      .click();
    let graphTab = page.getByRole("tab", { name: "Граф связей", exact: true });
    await graphTab.dragTo(page.getByRole("tab", { name: "A", exact: true }), {
      targetPosition: { x: 4, y: 12 },
    });
    await expect(page.getByRole("tab").first()).toHaveText("Граф связей");
    await expect(graphTab).toHaveAttribute("aria-selected", "true");
    await graphTab.press("Alt+Shift+ArrowRight");
    await expect(page.getByRole("tab").nth(1)).toHaveText("Граф связей");
    await closeNative(
      app,
      page.getByRole("button", { name: "Закрыть окно", exact: true }),
    );
    app = await launch(data, profile, false);
    page = app.page;
    graphTab = page.getByRole("tab", { name: "Граф связей", exact: true });
    await expect(page.getByRole("tab").nth(1)).toHaveText("Граф связей");
    await expect(graphTab).toHaveAttribute("aria-selected", "true");
    await page.getByRole("button", { name: "Закрыть A", exact: true }).click();
    await expect(page.getByRole("tab").first()).toHaveText("Граф связей");
    await graphTab.click({ button: "right" });
    await page.screenshot({
      path: test.info().outputPath("graph-tab-menu.png"),
    });
    await page.getByRole("menuitem", { name: /^Закрыть вкладку/ }).click();
    await expect(graphTab).toHaveCount(0);
    await expect(
      page.getByRole("tab", { name: "B", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
  } finally {
    await stop(app);
  }
});

test("graph persistence: layout, context navigation, refresh and restart", async () => {
  const run = await mkdtemp(join(root, ".build-cache/native-graph-state-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data"),
    profile = join(run, "profile");
  await mkdir(vault);
  await mkdir(data);
  await writeFile(join(vault, "A.md"), "# A\n[[B]]\n");
  await writeFile(join(vault, "B.md"), "# B\n[[C]]\n");
  await writeFile(join(vault, "C.md"), "# C\n");
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, profile, false);
    let page = app.page;
    await page.getByRole("button", { name: "A", exact: true }).click();
    await page
      .getByRole("button", { name: "Граф связей", exact: true })
      .click();
    let graph = page.getByRole("region", { name: "Граф связей", exact: true });
    await expect(graph.locator(".graph-node")).toHaveCount(3);
    const b = graph.getByRole("button", { name: "B.md", exact: true });
    const box = await b.locator("circle").boundingBox();
    if (!box) throw new Error("Node missing");
    const beforeDrag = await b.getAttribute("transform");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 80, box.y + 60, { steps: 5 });
    await page.mouse.up();
    await expect(b).not.toHaveAttribute("transform", beforeDrag!);
    await writeFile(join(vault, "C.md"), "# C changed\n[[A]]\n");
    await expect(graph.locator(".graph-counts")).toHaveText("3 · 3");
    await b.locator("circle").click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "Открыть в новой вкладке", exact: true })
      .click();
    await expect(
      page.getByRole("tab", { name: "B", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("tab", { name: "Граф связей", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await b.locator("circle").click({ button: "right" });
    await page
      .getByRole("menuitem", {
        name: "Локальный граф этой заметки",
        exact: true,
      })
      .click();
    await expect(graph.locator(".graph-local-root")).toHaveText("B.md");
    await graph.getByLabel("Размер узлов", { exact: true }).fill("1.6");
    const canvas = graph.getByLabel("Полотно графа", { exact: true });
    await canvas.focus();
    await canvas.press("+");
    const camera = await canvas.locator(":scope > g").getAttribute("transform");
    const zoom = camera?.match(/scale\(([^)]+)\)/)?.[1];
    if (!zoom) throw new Error("Graph zoom missing");
    await expect
      .poll(() =>
        page.evaluate(() =>
          Object.keys(localStorage)
            .filter((k) => k.startsWith("aether.graph.v1:"))
            .map((k) => JSON.parse(localStorage.getItem(k) ?? "{}").size)
            .includes(1.6),
        ),
      )
      .toBe(true);
    await closeNative(
      app,
      page.getByRole("button", { name: "Закрыть окно", exact: true }),
    );
    app = await launch(data, profile, false);
    page = app.page;
    graph = page.getByRole("region", { name: "Граф связей", exact: true });
    await expect(graph).toBeVisible();
    await expect(
      page.getByRole("tab", { name: "Граф связей", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(
      graph.getByLabel("Локальный граф", { exact: true }),
    ).toBeChecked();
    await expect(graph.getByLabel("Размер узлов", { exact: true })).toHaveValue(
      "1.6",
    );
    await expect(graph.locator(".graph-local-root")).toHaveText("B.md");
    await expect(
      graph.getByLabel("Полотно графа", { exact: true }).locator(":scope > g"),
    ).toHaveAttribute(
      "transform",
      new RegExp(`scale\\(${zoom.replace(".", "\\.")}\\)$`),
    );
    await expect(
      graph.getByRole("button", { name: "B.md", exact: true }),
    ).toBeVisible();
    await graph
      .getByRole("button", { name: "B.md", exact: true })
      .locator("circle")
      .click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "Открыть заметку", exact: true })
      .click();
    await expect(graph).toBeHidden();
    await expect(
      page.getByRole("tab", { name: "B", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    expect(await readFile(join(vault, "A.md"), "utf8")).toBe("# A\n[[B]]\n");
  } finally {
    await stop(app);
  }
});

test("graph large vault: 3000 connected notes remain navigable", async () => {
  test.setTimeout(180000);
  const run = await mkdtemp(join(root, ".build-cache/native-graph-large-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data");
  await mkdir(vault);
  await mkdir(data);
  for (let start = 0; start < 3000; start += 100)
    await Promise.all(
      Array.from({ length: 100 }, (_, j) => {
        const i = start + j;
        return writeFile(
          join(vault, `N${i}.md`),
          `# N${i}\n[[N${(i + 1) % 3000}]]\n`,
        );
      }),
    );
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, join(run, "profile"), false);
    const page = app.page;
    await page
      .getByRole("button", { name: "Граф связей", exact: true })
      .click();
    const graph = page.getByRole("region", {
      name: "Граф связей",
      exact: true,
    });
    await expect(graph.locator(".graph-counts")).toHaveText("3000 · 3000", {
      timeout: 120000,
    });
    await graph.getByLabel("Поиск заметок", { exact: true }).fill("N2999.md");
    // A filtered node may be outside the camera, so fit the result explicitly.
    await graph
      .getByRole("button", { name: "Вписать граф", exact: true })
      .click();
    await expect(
      graph.getByRole("button", { name: "N2999.md", exact: true }),
    ).toBeVisible();
    await graph
      .getByRole("button", { name: "Очистить поиск", exact: true })
      .click();
    const sample = await page.evaluate(async () => {
      const intervals: number[] = [];
      let last = performance.now();
      for (let i = 0; i < 30; i++)
        await new Promise<void>((resolve) =>
          requestAnimationFrame((time) => {
            intervals.push(time - last);
            last = time;
            resolve();
          }),
        );
      return {
        mean: intervals.reduce((a, b) => a + b, 0) / intervals.length,
        max: Math.max(...intervals),
      };
    });
    await writeFile(join(run, "timing.json"), JSON.stringify(sample));
    console.log("3000-note native graph frame intervals", sample);
    await page.screenshot({ path: join(run, "large-graph.png") });
    await page
      .getByRole("button", { name: "Закрыть граф", exact: true })
      .click();
    await expect(
      page.getByRole("tab", { name: "Граф связей", exact: true }),
    ).toHaveCount(0);
  } finally {
    await stop(app);
  }
});
test("tab groups: drag, shared drafts and undo, independent modes and restart restoration", async () => {
  const run = await mkdtemp(join(root, ".build-cache/native-tab-groups-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data"),
    profile = join(run, "profile");
  await mkdir(vault);
  await mkdir(data);
  const original = "\uFEFF# B\r\n\r\nOriginal text.\r\n";
  await writeFile(join(vault, "A.md"), "# A\n\nOriginal A.\n");
  await writeFile(join(vault, "B.md"), original);
  await writeFile(join(vault, "C.md"), "# C\n\nOriginal C.\n");
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, profile, false);
    let page = app.page;
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    for (const name of ["A", "B", "C"])
      await page.getByRole("button", { name, exact: true }).click();
    const area = page.locator(".document-area");
    const bounds = await area.boundingBox();
    if (!bounds) throw new Error("Document area missing");
    await page.getByRole("tab", { name: "B", exact: true }).dragTo(area, {
      targetPosition: { x: bounds.width - 24, y: 150 },
    });
    let left = page.getByRole("tablist", { name: "Вкладки левой группы" });
    let right = page.getByRole("tablist", { name: "Вкладки правой группы" });
    await expect(left.getByRole("tab")).toHaveText(["A", "C"]);
    await expect(right.getByRole("tab")).toHaveText(["B"]);
    await right
      .getByRole("tab", { name: "B", exact: true })
      .click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "Открыть во второй панели", exact: true })
      .click();
    const panels = page.getByRole("tabpanel", { name: "B.md", exact: true });
    await expect(panels).toHaveCount(2);
    const first = panels
      .nth(0)
      .getByRole("textbox", { name: "Markdown-редактор" });
    const second = panels
      .nth(1)
      .getByRole("textbox", { name: "Markdown-редактор" });
    await first.press("Control+End");
    await first.pressSequentially("Shared draft.");
    await expect(second).toContainText("Shared draft.");
    await second.press("Control+z");
    await expect(first).not.toContainText("Shared draft.");
    await first.press("Control+y");
    await expect(second).toContainText("Shared draft.");
    await panels
      .nth(1)
      .getByRole("button", { name: "Переключить режим чтения", exact: true })
      .click();
    await expect(
      panels.nth(1).getByRole("region", { name: "Просмотр заметки" }),
    ).toContainText("Shared draft.");
    await expect(first).toBeVisible();
    const divider = page.getByRole("separator", { name: "Ширина панелей" });
    await divider.press("ArrowRight");
    await expect(divider).toHaveAttribute("aria-valuenow", "55");
    await left
      .getByRole("tab", { name: "C", exact: true })
      .dragTo(right.getByRole("tab", { name: "B", exact: true }), {
        targetPosition: { x: 4, y: 12 },
      });
    await expect(right.getByRole("tab")).toHaveText(["C", "B"]);
    await expect(left.getByRole("tab")).toHaveText(["A", "B"]);
    await expect(first).toContainText("Shared draft.");
    await page.screenshot({
      path: test.info().outputPath("tab-groups-dark.png"),
    });
    await toggleTheme(page);
    await page.setViewportSize({ width: 900, height: 700 });
    await page.screenshot({
      path: test.info().outputPath("tab-groups-light-narrow.png"),
    });
    expect(await readFile(join(vault, "B.md"), "utf8")).toBe(original);
    await page
      .getByRole("button", { name: "Закрыть окно", exact: true })
      .click();
    await closeNative(
      app,
      page
        .getByRole("dialog", { name: "Закрыть приложение?", exact: true })
        .getByRole("button", { name: "Закрыть", exact: true }),
    );
    app = await launch(data, profile, false);
    page = app.page;
    left = page.getByRole("tablist", { name: "Вкладки левой группы" });
    right = page.getByRole("tablist", { name: "Вкладки правой группы" });
    await expect(left.getByRole("tab")).toHaveText(["A", "B"]);
    await expect(right.getByRole("tab")).toHaveText(["C", "B"]);
    await expect(
      left.getByRole("tab", { name: "B", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(
      right.getByRole("tab", { name: "C", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(
      page.getByRole("separator", { name: "Ширина панелей" }),
    ).toHaveAttribute("aria-valuenow", "55");
    await expect(
      page.getByRole("tabpanel", { name: "B.md", exact: true }),
    ).toContainText("Shared draft.");
    await right.getByRole("tab", { name: "B", exact: true }).click();
    await page
      .locator('.group-tab-strip[data-focused="true"]')
      .getByRole("button", { name: "Закрыть B", exact: true })
      .click();
    await expect(
      left.getByRole("tab", { name: "B", exact: true }),
    ).toBeVisible();
    await expect(right.getByRole("tab")).toHaveText(["C"]);
    await page
      .getByRole("button", { name: "Объединить панели", exact: true })
      .first()
      .click();
    await expect(page.getByRole("tablist")).toHaveCount(1);
    await expect(page.getByRole("tab")).toHaveText(["A", "B", "C"]);
    await page.getByRole("tab", { name: "B", exact: true }).click();
    await expect(
      page.getByRole("textbox", { name: "Markdown-редактор" }),
    ).toContainText("Shared draft.");
    expect(await readFile(join(vault, "B.md"), "utf8")).toBe(original);
    expect(errors).toEqual([]);
  } finally {
    await stop(app);
  }
});
test("tab groups refinements: pane commands, keyboard focus, drop feedback and equal widths", async () => {
  const run = await mkdtemp(join(root, ".build-cache/native-tab-polish-"));
  const vault = join(run, "Native-MVP"),
    data = join(run, "data");
  await mkdir(vault);
  await mkdir(data);
  const a = "---\ntitle: First\n---\n# A\n[[B]]\n";
  const b = "---\ntitle: Second\n---\n# B\n[[A]]\n";
  await writeFile(join(vault, "A.md"), a);
  await writeFile(join(vault, "B.md"), b);
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app: RunningApp | undefined;
  try {
    app = await launch(data, join(run, "profile"), false);
    const page = app.page;
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.getByRole("button", { name: "A", exact: true }).click();
    await page.getByRole("button", { name: "B", exact: true }).click();
    await page
      .getByRole("button", { name: "Разделить рабочую область", exact: true })
      .click();
    const left = page.getByRole("tablist", { name: "Вкладки левой группы" });
    const right = page.getByRole("tablist", { name: "Вкладки правой группы" });
    const leftPanel = page.getByRole("tabpanel", { name: "A.md", exact: true });
    const rightPanel = page.getByRole("tabpanel", {
      name: "B.md",
      exact: true,
    });
    await rightPanel
      .getByRole("button", { name: "Переключить режим чтения", exact: true })
      .click();
    await left.getByRole("tab", { name: "A", exact: true }).click();
    await expect(leftPanel).toHaveAttribute("data-pane-active", "true");
    // Accessibility activation may fire click without a preceding pointer/focus event.
    await rightPanel
      .getByRole("button", {
        name: "Открыть свойства в исходнике",
        exact: true,
      })
      .evaluate((button) => {
        if (!(button instanceof HTMLButtonElement))
          throw new Error("Property source button missing");
        button.click();
      });
    await expect(
      rightPanel.getByRole("textbox", { name: "Markdown-редактор" }),
    ).toContainText("title: Second");
    await expect(
      leftPanel.getByRole("textbox", { name: "Markdown-редактор" }),
    ).toBeVisible();
    const divider = page.getByRole("separator", { name: "Ширина панелей" });
    await divider.press("ArrowRight");
    await expect(divider).toHaveAttribute("aria-valuenow", "55");
    await divider.dblclick();
    await expect(divider).toHaveAttribute("aria-valuenow", "50");
    const source = right.getByRole("tab", { name: "B", exact: true });
    const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
    await source.dispatchEvent("dragstart", { dataTransfer });
    const ownBounds = await rightPanel.boundingBox();
    const otherBounds = await leftPanel.boundingBox();
    if (!ownBounds || !otherBounds) throw new Error("Pane bounds missing");
    await rightPanel.dispatchEvent("dragover", {
      dataTransfer,
      clientX: ownBounds.x + 40,
      clientY: ownBounds.y + 100,
    });
    await expect(page.locator(".workspace-group-drop")).toHaveCount(0);
    await leftPanel.dispatchEvent("dragover", {
      dataTransfer,
      clientX: otherBounds.x + 40,
      clientY: otherBounds.y + 100,
    });
    await expect(page.locator(".workspace-group-drop")).toHaveAttribute(
      "data-side",
      "primary",
    );
    await source.dispatchEvent("dragend", { dataTransfer });
    await expect(page.locator(".workspace-group-drop")).toHaveCount(0);
    await source.click();
    await page
      .getByRole("button", { name: "Граф связей", exact: true })
      .click();
    const graph = page.getByRole("region", {
      name: "Граф связей",
      exact: true,
    });
    await expect(graph).toBeVisible();
    await left.getByRole("tab", { name: "A", exact: true }).click();
    await expect(leftPanel).toHaveAttribute("data-pane-active", "true");
    await graph.getByLabel("Полотно графа", { exact: true }).focus();
    await expect(
      page.locator(".group-tab-strip").filter({ has: right }),
    ).toHaveAttribute("data-focused", "true");
    await page.screenshot({
      path: test.info().outputPath("tab-polish-graph-focus.png"),
    });
    expect(await readFile(join(vault, "A.md"), "utf8")).toBe(a);
    expect(await readFile(join(vault, "B.md"), "utf8")).toBe(b);
    expect(errors).toEqual([]);
  } finally {
    await stop(app);
  }
});

test("responsive sidebars and shared property drafts", async () => {
  const run = await mkdtemp(join(root, ".build-cache/native-responsive-")),
    vault = join(run, "Native-MVP"),
    data = join(run, "data");
  await mkdir(vault);
  await mkdir(data);
  const name = "ОченьДлинноеИмяБезПробеловДляТестаИнтерфейса".repeat(2);
  await writeFile(join(vault, name + ".md"), "[[Demo]] text");
  await writeFile(
    join(vault, "Demo.md"),
    "---\ntags: [проект, идеи, " +
      name +
      "]\ncreated: 2026-10-12\n" +
      name +
      ": пример\n---\ntext [[" +
      name +
      "]]",
  );
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  for (let i = 0; i < 55; i++)
    await writeFile(join(vault, "Sample" + i + ".md"), "text");
  const app = await launch(data, join(run, "profile"), true),
    p = app.page;
  try {
    await p.getByRole("button", { name: "Demo", exact: true }).click();
    await p.locator(".inline-property-add:visible").first().click();
    await p.keyboard.press("Control+Shift+f");
    await p.locator(".vault-search-input input").fill("text");
    await p.locator(".search-query-help summary").click();
    await p.locator(".search-filters summary").click();
    const results = p.locator(".search-results");
    await expect(p.locator(".search-hit")).toHaveCount(50);
    const checkLayout = async () => {
      for (const [width, height] of [
        [1320, 860],
        [1024, 768],
        [900, 600],
        [800, 560],
      ]) {
        await p.setViewportSize({ width, height });
        await expect
          .poll(() =>
            p.locator(".inline-property-new-row:visible").evaluateAll(
              (rows) =>
                rows.length > 0 &&
                rows.every((row) => {
                  const input = row.querySelector("input")!;
                  const style = getComputedStyle(input);
                  return (
                    input.clientWidth -
                      parseFloat(style.paddingLeft) -
                      parseFloat(style.paddingRight) >
                      24 && row.scrollWidth <= row.clientWidth + 1
                  );
                }),
            ),
          )
          .toBe(true);
        await expect(
          p.locator(".inspector .note-tags span").first(),
        ).toBeVisible();
        expect(
          await p
            .locator(".inspector")
            .evaluate((el) => el.scrollWidth - el.clientWidth),
        ).toBeLessThanOrEqual(1);
        await results.evaluate((el) => (el.scrollTop = el.scrollHeight));
        expect(
          await results.evaluate(
            (el) => el.scrollTop > 0 && el.clientHeight > 50,
          ),
        ).toBe(true);
        await expect(p.locator(".vault-search-input input")).toBeInViewport({
          ratio: 0.95,
        });
        await expect(p.locator(".search-pagination")).toBeInViewport();
        await expect(
          p.locator(".property-key-input:visible").first(),
        ).toHaveCSS("text-overflow", "ellipsis");
      }
    };
    await checkLayout();
    await p.locator(".inline-property-new-name input:visible").fill("status");
    await p
      .locator(".inline-property-new-row .inline-property-value input:visible")
      .fill("draft");
    await p
      .getByRole("button", { name: "Разделить рабочую область", exact: true })
      .click();
    const inputs = p.locator(".inline-property-new-name input:visible");
    await expect(inputs).toHaveCount(2);
    await inputs.last().fill("stage");
    await expect(inputs.first()).toHaveValue("stage");
    await checkLayout();
    await p
      .locator(".inline-property-new-actions button[type=submit]:visible")
      .last()
      .click();
    await expect(inputs).toHaveCount(0);
    expect(
      await p
        .locator(".property-key-input:visible")
        .evaluateAll((nodes) =>
          nodes.map((el) => (el as HTMLInputElement).value),
        ),
    ).toContain("stage");
  } finally {
    await stop(app);
  }
});

test("sidebar state survives restart with nested folders and hidden panels", async () => {
  const run = await mkdtemp(join(root, ".build-cache/native-folders-")),
    vault = join(run, "Native-MVP"),
    data = join(run, "data"),
    profile = join(run, "profile");
  await mkdir(join(vault, "Parent", "Child"), { recursive: true });
  await mkdir(join(vault, "Closed"));
  await mkdir(data);
  await writeFile(join(vault, "Parent", "Child", "Inside.md"), "inside");
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app = await launch(data, profile, false);
  const button = (name: string) =>
    app.page.getByRole("button", { name, exact: true });
  const restart = async () => {
    await closeNative(app, button("Закрыть окно"));
    app = await launch(data, profile, false, "ru", "Native-MVP", "Inside");
  };
  try {
    await app.page
      .locator(".file-tree")
      .first()
      .getByRole("button", { name: "Parent", exact: true })
      .click();
    await button("Child").click();
    await button("Inside").click();
    await button("Closed").click();
    await button("Closed").click();
    await button("Переключить правую панель").click();
    await app.page.keyboard.press("Control+Shift+f");
    await expect(app.page.locator(".vault-search-input input")).toBeVisible();
    await button("Показать проводник").click();
    await expect(button("Inside")).toBeVisible();
    await restart();
    await expect(button("Inside")).toBeVisible();
    await expect(button("Closed")).toHaveAttribute("aria-expanded", "false");
    await expect(button("Переключить правую панель")).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    await app.page
      .locator(".file-tree")
      .first()
      .getByRole("button", { name: "Parent", exact: true })
      .click();
    await button("Переключить левую панель").click();
    await button("Переключить правую панель").click();
    await restart();
    for (const name of [
      "Переключить левую панель",
      "Переключить правую панель",
    ])
      await expect(button(name)).toHaveAttribute("aria-expanded", "false");
    await button("Переключить левую панель").click();
    await expect(
      app.page
        .locator(".file-tree")
        .first()
        .getByRole("button", { name: "Parent", exact: true }),
    ).toHaveAttribute("aria-expanded", "false");
    await app.page
      .locator(".file-tree")
      .first()
      .getByRole("button", { name: "Parent", exact: true })
      .click();
    await expect(button("Inside")).toBeVisible();
  } finally {
    await stop(app);
  }
});

test("note continuity: versions, reopen, reveal, cursor, scroll and folds", async () => {
  const run = await mkdtemp(join(root, ".build-cache/native-continuity-")),
    vault = join(run, "Native-MVP"),
    data = join(run, "data"),
    profile = join(run, "profile");
  await mkdir(join(vault, "Parent", "Child"), { recursive: true });
  await mkdir(data);
  const file = join(vault, "Parent", "Child", "Journal.md");
  const original = [
    "# First",
    "hidden paragraph",
    "# Next",
    ...Array.from({ length: 200 }, (_, i) => "Line " + i),
  ].join("\n");
  await writeFile(file, original);
  await writeFile(join(vault, "Other.md"), "other");
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app = await launch(data, profile, false);
  const button = (name: string) =>
    app.page.getByRole("button", { name, exact: true });
  const editor = () => app.page.locator(".cm-content:visible").first();
  const panel = () => app.page.locator(".editor-tab-panel:visible").first();
  const disk = () => readFile(file, "utf8");
  const press = (key: string) => app.page.keyboard.press(key);
  try {
    for (const name of ["Other", "Parent", "Child", "Journal"])
      await button(name).click();
    await setMode(app.page, "Исходник");
    await editor().press("Control+End");
    await app.page.keyboard.type("X");
    await press("Control+s");
    await expect.poll(disk).toBe(original + "X");
    await expect(app.page.locator(".note-save")).toHaveCount(0);
    await press("Control+w");
    await expect(app.page.getByRole("tab", { name: "Journal" })).toHaveCount(0);
    await button("Parent").click();
    await expect(button("Journal")).toHaveCount(0);
    await press("Control+Shift+t");
    await expect(button("Journal")).toBeVisible();
    await expect(
      app.page.getByRole("tab", { name: "Journal" }),
    ).toHaveAttribute("aria-selected", "true");
    await editor().press("Control+Home");
    await panel()
      .locator('.fold-toggle[data-fold-state="open"]')
      .first()
      .click();
    await expect(
      panel().locator('.fold-toggle[data-fold-state="closed"]:visible').first(),
    ).toBeVisible();
    await editor().press("Control+End");
    await press("ArrowLeft");
    await expect
      .poll(() => panel().evaluate((el) => el.scrollTop))
      .toBeGreaterThan(500);
    await panel().evaluate((el) => (el.scrollTop = 720));
    await expect.poll(() => panel().evaluate((el) => el.scrollTop)).toBe(720);
    await closeNative(app, button("Закрыть окно"));
    app = await launch(data, profile, false);
    await expect(editor()).toBeVisible();
    await expect
      .poll(() => panel().evaluate((el) => el.scrollTop))
      .toBeGreaterThan(600);
    await expect
      .poll(() => panel().evaluate((el) => el.scrollTop))
      .toBeLessThan(850);
    await editor().focus();
    await app.page.keyboard.type("Y");
    await expect(editor()).toContainText("199YX");
    await editor().press("Control+Home");
    await expect(
      panel().locator('.fold-toggle[data-fold-state="closed"]:visible').first(),
    ).toBeVisible();
    await button("Действия с заметкой").click();
    await button("История версий").click();
    await expect(app.page.locator(".version-history pre")).toHaveText(original);
    await button("Восстановить в редакторе").click();
    await expect(app.page.locator(".version-history")).toHaveCount(0);
    expect(await disk()).toBe(original + "X");
    await editor().press("Control+s");
    await expect.poll(disk).toBe(original);
    await button("Действия с заметкой").click();
    await button("История версий").click();
    await expect(app.page.locator(".version-history option")).toHaveCount(3);
    await app.page.locator(".version-history select").selectOption("1");
    await expect(app.page.locator(".version-history pre")).toHaveText(
      original + "YX",
    );
  } finally {
    await stop(app);
  }
});

test("note history limit and reopen order across tabs", async () => {
  const run = await mkdtemp(join(root, ".build-cache/native-versions-")),
    vault = join(run, "Native-MVP"),
    data = join(run, "data");
  await mkdir(vault);
  await mkdir(data);
  for (const name of ["Alpha", "Beta", "Gamma"])
    await writeFile(join(vault, name + ".md"), name);
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  const app = await launch(data, join(run, "profile"), false);
  const page = app.page;
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  const tab = (name: string) => page.getByRole("tab", { name });
  try {
    for (const name of ["Alpha", "Beta", "Gamma"]) {
      await button(name).click();
      await expect(tab(name)).toHaveAttribute("aria-selected", "true");
    }
    for (const name of ["Gamma", "Beta"]) {
      await expect(tab(name)).toHaveAttribute("aria-selected", "true");
      await page.keyboard.press("Control+w");
      await expect(tab(name)).toHaveCount(0);
    }
    for (const name of ["Beta", "Gamma"]) {
      await page.keyboard.press("Control+Shift+t");
      await expect(tab(name)).toHaveAttribute("aria-selected", "true");
    }
    const editor = page.locator(".cm-content:visible").first();
    await editor.press("Control+End");
    for (let i = 1; i <= 31; i++) {
      await page.keyboard.type("x");
      await page.keyboard.press("Control+s");
      await expect
        .poll(() => readFile(join(vault, "Gamma.md"), "utf8"), {
          intervals: [10, 30, 100],
        })
        .toBe("Gamma" + "x".repeat(i));
    }
    await button("Действия с заметкой").click();
    await button("История версий").click();
    await expect(page.locator(".version-history option")).toHaveCount(30);
    await page.locator(".version-history select").selectOption("29");
    await expect(page.locator(".version-history pre")).toHaveText("Gammax");
    await page.keyboard.press("Escape");
    await tab("Beta").click();
    await button("Действия с заметкой").click();
    await button("История версий").click();
    await expect(page.locator(".version-history")).toContainText(
      "Нет сохранённых версий",
    );
  } finally {
    await stop(app);
  }
});

test("workspace organization: pins, bulk close, favorites, sidebar ordering, breadcrumbs and property keys", async () => {
  const run = await mkdtemp(join(root, ".build-cache/native-organize-")),
    vault = join(run, "Native-MVP"),
    data = join(run, "data"),
    profile = join(run, "profile");
  await mkdir(join(vault, "Parent", "Child"), { recursive: true });
  await mkdir(data);
  for (const name of ["Alpha", "Beta", "Gamma"])
    await writeFile(join(vault, name + ".md"), name);
  const file = join(vault, "Parent", "Child", "Journal.md");
  const original =
    "---\ncity: Moscow\ncolor: green\ncountry: Russia\nstatus: active\n---\n# Notes\n[[Beta]]";
  await writeFile(file, original);
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  let app = await launch(data, profile, true);
  const button = (name: string) =>
    app.page.getByRole("button", { name, exact: true });
  const tree = (name: string) =>
    app.page
      .locator(".file-tree")
      .first()
      .getByRole("button", { name, exact: true });
  const tab = (name: string) =>
    app.page.getByRole("tab", { name, exact: true });
  const menu = async (item: ReturnType<typeof tab>, name: string) => {
    await item.click({ button: "right" });
    await app.page.getByRole("menuitem", { name, exact: true }).click();
  };
  const open = async (name: string) => {
    await tree(name).click();
    await expect(tab(name)).toHaveAttribute("aria-selected", "true");
  };
  const favorites = () => app.page.locator(".favorite-link");
  const section = (id: string) =>
    app.page.locator('[data-section="' + id + '"] summary');
  try {
    for (const name of ["Alpha", "Beta", "Gamma"]) await open(name);
    await menu(tab("Beta"), "Закрепить вкладку");
    await expect(app.page.getByRole("tab").first()).toHaveText("Beta");
    await tab("Beta").click();
    await app.page.keyboard.press("Control+w");
    await expect(tab("Beta")).toBeVisible();
    await menu(tab("Gamma"), "Закрыть вкладки слева");
    await expect(tab("Alpha")).toHaveCount(0);
    await expect(tab("Beta")).toBeVisible();
    await open("Alpha");
    await menu(tab("Gamma"), "Закрыть вкладки справа");
    await expect(tab("Alpha")).toHaveCount(0);
    await menu(tree("Parent"), "Добавить в избранное");
    await tree("Parent").click();
    await tree("Child").click();
    await open("Journal");
    await menu(tree("Journal"), "Добавить в избранное");
    await favorites().last().dragTo(favorites().first());
    await expect(favorites()).toHaveText(["Journal", "Parent"]);
    await section("outgoing").dragTo(section("incoming"));
    await expect(app.page.locator('[data-section="outgoing"]')).toHaveCSS(
      "order",
      "1",
    );
    await menu(tab("Journal"), "Закрыть остальные вкладки");
    await expect(app.page.getByRole("tab")).toHaveText(["Beta", "Journal"]);
    await tree("Parent").click();
    await button("Переключить левую панель").click();
    await app.page
      .locator(".folder-crumbs")
      .getByRole("button", { name: "Child" })
      .click();
    await expect(tree("Journal")).toBeVisible();
    await app.page.setViewportSize({ width: 800, height: 560 });
    const props = app.page.locator(".inline-properties:visible").first();
    const search = props.getByLabel("Найти свойство");
    await search.fill("STAT");
    await expect(props.locator(".inline-property-row:visible")).toHaveCount(1);
    await search.press("Escape");
    await expect(search).toHaveValue("");
    const key = props.getByLabel("Имя свойства city", { exact: true });
    await key.fill("renamed");
    await key.press("Escape");
    await expect(key).toHaveValue("city");
    await props.locator(".inline-property-add").click();
    const newName = props.getByLabel("Имя нового свойства", { exact: true });
    await newName.fill("category");
    await newName.press("Enter");
    const value = props.getByLabel("Значение нового свойства", { exact: true });
    await expect(value).toBeFocused();
    await value.fill("example");
    await value.press("Control+Enter");
    await expect(
      props.getByLabel("Имя свойства category", { exact: true }),
    ).toBeVisible();
    await menu(tab("Beta"), "Закрыть остальные вкладки");
    await expect(
      app.page.getByRole("dialog", { name: "Закрыть несохранённые вкладки?" }),
    ).toBeVisible();
    await app.page.keyboard.press("Escape");
    await expect(tab("Journal")).toBeVisible();
    expect(await readFile(file, "utf8")).toBe(original);
    await app.page.keyboard.press("Control+s");
    await expect
      .poll(() => readFile(file, "utf8"))
      .toContain('"category": "example"');
    await closeNative(app, button("Закрыть окно"));
    app = await launch(data, profile, false);
    await expect(favorites()).toHaveText(["Journal", "Parent"]);
    await expect(app.page.locator('[data-section="outgoing"]')).toHaveCSS(
      "order",
      "1",
    );
    await expect(button("Открепить вкладку")).toBeVisible();
    await button("Открепить вкладку").click();
    await expect(button("Закрыть Beta")).toBeVisible();
    await tree("Parent").click();
    await favorites().last().click();
    await expect(tree("Parent")).toHaveAttribute("aria-expanded", "true");
    await tab("Beta").click();
    await favorites().first().click();
    await expect(tab("Journal")).toHaveAttribute("aria-selected", "true");
  } finally {
    await stop(app);
  }
});

test("group bulk close preserves a shared draft and the opposite pane", async () => {
  const run = await mkdtemp(join(root, ".build-cache/native-group-close-")),
    vault = join(run, "Native-MVP"),
    data = join(run, "data");
  await mkdir(vault);
  await mkdir(data);
  for (const name of ["Alpha", "Beta", "Gamma"])
    await writeFile(join(vault, name + ".md"), name);
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({ lastVault: vault }),
  );
  const app = await launch(data, join(run, "profile"), false);
  const p = app.page;
  try {
    for (const name of ["Alpha", "Beta", "Gamma"]) {
      await p.getByRole("button", { name, exact: true }).click();
      await expect(p.getByRole("tab", { name })).toHaveAttribute(
        "aria-selected",
        "true",
      );
    }
    await p
      .getByRole("button", { name: "Разделить рабочую область", exact: true })
      .click();
    const left = p.getByRole("tablist", { name: "Вкладки левой группы" });
    const right = p.getByRole("tablist", { name: "Вкладки правой группы" });
    await right.getByRole("tab", { name: "Gamma" }).click({ button: "right" });
    await p
      .getByRole("menuitem", { name: "Открыть во второй панели", exact: true })
      .click();
    await expect(left.getByRole("tab")).toHaveText(["Alpha", "Beta", "Gamma"]);
    await expect(right.getByRole("tab")).toHaveText(["Gamma"]);
    const editor = p.locator(".cm-content:visible").last();
    await editor.press("Control+End");
    await p.keyboard.type(" draft");
    await left.getByRole("tab", { name: "Alpha" }).click({ button: "right" });
    await p
      .getByRole("menuitem", { name: "Закрыть остальные вкладки" })
      .click();
    await expect(left.getByRole("tab")).toHaveText(["Alpha"]);
    await expect(right.getByRole("tab")).toHaveText(["Gamma"]);
    await expect(
      p.getByRole("tabpanel", { name: "Gamma.md" }).locator(".cm-content"),
    ).toContainText("Gamma draft");
    expect(await readFile(join(vault, "Gamma.md"), "utf8")).toBe("Gamma");
  } finally {
    await stop(app);
  }
});
