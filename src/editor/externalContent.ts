import { Text, type ChangeSpec } from "@codemirror/state";

/** Preserve positions outside the changed span when a verified disk version arrives. */
export function externalContentChange(
  document: Text,
  content: string,
): ChangeSpec {
  const before = document.toString();
  const after = content.replace(/\r\n/g, "\n");
  let from = 0;
  while (
    from < before.length &&
    from < after.length &&
    before[from] === after[from]
  )
    from++;
  let end = before.length,
    nextEnd = after.length;
  while (
    end > from &&
    nextEnd > from &&
    before[end - 1] === after[nextEnd - 1]
  ) {
    end--;
    nextEnd--;
  }
  return {
    from,
    to: end,
    insert: Text.of(after.slice(from, nextEnd).split("\n")),
  };
}
