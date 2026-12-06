import { access } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";

/** Fallback after an owned process crash; inspect binding metadata, never secrets. */
export async function removeOwnedCredentials(
  data: string,
  root: string,
  origins: string[],
) {
  const path = join(data, "sync/exchange.sqlite3");
  try {
    await access(path);
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    )
      return;
    throw error;
  }
  const db = new DatabaseSync(path, { readOnly: true });
  const normal = (value: string) =>
    resolve(value.startsWith("\\\\?\\") ? value.slice(4) : value).toLowerCase();
  try {
    const rows = db
      .prepare(
        "SELECT id,local_path,json_extract(json,'$.server') as server FROM bindings WHERE connected=1",
      )
      .all();
    for (const row of rows) {
      if (
        typeof row.id !== "string" ||
        !/^[a-f0-9]{32}$/.test(row.id) ||
        typeof row.local_path !== "string" ||
        !normal(row.local_path).startsWith(normal(root) + sep) ||
        typeof row.server !== "string" ||
        !origins.includes(row.server)
      )
        throw Error("Credential is outside owned fixture");
      if (process.platform !== "win32")
        throw Error(
          "Owned credential requires native disconnect on this platform",
        );
      const deleted = spawnSync(
        "cmdkey.exe",
        ["/delete:" + row.id + ".app.aether.notes.sync"],
        { windowsHide: true, stdio: "ignore" },
      );
      if (deleted.status !== 0)
        throw Error("Failed to remove owned test credential");
    }
  } finally {
    db.close();
  }
}
