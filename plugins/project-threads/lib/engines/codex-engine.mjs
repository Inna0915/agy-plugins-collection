import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  formatQuotesAsMarkdown,
  formatSegmentsAsMarkdown,
  formatWorkspaceFileAttachmentsBlock,
  getStateDir,
  normalizeMessageQuotes,
  normalizeMessageSegments,
  normalizeThreadAttachmentMetadata,
  THREAD_ATTACHMENT_CODEX_IMAGE_MIMES,
  THREAD_ATTACHMENT_IMAGE_MIME_EXT,
  validateThreadAttachments,
} from '../ls-client.mjs';
import { formatModelDisplay, isTierAlias, sanitizeModelDisplayText } from '../model-format.mjs';
import {
  buildCodexExecArgs,
  buildCodexResumeArgs,
  CODEX_EFFORT_SET,
  getCodexHome,
  isPidAlive,
  killCodexProcessTree,
  probeCodexEnvironment,
  readCodexConfigSummary,
  readCodexModelsCatalog,
  resolveCodexModelsCatalog,
  resolveCodexExecutable,
  spawnCodexTurn,
  validateCodexEffort,
  validateCodexModelSlug,
  validateCodexSandboxMode,
  validateCodexSessionId,
} from './codex-client.mjs';
import {
  appendCodexHostEvent,
  extractCodexDuration,
  extractCodexThreadCompletion,
  extractCodexUsage,
  getCodexEventsPath,
  getCodexRunDir,
  getCodexTurnFiles,
  loadCodexEvents,
  parseCodexThreadTimeline,
  peekCodexLiveActivity,
  readCodexTurnStderrTail,
  statCodexEvents,
} from './codex-events.mjs';
import {
  buildCodexDesktopUrl,
  buildWorkerDispatchTaskName,
  formatWorkerDispatchErrorBanner,
  isWorkerDispatchStatusCleanSuccess,
  isWorkerDispatchStatusFailure,
  normalizeWorkerDispatchTaskKind,
  readWorkerDispatchStatusSafe,
  resolveWorkerDispatchCodexScriptsDir,
  spawnWorkerDispatchCodexTurn,
  syncWorkerDispatchFinalMessage,
  syncWorkerDispatchSourceEvents,
} from './codex-worker-dispatch.mjs';

function normalizePathCmpForHost(p) {
  const raw = String(p || '').trim();
  if (!raw) return '';
  const norm = resolve(raw);
  return process.platform === 'win32' || /^[a-zA-Z]:[\\/]/.test(norm) ? norm.toLowerCase() : norm;
}

function isSubpathStrictlyOrEqual(childPath, parentPath) {
  const cmpChild = normalizePathCmpForHost(childPath);
  const cmpParent = normalizePathCmpForHost(parentPath);
  if (!cmpChild || !cmpParent) return false;
  if (cmpChild === cmpParent) return true;
  const rel = relative(cmpParent, cmpChild);
  return Boolean(
    rel &&
      rel !== '.' &&
      rel !== '..' &&
      !rel.startsWith('../') &&
      !rel.startsWith('..\\') &&
      !isAbsolute(rel),
  );
}

function assertSafeCodexDirectory(dirPath, realParentBoundary, { mode = 0o700 } = {}) {
  mkdirSync(dirPath, { recursive: true, mode });
  try {
    chmodSync(dirPath, mode);
  } catch {
    // Best-effort permission hardening on Windows/restricted filesystems
  }
  const lst = lstatSync(dirPath);
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    throw new Error(`Unsafe Codex directory (symlink or non-directory): "${dirPath}".`);
  }
  const realDir = realpathSync(dirPath);
  if (realParentBoundary && !isSubpathStrictlyOrEqual(realDir, realParentBoundary)) {
    throw new Error(`Codex directory "${dirPath}" escapes allowed codex-runs boundary.`);
  }
  return realDir;
}

function cleanupStagedCodexFiles(files = []) {
  if (!Array.isArray(files) || files.length === 0) return;
  for (const f of files) {
    if (!f) continue;
    try {
      unlinkSync(f);
    } catch {
      // Best-effort cleanup of partially staged Codex attachments
    }
  }
}

function stageCodexAttachmentsForTurn(
  thread,
  turnSeq,
  rawAttachments = [],
  { baseRunDir = '', writeFileFn = writeFileSync } = {},
) {
  if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) {
    return { stagedPaths: [], stagedFilesCreated: [], attachmentsMeta: [], workspaceFiles: [] };
  }
  const preBinary = [];
  const rawBinaryForValidate = [];
  const workspaceFiles = [];
  const seenWorkspacePaths = new Set();
  for (const att of rawAttachments) {
    if (!att || typeof att !== 'object') continue;
    const kind = String(att.kind || '').trim().toLowerCase();
    if (kind === 'workspace_file') {
      const cleanPath = String(att.path || '').trim().replace(/\\/g, '/');
      if (!cleanPath || seenWorkspacePaths.has(cleanPath)) continue;
      seenWorkspacePaths.add(cleanPath);
      workspaceFiles.push({
        kind: 'workspace_file',
        path: cleanPath,
        name: String(att.name || cleanPath.split('/').pop() || 'file'),
        ...(Number(att.byteSize) > 0 ? { byteSize: Math.round(Number(att.byteSize)) } : {}),
        isImage: false,
      });
      continue;
    }
    if (att.buffer && (Buffer.isBuffer(att.buffer) || att.buffer instanceof Uint8Array)) {
      const mime = String(att.mimeType || '').trim().toLowerCase();
      if (!THREAD_ATTACHMENT_CODEX_IMAGE_MIMES.has(mime)) {
        const err = new Error(`Attachment MIME type "${mime}" is not supported by Codex CLI.`);
        err.code = 'attachment_mime_unsupported';
        err.statusCode = 400;
        throw err;
      }
      preBinary.push({
        kind: 'image',
        name: String(att.name || 'image'),
        mimeType: mime,
        ext: att.ext || THREAD_ATTACHMENT_IMAGE_MIME_EXT[mime] || 'png',
        buffer: Buffer.isBuffer(att.buffer) ? att.buffer : Buffer.from(att.buffer),
        byteSize: Number(att.byteSize) || att.buffer.length,
        isImage: true,
      });
    } else {
      rawBinaryForValidate.push(att);
    }
  }

  let validatedExtraBinary = [];
  if (rawBinaryForValidate.length > 0) {
    validatedExtraBinary = validateThreadAttachments(rawBinaryForValidate, {
      engine: 'codex',
    }).binaryAttachments;
  }
  const allBinary = [...preBinary, ...validatedExtraBinary];
  const stagedPaths = [];
  const stagedFilesCreated = [];
  const attachmentsMeta = [];

  if (allBinary.length > 0) {
    const stateDir = getStateDir();
    const codexRunsRoot = join(stateDir, 'codex-runs');
    const realRunsRoot = assertSafeCodexDirectory(codexRunsRoot, '', { mode: 0o700 });
    const runDir = baseRunDir || getCodexRunDir(thread);
    if (!runDir) {
      throw new Error('Unable to resolve Codex run directory for attachment staging.');
    }
    const realRunDir = assertSafeCodexDirectory(runDir, realRunsRoot, { mode: 0o700 });
    const attachmentsDir = join(realRunDir, 'attachments');
    const realAttDir = assertSafeCodexDirectory(attachmentsDir, realRunDir, { mode: 0o700 });

    try {
      for (let idx = 0; idx < allBinary.length; idx++) {
        const item = allBinary[idx];
        const rand8 = randomBytes(4).toString('hex');
        const ext = THREAD_ATTACHMENT_IMAGE_MIME_EXT[item.mimeType] || item.ext || 'png';
        const mediaName = `turn-${turnSeq}-${idx}-${rand8}.${ext}`;
        const targetPath = join(realAttDir, mediaName);
        writeFileFn(targetPath, item.buffer, { flag: 'wx', mode: 0o600 });
        stagedFilesCreated.push(targetPath);
        try {
          chmodSync(targetPath, 0o600);
        } catch {
          // Best-effort permission hardening
        }
        const lst = lstatSync(targetPath);
        if (lst.isSymbolicLink() || !lst.isFile()) {
          throw new Error(`Unsafe staged Codex attachment path "${targetPath}".`);
        }
        const realTarget = realpathSync(targetPath);
        if (!isSubpathStrictlyOrEqual(realTarget, realAttDir)) {
          throw new Error(`Staged Codex attachment path escapes attachments boundary.`);
        }
        stagedPaths.push(realTarget);
        attachmentsMeta.push({
          kind: 'image',
          name: item.name,
          mimeType: item.mimeType,
          mediaName,
          byteSize: item.byteSize,
          isImage: true,
        });
      }
    } catch (stageErr) {
      cleanupStagedCodexFiles(stagedFilesCreated);
      throw stageErr;
    }
  }

  for (const wf of workspaceFiles) {
    attachmentsMeta.push(wf);
  }

  return {
    stagedPaths,
    stagedFilesCreated,
    attachmentsMeta,
    workspaceFiles,
  };
}

function throwWorktreeRemovedError() {
  const err = new Error('该线程的隔离 Worktree 已清理，禁止直接写入主仓，请新建 Worktree 线程');
  err.code = 'worktree_removed';
  throw err;
}

/**
 * Validates that an isolated Worktree thread still has its dedicated real Git worktree directory
 * on disk (blocking symlinks/junctions, fake empty dirs, and paths overlapping or nested inside
 * `repoRoot`) before allowing follow-up execution.
 */
export function assertCodexWorktreeAvailableForFollowUp(thread, fallbackWorkDir = '') {
  if (!thread || typeof thread !== 'object') {
    return { isWorktreeThread: false, workDir: String(fallbackWorkDir || '').trim() };
  }
  const type = String(thread.threadType || '').trim();
  const isWorktreeThread =
    type === 'worktree' ||
    (type !== 'readonly' &&
      type !== 'review' &&
      (Boolean(thread.worktreePath) || Boolean(thread.branch) || thread.createWorktree === true));

  if (!isWorktreeThread) {
    return {
      isWorktreeThread: false,
      workDir:
        String(fallbackWorkDir || '').trim() ||
        String(thread.worktreePath || thread.repoRoot || thread.workspacePath || '').trim(),
    };
  }

  const wt = String(thread.worktreePath || '').trim();
  if (!wt) {
    throwWorktreeRemovedError();
  }

  let realWt = '';
  try {
    const st = lstatSync(wt);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throwWorktreeRemovedError();
    }
    realWt = realpathSync(wt);
  } catch (err) {
    if (err?.code === 'worktree_removed') throw err;
    throwWorktreeRemovedError();
  }

  const isMultiRepoWorktree = thread.codex?.worktreeTopology === 'multi-repo';
  const repoRoot = String(thread.repoRoot || '').trim();
  if (repoRoot && !isMultiRepoWorktree) {
    let realRepo = '';
    try {
      realRepo = existsSync(repoRoot) ? realpathSync(repoRoot) : resolve(repoRoot);
    } catch {
      realRepo = resolve(repoRoot);
    }
    const cmpWt = normalizePathCmpForHost(realWt);
    const cmpRepo = normalizePathCmpForHost(realRepo);
    const relFromRepo = relative(cmpRepo, cmpWt);
    const insideOrEqualRepo =
      cmpWt === cmpRepo ||
      relFromRepo === '' ||
      relFromRepo === '.' ||
      (relFromRepo !== '..' &&
        !relFromRepo.startsWith('../') &&
        !relFromRepo.startsWith('..\\') &&
        !isAbsolute(relFromRepo));
    if (insideOrEqualRepo) {
      throwWorktreeRemovedError();
    }
  }

  if (!isMultiRepoWorktree && !existsSync(join(realWt, '.git'))) {
    throwWorktreeRemovedError();
  }

  return { isWorktreeThread: true, workDir: realWt };
}

const activeCodexChildren = new Map(); // threadId -> { pid, turnSeq, exited, exitCode, exitSignal }

const EFFORT_DISPLAY = {
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
  ultra: 'Ultra',
};

export function getActiveCodexProcessEntry(threadId) {
  return activeCodexChildren.get(threadId) || null;
}

export function clearActiveCodexProcessEntry(threadId) {
  activeCodexChildren.delete(threadId);
}

/**
 * Formats a Codex model slug + reasoning effort into a clean display label with zero U+00B7.
 */
export function formatCodexModelDisplay(slug = '', effort = '', catalogModels = []) {
  const cleanSlug = String(slug || '').trim();
  const cleanEffort = String(effort || '').trim().toLowerCase();
  const matched = (Array.isArray(catalogModels) ? catalogModels : []).find(
    (m) => m && m.slug === cleanSlug,
  );
  const baseName = sanitizeModelDisplayText(
    matched?.displayName || (cleanSlug ? formatModelDisplay(cleanSlug) : 'Codex CLI'),
  );
  if (cleanEffort && EFFORT_DISPLAY[cleanEffort]) {
    return sanitizeModelDisplayText(`${baseName} (${EFFORT_DISPLAY[cleanEffort]})`);
  }
  return baseName || 'Codex CLI';
}

export function resolveCodexCompactLimit(slug = '', catalogModels = []) {
  const cleanSlug = String(slug || '').trim();
  if (!cleanSlug || !Array.isArray(catalogModels)) return 0;
  const matched = catalogModels.find((m) => m && m.slug === cleanSlug);
  if (!matched) return 0;
  return Number(matched.autoCompactTokenLimit) || Number(matched.contextWindow) || 0;
}

/**
 * Parses model / reasoningEffort inputs, supporting `slug`, `slug@effort`, `codex:slug@effort`,
 * while ignoring Antigravity abstract tier aliases (`inherit`, `pro`, `flash`, `flash_lite`).
 */
export function parseCodexModelAndEffort(rawModel = '', rawEffort = '') {
  let modelStr = String(rawModel || '').trim();
  let effortStr = String(rawEffort || '').trim().toLowerCase();

  if (modelStr.toLowerCase().startsWith('codex:')) {
    modelStr = modelStr.slice('codex:'.length).trim();
  }
  const atIdx = modelStr.lastIndexOf('@');
  if (atIdx > 0) {
    const suffix = modelStr.slice(atIdx + 1).trim().toLowerCase();
    if (CODEX_EFFORT_SET.has(suffix)) {
      if (!effortStr) effortStr = suffix;
      modelStr = modelStr.slice(0, atIdx).trim();
    }
  }

  const modelLower = modelStr.toLowerCase();
  if (
    !modelStr ||
    modelLower === 'default' ||
    modelLower === 'auto' ||
    modelLower === '__follow_global__' ||
    modelLower === '__inherit__' ||
    isTierAlias(modelStr) ||
    CODEX_EFFORT_SET.has(modelLower) ||
    /^MODEL_/i.test(modelStr) ||
    /^family:/i.test(modelStr)
  ) {
    modelStr = '';
  }

  return {
    model: modelStr ? validateCodexModelSlug(modelStr) : '',
    reasoningEffort: effortStr ? validateCodexEffort(effortStr) : '',
  };
}

function hasCurrentTurnEndedInEvents(events, expectedTurnSeq = 0) {
  if (!Array.isArray(events) || events.length === 0) return false;
  let lastTurnInputIdx = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev?.type === 'pt.turn_input') {
      lastTurnInputIdx = i;
      break;
    }
  }
  const slice = lastTurnInputIdx >= 0 ? events.slice(lastTurnInputIdx + 1) : events;
  for (let i = slice.length - 1; i >= 0; i--) {
    const t = slice[i]?.type;
    if (t === 'turn.completed' || t === 'turn.failed') return true;
    if (t === 'pt.turn_exit') {
      const turnNum = Number(slice[i]?.turn) || 0;
      if (!expectedTurnSeq || !turnNum || turnNum >= expectedTurnSeq) return true;
    }
  }
  return false;
}

const DEFAULT_CROSS_PROCESS_EXIT_GRACE_MS = 3000;
const DEFAULT_STALE_EVENTS_BACKFILL_MS = 12_000;
const CROSS_PROCESS_GRACE_TTL_MS = 10 * 60 * 1000;
const CROSS_PROCESS_GRACE_MAX_ENTRIES = 256;
const crossProcessExitGraceStart = new Map();

function pruneCrossProcessGraceCache(nowMs = Date.now()) {
  if (crossProcessExitGraceStart.size === 0) return;
  for (const [k, ts] of crossProcessExitGraceStart.entries()) {
    if (!Number.isFinite(ts) || nowMs - ts > CROSS_PROCESS_GRACE_TTL_MS) {
      crossProcessExitGraceStart.delete(k);
    }
  }
  while (crossProcessExitGraceStart.size > CROSS_PROCESS_GRACE_MAX_ENTRIES) {
    const oldestKey = crossProcessExitGraceStart.keys().next().value;
    if (!oldestKey) break;
    crossProcessExitGraceStart.delete(oldestKey);
  }
}

function deleteCrossProcessGraceForThread(threadId) {
  if (!threadId || crossProcessExitGraceStart.size === 0) return;
  const prefix = `${threadId}:`;
  for (const k of crossProcessExitGraceStart.keys()) {
    if (k.startsWith(prefix)) crossProcessExitGraceStart.delete(k);
  }
}

export function resetCodexCrossProcessGraceCache() {
  crossProcessExitGraceStart.clear();
}

function hasTurnExitRecorded(events, turnSeq) {
  if (!Array.isArray(events)) return false;
  return events.some((ev) => ev?.type === 'pt.turn_exit' && Number(ev.turn) === Number(turnSeq));
}

function hasAuthoritativeTurnExitRecorded(events, turnSeq) {
  if (!Array.isArray(events)) return false;
  return events.some((ev) => {
    if (ev?.type !== 'pt.turn_exit' || Number(ev.turn) !== Number(turnSeq)) return false;
    if (ev.authoritative === true) return true;
    if (ev.signal) return true;
    return (
      ev.exitCode !== null &&
      ev.exitCode !== undefined &&
      ev.exitCode !== '' &&
      Number.isFinite(Number(ev.exitCode))
    );
  });
}

function clearCodexErrorFields(thread) {
  let changed = false;
  if (thread.codex.abnormalExit) {
    thread.codex.abnormalExit = false;
    changed = true;
  }
  if (thread.codex.lastError) {
    thread.codex.lastError = '';
    changed = true;
  }
  if (thread.waitingReason === 'error') {
    thread.waitingReason = '';
    changed = true;
  }
  if (String(thread.lastSummary || '').startsWith('[Codex 异常退出]')) {
    thread.lastSummary = '';
    changed = true;
  }
  return changed;
}

export function isCodexThreadProcessRunning(thread, { isPidAliveFn = isPidAlive } = {}) {
  if (!thread || thread.archived) return false;
  const mem = activeCodexChildren.get(thread.threadId);
  if (mem && !mem.exited) {
    return true;
  }
  const pid = Number(thread.codex?.pid);
  const turnSeq = Number(thread.codex?.turnSeq) || 1;
  if (mem && Number(mem.turnSeq) === turnSeq && mem.exited) {
    return false;
  }
  if (thread.codex?.exitedAt && Number(thread.codex?.exitedTurnSeq || turnSeq) === turnSeq) {
    return false;
  }
  const { events } = loadCodexEvents(thread);
  if (hasCurrentTurnEndedInEvents(events, turnSeq)) {
    return false;
  }
  if (Number.isInteger(pid) && pid > 0) {
    return Boolean(isPidAliveFn(pid));
  }
  return false;
}

function resolveEffectiveCodexSandbox({ threadType = 'worktree', createWorktree = true, explicitSandbox = '', settingsCodex = {} } = {}) {
  if (threadType === 'readonly' || threadType === 'review' || !createWorktree) {
    if (explicitSandbox) {
      const val = validateCodexSandboxMode(explicitSandbox, 'read-only');
      // Enforce read-only safety invariant for readonly/review threads unless explicitly read-only
      return val === 'read-only' ? 'read-only' : 'read-only';
    }
    return 'read-only';
  }
  const cand = String(explicitSandbox || settingsCodex?.worktreeSandboxMode || 'workspace-write').trim();
  return validateCodexSandboxMode(cand, 'workspace-write');
}

export function createCodexEngineAdapter(deps = {}) {
  const hasCustomExecMock = Boolean(deps.spawnCodexTurn || deps.resolveCodexExecutable);
  const resolveExeFn = deps.resolveCodexExecutable || resolveCodexExecutable;
  const spawnTurnFn = deps.spawnCodexTurn || spawnCodexTurn;
  const spawnWorkerDispatchFn = deps.spawnWorkerDispatchCodexTurn || spawnWorkerDispatchCodexTurn;
  const resolveWorkerScriptsFn = deps.resolveWorkerDispatchCodexScriptsDir || resolveWorkerDispatchCodexScriptsDir;
  const killTreeFn = deps.killCodexProcessTree || killCodexProcessTree;
  const isPidAliveFn = deps.isPidAlive || isPidAlive;
  const execFileFn = deps.execFileFn || deps.execFile || undefined;
  const writeFileFn = typeof deps.writeFile === 'function' ? deps.writeFile : writeFileSync;
  const appendHostEventFn =
    typeof deps.appendCodexHostEvent === 'function' ? deps.appendCodexHostEvent : appendCodexHostEvent;

  return {
    name: 'codex',

    getCapabilities() {
      return {
        openInMain: false,
        inlinePreview: true,
        followUp: true,
        cancel: true,
      };
    },

    async dispatch({
      threadId,
      title = '',
      threadType = 'worktree',
      createWorktree = true,
      aptManagedWorktree = false,
      workDir = '',
      isGitRepo = true,
      fullPrompt = '',
      model = '',
      reasoningEffort = '',
      sandboxMode = '',
      fast = null,
      taskKind = '',
      structuredHandoff = false,
      settingsCodex = {},
      onStartupMeta = null,
      onDesktopUrl = null,
      onTurnExit = null,
      env = process.env,
    }) {
      const configuredPath = String(settingsCodex?.binaryPath || '').trim();
      const hasExplicitNativeBinary =
        Boolean(configuredPath) && !/Invoke-CodexTask\.ps1$/i.test(configuredPath);
      const workerScriptsDir =
        !hasCustomExecMock && !hasExplicitNativeBinary && deps.useWorkerDispatch !== false
          ? resolveWorkerScriptsFn(env)
          : '';
      const useWorkerDispatch = Boolean(workerScriptsDir);
      const exeInfo = useWorkerDispatch
        ? { found: true, binaryPath: join(workerScriptsDir, 'Invoke-CodexTask.ps1'), spawnTarget: { command: 'pwsh', argsPrefix: [] } }
        : resolveExeFn({ configuredPath, env });
      if (!exeInfo.found || !exeInfo.spawnTarget) {
        const hint =
          exeInfo.unresolvableShims?.length > 0
            ? `Found Codex shim (${exeInfo.unresolvableShims[0]}), but could not resolve a safe native binary or Node entry script without shell execution.`
            : 'Codex CLI was not found on PATH or standard install locations. Install via Settings -> Codex CLI or configure the binary path.';
        throw new Error(hint);
      }

      const codexHome = getCodexHome(env);
      const configSummary = readCodexConfigSummary({ codexHome });
      const catalog = await resolveCodexModelsCatalog({
        codexHome,
        configSummary,
        spawnTarget: exeInfo.spawnTarget,
        binaryPath: exeInfo.binaryPath || exeInfo.spawnTarget?.sourcePath || exeInfo.spawnTarget?.command || '',
        env,
        ...(execFileFn ? { execFileFn } : {}),
      });

      const modeKey =
        threadType === 'review'
          ? 'review'
          : threadType === 'readonly' || !createWorktree
            ? 'readonly'
            : 'worktree';
      const parsedCaller = parseCodexModelAndEffort(model, reasoningEffort);
      const rawModeModel = settingsCodex?.modeModels?.[modeKey] || {};
      const parsedModeDefault = parseCodexModelAndEffort(
        rawModeModel?.model || '',
        rawModeModel?.reasoningEffort || '',
      );
      const parsedLegacyDefault = parseCodexModelAndEffort(
        settingsCodex?.defaultModel || '',
        settingsCodex?.defaultReasoningEffort || '',
      );
      const configFloorModel = configSummary.model ? validateCodexModelSlug(configSummary.model) : '';
      const projLayerModel = parseCodexModelAndEffort(
        settingsCodex?.project?.modeModels?.[modeKey]?.model ||
          settingsCodex?.project?.defaultModel ||
          '',
        '',
      ).model;
      const globalLayerModel = parseCodexModelAndEffort(
        settingsCodex?.global?.modeModels?.[modeKey]?.model ||
          settingsCodex?.global?.defaultModel ||
          '',
        '',
      ).model;
      const hasExplicitProjectGlobalLayers = Boolean(settingsCodex?.project || settingsCodex?.global);
      const settingsCodexModel = parsedModeDefault.model || parsedLegacyDefault.model || '';
      const settingsCodexModelSource = settingsCodexModel
        ? hasExplicitProjectGlobalLayers
          ? projLayerModel
            ? 'settings_project'
            : globalLayerModel
              ? 'settings_global'
              : 'settings_global'
          : settingsCodex?.hasModeOverride
            ? 'settings_project'
            : 'settings_global'
        : configFloorModel
          ? 'codex_config'
          : 'default_fallback';
      const settingsBaselineModel = settingsCodexModel || configFloorModel || '';
      const effectiveModel =
        parsedCaller.model ||
        settingsCodexModel ||
        configFloorModel;
      const modelSource = parsedCaller.model ? 'caller_override' : settingsCodexModelSource;
      const matchedModelEntry = effectiveModel
        ? catalog.models.find((m) => m.slug === effectiveModel) || null
        : null;
      const inheritedConfigEffort = CODEX_EFFORT_SET.has(configSummary.model_reasoning_effort)
        ? configSummary.model_reasoning_effort
        : '';
      const baseSettingsEffort =
        (parsedModeDefault.model
          ? parsedModeDefault.reasoningEffort
          : parsedModeDefault.reasoningEffort || parsedLegacyDefault.reasoningEffort) ||
        inheritedConfigEffort;
      const baselineModelEntry = settingsBaselineModel
        ? catalog.models.find((m) => m.slug === settingsBaselineModel) || null
        : null;
      const settingsBaselineEffort =
        baseSettingsEffort || baselineModelEntry?.defaultReasoningLevel || '';
      const modeOrLegacyEffort = parsedCaller.model ? '' : baseSettingsEffort;
      const effectiveEffort =
        parsedCaller.reasoningEffort ||
        modeOrLegacyEffort ||
        inheritedConfigEffort ||
        matchedModelEntry?.defaultReasoningLevel ||
        '';
      const effectiveFast = typeof fast === 'boolean' ? fast : Boolean(settingsCodex?.fast);
      const effectiveTaskKind = normalizeWorkerDispatchTaskKind(taskKind, { threadType, createWorktree });
      const effectiveSandbox = useWorkerDispatch
        ? effectiveTaskKind === 'review' || effectiveTaskKind === 'plan'
          ? 'read-only'
          : 'danger-full-access'
        : resolveEffectiveCodexSandbox({
            threadType,
            createWorktree,
            explicitSandbox: sandboxMode,
            settingsCodex,
          });

      const turnSeq = 1;
      const { runDir, eventsFile, stderrFile, lastMsgFile } = getCodexTurnFiles(threadId, turnSeq);
      const nowIso = new Date().toISOString();

      appendCodexHostEvent(eventsFile, {
        type: 'pt.turn_input',
        turn: turnSeq,
        text: String(fullPrompt || ''),
        isBrief: true,
        model: effectiveModel,
        reasoningEffort: effectiveEffort,
        sandboxMode: effectiveSandbox,
        fast: effectiveFast,
        createdAt: nowIso,
      });

      const hasGitInWorkDir = Boolean(isGitRepo && workDir && existsSync(join(workDir, '.git')));
      const memTracker = {
        pid: 0,
        turnSeq,
        exited: false,
        exitCode: null,
        exitSignal: '',
      };

      const handleExitCommon = ({ code, signal, statusMeta = null }) => {
        memTracker.exited = true;
        memTracker.exitCode = code;
        memTracker.exitSignal = signal || '';
        if (activeCodexChildren.get(threadId) === memTracker) {
          activeCodexChildren.delete(threadId);
        }
        crossProcessExitGraceStart.delete(`${threadId}:${turnSeq}`);
        const endedAt = new Date().toISOString();
        const cleanByStatus = !signal && isWorkerDispatchStatusCleanSuccess(statusMeta);
        const effectiveCode =
          (code === null || code === undefined) && cleanByStatus ? 0 : code;
        const isCleanExit =
          effectiveCode !== null &&
          effectiveCode !== undefined &&
          Number(effectiveCode) === 0 &&
          !signal;
        const hasAuthoritativeResult =
          (effectiveCode !== null && effectiveCode !== undefined) || Boolean(signal) || isCleanExit;
        const curEvents = loadCodexEvents(threadId, { overrideEventsPath: eventsFile }).events;
        if (
          !hasTurnExitRecorded(curEvents, turnSeq) ||
          (hasAuthoritativeResult && !hasAuthoritativeTurnExitRecorded(curEvents, turnSeq))
        ) {
          appendHostEventFn(eventsFile, {
            type: 'pt.turn_exit',
            turn: turnSeq,
            exitCode: effectiveCode,
            signal: signal || '',
            abnormal: !isCleanExit,
            authoritative: hasAuthoritativeResult,
            endedAt,
          });
        }
        if (typeof onTurnExit === 'function') {
          Promise.resolve(
            onTurnExit({
              threadId,
              turnSeq,
              code: effectiveCode,
              signal: signal || '',
              endedAt,
              statusMeta,
            }),
          ).catch((err) => {
            try {
              process.stderr.write(
                `[apt codex] onTurnExit failed (${threadId}, turn ${turnSeq}): ${err?.message || err}\n`,
              );
            } catch {
              // ignore
            }
          });
        }
      };

      const codexTaskName = useWorkerDispatch ? buildWorkerDispatchTaskName(threadId, title) : '';
      let spawned;
      if (useWorkerDispatch) {
        const promptFilePath = join(runDir, `turn-${String(turnSeq).padStart(3, '0')}.prompt.md`);
        spawned = spawnWorkerDispatchFn({
          scriptsDir: workerScriptsDir,
          projectDir: workDir || process.cwd(),
          codexTask: codexTaskName,
          promptText: fullPrompt,
          promptFilePath,
          eventsFilePath: eventsFile,
          stderrFilePath: stderrFile,
          lastMsgFilePath: lastMsgFile,
          taskKind: effectiveTaskKind,
          model: effectiveModel,
          effort: effectiveEffort,
          fast: effectiveFast,
          structuredHandoff: Boolean(structuredHandoff),
          aptManagedWorktree: Boolean(aptManagedWorktree),
          createWorktree: Boolean(createWorktree),
          skipGitRepoCheck: !hasGitInWorkDir,
          env,
          onStartupMeta: (meta) => onStartupMeta?.({ threadId, turnSeq, meta }),
          onDesktopUrl: (info) => onDesktopUrl?.({ threadId, turnSeq, ...info }),
          onExit: handleExitCommon,
        });
      } else {
        const args = buildCodexExecArgs({
          lastMsgFile,
          model: effectiveModel,
          reasoningEffort: effectiveEffort,
          sandboxMode: effectiveSandbox,
          skipGitRepoCheck: !hasGitInWorkDir,
        });
        if (effectiveFast) {
          args.splice(args.length - 1, 0, '-c', 'service_tier="fast"');
        }
        spawned = spawnTurnFn({
          spawnTarget: exeInfo.spawnTarget,
          args,
          cwd: workDir || process.cwd(),
          promptText: fullPrompt,
          eventsFilePath: eventsFile,
          stderrFilePath: stderrFile,
          env,
          onExit: handleExitCommon,
        });
      }

      memTracker.pid = spawned.pid;
      activeCodexChildren.set(threadId, memTracker);

      const displayModelSlug = effectiveModel || configSummary.model || '';
      const baseDisplayLabel = formatCodexModelDisplay(displayModelSlug, effectiveEffort, catalog.models);
      const displayLabel = effectiveFast ? `${baseDisplayLabel} [Fast]` : baseDisplayLabel;

      return {
        engine: 'codex',
        modelSource,
        _modelSourceMeta: {
          callerModel: parsedCaller.model,
          callerEffort: parsedCaller.reasoningEffort,
          baselineModel: settingsBaselineModel,
          baselineSource: settingsCodexModelSource,
          baselineEffort: settingsBaselineEffort,
          catalogModels: catalog.models,
        },
        conversationId: `codex:${threadId}`,
        runState: 'RUN_STATE_RUNNING',
        model: displayModelSlug || 'codex',
        modelDisplayName: displayLabel,
        resolvedModel: displayModelSlug,
        modelEnum: '',
        codex: {
          backend: useWorkerDispatch ? 'worker-dispatch' : 'native',
          taskName: codexTaskName,
          taskKind: effectiveTaskKind,
          fast: effectiveFast,
          structuredHandoff: Boolean(structuredHandoff),
          projectDir: workDir || process.cwd(),
          desktopUrl: '',
          statusFile: '',
          sourceEventsFile: '',
          finalFile: '',
          runnerPid: 0,
          worktreeUsed: false,
          sourceTurnSeq: turnSeq,
          worktreeTopology: '',
          sessionId: '',
          pid: spawned.pid,
          pidStartedAt: spawned.pidStartedAt,
          spawnCommand: spawned.spawnCommand,
          runDir,
          eventsFile,
          turnSeq,
          binaryPath: exeInfo.binaryPath,
          model: displayModelSlug,
          reasoningEffort: effectiveEffort,
          sandboxMode: effectiveSandbox,
          exitedTurnSeq: 0,
          exitedAt: '',
          exitCode: null,
          exitSignal: '',
          lastError: '',
          errorKind: '',
          abnormalExit: false,
          abnormalAlerted: false,
        },
      };
    },

    syncStatus(
      thread,
      {
        env = process.env,
        nowMs = Date.now(),
        crossProcessGraceMs = DEFAULT_CROSS_PROCESS_EXIT_GRACE_MS,
        staleEventsBackfillMs = DEFAULT_STALE_EVENTS_BACKFILL_MS,
      } = {},
    ) {
      if (!thread) return { dirty: false };
      let dirty = false;
      const catalog = readCodexModelsCatalog({
        codexHome: getCodexHome(env),
        env,
        binaryPath: thread.codex?.binaryPath || '',
      });
      const compactLimit = resolveCodexCompactLimit(thread.codex?.model || thread.resolvedModel, catalog.models);
      const eventsPath = getCodexEventsPath(thread);
      const turnSeq = Number(thread.codex?.turnSeq) || 1;

      if (!thread.codex || typeof thread.codex !== 'object') {
        thread.codex = { runDir: getCodexRunDir(thread), eventsFile: eventsPath, turnSeq };
        dirty = true;
      }

      const mem = activeCodexChildren.get(thread.threadId);
      const memRunning = Boolean(mem && Number(mem.turnSeq) === turnSeq && !mem.exited);
      const memExited = Boolean(mem && Number(mem.turnSeq) === turnSeq && mem.exited);
      const pid = Number(thread.codex.pid);
      const pidAlive =
        !memRunning && !memExited && Number.isInteger(pid) && pid > 0 ? Boolean(isPidAliveFn(pid)) : false;
      const graceKey = `${thread.threadId}:${turnSeq}`;

      // P1-1 / P0-2 / P1-5: Sidecar independent recovery from persisted worker-dispatch metadata
      const sourceTurnMatches = thread.codex.sourceTurnSeq
        ? Number(thread.codex.sourceTurnSeq) === turnSeq
        : turnSeq === 1;
      const statusFile = sourceTurnMatches ? String(thread.codex.statusFile || '').trim() : '';
      let sourceEventsFile = sourceTurnMatches ? String(thread.codex.sourceEventsFile || '').trim() : '';
      let sourceFinalFile = sourceTurnMatches ? String(thread.codex.finalFile || '').trim() : '';
      let diskStatus = null;
      if (!memRunning && sourceTurnMatches) {
        if (statusFile) {
          diskStatus = readWorkerDispatchStatusSafe(statusFile);
          if (diskStatus) {
            if (!sourceEventsFile && diskStatus.events) {
              sourceEventsFile = String(diskStatus.events).trim();
              if (sourceEventsFile && thread.codex.sourceEventsFile !== sourceEventsFile) {
                thread.codex.sourceEventsFile = sourceEventsFile;
                dirty = true;
              }
            }
            if (!sourceFinalFile && diskStatus.final) {
              sourceFinalFile = String(diskStatus.final).trim();
              if (sourceFinalFile && thread.codex.finalFile !== sourceFinalFile) {
                thread.codex.finalFile = sourceFinalFile;
                dirty = true;
              }
            }
            if (diskStatus.sessionId && !thread.codex.sessionId) {
              thread.codex.sessionId = String(diskStatus.sessionId).trim();
              dirty = true;
            }
            if (diskStatus.desktopUrl && !thread.codex.desktopUrl) {
              thread.codex.desktopUrl = String(diskStatus.desktopUrl).trim();
              dirty = true;
            }
          }
        }
        if (sourceEventsFile && eventsPath) {
          const evStat = statCodexEvents(thread, eventsPath);
          let canBackfillEvents = !pidAlive;
          if (!canBackfillEvents) {
            try {
              const srcStat = statSync(sourceEventsFile);
              if (srcStat.isFile() && srcStat.size > 0) {
                const srcMtimeMs = Number(srcStat.mtimeMs) || 0;
                const evMtimeMs = Number(evStat.mtimeMs) || 0;
                const srcLagMs = nowMs - srcMtimeMs;
                const targetBehind = !evStat.exists || srcMtimeMs > evMtimeMs;
                canBackfillEvents = targetBehind && srcLagMs >= staleEventsBackfillMs;
              }
            } catch {
              canBackfillEvents = false;
            }
          }
          if (canBackfillEvents) {
            syncWorkerDispatchSourceEvents({
              sourceEventsFile,
              targetEventsFile: eventsPath,
              startOffset: null,
              allowIncompleteTail: !pidAlive,
            });
          }
        }
        if (!pidAlive && sourceFinalFile) {
          const turnFiles = getCodexTurnFiles(thread, turnSeq);
          syncWorkerDispatchFinalMessage({
            sourceFinalFile,
            lastMsgFilePath: turnFiles.lastMsgFile,
          });
        }
      }

      let { events } = loadCodexEvents(thread, { overrideEventsPath: eventsPath });
      const stillRunning = isCodexThreadProcessRunning(thread, { isPidAliveFn });
      let act = peekCodexLiveActivity(thread, {
        overrideEventsPath: eventsPath,
        runState: stillRunning && !thread.canceledAt ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE',
        compactLimit,
      });

      if (act.codexSessionId && thread.codex.sessionId !== act.codexSessionId) {
        thread.codex.sessionId = act.codexSessionId;
        dirty = true;
      }
      const derivedDesktopUrl = buildCodexDesktopUrl(thread.codex.sessionId);
      if (derivedDesktopUrl && !thread.codex.desktopUrl) {
        thread.codex.desktopUrl = derivedDesktopUrl;
        dirty = true;
      }

      if (stillRunning && !thread.canceledAt) {
        crossProcessExitGraceStart.delete(graceKey);
        if (thread.runState !== 'RUN_STATE_RUNNING') {
          thread.runState = 'RUN_STATE_RUNNING';
          dirty = true;
        }
      } else {
        let turnEndedInEvents = hasCurrentTurnEndedInEvents(events, turnSeq);
        let statusDrivenErrorMsg = '';

        const hasOnlySyntheticAbnormalExit =
          !thread.canceledAt &&
          !memExited &&
          Boolean(thread.codex.abnormalExit) &&
          (thread.codex.exitCode === null || thread.codex.exitCode === undefined) &&
          !thread.codex.exitSignal &&
          !hasAuthoritativeTurnExitRecorded(events, turnSeq);
        if (
          !thread.canceledAt &&
          !memExited &&
          ((thread.runState === 'RUN_STATE_RUNNING' && !turnEndedInEvents) ||
            (hasOnlySyntheticAbnormalExit && isWorkerDispatchStatusCleanSuccess(diskStatus)))
        ) {
          const nowIso = new Date(nowMs).toISOString();
          if (isWorkerDispatchStatusCleanSuccess(diskStatus)) {
            crossProcessExitGraceStart.delete(graceKey);
            const finalCandidate = sourceFinalFile || String(diskStatus?.final || '').trim();
            if (finalCandidate) {
              syncWorkerDispatchFinalMessage({
                sourceFinalFile: finalCandidate,
                lastMsgFilePath: getCodexTurnFiles(thread, turnSeq).lastMsgFile,
              });
            }
            const statusEndedAt = String(diskStatus?.finishedAt || nowIso).trim() || nowIso;
            if (eventsPath && existsSync(dirname(eventsPath)) && !hasAuthoritativeTurnExitRecorded(events, turnSeq)) {
              appendHostEventFn(eventsPath, {
                type: 'pt.turn_exit',
                turn: turnSeq,
                exitCode: 0,
                signal: '',
                abnormal: false,
                authoritative: true,
                source: 'worker_dispatch_status',
                endedAt: statusEndedAt,
              });
              events = loadCodexEvents(thread, { overrideEventsPath: eventsPath }).events;
              act = peekCodexLiveActivity(thread, {
                overrideEventsPath: eventsPath,
                runState: 'RUN_STATE_IDLE',
                compactLimit,
              });
              turnEndedInEvents = true;
            }
          } else if (isWorkerDispatchStatusFailure(diskStatus)) {
            crossProcessExitGraceStart.delete(graceKey);
            const failCode =
              diskStatus?.exitCode !== null &&
              diskStatus?.exitCode !== undefined &&
              Number.isFinite(Number(diskStatus.exitCode))
                ? Number(diskStatus.exitCode)
                : 1;
            const statusEndedAt = String(diskStatus?.finishedAt || nowIso).trim() || nowIso;
            if (diskStatus?.errorKind) {
              thread.codex.errorKind = String(diskStatus.errorKind);
            }
            statusDrivenErrorMsg = diskStatus?.errorKind
              ? formatWorkerDispatchErrorBanner(diskStatus.errorKind, diskStatus.error || '')
              : String(diskStatus?.error || '').trim();
            if (eventsPath && existsSync(dirname(eventsPath)) && !hasAuthoritativeTurnExitRecorded(events, turnSeq)) {
              appendHostEventFn(eventsPath, {
                type: 'pt.turn_exit',
                turn: turnSeq,
                exitCode: failCode,
                signal: '',
                abnormal: true,
                authoritative: true,
                source: 'worker_dispatch_status',
                endedAt: statusEndedAt,
              });
              events = loadCodexEvents(thread, { overrideEventsPath: eventsPath }).events;
              act = peekCodexLiveActivity(thread, {
                overrideEventsPath: eventsPath,
                runState: 'RUN_STATE_IDLE',
                compactLimit,
              });
              turnEndedInEvents = true;
            }
          } else {
            const useCrossProcessGrace =
              crossProcessGraceMs > 0 &&
              (thread.codex.backend === 'worker-dispatch' ||
                Boolean(
                  thread.codex.statusFile ||
                    thread.codex.sourceEventsFile ||
                    thread.codex.pidStartedAt,
                ));
            if (useCrossProcessGrace) {
              pruneCrossProcessGraceCache(nowMs);
              const firstDeadMs = crossProcessExitGraceStart.get(graceKey);
              if (!firstDeadMs) {
                crossProcessExitGraceStart.set(graceKey, nowMs);
                return {
                  dirty,
                  liveAct: act,
                  isRunning: true,
                  awaitingCrossProcessExitGrace: true,
                };
              }
              if (nowMs - firstDeadMs < crossProcessGraceMs) {
                return {
                  dirty,
                  liveAct: act,
                  isRunning: true,
                  awaitingCrossProcessExitGrace: true,
                };
              }
              crossProcessExitGraceStart.delete(graceKey);
            }
          }
        } else {
          crossProcessExitGraceStart.delete(graceKey);
        }

        const effectiveExitCode = memExited
          ? mem.exitCode
          : act.turnExitCode !== null && act.turnExitCode !== undefined
            ? act.turnExitCode
            : thread.codex.exitCode;
        const effectiveExitSignal = memExited
          ? mem.exitSignal || ''
          : act.turnExitSignal || thread.codex.exitSignal || '';
        const hasCleanExitCode =
          effectiveExitCode !== null &&
          effectiveExitCode !== undefined &&
          Number(effectiveExitCode) === 0 &&
          !effectiveExitSignal;
        const hasFailedExit = Boolean(
          (effectiveExitCode !== null &&
            effectiveExitCode !== undefined &&
            Number(effectiveExitCode) !== 0) ||
            Boolean(effectiveExitSignal),
        );
        const completedOk =
          !hasFailedExit &&
          !act.hasTurnError &&
          Boolean(act.turnCompletedInCurrentTurn || hasCleanExitCode);
        if (thread.runState === 'RUN_STATE_RUNNING' && !thread.canceledAt) {
          const fallbackNowIso = new Date(nowMs).toISOString();
          const exitedAt = completedOk
            ? act.turnCompletedAtInCurrentTurn || fallbackNowIso
            : fallbackNowIso;
          if (!turnEndedInEvents && eventsPath && existsSync(dirname(eventsPath))) {
            // Process exited without writing turn.completed / turn.failed / pt.turn_exit -> record synthetic exit
            if (!hasTurnExitRecorded(events, turnSeq)) {
              appendHostEventFn(eventsPath, {
                type: 'pt.turn_exit',
                turn: turnSeq,
                exitCode: memExited ? mem.exitCode : null,
                signal: memExited ? mem.exitSignal || '' : '',
                abnormal: !memExited || mem.exitCode !== 0 || Boolean(mem.exitSignal),
                ...(!memExited ? { synthetic: true } : { authoritative: true }),
                endedAt: exitedAt,
              });
            }
          }
          thread.runState = 'RUN_STATE_IDLE';
          thread.codex.exitedAt = thread.codex.exitedAt || exitedAt;
          thread.codex.exitedTurnSeq = turnSeq;
          if (memExited) {
            thread.codex.exitCode = mem.exitCode;
            thread.codex.exitSignal = mem.exitSignal || '';
          } else if (
            (thread.codex.exitCode === null || thread.codex.exitCode === undefined) &&
            act.turnExitCode !== null &&
            act.turnExitCode !== undefined
          ) {
            thread.codex.exitCode = act.turnExitCode;
            thread.codex.exitSignal = act.turnExitSignal || '';
          }
          if (completedOk) {
            thread.lastCompletedAt = act.turnCompletedAtInCurrentTurn || exitedAt;
            clearCodexErrorFields(thread);
          } else {
            thread.codex.abnormalExit = true;
            const stderrTail = readCodexTurnStderrTail(thread, turnSeq, {
              overrideEventsPath: eventsPath,
            });
            const baseErrMsg =
              statusDrivenErrorMsg ||
              act.lastError ||
              thread.codex.lastError ||
              (memExited && mem.exitCode !== 0
                ? `Codex CLI exited with code ${mem.exitCode}`
                : 'Codex CLI process exited unexpectedly without completing the turn.');
            const compactTail =
              stderrTail.length > 480 ? `...${stderrTail.slice(-480)}` : stderrTail;
            thread.codex.lastError =
              compactTail && !baseErrMsg.includes(compactTail.slice(-48))
                ? `${baseErrMsg}: ${compactTail}`.slice(0, 600)
                : baseErrMsg;
          }
          dirty = true;
        } else if (
          !thread.canceledAt &&
          (act.turnCompletedInCurrentTurn || (act.turnExitCode === 0 && !act.turnExitSignal)) &&
          !act.hasTurnError &&
          hasCleanExitCode
        ) {
          if (clearCodexErrorFields(thread)) {
            dirty = true;
          }
          if (
            (thread.codex.exitCode === null || thread.codex.exitCode === undefined) &&
            act.turnExitCode === 0
          ) {
            thread.codex.exitCode = 0;
            if (!thread.codex.exitSignal && act.turnExitSignal) {
              thread.codex.exitSignal = act.turnExitSignal;
            }
            dirty = true;
          }
          if (!thread.codex.exitedAt && act.turnCompletedAtInCurrentTurn) {
            thread.codex.exitedAt = act.turnCompletedAtInCurrentTurn;
            dirty = true;
          }
          const completedAtIso = act.turnCompletedAtInCurrentTurn || act.lastCompletedAt;
          if (
            completedAtIso &&
            (!thread.lastCompletedAt || completedAtIso > thread.lastCompletedAt)
          ) {
            thread.lastCompletedAt = completedAtIso;
            dirty = true;
          }
        } else if (
          act.turnCompletedAtInCurrentTurn &&
          !act.hasTurnError &&
          !hasFailedExit &&
          (!thread.lastCompletedAt || act.turnCompletedAtInCurrentTurn > thread.lastCompletedAt)
        ) {
          thread.lastCompletedAt = act.turnCompletedAtInCurrentTurn;
          dirty = true;
        }
      }

      if (act.hasTurnError && act.lastError && thread.codex.lastError !== act.lastError) {
        thread.codex.lastError = act.lastError;
        dirty = true;
      } else if (!stillRunning && !act.hasTurnError && !thread.codex.abnormalExit && thread.codex.lastError) {
        thread.codex.lastError = '';
        dirty = true;
      }

      const baseNextDisplay = formatCodexModelDisplay(
        thread.codex.model || thread.resolvedModel || '',
        thread.codex.reasoningEffort || '',
        catalog.models,
      );
      const nextDisplay = baseNextDisplay
        ? thread.codex.fast
          ? `${baseNextDisplay} [Fast]`
          : baseNextDisplay
        : '';
      if (nextDisplay && thread.modelDisplayName !== nextDisplay) {
        thread.modelDisplayName = nextDisplay;
        dirty = true;
      }

      if (act.usage && JSON.stringify(act.usage) !== JSON.stringify(thread.usage || null)) {
        thread.usage = act.usage;
        dirty = true;
      }

      if (act.lastSummary && !stillRunning) {
        if (
          (!thread.lastSummary || thread.lastSyncedStepIndex !== act.lastStepIndex) &&
          thread.lastSummary !== act.lastSummary
        ) {
          thread.lastSummary = act.lastSummary;
          dirty = true;
        }
      } else if (thread.codex?.abnormalExit && thread.codex?.lastError && !thread.lastSummary) {
        thread.lastSummary = `[Codex 异常退出] ${thread.codex.lastError}`.slice(0, 320);
        dirty = true;
      }

      const st = statCodexEvents(thread, eventsPath);
      if (st.mtimeMs > 0) {
        const mtimeIso = new Date(st.mtimeMs).toISOString();
        if (!thread.updatedAt || mtimeIso > thread.updatedAt) {
          thread.updatedAt = mtimeIso;
          dirty = true;
        }
      }

      return {
        dirty,
        liveAct: act,
        isRunning: stillRunning && !thread.canceledAt,
      };
    },

    getMessages(thread, { pendingUserMessages = [] } = {}) {
      const catalog = readCodexModelsCatalog({ binaryPath: thread?.codex?.binaryPath || '' });
      const compactLimit = resolveCodexCompactLimit(
        thread.codex?.model || thread.resolvedModel || '',
        catalog.models,
      );
      const eventsPath = getCodexEventsPath(thread);
      const parsed = parseCodexThreadTimeline(thread, pendingUserMessages, {
        overrideEventsPath: eventsPath,
        runState: thread.runState,
        compactLimit,
      });
      return {
        stamp: parsed.stamp,
        stepCount: parsed.stepCount,
        activeActivity: parsed.activeActivity,
        items: parsed.items,
        reduced: parsed.reduced,
      };
    },

    async sendMessage({
      thread,
      deliveredText,
      userDisplayText,
      quotes = [],
      segments = [],
      deliverySegments = null,
      attachments = [],
      model = '',
      reasoningEffort = '',
      fast = null,
      workDir = '',
      settingsCodex = {},
      onStartupMeta = null,
      onDesktopUrl = null,
      onTurnExit = null,
      env = process.env,
    }) {
      // G4: fail-closed BEFORE process checks/spawn if isolated Worktree directory is gone
      const worktreeCheck = assertCodexWorktreeAvailableForFollowUp(thread, workDir);

      if (isCodexThreadProcessRunning(thread, { isPidAliveFn })) {
        throw new Error('Codex CLI thread is currently running. Stop it or wait for the current turn to finish before sending a follow-up.');
      }

      const eventsPath = getCodexEventsPath(thread);
      let sessionId = String(thread.codex?.sessionId || '').trim();
      if (!sessionId) {
        const act = peekCodexLiveActivity(thread, { overrideEventsPath: eventsPath });
        sessionId = String(act.codexSessionId || '').trim();
      }
      const canResumeSession = Boolean(sessionId);
      if (canResumeSession) {
        validateCodexSessionId(sessionId);
      }

      const configuredPath = String(settingsCodex?.binaryPath || thread.codex?.binaryPath || '').trim();
      const hasExplicitNativeBinary =
        Boolean(configuredPath) && !/Invoke-CodexTask\.ps1$/i.test(configuredPath);
      const workerScriptsDir =
        !hasCustomExecMock && !hasExplicitNativeBinary && deps.useWorkerDispatch !== false
          ? resolveWorkerScriptsFn(env)
          : '';
      const preferWorkerDispatch =
        Boolean(workerScriptsDir) && thread.codex?.backend !== 'native';
      let exeInfo = preferWorkerDispatch
        ? { found: true, binaryPath: join(workerScriptsDir, 'Invoke-CodexTask.ps1'), spawnTarget: { command: 'pwsh', argsPrefix: [] } }
        : resolveExeFn({ configuredPath, env });
      if (!exeInfo.found || !exeInfo.spawnTarget) {
        throw new Error('Codex CLI executable could not be found to resume this thread.');
      }

      const codexHome = getCodexHome(env);
      const configSummary = readCodexConfigSummary({ codexHome });
      const catalog = await resolveCodexModelsCatalog({
        codexHome,
        configSummary,
        spawnTarget: exeInfo.spawnTarget,
        binaryPath: exeInfo.binaryPath || exeInfo.spawnTarget?.sourcePath || exeInfo.spawnTarget?.command || '',
        env,
        ...(execFileFn ? { execFileFn } : {}),
      });
      const parsedSwitch = parseCodexModelAndEffort(model, reasoningEffort);
      const nextModel = parsedSwitch.model || String(thread.codex?.model || '').trim();
      const matchedModelEntry = nextModel
        ? catalog.models.find((m) => m.slug === nextModel) || null
        : null;
      const nextEffort =
        parsedSwitch.reasoningEffort ||
        (parsedSwitch.model ? matchedModelEntry?.defaultReasoningLevel || '' : '') ||
        String(thread.codex?.reasoningEffort || '').trim();

      const resolvedType = thread.threadType || (thread.worktreePath ? 'worktree' : 'readonly');
      const nextSandbox =
        resolvedType === 'readonly' || resolvedType === 'review' || !thread.worktreePath
          ? 'read-only'
          : validateCodexSandboxMode(thread.codex?.sandboxMode || 'workspace-write', 'workspace-write');

      const nextTurnSeq = Math.max(1, Number(thread.codex?.turnSeq) || 1) + 1;
      const { runDir, eventsFile, stderrFile, lastMsgFile } = getCodexTurnFiles(thread, nextTurnSeq);
      const cwd = worktreeCheck.isWorktreeThread
        ? worktreeCheck.workDir
        : (worktreeCheck.workDir || thread.worktreePath || thread.repoRoot || thread.workspacePath || process.cwd());
      const hasGitInWorkDir = Boolean(cwd && existsSync(join(cwd, '.git')));

      if (!canResumeSession && !thread.worktreePath && worktreeCheck.isWorktreeThread) {
        throw new Error('Missing isolated worktree path for fresh Codex restart.');
      }

      const staged = stageCodexAttachmentsForTurn(thread, nextTurnSeq, attachments, {
        baseRunDir: runDir,
        writeFileFn,
      });
      let persistedAttachmentsMeta = [];
      let spawned;
      const memTracker = {
        pid: 0,
        turnSeq: nextTurnSeq,
        exited: false,
        exitCode: null,
        exitSignal: '',
      };
      try {
        const normalizedSegments = normalizeMessageSegments(segments);
        const hasExplicitSegments = Array.isArray(segments) && segments.length > 0 && normalizedSegments.length > 0;
        const hasSegmentQuotes = normalizedSegments.some((s) => s.type === 'quote');
        const normalizedQuotes = hasExplicitSegments
          ? normalizeMessageQuotes(normalizedSegments.filter((s) => s.type === 'quote'))
          : normalizeMessageQuotes(quotes);
        const rawDelivered = String(deliveredText ?? '');
        const wsBlock =
          staged.workspaceFiles.length > 0 && !rawDelivered.includes('[Attached Workspace File:')
            ? formatWorkspaceFileAttachmentsBlock(staged.workspaceFiles)
            : '';
        const effectiveDelivered = wsBlock
          ? rawDelivered.trim()
            ? `${wsBlock}\n\n${rawDelivered}`
            : wsBlock
          : rawDelivered;
        const derivedSegText = hasExplicitSegments
          ? normalizedSegments
              .filter((s) => s.type === 'text')
              .map((s) => s.text)
              .join('\n')
              .trim()
          : '';
        const eventUserText =
          userDisplayText !== undefined
            ? String(userDisplayText ?? '')
            : hasExplicitSegments
              ? derivedSegText
              : rawDelivered;
        const hasAnyQuotes = normalizedQuotes.length > 0 || hasSegmentQuotes;
        const persistedSegments = hasAnyQuotes
          ? hasExplicitSegments
            ? normalizedSegments
            : [
                ...normalizedQuotes.map((q) => ({ type: 'quote', label: q.label, text: q.text })),
                ...(eventUserText.trim() ? [{ type: 'text', text: eventUserText.trim() }] : []),
              ]
          : [];

        let promptForCodex = '';
        if (hasExplicitSegments && hasSegmentQuotes) {
          const baseCodexSegs =
            Array.isArray(deliverySegments) && deliverySegments.length > 0
              ? normalizeMessageSegments(deliverySegments)
              : normalizedSegments;
          const hasWsInSegs = baseCodexSegs.some(
            (s) => s.type === 'text' && s.text.includes('[Attached Workspace File:'),
          );
          const codexSegs =
            wsBlock && !hasWsInSegs
              ? normalizeMessageSegments([{ type: 'text', text: wsBlock }, ...baseCodexSegs])
              : baseCodexSegs;
          promptForCodex = formatSegmentsAsMarkdown(codexSegs);
        } else {
          promptForCodex =
            normalizedQuotes.length > 0
              ? formatQuotesAsMarkdown(normalizedQuotes, effectiveDelivered)
              : effectiveDelivered;
        }
        if (!promptForCodex.trim() && staged.stagedPaths.length > 0) {
          promptForCodex = 'Please inspect the attached image(s).';
        }
        if (!canResumeSession) {
          // G3: Turn 1 exited/canceled before emitting thread.started -> degrade to fresh `codex exec`
          const priorEvents = loadCodexEvents(thread, { overrideEventsPath: eventsFile }).events;
          const firstInputEv = priorEvents.find(
            (ev) =>
              ev?.type === 'pt.turn_input' &&
              (ev?.text ||
                (Array.isArray(ev?.quotes) && ev.quotes.length > 0) ||
                (Array.isArray(ev?.segments) && ev.segments.some((s) => s?.type === 'quote')) ||
                (Array.isArray(ev?.attachments) && ev.attachments.length > 0)),
          );
          const firstTaskText = firstInputEv
            ? Array.isArray(firstInputEv.segments) &&
              firstInputEv.segments.some((s) => s?.type === 'quote')
              ? formatSegmentsAsMarkdown(firstInputEv.segments).trim()
              : formatQuotesAsMarkdown(firstInputEv.quotes, firstInputEv.text || '').trim()
            : '';
          if (firstTaskText && firstTaskText !== promptForCodex.trim()) {
            const MAX_RETRY_CTX_CHARS = 24000;
            let preservedTask = firstTaskText;
            if (preservedTask.length > MAX_RETRY_CTX_CHARS) {
              const headLen = 8000;
              const tailLen = 15800;
              const omitted = preservedTask.length - headLen - tailLen;
              preservedTask = `${preservedTask.slice(0, headLen).trimEnd()}\n... [omitted ${omitted} chars] ...\n${preservedTask.slice(preservedTask.length - tailLen).trimStart()}`;
            }
            promptForCodex = `${preservedTask}\n\n[Follow-up instruction]\n${promptForCodex}`;
          }
        }

        const useWorkerDispatch = preferWorkerDispatch && staged.stagedPaths.length === 0;
        if (!useWorkerDispatch && preferWorkerDispatch) {
          const nativeExeInfo = resolveExeFn({ configuredPath: hasExplicitNativeBinary ? configuredPath : '', env });
          if (!nativeExeInfo.found || !nativeExeInfo.spawnTarget) {
            throw new Error('Codex CLI executable could not be found to send image attachments.');
          }
          exeInfo = nativeExeInfo;
        }
        const nextFast = typeof fast === 'boolean' ? fast : Boolean(thread.codex?.fast ?? settingsCodex?.fast);
        persistedAttachmentsMeta = normalizeThreadAttachmentMetadata(staged.attachmentsMeta);
        const nowIso = new Date().toISOString();
        appendHostEventFn(eventsFile, {
          type: 'pt.turn_input',
          turn: nextTurnSeq,
          text: eventUserText,
          ...(normalizedQuotes.length > 0 ? { quotes: normalizedQuotes } : {}),
          ...(persistedSegments.length > 0 ? { segments: persistedSegments } : {}),
          ...(persistedAttachmentsMeta.length > 0 ? { attachments: persistedAttachmentsMeta } : {}),
          isBrief: false,
          model: nextModel,
          reasoningEffort: nextEffort,
          sandboxMode: nextSandbox,
          fast: nextFast,
          createdAt: nowIso,
        });

        const handleExitCommon = ({ code, signal, statusMeta = null }) => {
          memTracker.exited = true;
          memTracker.exitCode = code;
          memTracker.exitSignal = signal || '';
          if (activeCodexChildren.get(thread.threadId) === memTracker) {
            activeCodexChildren.delete(thread.threadId);
          }
          crossProcessExitGraceStart.delete(`${thread.threadId}:${nextTurnSeq}`);
          const endedAt = new Date().toISOString();
          const cleanByStatus = !signal && isWorkerDispatchStatusCleanSuccess(statusMeta);
          const effectiveCode =
            (code === null || code === undefined) && cleanByStatus ? 0 : code;
          const isCleanExit =
            effectiveCode !== null &&
            effectiveCode !== undefined &&
            Number(effectiveCode) === 0 &&
            !signal;
          const hasAuthoritativeResult =
            (effectiveCode !== null && effectiveCode !== undefined) || Boolean(signal) || isCleanExit;
          const curEvents = loadCodexEvents(thread, { overrideEventsPath: eventsFile }).events;
          if (
            !hasTurnExitRecorded(curEvents, nextTurnSeq) ||
            (hasAuthoritativeResult && !hasAuthoritativeTurnExitRecorded(curEvents, nextTurnSeq))
          ) {
            appendHostEventFn(eventsFile, {
              type: 'pt.turn_exit',
              turn: nextTurnSeq,
              exitCode: effectiveCode,
              signal: signal || '',
              abnormal: !isCleanExit,
              authoritative: hasAuthoritativeResult,
              endedAt,
            });
          }
          if (typeof onTurnExit === 'function') {
            Promise.resolve(
              onTurnExit({
                threadId: thread.threadId,
                turnSeq: nextTurnSeq,
                code: effectiveCode,
                signal: signal || '',
                endedAt,
                statusMeta,
              }),
            ).catch((err) => {
              try {
                process.stderr.write(
                  `[apt codex] onTurnExit failed (${thread.threadId}, turn ${nextTurnSeq}): ${err?.message || err}\n`,
                );
              } catch {
                // ignore
              }
            });
          }
        };

        if (useWorkerDispatch) {
          const promptFilePath = join(getCodexRunDir(thread), `turn-${String(nextTurnSeq).padStart(3, '0')}.prompt.md`);
          const projectDirForInvoke = String(thread.codex?.projectDir || '').trim() || cwd;
          const codexTaskName =
            String(thread.codex?.taskName || '').trim() ||
            buildWorkerDispatchTaskName(thread.threadId, thread.title || '');
          const taskKindForInvoke = normalizeWorkerDispatchTaskKind(thread.codex?.taskKind || '', {
            threadType: resolvedType,
            createWorktree: Boolean(thread.worktreePath || thread.createWorktree),
          });
          spawned = spawnWorkerDispatchFn({
            scriptsDir: workerScriptsDir,
            projectDir: projectDirForInvoke,
            codexTask: codexTaskName,
            promptText: promptForCodex,
            promptFilePath,
            eventsFilePath: eventsFile,
            stderrFilePath: stderrFile,
            lastMsgFilePath: lastMsgFile,
            taskKind: taskKindForInvoke,
            model: nextModel,
            effort: nextEffort,
            fast: nextFast,
            structuredHandoff: Boolean(thread.codex?.structuredHandoff),
            aptManagedWorktree: Boolean(thread.worktreePath && thread.codex?.worktreeTopology !== 'multi-repo'),
            createWorktree: Boolean(thread.worktreePath || thread.createWorktree),
            sessionId: canResumeSession ? sessionId : '',
            skipGitRepoCheck: !existsSync(join(projectDirForInvoke, '.git')),
            env,
            onStartupMeta: (meta) => onStartupMeta?.({ threadId: thread.threadId, turnSeq: nextTurnSeq, meta }),
            onDesktopUrl: (info) => onDesktopUrl?.({ threadId: thread.threadId, turnSeq: nextTurnSeq, ...info }),
            onExit: handleExitCommon,
          });
        } else {
          const args = canResumeSession
            ? buildCodexResumeArgs({
                sessionId,
                lastMsgFile,
                model: nextModel,
                reasoningEffort: nextEffort,
                sandboxMode: nextSandbox,
                skipGitRepoCheck: !hasGitInWorkDir,
                images: staged.stagedPaths,
              })
            : buildCodexExecArgs({
                lastMsgFile,
                model: nextModel,
                reasoningEffort: nextEffort,
                sandboxMode: nextSandbox,
                skipGitRepoCheck: !hasGitInWorkDir,
                images: staged.stagedPaths,
              });
          if (nextFast) {
            args.splice(args.length - 1, 0, '-c', 'service_tier="fast"');
          }
          spawned = spawnTurnFn({
            spawnTarget: exeInfo.spawnTarget,
            args,
            cwd,
            promptText: promptForCodex,
            eventsFilePath: eventsFile,
            stderrFilePath: stderrFile,
            env,
            onExit: handleExitCommon,
          });
        }
      } catch (sendStageErr) {
        cleanupStagedCodexFiles(staged.stagedFilesCreated);
        throw sendStageErr;
      }

      memTracker.pid = spawned.pid;
      activeCodexChildren.set(thread.threadId, memTracker);

      const effectiveNextFast = typeof fast === 'boolean' ? fast : Boolean(thread.codex?.fast ?? settingsCodex?.fast);
      const baseDisplayLabel = formatCodexModelDisplay(nextModel, nextEffort, catalog.models);
      const displayLabel = effectiveNextFast ? `${baseDisplayLabel} [Fast]` : baseDisplayLabel;

      return {
        backend: preferWorkerDispatch && staged.stagedPaths.length === 0 ? 'worker-dispatch' : 'native',
        fast: effectiveNextFast,
        sessionId,
        desktopUrl: thread.codex?.desktopUrl || buildCodexDesktopUrl(sessionId),
        pid: spawned.pid,
        pidStartedAt: spawned.pidStartedAt,
        spawnCommand: spawned.spawnCommand,
        turnSeq: nextTurnSeq,
        binaryPath: exeInfo.binaryPath,
        model: nextModel,
        modelDisplayName: displayLabel,
        resolvedModel: nextModel,
        reasoningEffort: nextEffort,
        sandboxMode: nextSandbox,
        ...(persistedAttachmentsMeta.length > 0 ? { attachments: persistedAttachmentsMeta } : {}),
      };
    },

    async cancel(thread, { killTreeFn: customKillFn = null } = {}) {
      if (!thread) return { canceled: false, alreadyIdle: true, suppressedStepIndex: -1 };
      const pid = Number(thread.codex?.pid);
      const mem = activeCodexChildren.get(thread.threadId);
      const isTrackedLive = Boolean(mem && mem.pid === pid && !mem.exited);
      const runningNow = isCodexThreadProcessRunning(thread, { isPidAliveFn });

      let killRes = { killed: false, alreadyExited: true };
      if (Number.isInteger(pid) && pid > 0 && (runningNow || isTrackedLive)) {
        const killer = customKillFn || killTreeFn;
        killRes = await killer(pid, {
          spawnCommand: thread.codex?.spawnCommand || '',
          binaryPath: thread.codex?.binaryPath || '',
          isTrackedLive,
        });
      }

      deleteCrossProcessGraceForThread(thread.threadId);
      if (mem) {
        mem.exited = true;
        mem.exitSignal = 'SIGTERM';
        activeCodexChildren.delete(thread.threadId);
      }

      const eventsPath = getCodexEventsPath(thread);
      const comp = extractCodexThreadCompletion(thread, { overrideEventsPath: eventsPath });
      const suppressedStepIndex = Math.max(
        Number.isInteger(comp.stepIndex) ? comp.stepIndex : -1,
        Number.isInteger(comp.latestUserStepIndex) ? comp.latestUserStepIndex : -1,
        Number.isInteger(comp.maxStepIndex) ? comp.maxStepIndex : -1,
      );

      return {
        canceled: Boolean(killRes.killed),
        alreadyIdle: !killRes.killed,
        suppressedStepIndex,
      };
    },

    extractCompletion(thread) {
      const catalog = readCodexModelsCatalog({ binaryPath: thread?.codex?.binaryPath || '' });
      const compactLimit = resolveCodexCompactLimit(
        thread?.codex?.model || thread?.resolvedModel || '',
        catalog.models,
      );
      return extractCodexThreadCompletion(thread, {
        overrideEventsPath: getCodexEventsPath(thread),
        compactLimit,
      });
    },

    peekActivity(thread, opts = {}) {
      const catalog = readCodexModelsCatalog({ binaryPath: thread?.codex?.binaryPath || '' });
      const compactLimit = resolveCodexCompactLimit(
        thread?.codex?.model || thread?.resolvedModel || '',
        catalog.models,
      );
      return peekCodexLiveActivity(thread, {
        overrideEventsPath: getCodexEventsPath(thread),
        runState: opts.runState || thread?.runState || '',
        compactLimit,
      });
    },

    extractUsage(thread) {
      const catalog = readCodexModelsCatalog({ binaryPath: thread?.codex?.binaryPath || '' });
      const compactLimit = resolveCodexCompactLimit(
        thread?.codex?.model || thread?.resolvedModel || '',
        catalog.models,
      );
      return extractCodexUsage(thread, {
        overrideEventsPath: getCodexEventsPath(thread),
        compactLimit,
      });
    },

    extractDuration(thread, opts = {}) {
      const fallbackCompletedAt =
        opts.fallbackCompletedAt ||
        thread?.lastCompletedAt ||
        thread?.codex?.exitedAt ||
        thread?.updatedAt ||
        '';
      return extractCodexDuration(thread, {
        overrideEventsPath: getCodexEventsPath(thread),
        fallbackCreatedAt: opts.fallbackCreatedAt ?? thread?.createdAt ?? '',
        fallbackCompletedAt,
        isRunning: Boolean(opts.isRunning),
        nowMs: opts.nowMs ?? Date.now(),
        pendingTurnStartedAt: opts.pendingTurnStartedAt ?? '',
      });
    },

    async archiveCleanup(thread) {
      if (!thread) return { ok: true, killed: false };
      deleteCrossProcessGraceForThread(thread.threadId);
      const pid = Number(thread.codex?.pid);
      const mem = activeCodexChildren.get(thread.threadId);
      const isTrackedLive = Boolean(mem && mem.pid === pid && !mem.exited);
      if (Number.isInteger(pid) && pid > 0 && (isTrackedLive || isCodexThreadProcessRunning(thread, { isPidAliveFn }))) {
        const res = await killTreeFn(pid, {
          spawnCommand: thread.codex?.spawnCommand || '',
          binaryPath: thread.codex?.binaryPath || '',
          isTrackedLive,
        });
        if (mem) {
          mem.exited = true;
          activeCodexChildren.delete(thread.threadId);
        }
        return { ok: true, killed: Boolean(res.killed) };
      }
      return { ok: true, killed: false };
    },
  };
}

export {
  probeCodexEnvironment,
  installCodexCli,
  resetCodexProbeCache,
  CODEX_INSTALL_COMMAND,
  CODEX_LOGIN_COMMAND,
} from './codex-client.mjs';
