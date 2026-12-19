import {
  Action,
  ActionPanel,
  Color,
  Icon,
  List,
  Toast,
  closeMainWindow,
  environment,
  showToast,
} from "@raycast/api";
import { useEffect, useMemo, useRef, useState } from "react";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { Session, loadCachedSessions, prettyPath, refreshSessions } from "./sessions";
import { MIN_QUERY, Snippet, searchContent, updateIndex } from "./search";

const execFileAsync = promisify(execFile);

const ALL_PROJECTS = "__all__";
const CACHE_FILE = path.join(environment.supportPath, "sessions-cache.json");
const INDEX_FILE = path.join(environment.supportPath, "search-index.db");
const PROGRESS_STEP = 100;
const DEBOUNCE_MS = 200;
// Only this many rows are rendered at a time; scrolling to the bottom loads the next page.
// Rendering all ~3.5k sessions (each with a detail pane + actions) exhausted the worker heap.
const PAGE_SIZE = 50;

async function openInClaudeDesktop(session: Session) {
  // Claude Desktop registers the `claude://` scheme; `resume` looks a session up by DESKTOP's
  // own internal id. Pass session.openId (not the CLI sessionId) — for ~20% of sessions those
  // differ, and passing the CLI id there would miss the lookup and create an untitled duplicate.
  // See the `openId` doc comment in sessions.ts. The id is a UUID, so no escaping needed.
  await execFileAsync("/usr/bin/open", [`claude://resume?session=${session.openId}`]);
}

// --- markdown helpers -------------------------------------------------------

function escapeMd(s: string): string {
  return s.replace(/([\\`*_{}[\]()#+\-.!>~|])/g, "\\$1");
}

/** Escape markdown, bolding every case-insensitive occurrence of `q`. */
function highlight(text: string, q: string): string {
  const query = q.trim();
  if (!query) return escapeMd(text);
  const lc = text.toLowerCase();
  const ql = query.toLowerCase();
  let out = "";
  let i = 0;
  for (;;) {
    const j = lc.indexOf(ql, i);
    if (j < 0) {
      out += escapeMd(text.slice(i));
      break;
    }
    out += escapeMd(text.slice(i, j)) + "**" + escapeMd(text.slice(j, j + query.length)) + "**";
    i = j + query.length;
  }
  return out;
}

function roleLabel(role: Snippet["role"]): string {
  if (role === "user") return "_You_ · ";
  if (role === "assistant") return "_Claude_ · ";
  return "";
}

function metaMatch(s: Session, q: string): boolean {
  return (
    s.title.toLowerCase().includes(q) ||
    s.preview.toLowerCase().includes(q) ||
    s.projectPath.toLowerCase().includes(q) ||
    (s.gitBranch?.toLowerCase().includes(q) ?? false) ||
    s.sessionId.toLowerCase().includes(q)
  );
}

// --- component --------------------------------------------------------------

export default function Command() {
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [project, setProject] = useState<string>(ALL_PROJECTS);
  const [showingDetail, setShowingDetail] = useState(false);
  const [limit, setLimit] = useState(PAGE_SIZE);

  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [contentHits, setContentHits] = useState<Map<string, Snippet[]>>(new Map());
  const [searching, setSearching] = useState(false);
  const [indexing, setIndexing] = useState<string | null>(null);
  const [indexVersion, setIndexVersion] = useState(0);
  const loading = useRef(false);

  // Show the cached list at once, then pick up changes on disk, then update the search index.
  const load = async () => {
    if (loading.current) return;
    loading.current = true;
    setIsLoading(true);
    let step = "load sessions";
    try {
      const cached = loadCachedSessions(CACHE_FILE);
      if (cached) {
        setSessions(cached);
        await new Promise((resolve) => setTimeout(resolve, 50)); // let it paint
      }
      const all = await refreshSessions(CACHE_FILE);
      setSessions(all);
      step = "update the search index";
      const changed = await updateIndex(INDEX_FILE, all, (done, total) => {
        if (total <= PROGRESS_STEP) return;
        if (done === 1 || done % PROGRESS_STEP === 0) setIndexing(`Indexing ${done} of ${total}…`);
        if (done % PROGRESS_STEP === 0) setIndexVersion((v) => v + 1);
      });
      if (changed) setIndexVersion((v) => v + 1);
    } catch (e) {
      await showToast({ style: Toast.Style.Failure, title: `Failed to ${step}`, message: String(e) });
    } finally {
      loading.current = false;
      setIndexing(null);
      setIsLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  // Debounce the search text before querying the index.
  useEffect(() => {
    const t = setTimeout(() => setDebounced(query), DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [query]);

  // Run the content search whenever the query, scope, or index changes; abort stale runs.
  useEffect(() => {
    const q = debounced.trim();
    if (q.length < MIN_QUERY) {
      setContentHits(new Map());
      setSearching(false);
      return;
    }
    const controller = new AbortController();
    setSearching(true);
    const ids = (sessions ?? [])
      .filter((s) => project === ALL_PROJECTS || s.projectPath === project)
      .map((s) => s.sessionId);
    searchContent(INDEX_FILE, q, ids, controller.signal)
      .then((hits) => {
        if (!controller.signal.aborted) setContentHits(hits);
      })
      .catch(async (e) => {
        if (controller.signal.aborted) return;
        setContentHits(new Map());
        await showToast({ style: Toast.Style.Failure, title: "Content search failed", message: String(e) });
      })
      .finally(() => {
        if (!controller.signal.aborted) setSearching(false);
      });
    return () => controller.abort();
  }, [debounced, project, sessions, indexVersion]);

  const projects = useMemo(() => {
    const counts = new Map<string, { name: string; count: number }>();
    for (const s of sessions ?? []) {
      const entry = counts.get(s.projectPath) ?? { name: s.projectName, count: 0 };
      entry.count += 1;
      counts.set(s.projectPath, entry);
    }
    return [...counts.entries()]
      .map(([path, v]) => ({ path, name: v.name, count: v.count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }, [sessions]);

  const q = query.trim().toLowerCase();

  const visible = useMemo(() => {
    let list = sessions ?? [];
    if (project !== ALL_PROJECTS) list = list.filter((s) => s.projectPath === project);
    if (q.length > 0) list = list.filter((s) => metaMatch(s, q) || contentHits.has(s.sessionId));
    return list;
  }, [sessions, project, q, contentHits]);

  // Start back at the first page whenever the result set changes shape.
  useEffect(() => {
    setLimit(PAGE_SIZE);
  }, [q, project]);

  const page = useMemo(() => visible.slice(0, limit), [visible, limit]);

  const hasQuery = q.length > 0;
  const detailOn = showingDetail || (hasQuery && contentHits.size > 0);

  return (
    <List
      isLoading={isLoading || searching || indexing !== null}
      filtering={false}
      throttle
      pagination={{
        pageSize: PAGE_SIZE,
        hasMore: limit < visible.length,
        onLoadMore: () => setLimit((l) => l + PAGE_SIZE),
      }}
      onSearchTextChange={setQuery}
      isShowingDetail={detailOn}
      searchBarPlaceholder={indexing ?? "Search titles, prompts & transcript contents…"}
      searchBarAccessory={
        <List.Dropdown tooltip="Filter by project" value={project} onChange={setProject} storeValue>
          <List.Dropdown.Item title="All Projects" value={ALL_PROJECTS} icon={Icon.Folder} />
          <List.Dropdown.Section title="Projects">
            {projects.map((p) => (
              <List.Dropdown.Item key={p.path} title={`${p.name} (${p.count})`} value={p.path} icon={Icon.Folder} />
            ))}
          </List.Dropdown.Section>
        </List.Dropdown>
      }
    >
      <List.EmptyView
        icon={Icon.MagnifyingGlass}
        title={isLoading ? "Loading sessions…" : hasQuery ? "No matching sessions" : "No sessions found"}
        description={
          isLoading
            ? undefined
            : indexing
              ? `${indexing} Older sessions may not be searchable yet; keep this window open to finish.`
              : hasQuery
              ? "No title, prompt, or transcript content matched."
              : "No Claude Code transcripts were found under ~/.claude/projects."
        }
      />
      {page.map((s) => {
        const pretty = prettyPath(s.projectPath);
        const hits = contentHits.get(s.sessionId);

        const accessories: List.Item.Accessory[] = [];
        if (!detailOn) {
          if (hits && hits.length) {
            accessories.push({
              tag: { value: `${hits.length}${hits.length >= 3 ? "+" : ""} in transcript`, color: Color.Green },
              icon: Icon.Text,
            });
          }
          if (s.archived) accessories.push({ icon: { source: Icon.Tray, tintColor: Color.SecondaryText } });
          if (s.gitBranch) accessories.push({ tag: { value: s.gitBranch, color: Color.SecondaryText } });
          accessories.push({ date: new Date(s.lastActivity) });
        }

        return (
          <List.Item
            key={s.sessionId}
            icon={{ source: Icon.Message, tintColor: hits && hits.length ? Color.Green : Color.Purple }}
            title={s.title}
            subtitle={detailOn ? undefined : pretty}
            accessories={accessories}
            detail={<List.Item.Detail markdown={detailMarkdown(s, hits, debounced)} metadata={detailMetadata(s, hits)} />}
            actions={
              <ActionPanel>
                <ActionPanel.Section>
                  <Action
                    title="Open in Claude Desktop"
                    icon={Icon.AppWindow}
                    onAction={async () => {
                      try {
                        // Open first, close the Raycast window last: Raycast can tear this
                        // process down shortly after closeMainWindow() resolves, so anything
                        // placed after it risks never running.
                        await openInClaudeDesktop(s);
                        await closeMainWindow();
                      } catch (e) {
                        await showToast({
                          style: Toast.Style.Failure,
                          title: "Couldn't open session",
                          message: String(e),
                        });
                      }
                    }}
                  />
                  <Action
                    title="Toggle Details"
                    icon={Icon.Sidebar}
                    shortcut={{ modifiers: ["cmd"], key: "d" }}
                    onAction={() => setShowingDetail((v) => !v)}
                  />
                </ActionPanel.Section>
                <ActionPanel.Section>
                  <Action.CopyToClipboard
                    title="Copy Resume Command"
                    content={`claude --resume ${s.sessionId}`}
                    shortcut={{ modifiers: ["cmd"], key: "c" }}
                  />
                  <Action.CopyToClipboard
                    title="Copy Session ID"
                    content={s.sessionId}
                    shortcut={{ modifiers: ["cmd", "shift"], key: "c" }}
                  />
                  <Action.ShowInFinder
                    title="Show Transcript in Finder"
                    path={s.transcriptPath}
                    shortcut={{ modifiers: ["cmd"], key: "f" }}
                  />
                </ActionPanel.Section>
                <ActionPanel.Section>
                  <Action
                    title="Refresh"
                    icon={Icon.ArrowClockwise}
                    shortcut={{ modifiers: ["cmd"], key: "r" }}
                    onAction={load}
                  />
                </ActionPanel.Section>
              </ActionPanel>
            }
          />
        );
      })}
    </List>
  );
}

function detailMarkdown(s: Session, hits: Snippet[] | undefined, query: string): string {
  const lines = [`## ${escapeMd(s.title)}`, ""];
  if (hits && hits.length) {
    lines.push(`**${hits.length}${hits.length >= 3 ? "+" : ""} match${hits.length === 1 ? "" : "es"} in transcript**`, "");
    for (const h of hits) {
      lines.push(`> ${roleLabel(h.role)}${highlight(h.text, query)}`, "");
    }
  } else if (s.preview) {
    lines.push(`> ${highlight(s.preview, query)}`, "");
  }
  return lines.join("\n");
}

function detailMetadata(s: Session, hits: Snippet[] | undefined) {
  return (
    <List.Item.Detail.Metadata>
      <List.Item.Detail.Metadata.Label title="Project" text={prettyPath(s.projectPath)} icon={Icon.Folder} />
      {s.gitBranch ? <List.Item.Detail.Metadata.Label title="Branch" text={s.gitBranch} icon={Icon.Code} /> : null}
      <List.Item.Detail.Metadata.Label title="Last message" text={new Date(s.lastActivity).toLocaleString()} />
      <List.Item.Detail.Metadata.Label title="Session ID" text={s.sessionId} />
      <List.Item.Detail.Metadata.TagList title="Title">
        <List.Item.Detail.Metadata.TagList.Item
          text={
            s.titleSource === "user"
              ? "curated"
              : s.titleSource === "auto"
                ? "auto"
                : s.titleSource === "message"
                  ? "from prompt"
                  : "untitled"
          }
          color={s.titleSource === "user" ? Color.Blue : Color.SecondaryText}
        />
        {hits && hits.length ? (
          <List.Item.Detail.Metadata.TagList.Item text="content match" color={Color.Green} />
        ) : null}
        {s.archived ? <List.Item.Detail.Metadata.TagList.Item text="archived" color={Color.Orange} /> : null}
      </List.Item.Detail.Metadata.TagList>
    </List.Item.Detail.Metadata>
  );
}
