import { spawn, ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { extractLineText, LineRole, Session } from "./sessions";

// Full-text index of the conversation text (user prompts and assistant replies only), kept in
// SQLite with a trigram FTS5 table so any substring of 3+ characters matches. Driven through the
// sqlite3 that ships with macOS, so there is no native module to build.

export type Snippet = { role: LineRole; text: string };

export const MIN_QUERY = 3; // the trigram tokenizer cannot match anything shorter
const SQLITE = "/usr/bin/sqlite3";
const MAX_SESSIONS = 50; // cap distinct sessions we return
const PER_SESSION = 3; // snippets kept per session
const CONTEXT = 80; // chars of context on each side of a match
const MAX_TEXT = 100_000; // skip absurdly long messages (pasted dumps) — always noise

const SCHEMA = `
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS files(sid TEXT PRIMARY KEY, size INTEGER, mtime INTEGER);
CREATE TABLE IF NOT EXISTS msg(id INTEGER PRIMARY KEY, sid TEXT, role TEXT, text TEXT);
CREATE INDEX IF NOT EXISTS msg_sid ON msg(sid);
CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(text, content='msg', content_rowid='id', tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS msg_ai AFTER INSERT ON msg BEGIN
  INSERT INTO fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS msg_ad AFTER DELETE ON msg BEGIN
  INSERT INTO fts(fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
`;

/** SQL string literal that needs no escaping, whatever the input contains. */
function lit(s: string): string {
  return `CAST(X'${Buffer.from(s.replace(/\0/g, ""), "utf8").toString("hex")}' AS TEXT)`;
}

type SqlProcess = {
  child: ChildProcess;
  write: (sql: string) => Promise<void>;
  /** Close stdin and resolve with stdout once sqlite exits successfully. */
  end: () => Promise<string>;
};

function openSqlite(db: string, args: string[] = []): SqlProcess {
  const child = spawn(SQLITE, ["-bail", ...args, db], { stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout!.setEncoding("utf8").on("data", (d) => (out += d));
  child.stderr!.setEncoding("utf8").on("data", (d) => (err += d));
  child.stdin!.on("error", () => {
    /* reported through the exit code */
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  closed.catch(() => {
    /* surfaced by end() */
  });

  const write = async (sql: string) => {
    // signalCode covers a killed child, which leaves exitCode null.
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(err.trim() || "sqlite3 exited early");
    if (child.stdin!.write(sql)) return;
    const waiting = new AbortController();
    try {
      await Promise.race([once(child.stdin!, "drain", { signal: waiting.signal }), closed]);
    } finally {
      waiting.abort(); // drop the listeners if sqlite closed first
    }
  };
  // Apple's sqlite3 distrusts schemas by default, which blocks the triggers that write to fts.
  write(".timeout 15000\nPRAGMA trusted_schema=ON;\n").catch(() => {});

  return {
    child,
    write,
    end: async () => {
      child.stdin!.end();
      const code = await closed;
      if (code !== 0) throw new Error(err.trim() || `sqlite3 exited with ${code}`);
      return out;
    },
  };
}

async function run<T>(db: string, sql: string, signal?: AbortSignal): Promise<T[]> {
  const p = openSqlite(db, ["-json"]);
  const kill = () => p.child.kill();
  signal?.addEventListener("abort", kill, { once: true });
  try {
    await p.write(sql);
    const out = (await p.end()).trim();
    return out ? (JSON.parse(out) as T[]) : [];
  } finally {
    signal?.removeEventListener("abort", kill);
  }
}

async function indexSession(p: SqlProcess, s: Session): Promise<void> {
  const sid = lit(s.sessionId);
  await p.write(`BEGIN IMMEDIATE;\nDELETE FROM msg WHERE sid = ${sid};\n`);
  const input = fs.createReadStream(s.transcriptPath);
  try {
    await once(input, "open");
    for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
      // Cheap pre-filter so we don't JSON.parse attachments, tool output, and snapshots.
      if (!line.includes('"user"') && !line.includes('"assistant"')) continue;
      let parsed: ReturnType<typeof extractLineText>;
      try {
        parsed = extractLineText(JSON.parse(line));
      } catch {
        continue;
      }
      if (!parsed || parsed.text.length > MAX_TEXT) continue;
      await p.write(`INSERT INTO msg(sid, role, text) VALUES (${sid}, ${lit(parsed.role)}, ${lit(parsed.text)});\n`);
    }
  } catch (e) {
    // A dead sqlite makes this write throw too; report the original error then.
    await p.write("ROLLBACK;\n").catch(() => {
      throw e;
    }); // unreadable (e.g. deleted mid-run): keep what we had
    return;
  } finally {
    input.destroy();
  }
  await p.write(`REPLACE INTO files VALUES (${sid}, ${s.size}, ${Math.floor(s.mtimeMs)});\nCOMMIT;\n`);
}

/**
 * Bring the index up to date: (re)index new or changed transcripts, newest first, and drop
 * deleted ones. Each session commits on its own, so an interrupted run resumes where it stopped.
 */
export async function updateIndex(
  db: string,
  sessions: Session[],
  onProgress?: (done: number, total: number) => void,
): Promise<number> {
  fs.mkdirSync(path.dirname(db), { recursive: true });
  try {
    await run(db, SCHEMA);
  } catch (e) {
    if (!/malformed|not a database/.test(String(e))) throw e;
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(db + suffix, { force: true });
    await run(db, SCHEMA);
  }

  const rows = await run<{ sid: string; size: number; mtime: number }>(db, "SELECT sid, size, mtime FROM files;");
  const indexed = new Map(rows.map((r) => [r.sid, r]));
  const stale = sessions.filter((s) => {
    const r = indexed.get(s.sessionId);
    return !r || r.size !== s.size || r.mtime !== Math.floor(s.mtimeMs);
  });
  const live = new Set(sessions.map((s) => s.sessionId));
  // An empty list means the scan failed, not that every transcript was deleted.
  const gone = sessions.length ? rows.filter((r) => !live.has(r.sid)) : [];
  if (!stale.length && !gone.length) return 0;

  const p = openSqlite(db);
  try {
    for (const r of gone) {
      const sid = lit(r.sid);
      await p.write(`BEGIN IMMEDIATE;\nDELETE FROM msg WHERE sid = ${sid};\nDELETE FROM files WHERE sid = ${sid};\nCOMMIT;\n`);
    }
    let done = 0;
    for (const s of stale) {
      await indexSession(p, s);
      onProgress?.(++done, stale.length);
    }
  } catch (e) {
    await p.end(); // throws sqlite's own message if that is what failed
    throw e;
  }
  await p.end();
  return stale.length + gone.length;
}

function collapse(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** Build a readable, centered snippet around the first occurrence of `q` in `text`. */
function centerSnippet(text: string, q: string): string {
  const clean = collapse(text);
  const j = clean.toLowerCase().indexOf(q.toLowerCase());
  if (j < 0) return clean.slice(0, CONTEXT * 2) + (clean.length > CONTEXT * 2 ? "…" : "");
  const start = Math.max(0, j - CONTEXT);
  const end = Math.min(clean.length, j + q.length + CONTEXT);
  return (start > 0 ? "…" : "") + clean.slice(start, end) + (end < clean.length ? "…" : "");
}

/**
 * Search the indexed conversation text. `sessionIds` is the set to search, in the order results
 * should be preferred (most recent first); at most MAX_SESSIONS of them are returned.
 */
export async function searchContent(
  db: string,
  query: string,
  sessionIds: string[],
  signal?: AbortSignal,
): Promise<Map<string, Snippet[]>> {
  const q = query.trim();
  const res = new Map<string, Snippet[]>();
  if ([...q].length < MIN_QUERY || !fs.existsSync(db)) return res;

  const match = lit(`"${q.replace(/"/g, '""')}"`);
  const from = `FROM fts JOIN msg m ON m.id = fts.rowid WHERE fts MATCH ${match}`;
  let matched: { sid: string }[];
  try {
    matched = await run<{ sid: string }>(db, `SELECT DISTINCT m.sid AS sid ${from};`, signal);
  } catch (e) {
    if (/no such table/.test(String(e))) return res; // first open, index not created yet
    throw e;
  }
  const found = new Set(matched.map((r) => r.sid));
  const top = sessionIds.filter((id) => found.has(id)).slice(0, MAX_SESSIONS);
  if (!top.length || signal?.aborted) return res;

  const rows = await run<{ sid: string; role: LineRole; text: string }>(
    db,
    `WITH h AS (
       SELECT m.id AS id, row_number() OVER (PARTITION BY m.sid ORDER BY m.id) AS rn
       ${from} AND m.sid IN (${top.map(lit).join(",")})
     )
     SELECT msg.sid AS sid, msg.role AS role,
            substr(msg.text, max(1, instr(lower(msg.text), lower(${lit(q)})) - 300), 700) AS text
     FROM h JOIN msg ON msg.id = h.id WHERE h.rn <= ${PER_SESSION} ORDER BY msg.id;`,
    signal,
  );
  for (const r of rows) {
    const list = res.get(r.sid) ?? [];
    list.push({ role: r.role, text: centerSnippet(r.text, q) });
    res.set(r.sid, list);
  }
  return res;
}
