import { execFile, spawn } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { getGeminiDir } from '../ls-client.mjs';

export const CODEX_DESKTOP_URL_RE = /^codex:\/\/threads\/[0-9a-f-]{8,64}$/i;
const CODEX_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  let stderrBuf = '';
  let sourceEventsFile = '';
  let sourceStatusFile = '';
  let sourceFinalFile = '';
  let desktopUrl = '';
  let detectedSessionId = String(sessionId || '').trim();
  let tailOffset = 0;
  let tailCarry = Buffer.alloc(0);

  const flushSourceEvents = () => {
    if (!sourceEventsFile || !existsSync(sourceEventsFile)) return;
    try {
      const st = statSync(sourceEventsFile);
      if (!st.isFile() || st.size <= tailOffset) return;
      const toRead = st.size - tailOffset;
      const fd = openSync(sourceEventsFile, 'r');
      let chunk = Buffer.alloc(0);
      try {
        const buf = Buffer.alloc(toRead);
        const n = readSync(fd, buf, 0, toRead, tailOffset);
        chunk = n < toRead ? buf.subarray(0, n) : buf;
        tailOffset += n;
      } finally {
        closeSync(fd);
      }
      if (chunk.length === 0) return;
      const combined = tailCarry.length > 0 ? Buffer.concat([tailCarry, chunk]) : chunk;
      const lastNl = combined.lastIndexOf(0x0a);
      if (lastNl === -1) {
        tailCarry = combined;
        return;
      }
      const ready = combined.subarray(0, lastNl + 1);
      tailCarry = combined.subarray(lastNl + 1);
      const text = ready.toString('utf8');
      const lines = text.split(/\r?\n/).filter((l) => l.trim());
      const validLines = [];
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line);
          if (parsed && typeof parsed === 'object') {
            if (parsed.type === 'thread.started' && parsed.thread_id && !detectedSessionId) {
              detectedSessionId = String(parsed.thread_id).trim();
            }
            validLines.push(JSON.stringify(parsed));
          }
        } catch {
          // Ignore non-JSON line
        }
      }
      if (validLines.length > 0) {
        appendFileSync(eventsFilePath, `${validLines.join('\n')}\n`, 'utf8');
      }
    } catch {
      // Transient read errors while Invoke-CodexTask writes
    }
  };

  const tailTimer = setInterval(flushSourceEvents, 250);
  tailTimer.unref?.();

  const handleStderrLine = (rawLine) => {
    const line = String(rawLine || '').trim();
    if (!line) return;
    if (line.startsWith('WORKER_STARTUP=')) {
      try {
        const meta = JSON.parse(line.slice('WORKER_STARTUP='.length));
        if (meta && typeof meta === 'object') {
          if (meta.eventsFile) sourceEventsFile = String(meta.eventsFile);
          if (meta.statusFile) sourceStatusFile = String(meta.statusFile);
          if (meta.finalFile) sourceFinalFile = String(meta.finalFile);
          if (typeof onStartupMeta === 'function') {
            onStartupMeta(meta);
          }
        }
      } catch {
        // Ignore malformed startup JSON
      }
      return;
    }
    if (line.startsWith('CODEX_DESKTOP_URL=')) {
      const url = line.slice('CODEX_DESKTOP_URL='.length).trim();
      if (CODEX_DESKTOP_URL_RE.test(url)) {
        desktopUrl = url;
        const m = url.match(/codex:\/\/threads\/([0-9a-f-]{8,64})/i);
        if (m?.[1]) detectedSessionId = m[1];
        if (typeof onDesktopUrl === 'function') {
          onDesktopUrl({ desktopUrl, sessionId: detectedSessionId });
        }
      }
    }
  };

  child.stdout?.on('data', () => {});

  child.stderr?.on('data', (chunk) => {
    const str = chunk.toString('utf8');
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
    if (stderrBuf.trim()) handleStderrLine(stderrBuf);
    try {
      stderrStream.end();
    } catch {
      // ignore
    }
    flushSourceEvents();
    if (tailCarry.length > 0) {
      const tailStr = tailCarry.toString('utf8').trim();
      tailCarry = Buffer.alloc(0);
      if (tailStr) {
        try {
          const parsed = JSON.parse(tailStr);
          if (parsed && typeof parsed === 'object') {
            appendFileSync(eventsFilePath, `${JSON.stringify(parsed)}\n`, 'utf8');
          }
        } catch {
          // ignore
        }
      }
    }

    let statusMeta = null;
    if (sourceStatusFile && existsSync(sourceStatusFile)) {
      try {
        statusMeta = JSON.parse(readFileSync(sourceStatusFile, 'utf8'));
        if (!sourceEventsFile && statusMeta?.events) {
          sourceEventsFile = String(statusMeta.events);
          flushSourceEvents();
        }
        if (!sourceFinalFile && statusMeta?.final) {
          sourceFinalFile = String(statusMeta.final);
        }
        if (statusMeta?.desktopUrl && CODEX_DESKTOP_URL_RE.test(statusMeta.desktopUrl)) {
          desktopUrl = statusMeta.desktopUrl;
        }
        if (statusMeta?.sessionId) {
          detectedSessionId = String(statusMeta.sessionId).trim();
        }
      } catch {
        statusMeta = null;
      }
    }

    if (lastMsgFilePath && sourceFinalFile && existsSync(sourceFinalFile)) {
      try {
        if (!existsSync(lastMsgFilePath) || statSync(lastMsgFilePath).size === 0) {
          mkdirSync(dirname(lastMsgFilePath), { recursive: true });
          copyFileSync(sourceFinalFile, lastMsgFilePath);
        }
      } catch {
        // ignore
      }
    }

    if (typeof onExit === 'function') {
      onExit({
        code,
        signal: signal || '',
        statusMeta: {
          ...(statusMeta || {}),
          statusFile: sourceStatusFile,
          sourceEventsFile,
          sourceFinalFile,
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
