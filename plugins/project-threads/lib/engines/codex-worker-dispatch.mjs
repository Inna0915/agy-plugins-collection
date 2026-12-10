import { execFile, spawn } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { getGeminiDir } from '../ls-client.mjs';

export const CODEX_DESKTOP_URL_RE = /^codex:\/\/threads\/[0-9a-f-]{8,64}$/i;
const CODEX_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_WORKER_DISPATCH_JSON_BYTES = 2 * 1024 * 1024;
const MAX_WORKER_DISPATCH_FINAL_BYTES = 2 * 1024 * 1024;

export function parseWorkerStartupLine(rawLine) {
  const trimmed = String(rawLine || '').replace(/^\uFEFF/, '').trim();
  if (!trimmed) return null;
  const m = trimmed.match(/^WORKER_STARTUP(?:=|\s+)(\{.*\})$/);
  if (!m) return null;
  try {
    const meta = JSON.parse(m[1]);
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
    const worktreeUsed =
      typeof meta.worktreeUsed === 'boolean'
        ? meta.worktreeUsed
        : Boolean(meta.worktree?.used);
    return {
      ...meta,
      eventsFile: String(meta.eventsFile || meta.events || '').trim(),
      statusFile: String(meta.statusFile || '').trim(),
      finalFile: String(meta.finalFile || meta.sourceFinalFile || meta.final || '').trim(),
      runnerPid: Number(meta.runnerPid) || 0,
      worktreeUsed,
    };
  } catch {
    return null;
  }
}

export function readWorkerDispatchStatusSafe(statusFile, { maxBytes = MAX_WORKER_DISPATCH_JSON_BYTES } = {}) {
  const target = String(statusFile || '').trim();
  if (!target || !isAbsolute(target)) return null;
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    const raw = readFileSync(target, 'utf8').replace(/^\uFEFF/, '').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function isWorkerDispatchStatusFailure(statusObj) {
  if (!statusObj || typeof statusObj !== 'object') return false;
  const state = String(statusObj.state || '').trim().toLowerCase();
  if (state === 'failed' || state === 'timed_out' || state === 'stopped') return true;
  if (statusObj.errorKind) return true;
  if (
    statusObj.exitCode !== null &&
    statusObj.exitCode !== undefined &&
    statusObj.exitCode !== '' &&
    Number.isFinite(Number(statusObj.exitCode)) &&
    Number(statusObj.exitCode) !== 0
  ) {
    return true;
  }
  return false;
}

export function isWorkerDispatchStatusCleanSuccess(statusObj) {
  if (!statusObj || typeof statusObj !== 'object') return false;
  if (isWorkerDispatchStatusFailure(statusObj)) return false;
  const state = String(statusObj.state || '').trim().toLowerCase();
  const hasExitCode =
    statusObj.exitCode !== null &&
    statusObj.exitCode !== undefined &&
    statusObj.exitCode !== '' &&
    Number.isFinite(Number(statusObj.exitCode));
  const exitCodeOk = !hasExitCode || Number(statusObj.exitCode) === 0;
  if (state === 'finished' && exitCodeOk) return true;
  if (statusObj.turnCompleted === true && exitCodeOk && !statusObj.error) return true;
  return false;
}

export function readWorkerDispatchFinalMessageSafe(finalFile, { maxBytes = MAX_WORKER_DISPATCH_FINAL_BYTES } = {}) {
  const target = String(finalFile || '').trim();
  if (!target || !isAbsolute(target)) return '';
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > maxBytes) return '';
    return readFileSync(target, 'utf8').replace(/^\uFEFF/, '').trim();
  } catch {
    return '';
  }
}

export function syncWorkerDispatchFinalMessage({
  sourceFinalFile,
  lastMsgFilePath,
  maxBytes = MAX_WORKER_DISPATCH_FINAL_BYTES,
} = {}) {
  const src = String(sourceFinalFile || '').trim();
  const dst = String(lastMsgFilePath || '').trim();
  if (!src || !dst || !isAbsolute(src)) return false;
  try {
    const srcStat = lstatSync(src);
    if (srcStat.isSymbolicLink() || !srcStat.isFile() || srcStat.size <= 0 || srcStat.size > maxBytes) {
      return false;
    }
    const dstExists = existsSync(dst);
    const dstSize = dstExists ? statSync(dst).size : 0;
    if (!dstExists || dstSize === 0) {
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(src, dst);
    }
    return true;
  } catch {
    return false;
  }
}

function buildNormalizedEventSignature(ev) {
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return '';
  const clone = { ...ev };
  delete clone.ptTimestamp;
  delete clone.ptSourceOffset;
  try {
    return JSON.stringify(clone);
  } catch {
    return '';
  }
}

function inspectCurrentTurnTargetEvents(targetEventsFile) {
  const empty = { maxSourceOffset: 0, legacySigCounts: null, targetSize: 0 };
  if (!targetEventsFile || !existsSync(targetEventsFile)) return empty;
  try {
    const st = statSync(targetEventsFile);
    if (!st.isFile() || st.size === 0) return empty;
    const raw = readFileSync(targetEventsFile, 'utf8');
    const lines = raw.split(/\r?\n/).filter((l) => l.trim());
    const parsedEvents = [];
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) parsedEvents.push(obj);
      } catch {
        // ignore malformed line
      }
    }
    let lastInputIdx = -1;
    for (let i = parsedEvents.length - 1; i >= 0; i--) {
      if (parsedEvents[i]?.type === 'pt.turn_input') {
        lastInputIdx = i;
        break;
      }
    }
    const curTurnEvents = lastInputIdx >= 0 ? parsedEvents.slice(lastInputIdx + 1) : parsedEvents;
    let maxSourceOffset = 0;
    let hasLegacyWithoutOffset = false;
    for (const ev of curTurnEvents) {
      const off = Number(ev.ptSourceOffset);
      if (Number.isFinite(off) && off > maxSourceOffset) {
        maxSourceOffset = off;
      } else if (ev.type && !String(ev.type).startsWith('pt.')) {
        hasLegacyWithoutOffset = true;
      }
    }
    let legacySigCounts = null;
    if (maxSourceOffset === 0 && hasLegacyWithoutOffset) {
      legacySigCounts = new Map();
      for (const ev of curTurnEvents) {
        if (!ev.type || String(ev.type).startsWith('pt.')) continue;
        const sig = buildNormalizedEventSignature(ev);
        if (sig) legacySigCounts.set(sig, (legacySigCounts.get(sig) || 0) + 1);
      }
    }
    return { maxSourceOffset, legacySigCounts, targetSize: st.size };
  } catch {
    return empty;
  }
}

function isSafeAbsoluteWorkerPath(rawPath) {
  const p = String(rawPath || '').trim();
  if (!p || /[\x00-\x1f\x7f]/.test(p)) return false;
  return isAbsolute(p);
}

export function syncWorkerDispatchSourceEvents({
  sourceEventsFile,
  targetEventsFile,
  startOffset = null,
  allowIncompleteTail = false,
} = {}) {
  const src = String(sourceEventsFile || '').trim();
  const dst = String(targetEventsFile || '').trim();
  let targetSizeBefore = 0;
  if (dst) {
    try {
      targetSizeBefore = existsSync(dst) ? statSync(dst).size : 0;
    } catch {
      targetSizeBefore = 0;
    }
  }
  const noop = {
    appendedCount: 0,
    nextOffset: Number.isFinite(Number(startOffset)) && Number(startOffset) > 0 ? Number(startOffset) : 0,
    detectedSessionId: '',
    targetSizeAfter: targetSizeBefore,
  };
  if (!src || !dst || !isAbsolute(src) || !existsSync(src)) return noop;
  try {
    const st = lstatSync(src);
    if (st.isSymbolicLink() || !st.isFile() || st.size <= 0) return noop;

    let effectiveOffset = 0;
    let legacySigCounts = null;
    if (startOffset !== null && startOffset !== undefined && Number.isFinite(Number(startOffset)) && Number(startOffset) >= 0) {
      effectiveOffset = Number(startOffset);
    } else {
      const inspected = inspectCurrentTurnTargetEvents(dst);
      effectiveOffset = inspected.maxSourceOffset;
      legacySigCounts = inspected.legacySigCounts;
      targetSizeBefore = inspected.targetSize;
    }

    if (st.size <= effectiveOffset) {
      return { ...noop, nextOffset: effectiveOffset, targetSizeAfter: targetSizeBefore };
    }

    const toRead = st.size - effectiveOffset;
    const fd = openSync(src, 'r');
    let buf;
    let n = 0;
    try {
      buf = Buffer.alloc(toRead);
      n = readSync(fd, buf, 0, toRead, effectiveOffset);
    } finally {
      closeSync(fd);
    }
    if (n <= 0) {
      return { ...noop, nextOffset: effectiveOffset, targetSizeAfter: targetSizeBefore };
    }
    const chunk = n < toRead ? buf.subarray(0, n) : buf;
    const validLines = [];
    let detectedSessionId = '';
    let pos = 0;
    let consumedBytes = 0;
    const stampIso = new Date().toISOString();

    const processSegment = (lineBuf, endByteOffset) => {
      const rawLine = lineBuf.toString('utf8').replace(/^\uFEFF/, '').replace(/\r$/, '').trim();
      if (!rawLine) return;
      try {
        const parsed = JSON.parse(rawLine);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        if (parsed.type === 'thread.started' && parsed.thread_id && !detectedSessionId) {
          detectedSessionId = String(parsed.thread_id).trim();
        }
        if (legacySigCounts && legacySigCounts.size > 0) {
          const sig = buildNormalizedEventSignature(parsed);
          const cnt = sig ? legacySigCounts.get(sig) || 0 : 0;
          if (cnt > 0) {
            legacySigCounts.set(sig, cnt - 1);
            return;
          }
        }
        if (!parsed.ptTimestamp) {
          parsed.ptTimestamp = stampIso;
        }
        if (!Number.isFinite(Number(parsed.ptSourceOffset))) {
          parsed.ptSourceOffset = endByteOffset;
        }
        validLines.push(JSON.stringify(parsed));
      } catch {
        // Ignore non-JSON or truncated line
      }
    };

    while (pos < chunk.length) {
      const nlIdx = chunk.indexOf(0x0a, pos);
      if (nlIdx === -1) break;
      const lineBuf = chunk.subarray(pos, nlIdx);
      const endOff = effectiveOffset + nlIdx + 1;
      pos = nlIdx + 1;
      consumedBytes = pos;
      processSegment(lineBuf, endOff);
    }
    if (allowIncompleteTail && pos < chunk.length) {
      const tailBuf = chunk.subarray(pos);
      const endOff = effectiveOffset + chunk.length;
      consumedBytes = chunk.length;
      processSegment(tailBuf, endOff);
    }

    let targetSizeAfter = targetSizeBefore;
    if (validLines.length > 0) {
      mkdirSync(dirname(dst), { recursive: true });
      const payload = `${validLines.join('\n')}\n`;
      appendFileSync(dst, payload, 'utf8');
      try {
        targetSizeAfter = statSync(dst).size;
      } catch {
        targetSizeAfter = targetSizeBefore + Buffer.byteLength(payload, 'utf8');
      }
    }
    return {
      appendedCount: validLines.length,
      nextOffset: effectiveOffset + consumedBytes,
      detectedSessionId,
      targetSizeAfter,
    };
  } catch {
    return noop;
  }
}

export function buildCodexDesktopUrl(sessionId = '') {
  const sid = String(sessionId || '').trim();
  if (!sid || !CODEX_UUID_RE.test(sid)) return '';
  return `codex://threads/${sid}`;
}

export function resolveWorkerDispatchCodexScriptsDir(env = process.env) {
  if (process.platform !== 'win32') return '';
  if (String(env?.APT_CODEX_BACKEND || '').trim().toLowerCase() === 'native') return '';
  const explicit = String(env?.APT_CODEX_WORKER_SCRIPTS_DIR || '').trim();
  const isIsolatedEnv = Boolean(
    String(env?.ANTIGRAVITY_GEMINI_DIR || '').trim() ||
      String(env?.ANTIGRAVITY_APP_DATA_DIR || '').trim(),
  );
  const candidates = [
    explicit,
    join(getGeminiDir(env), 'config', 'plugins', 'worker-dispatch', 'skills', 'codex-worker', 'scripts'),
    ...(isIsolatedEnv
      ? []
      : [
          join(homedir(), '.gemini', 'config', 'plugins', 'worker-dispatch', 'skills', 'codex-worker', 'scripts'),
          join(homedir(), '.claude', 'skills', 'codex-worker', 'scripts'),
        ]),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (existsSync(join(dir, 'Invoke-CodexTask.ps1'))) return dir;
  }
  return '';
}

export function isWorkerDispatchCodexAvailable(env = process.env) {
  return Boolean(resolveWorkerDispatchCodexScriptsDir(env));
}

export function resolvePwshExe() {
  const candidates = [
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    'C:\\Program Files (x86)\\PowerShell\\7\\pwsh.exe',
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return 'pwsh';
}

export function normalizeWorkerDispatchTaskKind(rawKind = '', { threadType = '', createWorktree = true } = {}) {
  const k = String(rawKind || '').trim().toLowerCase();
  if (k === 'review' || k === 'plan' || k === 'implement') return k;
  const tt = String(threadType || '').trim().toLowerCase();
  if (tt === 'review') return 'review';
  if (tt === 'readonly' || createWorktree === false) return 'review';
  return 'implement';
}

export function buildWorkerDispatchTaskName(threadId, title = '') {
  const slug = String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  const base = `codex-${String(threadId || 'thr').replace(/[^a-zA-Z0-9_-]/g, '')}${slug ? `-${slug}` : ''}`;
  return base.slice(0, 72);
}

export function buildWorkerDispatchInvokeArgs({
  invokeScript,
  projectDir,
  codexTask,
  promptFile,
  taskKind = 'implement',
  model = '',
  effort = '',
  fast = false,
  structuredHandoff = false,
  aptManagedWorktree = false,
  createWorktree = true,
  sessionId = '',
  skipGitRepoCheck = false,
}) {
  const args = [
    '-NonInteractive',
    '-NoProfile',
    '-File',
    invokeScript,
    '-Project',
    projectDir,
    '-Task',
    codexTask,
    '-PromptFile',
    promptFile,
    '-Caller',
    'Antigravity',
    '-ReportStartup',
  ];

  const cleanSessionId = String(sessionId || '').trim();
  if (cleanSessionId) {
    args.push('-SessionId', cleanSessionId);
    if (fast) {
      args.push('-Fast');
    }
  } else {
    const kind = normalizeWorkerDispatchTaskKind(taskKind, { createWorktree });
    args.push('-TaskKind', kind);
    if (kind === 'review' || kind === 'plan') {
      args.push('-Mode', 'read-only', '-WorktreeMode', 'off');
    } else {
      args.push('-Mode', 'yolo');
      if (aptManagedWorktree || createWorktree === false) {
        args.push('-NoWorktree');
      } else {
        args.push('-WorktreeMode', 'auto');
      }
    }

    const reqModel = String(model || '').trim();
    if (reqModel && !/^(?:inherit|auto|default|config)$/i.test(reqModel)) {
      args.push('-Model', reqModel);
    }
    const reqEffort = String(effort || '').trim().toLowerCase();
    if (reqEffort) {
      args.push('-Effort', reqEffort);
    }
    if (fast) {
      args.push('-Fast');
    }
    if (structuredHandoff) {
      args.push('-StructuredHandoff');
    }
  }

  if (skipGitRepoCheck) {
    args.push('-SkipGitRepoCheck');
  }

  return args;
}

export function formatWorkerDispatchErrorBanner(errorKind = '', errorText = '') {
  const kind = String(errorKind || '').trim();
  const rawErr = String(errorText || '').trim();
  if (kind === 'active_writer') {
    return (
      '[active_writer] Codex 会话正在 Codex Desktop 中打开或被占用，当前无法并发续接。' +
      `请切回 Codex Desktop 继续对话，或在面板中新建一条 Codex 线程。${rawErr ? `\n${rawErr}` : ''}`
    );
  }
  if (kind === 'capacity') {
    return `[capacity] Codex 服务端暂时满载，请稍后重试原会话。${rawErr ? `\n${rawErr}` : ''}`;
  }
  if (kind === 'invalid_handoff') {
    return `[invalid_handoff] Codex 结构化回执未通过校验。${rawErr ? `\n${rawErr}` : ''}`;
  }
  return rawErr || (kind ? `[${kind}] Codex 执行失败` : '');
}

export function spawnWorkerDispatchCodexTurn({
  scriptsDir,
  projectDir,
  codexTask,
  promptText,
  promptFilePath,
  eventsFilePath,
  stderrFilePath,
  lastMsgFilePath = '',
  taskKind = 'implement',
  model = '',
  effort = '',
  fast = false,
  structuredHandoff = false,
  aptManagedWorktree = false,
  createWorktree = true,
  sessionId = '',
  skipGitRepoCheck = false,
  env = process.env,
  onStartupMeta = null,
  onDesktopUrl = null,
  onExit = null,
}) {
  const invokeScript = join(scriptsDir, 'Invoke-CodexTask.ps1');
  const pwshExe = resolvePwshExe();
  mkdirSync(dirname(promptFilePath), { recursive: true });
  mkdirSync(dirname(eventsFilePath), { recursive: true });
  mkdirSync(dirname(stderrFilePath), { recursive: true });
  writeFileSync(promptFilePath, String(promptText || ''), 'utf8');

  const args = buildWorkerDispatchInvokeArgs({
    invokeScript,
    projectDir,
    codexTask,
    promptFile: promptFilePath,
    taskKind,
    model,
    effort,
    fast,
    structuredHandoff,
    aptManagedWorktree,
    createWorktree,
    sessionId,
    skipGitRepoCheck,
  });

  const child = spawn(pwshExe, args, {
    cwd: projectDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env,
  });

  const stderrStream = createWriteStream(stderrFilePath, { flags: 'a', encoding: 'utf8' });
  const stdoutDecoder = new StringDecoder('utf8');
  const stderrDecoder = new StringDecoder('utf8');
  let stderrBuf = '';
  let stdoutBuf = '';
  let sourceEventsFile = '';
  let sourceStatusFile = '';
  let sourceFinalFile = '';
  let runnerPid = 0;
  let worktreeUsed = null;
  let worktreeInfo = null;
  let startupCwd = '';
  let desktopUrl = '';
  let lastEmittedStartupKey = '';
  let lastEmittedDesktopUrl = '';
  let detectedSessionId = String(sessionId || '').trim();
  let tailOffset = 0;
  let lastTargetSize = -1;
  try {
    lastTargetSize = existsSync(eventsFilePath) ? statSync(eventsFilePath).size : 0;
  } catch {
    lastTargetSize = -1;
  }

  const flushSourceEvents = ({ allowIncompleteTail = false } = {}) => {
    if (!sourceEventsFile || !existsSync(sourceEventsFile)) return;
    try {
      let curTargetSize = 0;
      try {
        curTargetSize = existsSync(eventsFilePath) ? statSync(eventsFilePath).size : 0;
      } catch {
        curTargetSize = 0;
      }
      const externallyModified = lastTargetSize < 0 || curTargetSize !== lastTargetSize;
      const syncRes = syncWorkerDispatchSourceEvents({
        sourceEventsFile,
        targetEventsFile: eventsFilePath,
        startOffset: externallyModified ? null : tailOffset,
        allowIncompleteTail,
      });
      if (syncRes.nextOffset > tailOffset) {
        tailOffset = syncRes.nextOffset;
      }
      if (syncRes.targetSizeAfter >= 0) {
        lastTargetSize = syncRes.targetSizeAfter;
      }
      if (syncRes.detectedSessionId && !detectedSessionId) {
        detectedSessionId = syncRes.detectedSessionId;
      }
    } catch {
      // Transient read errors while Invoke-CodexTask writes
    }
  };

  const enrichFromStatusFile = () => {
    if (!sourceStatusFile) return null;
    const stObj = readWorkerDispatchStatusSafe(sourceStatusFile);
    if (!stObj) return null;
    if (!sourceEventsFile && stObj.events) sourceEventsFile = String(stObj.events).trim();
    if (!sourceFinalFile && stObj.final) sourceFinalFile = String(stObj.final).trim();
    if (!runnerPid && stObj.runnerPid) runnerPid = Number(stObj.runnerPid) || 0;
    if (!startupCwd && stObj.cwd) startupCwd = String(stObj.cwd).trim();
    if (!worktreeInfo && stObj.worktree && typeof stObj.worktree === 'object') {
      worktreeInfo = stObj.worktree;
      if (worktreeUsed === null && typeof stObj.worktree.used === 'boolean') {
        worktreeUsed = stObj.worktree.used;
      }
    }
    return stObj;
  };

  const emitStartupMetaIfChanged = (baseMeta = null) => {
    if (typeof onStartupMeta !== 'function') return;
    if (!sourceStatusFile && !sourceEventsFile && !sourceFinalFile && !runnerPid) return;
    const payload = {
      ...(baseMeta && typeof baseMeta === 'object' ? baseMeta : {}),
      statusFile: sourceStatusFile,
      eventsFile: sourceEventsFile,
      sourceEventsFile,
      finalFile: sourceFinalFile,
      sourceFinalFile,
      runnerPid: runnerPid || Number(baseMeta?.runnerPid) || 0,
      ...(startupCwd ? { cwd: startupCwd } : {}),
      ...(worktreeInfo ? { worktree: worktreeInfo } : {}),
      ...(typeof worktreeUsed === 'boolean' ? { worktreeUsed } : {}),
    };
    const dedupKey = JSON.stringify([
      payload.statusFile,
      payload.eventsFile,
      payload.finalFile,
      payload.runnerPid,
      payload.worktreeUsed ?? null,
      payload.worktree?.topology || '',
    ]);
    if (dedupKey === lastEmittedStartupKey) return;
    lastEmittedStartupKey = dedupKey;
    try {
      onStartupMeta(payload);
    } catch {
      // Non-fatal startup metadata callback error
    }
  };

  const emitDesktopUrlIfValid = (rawUrl) => {
    const url = String(rawUrl || '').trim();
    if (!CODEX_DESKTOP_URL_RE.test(url)) return;
    desktopUrl = url;
    const m = url.match(/codex:\/\/threads\/([0-9a-f-]{8,64})/i);
    if (m?.[1]) detectedSessionId = m[1];
    if (url === lastEmittedDesktopUrl) return;
    lastEmittedDesktopUrl = url;
    if (typeof onDesktopUrl === 'function') {
      onDesktopUrl({ desktopUrl, sessionId: detectedSessionId });
    }
  };

  const tailTimer = setInterval(() => flushSourceEvents(), 250);
  tailTimer.unref?.();

  const handleStderrLine = (rawLine) => {
    const line = String(rawLine || '').replace(/^\uFEFF/, '').trim();
    if (!line) return;
    const meta = parseWorkerStartupLine(line);
    if (meta) {
      if (meta.eventsFile) sourceEventsFile = meta.eventsFile;
      if (meta.statusFile) sourceStatusFile = meta.statusFile;
      if (meta.finalFile) sourceFinalFile = meta.finalFile;
      if (meta.runnerPid) runnerPid = meta.runnerPid;
      if (meta.cwd) startupCwd = String(meta.cwd).trim();
      if (typeof meta.worktreeUsed === 'boolean') worktreeUsed = meta.worktreeUsed;
      if (meta.worktree && typeof meta.worktree === 'object') worktreeInfo = meta.worktree;
      if (sourceStatusFile && (!sourceFinalFile || !sourceEventsFile || !worktreeInfo)) {
        enrichFromStatusFile();
      }
      emitStartupMetaIfChanged(meta);
      if (sourceEventsFile) flushSourceEvents();
      return;
    }
    const desktopMatch = line.match(/^CODEX_DESKTOP_URL(?:=|\s+)(.+)$/);
    if (desktopMatch?.[1]) {
      emitDesktopUrlIfValid(desktopMatch[1]);
    }
  };

  const handleStdoutLine = (rawLine) => {
    const line = String(rawLine || '').replace(/^\uFEFF/, '').trim();
    if (!line) return;
    const statusMatch = line.match(/^状态[：:]\s*(.+)$/) || line.match(/^statusFile[：:=]\s*(.+)$/i);
    if (statusMatch?.[1]) {
      const cand = statusMatch[1].trim();
      if (isSafeAbsoluteWorkerPath(cand) && !sourceStatusFile) {
        sourceStatusFile = cand;
        enrichFromStatusFile();
        emitStartupMetaIfChanged();
        if (sourceEventsFile) flushSourceEvents();
      }
      return;
    }
    const eventsMatch = line.match(/^进度[：:]\s*(.+)$/) || line.match(/^eventsFile[：:=]\s*(.+)$/i);
    if (eventsMatch?.[1]) {
      const cand = eventsMatch[1].trim();
      if (isSafeAbsoluteWorkerPath(cand) && !sourceEventsFile) {
        sourceEventsFile = cand;
        emitStartupMetaIfChanged();
        flushSourceEvents();
      }
      return;
    }
    const sessionMatch = line.match(/^会话[：:]\s*([0-9a-f-]{8,64})$/i);
    if (sessionMatch?.[1] && !detectedSessionId) {
      detectedSessionId = sessionMatch[1].trim();
      return;
    }
    const desktopMatch = line.match(/^桌面直达[：:]\s*(codex:\/\/threads\/[0-9a-f-]{8,64})$/i);
    if (desktopMatch?.[1]) {
      emitDesktopUrlIfValid(desktopMatch[1]);
      return;
    }
    const finalMatch =
      line.match(/^(?:结束[：:].*[；;]\s*)?最终报告[：:]\s*(.+)$/) ||
      line.match(/^finalFile[：:=]\s*(.+)$/i);
    if (finalMatch?.[1]) {
      const cand = finalMatch[1].trim();
      if (isSafeAbsoluteWorkerPath(cand) && !sourceFinalFile) {
        sourceFinalFile = cand;
        emitStartupMetaIfChanged();
      }
    }
  };

  child.stdout?.on('data', (chunk) => {
    const str = Buffer.isBuffer(chunk) ? stdoutDecoder.write(chunk) : String(chunk || '');
    stdoutBuf += str;
    const parts = stdoutBuf.split(/\r?\n/);
    stdoutBuf = parts.pop() || '';
    for (const part of parts) {
      handleStdoutLine(part);
    }
  });

  child.stderr?.on('data', (chunk) => {
    const str = Buffer.isBuffer(chunk) ? stderrDecoder.write(chunk) : String(chunk || '');
    try {
      stderrStream.write(str);
    } catch {
      // ignore
    }
    stderrBuf += str;
    const parts = stderrBuf.split(/\r?\n/);
    stderrBuf = parts.pop() || '';
    for (const part of parts) {
      handleStderrLine(part);
    }
  });

  let finished = false;
  const finish = (code, signal) => {
    if (finished) return;
    finished = true;
    clearInterval(tailTimer);
    const remStderr = stderrDecoder.end();
    if (remStderr) {
      try {
        stderrStream.write(remStderr);
      } catch {
        // ignore
      }
      stderrBuf += remStderr;
    }
    const remStdout = stdoutDecoder.end();
    if (remStdout) stdoutBuf += remStdout;
    for (const part of stderrBuf.split(/\r?\n/)) {
      if (part.trim()) handleStderrLine(part);
    }
    stderrBuf = '';
    for (const part of stdoutBuf.split(/\r?\n/)) {
      if (part.trim()) handleStdoutLine(part);
    }
    stdoutBuf = '';
    try {
      stderrStream.end();
    } catch {
      // ignore
    }

    const statusMeta = sourceStatusFile ? readWorkerDispatchStatusSafe(sourceStatusFile) : null;
    if (statusMeta) {
      if (!sourceEventsFile && statusMeta.events) {
        sourceEventsFile = String(statusMeta.events).trim();
      }
      if (!sourceFinalFile && statusMeta.final) {
        sourceFinalFile = String(statusMeta.final).trim();
      }
      if (!runnerPid && statusMeta.runnerPid) {
        runnerPid = Number(statusMeta.runnerPid) || 0;
      }
      if (statusMeta.desktopUrl && CODEX_DESKTOP_URL_RE.test(statusMeta.desktopUrl)) {
        desktopUrl = statusMeta.desktopUrl;
      }
      if (statusMeta.sessionId) {
        detectedSessionId = String(statusMeta.sessionId).trim();
      }
    }

    flushSourceEvents({ allowIncompleteTail: true });

    if (lastMsgFilePath && sourceFinalFile) {
      syncWorkerDispatchFinalMessage({ sourceFinalFile, lastMsgFilePath });
    }

    if (typeof onExit === 'function') {
      onExit({
        code,
        signal: signal || '',
        statusMeta: {
          ...(statusMeta || {}),
          statusFile: sourceStatusFile,
          eventsFile: sourceEventsFile,
          sourceEventsFile,
          finalFile: sourceFinalFile,
          sourceFinalFile,
          ...(runnerPid ? { runnerPid } : {}),
          desktopUrl: desktopUrl || buildCodexDesktopUrl(detectedSessionId),
          sessionId: detectedSessionId,
        },
      });
    }
  };

  child.on('error', (err) => {
    try {
      stderrStream.write(`\n[spawn_error] ${err?.message || String(err)}\n`);
    } catch {
      // ignore
    }
    finish(1, 'SPAWN_ERROR');
  });
  child.on('close', (code, signal) => finish(code, signal));

  return {
    pid: Number(child.pid) || 0,
    pidStartedAt: new Date().toISOString(),
    spawnCommand: pwshExe,
    child,
  };
}

export async function cleanupWorkerDispatchWorktree({
  projectDir,
  taskName,
  deleteBranch = true,
  env = process.env,
} = {}) {
  const scriptsDir = resolveWorkerDispatchCodexScriptsDir(env);
  if (!scriptsDir || !projectDir || !taskName) {
    return { ok: false, skipped: true, reason: 'missing_script_or_target' };
  }
  const removeScript = join(scriptsDir, 'Remove-TaskWorktree.ps1');
  if (!existsSync(removeScript)) {
    return { ok: false, skipped: true, reason: 'remove_script_missing' };
  }
  const pwshExe = resolvePwshExe();
  const args = [
    '-NonInteractive',
    '-NoProfile',
    '-File',
    removeScript,
    '-Project',
    String(projectDir),
    '-Task',
    String(taskName),
  ];
  if (deleteBranch) args.push('-DeleteBranch');
  return await new Promise((resolve) => {
    execFile(
      pwshExe,
      args,
      { timeout: 30_000, windowsHide: true, env },
      (err, stdout, stderr) => {
        if (err) {
          resolve({ ok: false, error: (stderr || stdout || err.message || '').trim() });
        } else {
          resolve({ ok: true, output: String(stdout || '').trim() });
        }
      },
    );
  });
}

export async function openCodexDesktopUrl(urlOrSessionId) {
  const raw = String(urlOrSessionId || '').trim();
  const url = CODEX_DESKTOP_URL_RE.test(raw) ? raw : buildCodexDesktopUrl(raw);
  if (!url || !CODEX_DESKTOP_URL_RE.test(url)) {
    throw new Error('Invalid Codex Desktop URL or session ID.');
  }
  return await new Promise((resolve, reject) => {
    const cmd = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    const child = spawn(cmd, [url], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', (err) => reject(err));
    child.unref();
    resolve({ ok: true, url });
  });
}
