# Сервер и синхронизация: исследование текущих границ (1.1)

[English](server-sync-stage-1-1.md) · [План реализации](server-sync-implementation-plan.ru.md) · [Архитектура](architecture.ru.md)

Статус: исследование стадии 1.1 завершено в ветке `codex/dev-server-sync`. Описано существующее устройство приложения и границы следующего изменения. Сервер, HTTP-адаптер и синхронизация ещё не реализованы. Исследование не заменяет проверку нового протокола и восстановления после сбоев.

Снимок до выделения адаптера. Текущие границы описаны в [документе 1.2](server-sync-stage-1-2.ru.md); перечисленные ниже прежние расположения служат исходной точкой исследования.

## 1. Инвентаризация API

В [api.ts](../src/services/api.ts) находятся 44 метода объекта `api`, общие TypeScript-типы, `desktop = isTauri()` и `errorMessage`. Все 44 метода используют `invoke`; HTTP-реализации и отдельного интерфейса адаптера пока нет. Некоторые методы выбирают несколько IPC-команд по расширению файла. Публичные импорты используются и компонентами, и редактором, и workspace.

| Группа                       | Методы                                                                           | Текущий контракт и граница будущего адаптера                                                                                                                                 |
| ---------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Данные графа                 | `graph`                                                                          | `graph_snapshot`: nodes с path/title и edges-пары; общий запрос к индексу                                                                                                    |
| Свойства и шаблоны           | `propertyTypes`, `templateFolder`, `propertyCatalog`, `setPropertyType`          | `property_types`, `template_folder`, `property_catalog`, `set_property_type`; последний принимает ожидаемую карту типов; сохранить проверку устаревших данных                |
| Импорт и ссылки вложений     | `importAttachments`, `attachmentLinks`, `resolveAttachment`                      | `import_attachments`, `attachment_links`, `resolve_attachment`; base64-загрузки, origin path, формат ссылок и настройки; вернуть path/link или разрешённый путь              |
| Каталоги                     | `renameDirectory`, `trashDirectory`, `mkdir`, `list`                             | `rename_directory`, `trash_directory`, `create_directory`, `list_directory`; каталог переименовывается с учётом ссылок; дерево отдаётся по одной папке                       |
| Системное действие           | `reveal`                                                                         | `reveal_in_explorer`; только локальный файловый менеджер, не серверный endpoint                                                                                              |
| Парсинг и навигация          | `anchorOptions`, `renderMarkdown`, `renderFragment`, `locateAnchor`              | `anchor_options`, `render_markdown`, `render_note_fragment`, `locate_anchor`; принимают текущий текст, а не только путь сохранённого файла                                   |
| Чтение вложений              | `readImage`, `readMedia`                                                         | `read_image` возвращает строку, `read_media` — mime/data; сохранять scoped-проверки и ограничения                                                                            |
| Внешние ресурсы              | `readExternalMedia`, `openExternal`                                              | `read_external_media`, `open_external`; первая функция использует host-транспорт, вторая открывает URL; браузер требует отдельной политики, а не переноса вызова на сервер   |
| Ссылки документов            | `documentLink`                                                                   | `document_link`: возвращает строку назначения с учётом исходного документа                                                                                                   |
| Восстановление и выбор vault | `restore`, `choose`, `vaults`, `switchVault`, `chooseVaultParent`, `createVault` | `restore_vault`, `choose_vault`, `list_vaults`, `switch_vault`, `choose_vault_parent`, `create_vault`; сейчас основаны на локальных путях, настройках host и native-диалогах |
| Документы                    | `read`, `save`, `create`, `createCanvas`                                         | `read`/`save` выбирают `*_canvas` либо `*_note`; `save` принимает content/revision и возвращает новую строковую ревизию; создание не перезаписывает существующий файл        |
| Переименование               | `previewRename`, `renamePage`, `applyRename`, `renameState`, `undoRename`        | `preview_rename`, `rename_preview_page`, `apply_rename`, `rename_state`, `undo_rename`; серверный токен подготовленного плана в текущем случае хранится в desktop host       |
| Удаление                     | `assetRevision`, `trash`                                                         | `asset_revision`; `trash` выбирает `trash_note`, `trash_canvas` или `trash_asset`; используется ожидаемая ревизия и recoverable trash                                        |
| Поиск и связи                | `indexStatus`, `inspect`, `search`, `linkSuggestions`, `resolve`                 | `index_status`, `inspect_note`, `search_notes`, `link_suggestions`, `resolve_link`; `Resolution` различает resolved/missing/ambiguous                                        |

Общие структуры: `VaultInfo`, `FileEntry`, `Note`, `AppError`, `AnchorLocation`, `RenderNode`, `RenderDocument`, `RenameChange`, `RenamePreview`, `RenameState`, `RenameApplied`, `IndexStatus`, `SearchQuery`, `SearchHit`, `SearchPage`, `Resolution`, `WikiLink`, `Inspection`. Объект `api` типизируется по реализации; отдельный контракт совместимости Rust/TypeScript пока отсутствует.

`errorMessage` отдельно распознаёт `Conflict`, `AlreadyExists`, `NoVault`, затем переводит message/code. Core сериализует ошибки через `#[serde(tag = "code", content = "message")]`. Эти локальные коды не являются готовой спецификацией сетевых ошибок: нет состояний входа, несовместимости протокола или неизвестного результата записи.

## 2. Зависимости от окружения

### Прямые и динамические импорты Tauri

| Файл                                                                    | Зависимость                                    | Что изолировать в 1.2                                                        |
| ----------------------------------------------------------------------- | ---------------------------------------------- | ---------------------------------------------------------------------------- |
| [services/api.ts](../src/services/api.ts)                               | Статический импорт `invoke`, `isTauri` из core | Транспорт IPC и определение окружения                                        |
| [hooks/useKnowledge.ts](../src/hooks/useKnowledge.ts)                   | Статический импорт `listen` из event           | Подписку `knowledge:changed`, начальный status-запрос, освобождение подписки |
| [components/Titlebar.tsx](../src/components/Titlebar.tsx)               | Статический импорт `getCurrentWindow`          | Minimize/maximize/close, resize, состояние окна и native chrome              |
| [app/useWorkspacePersistence.ts](../src/app/useWorkspacePersistence.ts) | Динамический импорт window                     | Close-request guard, сохранение черновика перед destroy и cleanup            |

Поиск охватывает `src/` и `vite.config.ts`. Прямой зависимости от Tauri dialog plugin во frontend нет: выбор папок выполняется командами Rust через `tauri_plugin_dialog`.

### Косвенные зависимости

- `useVaultSession` запускает восстановление только при `desktop` и запрещает выбор/смену/создание хранилища в браузере общей проверкой. Вебу потребуется отдельный жизненный цикл серверной сессии, а не снятие проверки вокруг локального picker.
- `workspaceFiles` опрашивает активный Canvas каждые две секунды только на desktop. Этот механизм не распространяется автоматически на Markdown и не заменяет сетевые события.
- `WorkspaceMain` показывает browser-preview banner с инструкцией запуска Tauri. Это текущий предпросмотр интерфейса, не рабочий веб-редактор.
- `Titlebar` использует `platform.macOS`; `services/platform.ts` читает `AETHER_MACOS`, заданный Vite через `TAURI_ENV_PLATFORM` либо платформу сборочной машины. Для веба признак native chrome нельзя определять только по машине сборки.
- Вызовы `reveal` находятся в `App`, `CanvasDocument`, `KnowledgeGraph`, `ImageDocument`, `Inspector`, `NoteAttachments`, `WorkspaceChrome`, чтении media/renderNode и действиях редактора. Одного скрытия кнопки в titlebar недостаточно: нужны проверки доступности общих команд и меню.
- `openExternal` используют Reading, HTML renderer, ExternalMedia и CanvasCard; `readExternalMedia` — ExternalMedia. Нужно сохранить безопасную обработку URL при смене окружения.
- `CreateVaultDialog` вызывает `chooseVaultParent`. Системный путь не становится идентификатором серверного хранилища.

## 3. Путь сохранения

1. CodeMirror в [MarkdownEditor](../src/editor/MarkdownEditor.tsx) сообщает изменённый документ через `onChange`. [DocumentPanels](../src/app/DocumentPanels.tsx) направляет текст в `dispatch({ type: "edit", path, content })`. Общие представления редактора используют ключ JSON `[vaultId, path]` и реестр `sharedViews`.
2. [workspace/model.ts](../src/workspace/model.ts) хранит `content`, `savedContent`, `revision`. `dirty` сравнивает content/savedContent и исключает image tabs.
3. [useWorkspace](../src/app/useWorkspace.ts) держит актуальный `{workspace, vault}` в ref. `task` через `running.current` сериализует участвующие команды этого workspace, выставляет busy и показывает ошибку. Ввод текста в редакторе не блокируется этим механизмом.
4. `useWorkspaceFiles.save` берёт текущую вкладку и передаёт её снимок в `saveSnapshot`. В API уходят vault ID, path, content и исходная revision.
5. `api.save` выбирает `save_note` или `save_canvas`. Host в [lib.rs](../src-tauri/src/lib.rs) выполняет работу на `spawn_blocking`, удерживает mutex активной Session и проверяет совпадение vault ID.
6. Перед записью host вызывает `renaming::assert_writable`: затронутый незавершённым переименованием путь блокируется до восстановления.
7. [files.rs](../src-tauri/crates/aether-core/src/files.rs) читает текущие байты и сравнивает SHA-256 с expected. Отсутствующий исходный файл при сохранении заметки означает Conflict. Затем используется staging в той же папке, flush через `sync_all` и замена файла. На Unix дополнительно синхронизируется родительский каталог; на Windows есть ограниченные повторы при временных блокировках с повторной проверкой revision.
8. Ядро возвращает SHA-256 записанных байтов. Для Canvas [canvas.rs](../src-tauri/crates/aether-core/src/canvas.rs) также проверяет структуру JSON и лимит 8 MiB.
9. `saveSnapshot` отправляет action `saved` с отправленным content и новой revision. Reducer меняет savedContent/revision, сохраняя текущий content. Поэтому ввод во время ожидания остаётся изменённым и не теряется.
10. Ошибка сохраняет буфер и предыдущую базу; Conflict предлагает копию либо перечитывание. После обычного сохранения индекс обновляется через watcher; сам `save_note` не создаёт журнал сетевых изменений.

Ревизия сейчас означает хеш точных байтов, а не счётчик сохранений. Возврат к тем же байтам даёт ту же ревизию. Код чтения не нормализует BOM/line endings; сохранение пишет переданную строку как UTF-8. Это не готовый механизм серверного порядка, истории или дедупликации запросов.

## 4. Черновики, идентичность и поздние результаты

### Хранение

| Данные                    | Ключ/место                                      | Поведение                                                                     |
| ------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------- |
| Workspace и черновики     | `aether.workspace.v1:${vaultId}` в localStorage | Paths, active, groups и dirty drafts с content/revision                       |
| Старый split layout       | `aether.split.v1:${vaultId}`                    | Читается как fallback при отсутствии нового groups                            |
| Недавние заметки          | `aether.recent:${vaultId}`                      | До 20 путей; вспомогательная запись может не сохраниться без остановки работы |
| Стартовая заметка         | `aether.startup-note:${vaultId}`                | Привязана к локальному vault ID                                               |
| Иконки файлов             | `aether.entry-icons.v1:${vaultId}`              | Локальное состояние, переносится при rename через существующий сервис         |
| Общие предпочтения        | `aether.preferences.v1`                         | Настройки профиля                                                             |
| Последний/недавние vaults | `settings.json` в app data                      | Host хранит пути, использует атомарную запись                                 |
| Индекс                    | `indexes/<cache_name>` рядом с настройками      | Перестраиваемые данные, не резервная копия текста                             |

[Vault::info](../src-tauri/crates/aether-core/src/vault.rs) возвращает канонический путь как `id` и `path`. У файлов нет постоянного серверного ID: frontend обращается к относительному пути. Простое использование локального vault ID через HTTP раскроет путь и не обеспечит идентичность между устройствами. Нужна отдельная привязка remote/local без изменения существующих desktop-ключей.

### Сохранение и восстановление draft

- `useWorkspacePersistence` планирует запись примерно через 700 мс после изменения при отсутствии busy; при следующем изменении таймер отменяется. Сохраняется последний snapshot ref.
- `beforeunload` пытается сохранить workspace и предупреждает о dirty tabs. Native close запрашивает подтверждение, при running-операции не закрывает окно, проверяет успешность persist и только затем вызывает destroy.
- Перед сменой vault спрашивается подтверждение при dirty tabs и проверяется persist. Исходные Markdown при этом не сохраняются автоматически.
- `loadVault` читает сохранённые пути и текущие файлы. При отличающемся draft открывает диск как savedContent, сохраняет draft.revision как базу и применяет draft.content отдельным edit.
- Если файл отсутствует/недоступен, но есть draft, открывается восстанавливаемый буфер; ошибка видна, оригинал не создаётся автоматически.
- Ошибка записи recovery draft показывается пользователю и препятствует соответствующему закрытию/смене. `readWorkspace` при повреждённом или недоступном storage возвращает пустую структуру; это ограничение текущего чтения, а не гарантия восстановления любых повреждённых данных.

### Защиты и ограничения асинхронности

| Область               | Существующая защита                                                                 | Ограничение для дальнейшей работы                                                                                    |
| --------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Команды workspace     | Общий task gate и latest-state ref                                                  | Не является серверной блокировкой, сетевым request ID или отменой всех запросов                                      |
| Save acknowledgement  | Снимок + reducer `saved`                                                            | Action адресуется по path без vault/session epoch; безопасность сейчас зависит от сериализации команд                |
| Навигация             | Проверка текущего vault после чтения; anchors дополнительно проверяют текст/вкладку | Это не единый механизм защиты всех методов API                                                                       |
| Загрузка vault        | Выполняется внутри task, startup ограничен initialized ref                          | Нет общего AbortSignal/epoch на каждое ожидание `loadVault`; будущие фоновые сетевые ответы требуют отдельной защиты |
| `useKnowledge`        | disposed, vault filter, монотонный index status, cleanup поздней подписки           | Revision относится к индексу, не журналу синхронизации                                                               |
| Canvas polling        | disposed, текущий vault, identity вкладки, running и dirty                          | Только активный desktop Canvas; ошибки чтения откладываются до Save/Reload                                           |
| Rename reconciliation | Проверка vault и reducer с сохранением позднего dirty content/старой revision       | Не общий алгоритм входящих обновлений всех файлов                                                                    |

Наличие отдельных защит не доказывает готовность frontend к независимым фоновым сетевым операциям. В стадии 1.2 нужно сохранить имеющиеся гарантии; новые epoch/cancellation-правила проектируются в 1.3 и последующих стадиях.

## 5. Ядро, транзакции и параллельный доступ

- [vault.rs](../src-tauri/crates/aether-core/src/vault.rs) отвечает за scoped relative paths, запрет traversal, ADS/опасных имён, symlinks/junctions и неизвестных reparse points; Windows CLOUD placeholders допускаются по существующим правилам. `.aether` закрыт для обычного resolve. Дерево скрывает `.aether`, `.obsidian`, `.git` и показывает только поддержанные типы; оно не является полным sync-манифестом.
- [files.rs](../src-tauri/crates/aether-core/src/files.rs) реализует чтение, SHA-256 revisions, checked atomic writes, создание без перезаписи и recoverable trash. [canvas.rs](../src-tauri/crates/aether-core/src/canvas.rs) использует те же примитивы с отдельной валидацией.
- [attachment_import.rs](../src-tauri/crates/aether-core/src/attachment_import.rs) проверяет весь batch, формат/размеры, настройки размещения и коллизии до публикации файлов. Лимиты: до 20 файлов, 25 MiB на файл, 50 MiB суммарно и 8 MiB на изображение. При ошибке удаляет созданные файлы только при совпадении записанного хеша; это не основание удалять вложение по undo разметки.
- `links`, `navigation`, `markdown`, `rendering`, `obsidian` уже содержат общие правила ссылок, anchors, Markdown и поддержанных настроек; HTTP должен вызывать эти правила, а не реализовывать отдельный парсер.
- [renaming.rs](../src-tauri/crates/aether-core/src/renaming.rs) строит план по фактическому каталогу Markdown/Canvas, проверяет ревизии и inventory папки перед применением. Host хранит один подготовленный plan/token и проверяет его принадлежность vault.
- Переименование записывает before/after backup, `.aether/renames/<id>/manifest.json` и `.aether/rename.json`. Состояния включают prepared, committed, undoing, rolledBack, undone; pointer связывает операции. При обычном отказе apply пытается восстановить предыдущие записи. Recovery/undo проверяют текущие данные и backup до замены, конфликт не разрешается безусловной записью.
- Незавершённая операция отображается через `rename_state`; восстановление явно вызывается через `undoRename(..., recover)`. Открытие vault само по себе не является автоматическим завершением серверной транзакции.
- Mutex `AppState.vault` удерживается во время closure в `with_vault`/`with_changes`, сериализуя участвующие host-операции одной активной Session. Это не межпроцессный lock. `Vault` — клонируемая обёртка root без глобального координатора записи; прямой вызов ядра не получает блокировку host.
- Watcher имеет отдельную копию Vault, начальное сканирование, объединение событий и отмену. Он обновляет индекс и отправляет `knowledge:changed`; устойчивой очереди, журналирования всех файловых операций и периодической полной sync-сверки в нём нет.
- `activate` использует generation, чтобы старый watcher не публиковал status в новую Session. `with_changes` обновляет индекс затронутых путей и публикует статус; отказ кеша не отменяет уже зафиксированную файловую операцию.
- Проверка SHA-256 и последующая замена не являются межпроцессным compare-and-swap: другое приложение может изменить файл между проверкой и заменой. Архитектура прямо не обещает adversarial TOCTOU-защиту. Серверу нужен собственный координатор записи, durable log и согласование с SQLite; локальный rename-журнал нельзя объявлять готовой серверной транзакцией.

## 6. Конкретный объём стадии 1.2

1. Ввести явный тип контракта сервиса на основе всех 44 методов; сохранить публичные exports типов, `api` и `errorMessage` в `api.ts`.
2. Вынести `invoke`-реализацию в `desktop.ts`. Не менять имена IPC, payload, формат revision, storage keys и поведение сохранения при этом переносе.
3. Выделить определение окружения и возможности native window, local folder picker, reveal, external opening и vault access. Составить матрицу доступности; не путать отсутствие Tauri с отсутствием файлового сервиса вообще.
4. Вынести `knowledge:changed` в `events.ts` с существующими cleanup/disposed-гарантиями; HTTP-события пока не реализовывать.
5. Изолировать native titlebar и close guard так, чтобы закрытие desktop по-прежнему проходило через сохранение drafts; browser beforeunload оставить browser-механизмом.
6. Пересмотреть перечисленные reveal-меню, CreateVaultDialog, preview banner и Canvas polling по capabilities. Сохранить текущий честный предпросмотр, пока серверного адаптера нет.
7. Сохранить тестовые точки подмены сервиса; не создавать молчаливый browser-мок, имитирующий успешные файловые операции.
8. Проверить выделение адаптера frontend-тестами, production build и подходящими desktop-сценариями. Спецификацию протокола и новый сервер выполнять отдельными пунктами плана.

## 7. Проверка исследования

Проверены перечисленные исходные модули, контракты, вызовы и соответствующие regression tests. Инвентаризация содержит все 44 текущих метода API и четыре файла с прямыми импортами Tauri; косвенные зависимости перечислены отдельно.

Выполнено `npm test -- tests/workspace.test.ts tests/workspace.integration.test.tsx tests/storage.test.ts tests/titlebar.test.tsx tests/vault-switcher.test.tsx`: 5 файлов, 50 тестов прошли. Они проверяют текущую frontend-логику с подменённым API, а не реальные IPC, Rust durability или сеть. Среди сценариев — исходная revision при сохранении, Conflict без потери текста, draft удалённого файла, закрытие/смена vault, поздние правки при rename и устаревшие anchors.

Исходный код приложения не изменён. Native E2E, Rust-тесты и browser-проверка нового адаптера не запускались: адаптер ещё не выделен. Выводы о файловых операциях основаны на исследовании кода и существующих ограничениях архитектуры; они не являются заявлением о новых гарантиях синхронизации.
