import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PROJECTS_DIR, loadCachedSessions, refreshSessions } from "../src/sessions";
import { searchContent, updateIndex } from "../src/search";

const A = "aaaaaaaa-0000-0000-0000-000000000001";
const B = "bbbbbbbb-0000-0000-0000-000000000002";
const dir = path.join(PROJECTS_DIR, "-tmp-proj");
const work = path.join(os.homedir(), "support");
const cache = path.join(work, "cache.json");
const db = path.join(work, "index.db");

const line = (role: string, text: string, ts: string) =>
  JSON.stringify({ type: role, cwd: "/tmp/proj", timestamp: ts, message: { content: text } }) + "\n";
const file = (id: string) => path.join(dir, `${id}.jsonl`);

async function sync() {
  const sessions = await refreshSessions(cache);
  const changed = await updateIndex(db, sessions);
  return { sessions, ids: sessions.map((s) => s.sessionId), changed };
}

test("cache and index follow the transcripts", async () => {
  assert.ok(os.homedir().includes("session-search-"), "refusing to run against the real HOME");
  fs.mkdirSync(path.join(dir, A, "subagents"), { recursive: true });
  fs.writeFileSync(file(A), line("user", "Buy the Johnlee.Technology domain", "2026-01-01T00:00:00Z"));
  fs.writeFileSync(
    file(B),
    line("user", "nothing here", "2026-02-01T00:00:00Z") +
      line("assistant", `it's a "quoted" ☕ domain;\n.quit\n/\ngo\n-- x`, "2026-02-01T00:00:01Z"),
  );
  fs.writeFileSync(path.join(dir, A, "subagents", "agent-1.jsonl"), line("user", "subagentonly", "2026-03-01T00:00:00Z"));
  assert.equal(loadCachedSessions(cache), null);

  let r = await sync();
  assert.deepEqual(r.ids, [B, A]);
  assert.equal(r.changed, 2);
  assert.deepEqual(loadCachedSessions(cache), JSON.parse(JSON.stringify(r.sessions)));

  const find = async (q: string, ids = r.ids) => [...(await searchContent(db, q, ids)).keys()].sort();
  assert.deepEqual(await find("johnlee.tech"), [A]);
  assert.deepEqual(await find("DOMAIN"), [A, B]);
  assert.deepEqual(await find("domain", [A]), [A]);
  assert.deepEqual(await find('a "quoted" ☕'), [B]);
  assert.deepEqual(await find(".quit"), [B]);
  assert.deepEqual(await find("'); DROP TABLE msg; --"), []);
  assert.deepEqual(await find("subagentonly"), []);
  assert.deepEqual(await find("do"), []);
  assert.match((await searchContent(db, "quoted", r.ids)).get(B)![0].text, /"quoted"/);

  assert.equal((await sync()).changed, 0);

  fs.appendFileSync(file(A), line("assistant", "registrar chosen", "2026-04-01T00:00:00Z"));
  r = await sync();
  assert.equal(r.changed, 1);
  assert.deepEqual(r.ids, [A, B]);
  assert.deepEqual(await find("registrar"), [A]);
  assert.equal((await searchContent(db, "domain", r.ids)).get(A)!.length, 1, "no duplicate rows");

  fs.rmSync(file(A));
  r = await sync();
  assert.deepEqual(await find("domain", [A, B]), [B]);

  fs.writeFileSync(db, "not a database".repeat(100));
  for (const s of ["-wal", "-shm"]) fs.rmSync(db + s, { force: true });
  assert.equal(await updateIndex(db, r.sessions), 1);
  assert.deepEqual(await find("domain"), [B]);
});

test("results are capped to the most recent sessions", async () => {
  const sessions = Array.from({ length: 60 }, (_, i) => {
    const id = `cccccccc-0000-0000-0000-${String(i).padStart(12, "0")}`;
    fs.writeFileSync(file(id), line("user", "needle", new Date(Date.UTC(2026, 5, 1, 0, i)).toISOString()));
    return id;
  });
  const r = await sync();
  const hits = await searchContent(db, "needle", r.ids);
  assert.deepEqual([...hits.keys()].sort(), sessions.slice(10).sort());
});
