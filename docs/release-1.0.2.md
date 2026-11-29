# Aether 1.0.2

Обновление отображения диаграмм Mermaid в Live Preview и режиме чтения.

## Изменения

- Диаграммы вписываются по ширине заметки с сохранением пропорций и показываются целиком без внутренней прокрутки.
- Убраны рамка и отдельный фон диаграммы. Прозрачный фон работает в светлой и тёмной темах.
- Цвета блоков, стрелок и подписей блок-схем согласованы с палитрой приложения и обновляются при её смене. Прямоугольные блоки получили скруглённые углы.
- Сохранены изоляция диаграмм, ограничения содержимого и запрет настроек Mermaid внутри заметки.

## Загрузки и ограничения

- Windows x64: установщик NSIS. Требуется Microsoft Edge WebView2 Runtime.
- macOS universal: DMG и архив приложения для Apple Silicon и Intel.
- SHA256SUMS.txt содержит контрольные суммы загрузок.

Сборки macOS предназначены для проверки; Linux не проверен. Сборки не подписаны; macOS не нотарифицирована. Автообновление не настроено.

---

Mermaid diagrams now fit the note width with their original proportions and no internal scrolling in Live Preview and Reading mode. Frames and opaque backgrounds are removed in both themes. Flowchart nodes, connectors and labels follow the application palette and update when it changes. Diagram sandboxing and content restrictions remain in place.

Windows requires Microsoft Edge WebView2 Runtime. macOS builds are intended for testing; Linux remains unvalidated. Downloads are unsigned; macOS is not notarized. Automatic updates are not configured. SHA256SUMS.txt lists download checksums.
