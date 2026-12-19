// Runs the bundled tests against a throwaway HOME (the source resolves paths from it at import).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "session-search-"));
const r = spawnSync(process.execPath, ["node_modules/.cache/index.test.cjs"], {
  stdio: "inherit",
  env: { ...process.env, HOME: home },
});
fs.rmSync(home, { recursive: true, force: true });
process.exit(r.status ?? 1);
