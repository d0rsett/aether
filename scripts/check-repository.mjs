// Review the exact tracked + untracked (non-ignored) publication candidate set.
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const git = (...args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" });
const split = (value) => value.split("\0").filter(Boolean);
const files = [
  ...new Set(
    split(git("ls-files", "-z", "--cached", "--others", "--exclude-standard")),
  ),
];
const problems = [];
const textFile = (file) => readFileSync(resolve(root, file), "utf8");
const manifestVersion = (file) =>
  textFile(file).match(/^version\s*=\s*"([^"]+)"/m)?.[1];
const lockedVersion = (file, name) =>
  textFile(file).match(
    new RegExp('name = "' + name + '"\\r?\\nversion = "([^"]+)"'),
  )?.[1];
const packageVersion = JSON.parse(textFile("package.json")).version;
const packageLock = JSON.parse(textFile("package-lock.json"));
const versions = [
  ["root Cargo.lock aether-core", lockedVersion("Cargo.lock", "aether-core")],
  ["package-lock.json", packageLock.version],
  ["package-lock.json packages root", packageLock.packages?.[""]?.version],
  [
    "src-tauri/tauri.conf.json",
    JSON.parse(textFile("src-tauri/tauri.conf.json")).version,
  ],
  ["src-tauri/Cargo.toml", manifestVersion("src-tauri/Cargo.toml")],
  [
    "aether-core/Cargo.toml",
    manifestVersion("src-tauri/crates/aether-core/Cargo.toml"),
  ],
  ["host Cargo.lock aether", lockedVersion("src-tauri/Cargo.lock", "aether")],
  [
    "host Cargo.lock aether-core",
    lockedVersion("src-tauri/Cargo.lock", "aether-core"),
  ],
  [
    "core Cargo.lock aether-core",
    lockedVersion("src-tauri/crates/aether-core/Cargo.lock", "aether-core"),
  ],
];
// Protocol packages have independent versions; app/core release versions stay coupled.
const protocolVersion = manifestVersion("crates/aether-protocol/Cargo.toml");
if (
  !protocolVersion ||
  lockedVersion("Cargo.lock", "aether-protocol") !== protocolVersion
)
  problems.push(
    "aether-protocol: manifest and root Cargo.lock versions differ",
  );
const serverVersion = manifestVersion("server/Cargo.toml");
if (
  !serverVersion ||
  lockedVersion("Cargo.lock", "aether-server") !== serverVersion
)
  problems.push("aether-server: manifest and root Cargo.lock versions differ");
const syncVersion = manifestVersion("crates/aether-sync/Cargo.toml");
if (!syncVersion || lockedVersion("Cargo.lock", "aether-sync") !== syncVersion)
  problems.push("aether-sync: manifest and root Cargo.lock versions differ");
for (const [name, version] of [
  ["aether-protocol", protocolVersion],
  ["aether-sync", syncVersion],
])
  if (!version || lockedVersion("src-tauri/Cargo.lock", name) !== version)
    problems.push(`${name}: manifest and host Cargo.lock versions differ`);
for (const [file, version] of versions)
  if (version !== packageVersion)
    problems.push(
      file + ": expected version " + packageVersion + ", found " + version,
    );

for (const file of split(
  git("ls-files", "-z", "--cached", "--ignored", "--exclude-standard"),
)) {
  problems.push(
    `${file}: already tracked despite .gitignore (review before publishing)`,
  );
}
const forbidden =
  /(^|\/)(node_modules|target|dist|\.build-cache|\.aether-server-data|\.aether|vaults|\.git|\.codex|\.agents)(\/|$)|(^|\/)\.env(?:\.|$)|\.(exe|msi|pdb|pfx|pem|key|sqlite3?|db|log|tsbuildinfo)$/i;
// Repository-owned skill sources are versioned; other agent state stays local.
// Inspect the suffix too, so skill examples cannot bypass generated/secret rules.
const forbiddenPath = (file) =>
  forbidden.test(file.replace(/^\.agents\/skills\//, "")) &&
  !/^\.env(?:\..+)?\.example$/.test(file);
for (const [file, expected] of [
  [".agents/skills/example/SKILL.md", false],
  [".agents/session.json", true],
  [".agents/skills/example/private.key", true],
  [".agents/skills/example/target/generated", true],
  ["nested/.agents/skills/example/SKILL.md", true],
]) {
  if (forbiddenPath(file) !== expected)
    problems.push(`${file}: publication path policy regression`);
}
const credentials = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\bgh[pousr]_[a-zA-Z0-9]{36,}\b/,
  /\bgithub_pat_[a-zA-Z0-9_]{50,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bsk-(?:proj-)?[a-zA-Z0-9_-]{32,}\b/,
];
let bytes = 0;
for (const file of files) {
  if (forbiddenPath(file))
    problems.push(`${file}: local/generated/sensitive file`);
  const absolute = resolve(root, file);
  let info;
  try {
    info = statSync(absolute);
  } catch {
    continue;
  } // tracked deletion
  if (!info.isFile()) continue;
  bytes += info.size;
  if (info.size > 10 * 1024 * 1024)
    problems.push(`${file}: exceeds repository budget of 10 MiB per file`);
  if (info.size > 2 * 1024 * 1024) continue;
  const data = readFileSync(absolute);
  if (data.includes(0)) continue;
  const text = data.toString("utf8");
  if (credentials.some((pattern) => pattern.test(text)))
    problems.push(`${file}: possible credential (value intentionally hidden)`);
  if (
    /(?:^|[\s"'(])(?:[A-Z]:[\\/]Users[\\/][^\s/\\]+|\/Users\/[^\s/]+|\/home\/[^\s/]+)/i.test(
      text,
    )
  )
    problems.push(`${file}: personal absolute home path`);
}
const probes = [
  ".aether-initial-probe/private.md",
  ".agents/session.json",
  ".aether-server-data/files/probe.md",
  "target/debug/protocol-probe",
  "node_modules/probe.js",
  "src-tauri/target/release/aether.exe",
  "src-tauri/gen/probe.json",
  ".build-cache/probe",
  "dist/index.html",
  ".env",
  ".env.production",
  "private.key",
  ".aether/trash/probe.md",
  "vaults/Personal/Note.md",
  "Aether.exe",
  "coverage/index.html",
];
for (const probe of probes) {
  try {
    git("check-ignore", "--no-index", "--quiet", probe);
  } catch {
    problems.push(`${probe}: expected ignore rule is missing`);
  }
}
if (!files.length) problems.push("No publication candidates found");
if (problems.length) {
  console.error(problems.join("\n"));
  process.exitCode = 1;
} else {
  console.log(
    `Repository audit passed: ${files.length} candidate files, ${(bytes / 1024 / 1024).toFixed(2)} MiB; ${probes.length} ignore probes passed.`,
  );
  console.log(
    "No matching credentials, personal home paths, generated output or oversized files. Review git status and staged diff before push; this pattern scan cannot prove the absence of every secret.",
  );
}
