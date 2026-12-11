import { expect, it } from "vitest";
import { trackTransfer, transferStatus } from "../src/services/transferStatus";
it("keeps an active transfer visible and records its actual completed file count", async () => {
  let finish: (value: { files: number }) => void = () => {};
  const task = trackTransfer(
    "synthetic-complete",
    () =>
      new Promise<{ files: number }>((resolve) => {
        finish = resolve;
      }),
  );
  expect(transferStatus.get("synthetic-complete")?.phase).toBe("active");
  finish({ files: 3 });
  await task;
  expect(transferStatus.get("synthetic-complete")).toEqual({
    phase: "complete",
    files: 3,
  });
});
it("reports failed transfers rather than leaving a false completion state", async () => {
  await expect(
    trackTransfer("synthetic-failure", async () => {
      throw new Error("offline");
    }),
  ).rejects.toThrow("offline");
  expect(transferStatus.get("synthetic-failure")).toEqual({ phase: "error" });
});
