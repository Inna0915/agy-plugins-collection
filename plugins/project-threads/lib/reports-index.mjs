/**
 * Zero-token automatic report discovery & incremental Coordinator report indexing.
 */
import { execFile } from 'node:child_process';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAppDataDir, getGeminiDir, getStateDir } from './ls-client.mjs';
import { getCodexEventsPath } from './engines/codex-events.mjs';

const REPORTS_CACHE_VERSION = 1;
const REPORTS_CACHE_FILE = () => join(getStateDir(), 'reports-index-cache.json');
const MAX_REPORT_PREVIEW_BYTES = 512 * 1024;
const MAX_REPORT_FILE_STAT_BYTES = 4 * 1024 * 1024;
const MAX_COORD_REPORT_MARKDOWN_CHARS = 24_000;
const MAX_COORD_REPORTS_PER_CONV = 600;
const MAX_THREAD_REPORTS = 24;
const MAX_TRANSCRIPT_SCAN_BYTES = 12 * 1024 * 1024;

const NOISE_BASENAME_RE =
  /^(?:SKILL|AGENTS|CLAUDE|GEMINI|instructions|project-memory|worker-thread-context|MEMORY|package-lock|yarn\.lock|pnpm-lock)\.(?:md|json|txt)$/i;
const NOISE_PATH_FRAGMENT_RE =
  /(?:[\\/]\.gemini[\\/](?:config|antigravity[\\/]mcp)[\\/]|[\\/]node_modules[\\/]|[\\/]\.system_generated[\\/]|[\\/]\.tmp-test[\\/]|[\\/]scratch[\\/]|[\\/]\.agents[\\/](?:rules|memory)[\\/])/i;
const SAFE_REPORT_EXT_SET = new Set(['.md', '.markdown', '.html', '.htm', '.txt', '.json', '.csv']);
const OPEN_EXTERNALLY_EXT_SET = new Set(['.md', '.markdown', '.html', '.htm', '.txt', '.pdf', '.csv']);
const SENSITIVE_PATH_RE =
  /(?:^|[\\/])(?:\.env(?:\.[^\\/]*)?|id_rsa|id_ed25519|credentials\.json|auth\.json|secrets?\.(?:json|ya?ml|toml)|\.npmrc|\.netrc)$/i;

const REPORT_EXT_RE = /\.(?:md|markdown|html|htm)$/i;
const URL_REPORT_RE =
  /https?:\/\/[^\s"'`<>()[\]]+(?:viewpage\.action\?pageId=\d+|\/pages\/\d+[^\s"'`<>()[\]]*|\/display\/[^\s"'`<>()[\]]+|\/wiki\/[^\s"'`<>()[\]]+)/gi;
const MD_LINK_RE = /\[([^\]\r\n]{1,140})\]\(([^)\r\n]{3,600})\)/g;
const ABS_FILE_PATH_RE =
  /(?:file:\/\/\/[a-zA-Z]:[\\/][^"'\s`<>()[\]]+|file:\/\/\/[^"'\s`<>()[\]]+|[a-zA-Z]:[\\/][^"'\s`<>()[\]]+\.(?:md|markdown|html|htm))\b/gi;
const REL_REPORT_PATH_RE =
  /(?:^|[\s(`"'\[])((?:work|docs|reports|report|artifacts|output|analysis|\.agents\/tasks)\/[a-zA-Z0-9._\u4e00-\u9fff\/-]+\.(?:md|markdown|html|htm))\b/gi;
const THREAD_ID_RE = /\bthr-(\d{1,5})\b/gi;
const TASK_ID_RE = /\btsk-(\d{1,5})\b/gi;

// In-memory caches
let persistentCacheLoaded = false;
let persistentCacheDir = '';
let threadReportsCache = new Map(); // threadId -> { sig, updatedAt, reports }
let persistentCacheDirty = false;
let lastPersistentSaveAt = 0;

const coordReportsCache = new Map(); // coordConvId -> { ino, size, mtimeMs, offset, tailCarry, lastTriggerKind, reports: [], latestByThread: Map }

export function resetReportsIndexCaches() {
  persistentCacheLoaded = false;
  persistentCacheDir = '';
  threadReportsCache = new Map();
  persistentCacheDirty = false;
  lastPersistentSaveAt = 0;
  coordReportsCache.clear();
}

function normalizePathCmp(p) {
  const raw = String(p || '').trim();
  if (!raw) return '';
  const norm = resolve(raw);
  return process.platform === 'win32' || /^[a-zA-Z]:[\\/]/.test(norm) ? norm.toLowerCase() : norm;
}

function toForwardSlash(p) {
  return String(p || '').replace(/\\/g, '/');
}

function stripTrailingPunct(s) {
  return String(s || '').replace(/[),.;:!?，。；：！？`'"”’\]>]+$/, '');
}

function normalizeCandidatePath(rawTarget, baseDir = '') {
  let s = stripTrailingPunct(String(rawTarget || '').trim());
  if (!s) return '';
  // Unescape double-escaped JSON backslashes if present
  if (s.includes('\\\\')) {
    s = s.replace(/\\\\+/g, '\\');
  }
  // Strip #L123 or #anchor
  const hashIdx = s.indexOf('#');
  if (hashIdx > 0) s = s.slice(0, hashIdx);
  if (/^file:/i.test(s)) {
    try {
      s = fileURLToPath(s);
    } catch {
      s = s.replace(/^file:\/\/\//i, '').replace(/^file:\/\//i, '');
      try {
        s = decodeURIComponent(s);
      } catch {}
    }
  }
  if (/^[\\/]?(?:[a-zA-Z]:[\\/])/.test(s)) {
    s = s.replace(/^[\\/]+(?=[a-zA-Z]:[\\/])/, '');
  }
  if (!isAbsolute(s)) {
    if (!baseDir) return '';
    s = resolve(baseDir, s);
  } else {
    s = resolve(s);
  }
  return s;
}

function isNoiseReportPath(absPath, { writtenByThread = false } = {}) {
  const p = String(absPath || '').trim();
  if (!p) return true;
  if (SENSITIVE_PATH_RE.test(p)) return true;
  if (NOISE_PATH_FRAGMENT_RE.test(p)) return true;
  const base = basename(p);
  if (NOISE_BASENAME_RE.test(base)) return true;
  if (!writtenByThread && /^(?:README|CHANGELOG|LICENSE|CONTRIBUTING)(?:\.[a-z-]+)?\.md$/i.test(base)) {
    return true;
  }
  return false;
}

function prettifyTitleFromPath(absPath) {
  const base = basename(String(absPath || ''));
  return base.replace(/\.(?:md|markdown|html|htm)$/i, '') || base || 'Report';
}

function prettifyTitleFromUrl(url) {
  try {
    const u = new URL(url);
    const pageId = u.searchParams.get('pageId');
    if (pageId) return `Confluence #${pageId}`;
    const seg = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || u.hostname);
    return seg.slice(0, 80) || u.hostname;
  } catch {
    return String(url || '').slice(0, 80);
  }
}

function ensurePersistentCacheLoaded() {
  const dir = getStateDir();
  if (persistentCacheLoaded && persistentCacheDir === dir) return;
  persistentCacheLoaded = true;
  persistentCacheDir = dir;
  threadReportsCache = new Map();
  persistentCacheDirty = false;
  const file = REPORTS_CACHE_FILE();
  if (!existsSync(file)) return;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed && parsed.version === REPORTS_CACHE_VERSION && parsed.threads && typeof parsed.threads === 'object') {
      for (const [tid, entry] of Object.entries(parsed.threads)) {
        if (entry && typeof entry === 'object' && Array.isArray(entry.reports)) {
          threadReportsCache.set(tid, entry);
        }
      }
    }
  } catch {
    // Ignore corrupt cache; will rebuild cleanly
  }
}

function persistThreadReportsCacheIfDirty(force = false) {
  if (!persistentCacheDirty) return;
  const now = Date.now();
  if (!force && now - lastPersistentSaveAt < 3000) return;
  try {
    const dir = getStateDir();
    mkdirSync(dir, { recursive: true });
    // Cap to most recent 1200 entries
    const entries = [...threadReportsCache.entries()];
    const trimmed = entries.length > 1200 ? entries.slice(-1200) : entries;
    const obj = {
      version: REPORTS_CACHE_VERSION,
      savedAt: new Date(now).toISOString(),
      threads: Object.fromEntries(trimmed),
    };
    const target = REPORTS_CACHE_FILE();
    const tmp = `${target}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(obj), 'utf8');
    renameSync(tmp, target);
    persistentCacheDirty = false;
    lastPersistentSaveAt = now;
  } catch {
    // Cache persistence is best-effort
  }
}

function extractPathsAndUrlsFromText(text, { baseDir = '', source = 'cited', addFile, addUrl }) {
  const str = String(text || '');
  if (!str) return;

  // 1. Markdown links [label](target)
  MD_LINK_RE.lastIndex = 0;
  let m;
  while ((m = MD_LINK_RE.exec(str)) !== null) {
    const label = String(m[1] || '').trim();
    const target = String(m[2] || '').trim();
    if (/^https?:\/\//i.test(target)) {
      if (URL_REPORT_RE.test(target)) {
        URL_REPORT_RE.lastIndex = 0;
        addUrl(target, label || prettifyTitleFromUrl(target), source);
      }
      URL_REPORT_RE.lastIndex = 0;
    } else if (REPORT_EXT_RE.test(target.split('#')[0])) {
      const abs = normalizeCandidatePath(target, baseDir);
      if (abs) addFile(abs, label && !/^file:|^https?:/i.test(label) ? label : '', source);
    }
  }

  // 2. Bare absolute file paths / file:/// URIs
  ABS_FILE_PATH_RE.lastIndex = 0;
  while ((m = ABS_FILE_PATH_RE.exec(str)) !== null) {
    const abs = normalizeCandidatePath(m[0], baseDir);
    if (abs && REPORT_EXT_RE.test(abs)) {
      addFile(abs, '', source);
    }
  }

  // 3. Bare repo-relative report paths (work/..., docs/..., reports/..., .agents/tasks/...)
  if (baseDir) {
    REL_REPORT_PATH_RE.lastIndex = 0;
    while ((m = REL_REPORT_PATH_RE.exec(str)) !== null) {
      const abs = normalizeCandidatePath(m[1], baseDir);
      if (abs && REPORT_EXT_RE.test(abs)) {
        addFile(abs, '', source);
      }
    }
  }

  // 4. Bare Confluence / Jira report URLs
  URL_REPORT_RE.lastIndex = 0;
  while ((m = URL_REPORT_RE.exec(str)) !== null) {
    const url = stripTrailingPunct(m[0]);
    if (url) addUrl(url, '', source);
  }
}

function readTailBounded(filePath, maxBytes = MAX_TRANSCRIPT_SCAN_BYTES) {
  const st = statSync(filePath);
  if (st.size <= maxBytes) {
    return readFileSync(filePath, 'utf8');
  }
  const fd = openSync(filePath, 'r');
  try {
    const start = Math.max(0, st.size - maxBytes);
    const buf = Buffer.allocUnsafe(st.size - start);
    const bytesRead = readSync(fd, buf, 0, buf.length, start);
    const str = buf.toString('utf8', 0, bytesRead);
    const nl = str.indexOf('\n');
    return nl >= 0 ? str.slice(nl + 1) : str;
  } finally {
    closeSync(fd);
  }
}

function extractAgyFsWrittenPaths(commandLine, baseDir) {
  const cmd = String(commandLine || '');
  if (!cmd || !cmd.includes('agy-fs.mjs')) return [];
  const results = [];
  // Match `"op": "write"` or `"op":"write"` near `"path": "..."`
  const opWriteRe = /"op"\s*:\s*"write"[\s\S]{0,240}?"path"\s*:\s*"([^"]+)"/gi;
  let m;
  while ((m = opWriteRe.exec(cmd)) !== null) {
    const abs = normalizeCandidatePath(m[1], baseDir);
    if (abs && REPORT_EXT_RE.test(abs)) results.push(abs);
  }
  const pathFirstRe = /"path"\s*:\s*"([^"]+)"[\s\S]{0,120}?"op"\s*:\s*"write"/gi;
  while ((m = pathFirstRe.exec(cmd)) !== null) {
    const abs = normalizeCandidatePath(m[1], baseDir);
    if (abs && REPORT_EXT_RE.test(abs)) results.push(abs);
  }
  return results;
}

function extractThreadReportsUncached(thread, { baseDir = '' } = {}) {
  const convId = String(thread?.conversationId || '').trim();
  const isCodex = String(thread?.engine || '').toLowerCase() === 'codex' || convId.startsWith('codex:');
  const effectiveBase = String(
    thread?.worktreePath || thread?.repoRoot || thread?.workspacePath || baseDir || '',
  ).trim();
  const appDataDir = getAppDataDir();

  const fileMap = new Map(); // normPath -> entry
  const urlMap = new Map(); // url -> entry
  const sourceRank = { artifact: 3, written: 3, final: 2, cited: 1 };

  const addFile = (absPath, title = '', source = 'cited', extra = {}) => {
    if (!absPath || !REPORT_EXT_RE.test(absPath)) return;
    const writtenByThread = source === 'written' || source === 'artifact' || source === 'final';
    if (isNoiseReportPath(absPath, { writtenByThread })) return;
    const key = normalizePathCmp(absPath);
    if (!key) return;
    const existing = fileMap.get(key);
    const nextRank = sourceRank[source] || 1;
    if (existing) {
      if (nextRank > (sourceRank[existing.source] || 1)) existing.source = source;
      if (title && (!existing.title || existing.title === prettifyTitleFromPath(existing.path))) {
        existing.title = title;
      }
      if (extra.createdAt && (!existing.createdAt || extra.createdAt > existing.createdAt)) {
        existing.createdAt = extra.createdAt;
      }
      return;
    }
    let exists = false;
    let sizeBytes = 0;
    let fileMtimeIso = '';
    try {
      const st = statSync(absPath);
      if (st.isFile()) {
        exists = true;
        sizeBytes = st.size;
        fileMtimeIso = st.mtime.toISOString();
      }
    } catch {
      exists = false;
    }
    // For merely-cited paths that don't exist on disk (e.g. hypothetical examples in prose), skip!
    if (!exists && !writtenByThread) return;
    fileMap.set(key, {
      id: `file:${key}`,
      kind: source === 'artifact' ? 'artifact' : 'file',
      source,
      title: title || prettifyTitleFromPath(absPath),
      path: toForwardSlash(absPath),
      fileName: basename(absPath),
      ext: extname(absPath).toLowerCase(),
      exists,
      sizeBytes,
      fileMtimeIso,
      createdAt: extra.createdAt || fileMtimeIso || thread?.lastCompletedAt || thread?.updatedAt || '',
    });
  };

  const addUrl = (url, title = '', source = 'cited', extra = {}) => {
    const clean = stripTrailingPunct(String(url || '').trim());
    if (!clean || !/^https?:\/\//i.test(clean)) return;
    const existing = urlMap.get(clean);
    if (existing) {
      if (title && (!existing.title || existing.title === prettifyTitleFromUrl(clean))) {
        existing.title = title;
      }
      return;
    }
    urlMap.set(clean, {
      id: `url:${clean}`,
      kind: 'url',
      source,
      title: title || prettifyTitleFromUrl(clean),
      url: clean,
      exists: true,
      createdAt: extra.createdAt || thread?.lastCompletedAt || thread?.updatedAt || '',
    });
  };

  if (!isCodex && convId) {
    // 1. Scan Antigravity Artifacts in brain/<convId>/*.md|*.html
    const brainDir = join(appDataDir, 'brain', convId);
    if (existsSync(brainDir)) {
      try {
        for (const entry of readdirSync(brainDir, { withFileTypes: true })) {
          if (!entry.isFile()) continue;
          if (!REPORT_EXT_RE.test(entry.name) || entry.name.includes('.resolved')) continue;
          addFile(join(brainDir, entry.name), '', 'artifact');
        }
      } catch {
        // Non-fatal
      }
    }

    // 2. Scan transcript.jsonl for write_file, agy-fs write, and cited report links in PLANNER_RESPONSE
    const txPath = join(brainDir, '.system_generated', 'logs', 'transcript.jsonl');
    if (existsSync(txPath)) {
      try {
        const raw = readTailBounded(txPath);
        for (const line of raw.split(/\r?\n/)) {
          if (!line) continue;
          // Fast string prefilter before JSON.parse
          if (
            !line.includes('.md') &&
            !line.includes('.html') &&
            !line.includes('viewpage.action') &&
            !line.includes('/pages/') &&
            !line.includes('/display/')
          ) {
            continue;
          }
          let obj;
          try {
            obj = JSON.parse(line);
          } catch {
            continue;
          }
          if (obj.type !== 'PLANNER_RESPONSE') continue;
          const ts = obj.created_at || '';
          const tcs = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
          for (const tc of tcs) {
            const name = tc?.name || '';
            const args = tc?.args || tc?.arguments || {};
            const unq = (v) => (typeof v === 'string' ? v.replace(/^"|"$/g, '') : v);
            if (name === 'write_file' || name === 'edit_file') {
              const p = normalizeCandidatePath(unq(args.Path || args.path || ''), effectiveBase);
              if (p && REPORT_EXT_RE.test(p)) {
                addFile(p, '', 'written', { createdAt: ts });
              }
            } else if (name === 'run_command') {
              const cmd = String(unq(args.CommandLine || '') || '');
              for (const wp of extractAgyFsWrittenPaths(cmd, effectiveBase)) {
                addFile(wp, '', 'written', { createdAt: ts });
              }
            }
          }
          if (typeof obj.content === 'string' && obj.content.trim()) {
            extractPathsAndUrlsFromText(obj.content, {
              baseDir: effectiveBase,
              source: 'cited',
              addFile: (p, lbl, src) => addFile(p, lbl, src, { createdAt: ts }),
              addUrl: (u, lbl, src) => addUrl(u, lbl, src, { createdAt: ts }),
            });
          }
        }
      } catch {
        // Non-fatal
      }
    }
  } else if (isCodex) {
    // 1. Codex statusFile / direct finalMessageFile / lastMessagePath if present
    const codexFinalCandidates = [];
    const directFinal = String(thread?.codex?.lastMessagePath || thread?.codex?.finalMessageFile || '').trim();
    if (directFinal) codexFinalCandidates.push(directFinal);
    const statusFile = String(thread?.codex?.statusFile || '').trim();
    if (statusFile && existsSync(statusFile)) {
      try {
        const stObj = JSON.parse(readFileSync(statusFile, 'utf8'));
        const finalMd = String(stObj?.finalMessageFile || stObj?.lastMessageFile || '').trim();
        if (finalMd) codexFinalCandidates.push(finalMd);
      } catch {}
    }
    for (const finalMd of [...new Set(codexFinalCandidates)]) {
      if (finalMd && existsSync(finalMd) && REPORT_EXT_RE.test(finalMd)) {
        addFile(finalMd, `${thread.localId || thread.threadId} Codex 最终报告`, 'final');
        try {
          const finalTxt = readTailBounded(finalMd, 128 * 1024);
          if (finalTxt) {
            extractPathsAndUrlsFromText(finalTxt, {
              baseDir: effectiveBase,
              source: 'cited',
              addFile,
              addUrl,
            });
          }
        } catch {}
      }
    }
    if (thread?.codex?.lastAssistantSnippet) {
      extractPathsAndUrlsFromText(thread.codex.lastAssistantSnippet, {
        baseDir: effectiveBase,
        source: 'cited',
        addFile,
        addUrl,
      });
    }
    // 2. Codex events.jsonl assistant messages
    const evPath = getCodexEventsPath(thread);
    if (evPath && existsSync(evPath)) {
      try {
        const raw = readTailBounded(evPath);
        for (const line of raw.split(/\r?\n/)) {
          if (!line) continue;
          if (!line.includes('.md') && !line.includes('.html') && !line.includes('http')) continue;
          let ev;
          try {
            ev = JSON.parse(line);
          } catch {
            continue;
          }
          const txt =
            ev?.item?.type === 'agent_message'
              ? String(ev.item.text || '')
              : ev?.type === 'pt.turn_result'
                ? String(ev.text || '')
                : '';
          if (txt) {
            extractPathsAndUrlsFromText(txt, {
              baseDir: effectiveBase,
              source: 'cited',
              addFile: (p, lbl, src) => addFile(p, lbl, src, { createdAt: ev.ptTimestamp || '' }),
              addUrl: (u, lbl, src) => addUrl(u, lbl, src, { createdAt: ev.ptTimestamp || '' }),
            });
          }
        }
      } catch {}
    }
  }

  // Always also scan lastSummary & completionSummary as lightweight fallback
  for (const fallbackTxt of [thread?.lastSummary, thread?.completionSummary]) {
    if (fallbackTxt) {
      extractPathsAndUrlsFromText(fallbackTxt, {
        baseDir: effectiveBase,
        source: 'cited',
        addFile,
        addUrl,
      });
    }
  }

  const combined = [...fileMap.values(), ...urlMap.values()].sort((a, b) => {
    const ra = sourceRank[a.source] || 0;
    const rb = sourceRank[b.source] || 0;
    if (rb !== ra) return rb - ra;
    return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
  });
  return combined.slice(0, MAX_THREAD_REPORTS);
}

function computeThreadReportSourceSig(thread) {
  const convId = String(thread?.conversationId || '').trim();
  const isCodex = String(thread?.engine || '').toLowerCase() === 'codex' || convId.startsWith('codex:');
  if (!isCodex && convId) {
    const brainDir = join(getAppDataDir(), 'brain', convId);
    const txPath = join(brainDir, '.system_generated', 'logs', 'transcript.jsonl');
    let txSig = 'none';
    try {
      const st = statSync(txPath);
      txSig = `${st.size}:${Math.floor(st.mtimeMs)}`;
    } catch {}
    let artSig = '0';
    try {
      const stDir = statSync(brainDir);
      artSig = String(Math.floor(stDir.mtimeMs));
    } catch {}
    return `agy|${txSig}|${artSig}`;
  }
  if (isCodex) {
    const evPath = getCodexEventsPath(thread);
    let evSig = 'none';
    if (evPath) {
      try {
        const st = statSync(evPath);
        evSig = `${st.size}:${Math.floor(st.mtimeMs)}`;
      } catch {}
    }
    return `codex|${evSig}|${thread?.codex?.statusFile || ''}`;
  }
  return `meta|${thread?.updatedAt || ''}`;
}

/**
 * Returns cached or freshly extracted report entries for a single thread.
 * When `cacheOnly: true`, performs zero filesystem reads if already absent.
 */
export function getThreadReports(thread, { baseDir = '', cacheOnly = false, persist = true } = {}) {
  if (!thread || !thread.threadId) return [];
  ensurePersistentCacheLoaded();
  const cached = threadReportsCache.get(thread.threadId);
  if (cacheOnly) {
    return Array.isArray(cached?.reports) ? cached.reports : [];
  }
  const sig = computeThreadReportSourceSig(thread);
  if (cached && cached.sig === sig && Array.isArray(cached.reports)) {
    return cached.reports;
  }
  const reports = extractThreadReportsUncached(thread, { baseDir });
  threadReportsCache.set(thread.threadId, {
    sig,
    scannedAt: new Date().toISOString(),
    reports,
  });
  persistentCacheDirty = true;
  if (persist) persistThreadReportsCacheIfDirty(false);
  return reports;
}

/**
 * Aggregates & deduplicates reports across all given threads (active + archived) and optional tasks map.
 * Persists newly discovered historical threads to cache so subsequent calls are instant.
 */
export function collectProjectReports({
  threads = [],
  tasks = [],
  baseDir = '',
  taskFilter = '',
  threadFilter = '',
  query = '',
  includeArchived = true,
  limit = 120,
  maxColdScans = 80,
} = {}) {
  ensurePersistentCacheLoaded();
  const taskByKey = new Map();
  const taskByLocal = new Map();
  for (const t of Array.isArray(tasks) ? tasks : []) {
    if (t?.taskKey) taskByKey.set(t.taskKey, t);
    if (t?.localId) taskByLocal.set(String(t.localId).toLowerCase(), t);
  }

  const normTaskFilter = String(taskFilter || '').trim().toLowerCase();
  const normThreadFilter = String(threadFilter || '').trim().toLowerCase();
  const normQuery = String(query || '').trim().toLowerCase();

  const dedup = new Map(); // id -> aggregated item
  const perThreadCount = {};
  let coldScanned = 0;
  let skippedUncached = 0;
  const coldBudget = Number(maxColdScans) > 0 ? Math.floor(Number(maxColdScans)) : 0;

  for (const th of Array.isArray(threads) ? threads : []) {
    if (!th || !th.threadId) continue;
    if (!includeArchived && th.archived) continue;
    const thLocal = String(th.localId || th.threadId || '');
    const linkedTask =
      (th.taskId && taskByKey.get(th.taskId)) ||
      (th.taskLocalId && taskByLocal.get(String(th.taskLocalId).toLowerCase())) ||
      null;
    const thTaskLocal = linkedTask?.localId || th.taskLocalId || '';

    if (normThreadFilter && thLocal.toLowerCase() !== normThreadFilter && String(th.threadId).toLowerCase() !== normThreadFilter) {
      continue;
    }
    if (
      normTaskFilter &&
      String(thTaskLocal).toLowerCase() !== normTaskFilter &&
      String(th.taskId || '').toLowerCase() !== normTaskFilter
    ) {
      continue;
    }

    const hasCached = threadReportsCache.has(th.threadId);
    let reps;
    if (!hasCached && coldBudget > 0 && coldScanned >= coldBudget) {
      skippedUncached++;
      reps = [];
    } else {
      if (!hasCached) coldScanned++;
      reps = getThreadReports(th, { baseDir, cacheOnly: false, persist: false });
    }
    perThreadCount[th.threadId] = reps.length;

    for (const r of reps) {
      if (normQuery) {
        const hay = `${r.title || ''} ${r.path || r.url || ''} ${r.fileName || ''} ${thLocal} ${th.title || ''} ${thTaskLocal} ${linkedTask?.title || ''}`.toLowerCase();
        if (!hay.includes(normQuery)) continue;
      }
      const existing = dedup.get(r.id);
      const threadRef = {
        threadId: th.threadId,
        localId: thLocal,
        title: th.title || thLocal,
        archived: Boolean(th.archived),
        engine: th.engine || 'antigravity',
      };
      const taskRef = linkedTask
        ? {
            taskKey: linkedTask.taskKey,
            localId: linkedTask.localId,
            title: linkedTask.title || linkedTask.localId,
            status: linkedTask.status || 'active',
          }
        : null;

      if (existing) {
        if (!existing.threads.some((x) => x.threadId === th.threadId)) {
          existing.threads.push(threadRef);
        }
        if (taskRef && !existing.tasks.some((x) => x.localId === taskRef.localId)) {
          existing.tasks.push(taskRef);
        }
        if (r.source === 'written' || r.source === 'artifact') existing.source = r.source;
        if (r.createdAt && (!existing.createdAt || r.createdAt > existing.createdAt)) {
          existing.createdAt = r.createdAt;
        }
      } else {
        dedup.set(r.id, {
          ...r,
          threads: [threadRef],
          tasks: taskRef ? [taskRef] : [],
        });
      }
    }
  }

  persistThreadReportsCacheIfDirty(true);

  const items = [...dedup.values()].sort((a, b) => {
    const ta = a.fileMtimeIso || a.createdAt || '';
    const tb = b.fileMtimeIso || b.createdAt || '';
    return String(tb).localeCompare(String(ta));
  });

  const cap = Math.max(1, Math.min(500, Number(limit) || 120));
  return {
    total: items.length,
    items: items.slice(0, cap),
    perThreadCount,
    coldScanned,
    skippedUncached,
    hasMoreUnscanned: skippedUncached > 0,
  };
}

/**
 * Resolves allowed safe roots for reading/opening report files.
 */
function buildAllowedReportRoots({ workspacePath = '', repoRoot = '', extraWorktreePaths = [] } = {}) {
  const roots = [];
  const pushRoot = (p) => {
    const clean = String(p || '').trim();
    if (!clean) return;
    try {
      const real = existsSync(clean) ? realpathSync(clean) : resolve(clean);
      roots.push(normalizePathCmp(real));
    } catch {
      roots.push(normalizePathCmp(clean));
    }
  };
  pushRoot(workspacePath);
  pushRoot(repoRoot);
  if (repoRoot) pushRoot(join(dirname(resolve(repoRoot)), '.worktrees'));
  if (workspacePath) pushRoot(join(dirname(resolve(workspacePath)), '.worktrees'));
  for (const wt of Array.isArray(extraWorktreePaths) ? extraWorktreePaths : []) {
    pushRoot(wt);
  }
  pushRoot(join(getAppDataDir(), 'brain'));
  pushRoot(join(getStateDir(), 'codex-runs'));
  pushRoot(join(getGeminiDir(), 'config', 'plugins', 'worker-dispatch'));
  pushRoot(join(getGeminiDir(), 'tmp'));
  return [...new Set(roots.filter(Boolean))];
}

function isPathInsideAnyRoot(realTarget, allowedRoots) {
  const cmpTarget = normalizePathCmp(realTarget);
  if (!cmpTarget) return false;
  for (const root of allowedRoots) {
    if (cmpTarget === root) return true;
    const rel = relative(root, cmpTarget);
    if (rel && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel)) {
      return true;
    }
  }
  return false;
}

export function readSafeReportFileContent({
  targetPath = '',
  workspacePath = '',
  repoRoot = '',
  extraWorktreePaths = [],
} = {}) {
  const raw = normalizeCandidatePath(targetPath, workspacePath || repoRoot || '');
  if (!raw) throw Object.assign(new Error('Report path is required.'), { code: 'invalid_argument' });
  if (SENSITIVE_PATH_RE.test(raw)) {
    throw Object.assign(new Error('Access to sensitive files is blocked.'), { code: 'forbidden' });
  }
  const ext = extname(raw).toLowerCase();
  if (!SAFE_REPORT_EXT_SET.has(ext)) {
    throw Object.assign(new Error(`Unsupported report file extension: ${ext || '(none)'}`), { code: 'forbidden' });
  }
  if (!existsSync(raw)) {
    throw Object.assign(new Error(`Report file not found: ${raw}`), { code: 'not_found' });
  }
  const lst = lstatSync(raw);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw Object.assign(new Error('Report target must be a regular file.'), { code: 'forbidden' });
  }
  const realTarget = realpathSync(raw);
  const allowedRoots = buildAllowedReportRoots({ workspacePath, repoRoot, extraWorktreePaths });
  if (!isPathInsideAnyRoot(realTarget, allowedRoots)) {
    throw Object.assign(new Error('Report path is outside allowed project/artifact roots.'), { code: 'forbidden' });
  }
  const st = statSync(realTarget);
  if (st.size > MAX_REPORT_FILE_STAT_BYTES) {
    throw Object.assign(new Error('Report file exceeds 4 MB safety limit.'), { code: 'too_large' });
  }
  let content = '';
  let truncated = false;
  if (st.size > MAX_REPORT_PREVIEW_BYTES) {
    const fd = openSync(realTarget, 'r');
    try {
      const buf = Buffer.allocUnsafe(MAX_REPORT_PREVIEW_BYTES);
      const n = readSync(fd, buf, 0, buf.length, 0);
      content = buf.toString('utf8', 0, n);
      truncated = true;
    } finally {
      closeSync(fd);
    }
  } else {
    content = readFileSync(realTarget, 'utf8');
  }
  return {
    ok: true,
    path: toForwardSlash(realTarget),
    fileName: basename(realTarget),
    ext,
    sizeBytes: st.size,
    mtimeIso: st.mtime.toISOString(),
    truncated,
    content,
  };
}

export function openSafeReportExternally({
  targetPath = '',
  workspacePath = '',
  repoRoot = '',
  extraWorktreePaths = [],
} = {}) {
  const raw = normalizeCandidatePath(targetPath, workspacePath || repoRoot || '');
  if (!raw || SENSITIVE_PATH_RE.test(raw) || !existsSync(raw)) {
    throw Object.assign(new Error('Invalid or missing report file path.'), { code: 'not_found' });
  }
  const ext = extname(raw).toLowerCase();
  if (!OPEN_EXTERNALLY_EXT_SET.has(ext)) {
    throw Object.assign(new Error(`Cannot open file type externally: ${ext}`), { code: 'forbidden' });
  }
  const lst = lstatSync(raw);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw Object.assign(new Error('Target must be a regular file.'), { code: 'forbidden' });
  }
  const realTarget = realpathSync(raw);
  const allowedRoots = buildAllowedReportRoots({ workspacePath, repoRoot, extraWorktreePaths });
  if (!isPathInsideAnyRoot(realTarget, allowedRoots)) {
    throw Object.assign(new Error('Path is outside allowed roots.'), { code: 'forbidden' });
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const cmd = process.platform === 'win32' ? 'cmd.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    const args = process.platform === 'win32' ? ['/d', '/c', 'start', '', realTarget] : [realTarget];
    execFile(cmd, args, { windowsHide: true, timeout: 8000 }, (err) => {
      if (err) rejectPromise(new Error(`Failed to open file: ${err.message}`));
      else resolvePromise({ ok: true, path: toForwardSlash(realTarget) });
    });
  });
}

// ============================================================================
// Part B: Coordinator Recent Reports Reverse Index (Incremental Byte-Offset)
// ============================================================================

function stripMdForHeadline(line) {
  return String(line || '')
    .replace(/^\s*(?:>\s*)+/, '')
    .replace(/^\s*#{1,6}\s+/, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractUniqueMatches(re, text, normalizeFn) {
  const out = [];
  const seen = new Set();
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    const val = normalizeFn(m);
    if (val && !seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  }
  return out;
}

function splitCoordinatorReportSectionForThread(markdown, thrLocalId) {
  const full = String(markdown || '');
  if (!full || !thrLocalId) return full;
  // If the Coordinator emitted multiple cards separated by horizontal rules `---`, pick the card mentioning this thread
  const blocks = full.split(/\n\s*---+\s*\n/);
  if (blocks.length <= 1) return full;
  const targetRe = new RegExp(`\\b${thrLocalId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
  const matching = blocks.filter((b) => targetRe.test(b));
  if (matching.length > 0 && matching.length < blocks.length) {
    return matching.join('\n\n---\n\n').trim();
  }
  return full;
}

function isCoordinatorReportMessage(content, lastTriggerKind) {
  const txt = String(content || '').trim();
  if (txt.length < 18) return false;
  const hasThreadId = /\bthr-\d{1,5}\b/i.test(txt);
  const hasTaskId = /\btsk-\d{1,5}\b/i.test(txt);
  if (!hasThreadId && !hasTaskId) return false;
  // Explicit report card blockquote banner (`> **✅ [thr-NNN]...`)
  if (/^\s*>\s*\*\*.*(?:thr-\d+|tsk-\d+)/im.test(txt)) return true;
  // Direct reply following `[THREAD_COMPLETION_SYNC]` / `[APT Update]`
  if (lastTriggerKind === 'completion_sync') return true;
  // Skip pure dispatch announcements ("已在后台启动 / 已派发 / 正在后台跑")
  const firstLines = txt.split(/\r?\n/).slice(0, 3).join(' ');
  const looksLikeDispatchAck =
    /(?:已在后台启动|已派发|已并行派发|已拉起|已创建线程|正在后台|等待.*完成|完成后会自动|收到拍板|已通知.*继续|已指令|收到[，,！!。\s]*(?:我先|我马上|马上|先去|立即|这就))/i.test(firstLines) &&
    !/(?:已完成|Completed|已收口|复核结论|核心结论|验收通过|达\s*2\s*轮熔断)/i.test(firstLines);
  if (looksLikeDispatchAck) return false;
  if (lastTriggerKind === 'board_action' && txt.length >= 40) return true;
  // Structured summary reply mentioning a thread + clear completion/report cues
  if (
    hasThreadId &&
    /(?:已完成|Completed|已收口|复核结论|核心结论|验收通过|阻塞|异常退出|熔断|进度同步|###\s*(?:总结|结论|汇报))/i.test(txt) &&
    txt.length >= 80
  ) {
    return true;
  }
  return false;
}

function buildCoordReportEntry(obj, { coordConvId, isRetired = false, triggerKind = 'user_reply', baseDir = '' }) {
  const rawMd = String(obj.content || '').trim();
  const markdown =
    rawMd.length > MAX_COORD_REPORT_MARKDOWN_CHARS
      ? `${rawMd.slice(0, MAX_COORD_REPORT_MARKDOWN_CHARS).trimEnd()}\n\n...(已截断，原文共 ${rawMd.length} 字)...`
      : rawMd;
  const threadLocalIds = extractUniqueMatches(THREAD_ID_RE, rawMd, (m) => `thr-${m[1].padStart(3, '0')}`);
  const taskLocalIds = extractUniqueMatches(TASK_ID_RE, rawMd, (m) => `tsk-${m[1].padStart(3, '0')}`);

  const nonEmptyLines = rawMd
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const bannerLine =
    nonEmptyLines.find((l) => /^>\s*\*\*/.test(l)) ||
    nonEmptyLines.find((l) => /^#{1,4}\s/.test(l)) ||
    nonEmptyLines[0] ||
    '';
  const headline = stripMdForHeadline(bannerLine).slice(0, 120) || 'Coordinator Report';

  const previewLines = nonEmptyLines
    .filter((l) => l !== bannerLine && !/^---+$/.test(l))
    .slice(0, 3)
    .map(stripMdForHeadline)
    .filter(Boolean);
  const preview = previewLines.join(' - ').slice(0, 220);

  const citedFiles = new Map();
  const citedUrls = new Map();
  extractPathsAndUrlsFromText(rawMd, {
    baseDir,
    source: 'cited',
    addFile: (absPath, title) => {
      if (isNoiseReportPath(absPath, { writtenByThread: false })) return;
      const k = normalizePathCmp(absPath);
      if (!k || citedFiles.has(k)) return;
      if (!existsSync(absPath)) return;
      citedFiles.set(k, {
        kind: 'file',
        title: title || prettifyTitleFromPath(absPath),
        path: toForwardSlash(absPath),
        fileName: basename(absPath),
      });
    },
    addUrl: (url, title) => {
      if (citedUrls.has(url)) return;
      citedUrls.set(url, { kind: 'url', title: title || prettifyTitleFromUrl(url), url });
    },
  });

  return {
    reportId: `${coordConvId}:${obj.step_index}`,
    coordConvId,
    isRetired,
    stepIndex: Number(obj.step_index) || 0,
    createdAt: String(obj.created_at || ''),
    triggerKind,
    headline,
    preview,
    markdown,
    charCount: rawMd.length,
    threadLocalIds,
    taskLocalIds,
    mentionedThreads: threadLocalIds,
    mentionedTasks: taskLocalIds,
    citedReports: [...citedFiles.values(), ...citedUrls.values()].slice(0, 10),
  };
}

function updateCoordinatorIndexIncremental(coordConvId, { isRetired = false, baseDir = '' } = {}) {
  const cid = String(coordConvId || '').trim();
  if (!cid) return { reports: [], latestByThread: new Map() };
  const txPath = join(getAppDataDir(), 'brain', cid, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(txPath)) return { reports: [], latestByThread: new Map() };

  let st;
  try {
    st = statSync(txPath);
  } catch {
    return { reports: [], latestByThread: new Map() };
  }

  let state = coordReportsCache.get(cid);
  const unchanged = Boolean(
    state &&
      state.ino === st.ino &&
      state.size === st.size &&
      Math.floor(state.mtimeMs) === Math.floor(st.mtimeMs),
  );
  if (unchanged) {
    return state;
  }

  // Reset if file was truncated/rotated or inode changed
  if (!state || state.ino !== st.ino || st.size < state.offset) {
    state = {
      ino: st.ino,
      size: 0,
      mtimeMs: 0,
      offset: 0,
      tailCarry: '',
      lastTriggerKind: 'user_reply',
      reports: [],
      latestByThread: new Map(),
    };
    coordReportsCache.set(cid, state);
  }

  const deltaBytes = st.size - state.offset;
  if (deltaBytes > 0) {
    const fd = openSync(txPath, 'r');
    try {
      const CHUNK = 512 * 1024;
      let pos = state.offset;
      while (pos < st.size) {
        const toRead = Math.min(CHUNK, st.size - pos);
        const buf = Buffer.allocUnsafe(toRead);
        const n = readSync(fd, buf, 0, toRead, pos);
        if (n <= 0) break;
        pos += n;
        const text = state.tailCarry + buf.toString('utf8', 0, n);
        const lines = text.split(/\r?\n/);
        state.tailCarry = lines.pop() || '';

        for (const line of lines) {
          if (!line) continue;
          // Fast skip GENERIC tool results (huge JSON lines) without JSON.parse
          if (line.includes('"type":"GENERIC"') || line.includes('"type": "GENERIC"')) continue;
          let obj;
          try {
            obj = JSON.parse(line);
          } catch {
            continue;
          }
          const typ = obj.type || '';
          if (typ === 'USER_INPUT') {
            const uc = String(obj.content || '');
            if (uc.includes('[THREAD_COMPLETION_SYNC]') || uc.includes('[APT Update]')) {
              state.lastTriggerKind = 'completion_sync';
            } else if (uc.includes('[BOARD_')) {
              state.lastTriggerKind = 'board_action';
            } else {
              state.lastTriggerKind = 'user_reply';
            }
          } else if (typ === 'SYSTEM_MESSAGE') {
            const c = String(obj.content || '');
            if (c.includes('[THREAD_COMPLETION_SYNC]') || c.includes('[APT Update]')) {
              state.lastTriggerKind = 'completion_sync';
            } else if (c.includes('[BOARD_')) {
              state.lastTriggerKind = 'board_action';
            }
          } else if (typ === 'PLANNER_RESPONSE') {
            const content = String(obj.content || '').trim();
            if (content && isCoordinatorReportMessage(content, state.lastTriggerKind)) {
              const entry = buildCoordReportEntry(obj, {
                coordConvId: cid,
                isRetired,
                triggerKind: state.lastTriggerKind,
                baseDir,
              });
              state.reports.push(entry);
              if (state.reports.length > MAX_COORD_REPORTS_PER_CONV) {
                state.reports.splice(0, state.reports.length - MAX_COORD_REPORTS_PER_CONV);
              }
              for (const tid of entry.threadLocalIds) {
                const key = tid.toLowerCase();
                state.latestByThread.set(key, {
                  reportId: entry.reportId,
                  coordConvId: entry.coordConvId,
                  isRetired: entry.isRetired,
                  stepIndex: entry.stepIndex,
                  createdAt: entry.createdAt,
                  triggerKind: entry.triggerKind,
                  headline: entry.headline,
                  preview: entry.preview,
                  markdown: splitCoordinatorReportSectionForThread(entry.markdown, tid),
                  fullMarkdown: entry.markdown,
                  threadLocalIds: entry.threadLocalIds,
                  taskLocalIds: entry.taskLocalIds,
                  mentionedThreads: entry.threadLocalIds,
                  mentionedTasks: entry.taskLocalIds,
                  citedReports: entry.citedReports,
                });
              }
            }
            // Only clear sync trigger when planner produced a final visible text (no pending tool calls)
            if (content && (!Array.isArray(obj.tool_calls) || obj.tool_calls.length === 0)) {
              state.lastTriggerKind = 'user_reply';
            }
          }
        }
      }
      state.offset = pos;
    } finally {
      closeSync(fd);
    }
  }
  state.size = st.size;
  state.mtimeMs = st.mtimeMs;
  return state;
}

/**
 * Fast incremental snapshot of active Coordinator's latest report + per-thread scalars for `/api/state`.
 */
export function getActiveCoordinatorReportSummary(coordConvId, { baseDir = '' } = {}) {
  const cid = String(coordConvId || '').trim();
  if (!cid) return { latestReport: null, reportCount: 0, latestByThread: new Map() };
  const idx = updateCoordinatorIndexIncremental(cid, { isRetired: false, baseDir });
  const latest = idx.reports.length > 0 ? idx.reports[idx.reports.length - 1] : null;
  return {
    reportCount: idx.reports.length,
    latestReport: latest
      ? {
          reportId: latest.reportId,
          coordConvId: latest.coordConvId,
          stepIndex: latest.stepIndex,
          createdAt: latest.createdAt,
          triggerKind: latest.triggerKind,
          headline: latest.headline,
          preview: latest.preview,
          threadLocalIds: latest.threadLocalIds,
          taskLocalIds: latest.taskLocalIds,
          mentionedThreads: latest.threadLocalIds,
          mentionedTasks: latest.taskLocalIds,
          citedReportCount: latest.citedReports.length,
        }
      : null,
    latestByThread: idx.latestByThread,
  };
}

/**
 * Queries Coordinator report feed across active Coordinator and optionally all historical/retired Coordinators
 * discovered from threads in the same project scope.
 */
export function queryCoordinatorReports({
  activeCoordId = '',
  historicalCoordIds = [],
  includeRetired = false,
  threadLocalId = '',
  taskLocalId = '',
  query = '',
  baseDir = '',
  limit = 40,
} = {}) {
  const activeId = String(activeCoordId || '').trim();
  const coordList = [];
  if (activeId) coordList.push({ id: activeId, isRetired: false });
  if (includeRetired || threadLocalId) {
    for (const hid of Array.isArray(historicalCoordIds) ? historicalCoordIds : []) {
      const clean = String(hid || '').trim();
      if (clean && clean !== activeId && !coordList.some((x) => x.id === clean)) {
        coordList.push({ id: clean, isRetired: true });
      }
    }
  }

  const normThread = String(threadLocalId || '').trim().toLowerCase();
  const normTask = String(taskLocalId || '').trim().toLowerCase();
  const normQuery = String(query || '').trim().toLowerCase();

  let all = [];
  let retiredCoordCount = 0;
  const seenReportIds = new Set();
  for (const c of coordList) {
    const idx = updateCoordinatorIndexIncremental(c.id, { isRetired: c.isRetired, baseDir });
    if (c.isRetired && (idx.reports.length > 0 || idx.latestByThread.size > 0)) retiredCoordCount++;
    for (const r of idx.reports) {
      if (normThread && !r.threadLocalIds.some((x) => x.toLowerCase() === normThread)) continue;
      if (normTask && !r.taskLocalIds.some((x) => x.toLowerCase() === normTask)) continue;
      if (normQuery) {
        const hay = `${r.headline} ${r.preview} ${r.markdown} ${r.threadLocalIds.join(' ')} ${r.taskLocalIds.join(' ')}`.toLowerCase();
        if (!hay.includes(normQuery)) continue;
      }
      seenReportIds.add(r.reportId);
      all.push(
        normThread
          ? {
              ...r,
              sectionMarkdown: splitCoordinatorReportSectionForThread(r.markdown, normThread),
            }
          : r,
      );
    }
    if (normThread && idx.latestByThread.has(normThread)) {
      const hit = idx.latestByThread.get(normThread);
      if (hit && !seenReportIds.has(hit.reportId)) {
        seenReportIds.add(hit.reportId);
        all.push({
          ...hit,
          markdown: hit.fullMarkdown || hit.markdown,
          sectionMarkdown: hit.markdown,
        });
      }
    }
  }

  all.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')) || b.stepIndex - a.stepIndex);
  const cap = Math.max(1, Math.min(200, Number(limit) || 40));
  return {
    total: all.length,
    retiredCoordCount,
    items: all.slice(0, cap),
  };
}
