import { expect, it, vi } from "vitest";
import { SyncMergeBuffer } from "../src/app/syncMergeBuffer";

it("keeps recovery writes ordered and flushes typing added during a pending write", async () => {
  let release: () => void = () => {};
  const first = new Promise<void>((done) => {
    release = done;
  });
  const versions: number[] = [];
  const texts: string[] = [];
  const buffer = new SyncMergeBuffer(
    { sourceId: "conflict", content: "Initial", version: 3 },
    async (content, version) => {
      versions.push(version);
      texts.push(content);
      if (version === 3) await first;
      return { sourceId: "conflict", content, version: version + 1 };
    },
    vi.fn(),
  );
  buffer.change("First edit");
  const flushing = buffer.flush();
  await Promise.resolve();
  buffer.change("Typed while saving");
  expect(buffer.saving).toBe(true);
  release();
  expect(await flushing).toBe("Typed while saving");
  expect(versions).toEqual([3, 4]);
  expect(texts).toEqual(["First edit", "Typed while saving"]);
  expect(buffer.saving).toBe(false);
});

it("keeps failed text visible and retries it without inventing a saved version", async () => {
  const write = vi
    .fn()
    .mockRejectedValueOnce(new Error("Disk unavailable"))
    .mockImplementation(async (content: string, version: number) => ({
      sourceId: "conflict",
      content,
      version: version + 1,
    }));
  const buffer = new SyncMergeBuffer(
    { sourceId: "conflict", content: "Old", version: 2 },
    write,
    vi.fn(),
  );
  buffer.change("Retain this text");
  await expect(buffer.flush()).rejects.toThrow("Disk unavailable");
  expect(buffer.text).toBe("Retain this text");
  expect(buffer.version).toBe(2);
  buffer.retry();
  expect(await buffer.flush()).toBe("Retain this text");
  expect(buffer.version).toBe(3);
  expect(write).toHaveBeenLastCalledWith("Retain this text", 2);
});
