import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  assertCodexWorktreeAvailableForFollowUp,
  createCodexEngineAdapter,
} from '../lib/engines/codex-engine.mjs';
import {
  extractCodexThreadCompletion,
  loadCodexEvents,
  resetCodexEventsCache,
} from '../lib/engines/codex-events.mjs';
import {
  buildCodexDesktopUrl,
  buildWorkerDispatchInvokeArgs,
  formatWorkerDispatchErrorBanner,
  normalizeWorkerDispatchTaskKind,
} from '../lib/engines/codex-worker-dispatch.mjs';
import { closeStoreDb } from '../lib/db.mjs';
import { resetLsEndpointCache } from '../lib/ls-client.mjs';
import {
  buildWorkerPrompt,
  getEffectiveSettings,
  getThreadDetail,
  loadRegistry,
  resolveAppLocale,
  saveRegistry,
  saveSettings,
} from '../lib/store.mjs';
import {
  buildCoordinatorReport,
  DEFAULT_COORDINATOR_REPORT_MAX_CHARS,
  extractCoordinatorMetricsFromSteps,
  extractCoordinatorTelemetry,
  parseThreadTranscript,
  resetTranscriptCaches,
  scanPendingBackgroundTasks,
} from '../lib/transcript.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

function runHook(eventName, payload, env) {
  return new Promise((resolvePromise, reject) => {
    const child = execFile(
      process.execPath,
      [join(ROOT, 'scripts', 'hook-handler.mjs'), eventName],
      { cwd: ROOT, env, timeout: 10000, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`hook failed: ${err.message} stderr=${stderr}`));
          return;
        }
        try {
          resolvePromise(JSON.parse(String(stdout || '{}').trim() || '{}'));
        } catch (parseErr) {
          reject(new Error(`invalid hook stdout: ${stdout} (${parseErr.message})`));
        }
      },
    );
    child.stdin.end(JSON.stringify(payload));
  });
}

test('A1 & UI defaults: app.js bounds getWorkspaceUris (#38), defaults zh-CN, collapses trace boxes, and exposes Codex & coordinator telemetry UI', () => {
  const appJs = readFileSync(join(ROOT, 'sidecars', 'threads', 'app.js'), 'utf8');
  const html = readFileSync(join(ROOT, 'sidecars', 'threads', 'index.html'), 'utf8');
  assert.match(appJs, /WORKSPACE_URIS_TIMEOUT_MS\s*=\s*3500/);
  assert.match(appJs, /async function readInitialWorkspaceUrisWithTimeout\(/);
  assert.match(appJs, /applyLocale\('zh-CN'\)/);
  assert.match(appJs, /const shouldOpen = openTraceIds\.has\(it\.id\);/);
  const onWsIdx = appJs.indexOf('window.sidecar.onWorkspaceChange(');
  const readWsIdx = appJs.indexOf('await readInitialWorkspaceUrisWithTimeout(');
  assert.ok(onWsIdx > 0 && readWsIdx > onWsIdx, 'onWorkspaceChange must register before readInitialWorkspaceUrisWithTimeout');
  assert.ok(html.includes('id="btn-open-codex-desktop"'));
  assert.ok(html.includes('id="f-codex-fast"'));
  assert.ok(html.includes('id="set-codex-fast"'));
  assert.ok(html.includes('id="goal-coord-usage"'));
  assert.match(appJs, /function renderCoordinatorUsageHtml\(/);
  assert.match(appJs, /function isThreadDefaultOpen\(th\)\s*\{[\s\S]*?th\.bucket === 'working' \|\| th\.bucket === 'waiting'[\s\S]*?return false;\s*\}/);
  assert.match(appJs, /function isThreadCardOpen\(th\)\s*\{[\s\S]*?if \(threadOpenState\.has\(th\.threadId\)\)[\s\S]*?return isThreadDefaultOpen\(th\);\s*\}/);
  assert.match(appJs, /if \(action === 'open-primary'\)\s*\{\s*e\.stopPropagation\?\.\(\);\s*popoutThreadToMain\(/);
  assert.match(appJs, /if \(row && row\.dataset\?\.tid\)\s*\{\s*popoutThreadToMain\(row\.dataset\.tid\);/);
  assert.match(appJs, /popoutThreadToMain\(card\.dataset\.thCard\);/);
});

test('8e88d3e: server restart task notice clears pending background tasks in scanPendingBackgroundTasks & parseThreadTranscript', () => {
  const steps = [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-30T01:00:00Z',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'mvn test', toolSummary: 'Run Maven tests' } }],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      created_at: '2026-11-30T01:00:02Z',
      content: 'Tool is running as a background task with task id: conv-r/task-10',
    },
  ];
  assert.equal(scanPendingBackgroundTasks(steps, 0).length, 1);

  const withRestart = [
    ...steps,
    {
      step_index: 3,
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-11-30T01:02:00Z',
      content: 'The following background tasks were stopped due to a server restart: conv-r/task-10',
    },
  ];
  assert.equal(scanPendingBackgroundTasks(withRestart, 0).length, 0);

  const tmpRoot = mkdtempSync(join(tmpdir(), 'apt-restart-'));
  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  try {
    const convId = 'conv-restart-ui-1';
    const logsDir = join(tmpRoot, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      withRestart.map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8',
    );
    process.env.ANTIGRAVITY_APP_DATA_DIR = tmpRoot;
    resetLsEndpointCache();
    const parsed = parseThreadTranscript(convId);
    const trace = parsed.items.find((it) => it.kind === 'trace');
    assert.ok(trace);
    const cmdEntry = trace.entries.find((e) => e.kind === 'tool');
    assert.equal(cmdEntry.running, false);
    assert.equal(cmdEntry.done, true);
  } finally {
    if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
    resetLsEndpointCache();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('B2/B4: PreInvocation throttles lastStepCount writes, catches Round 2+ follow-up completions by lastSyncedStepIndex, and reminds compacted worktree workers', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'apt-hook-b2b4-'));
  const appData = join(tmpRoot, 'antigravity');
  const stateDir = join(appData, 'apt');
  const coordConvId = 'coord-conv-b2b4';
  const workerConvId = 'worker-conv-b2b4';
  const logsDir = join(appData, 'brain', workerConvId, '.system_generated', 'logs');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(logsDir, { recursive: true });

  const writeTranscript = (steps) => {
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      steps.map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8',
    );
  };

  writeTranscript([
    { step_index: 1, type: 'USER_INPUT', created_at: '2026-11-30T01:00:00Z', content: 'Round 1' },
    { step_index: 10, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T01:01:00Z', content: '### 线程总结\nRound 1 done.', tool_calls: [] },
    { step_index: 15, type: 'USER_INPUT', created_at: '2026-11-30T01:05:00Z', content: 'Round 2 follow-up' },
    { step_index: 25, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T01:06:00Z', content: '### 线程总结\nRound 2 completed after Stop hook failed.', tool_calls: [] },
  ]);

  const initialReg = {
    seq: 1,
    coordinators: {
      'd:/repo-b2b4': {
        key: 'd:/repo-b2b4',
        conversationId: coordConvId,
        title: '[Coordinator] test',
        workspacePath: 'd:/repo-b2b4',
        repoRoot: 'd:/repo-b2b4',
        directiveVersion: 22,
        lastStepCount: 10,
      },
    },
    threads: {
      'thr-001': {
        threadId: 'thr-001',
        localId: 'thr-001',
        conversationId: workerConvId,
        coordinatorId: coordConvId,
        workspaceKey: 'd:/repo-b2b4',
        title: 'Multi-round worker',
        branch: 'thread/thr-001',
        worktreePath: 'd:/repo-b2b4-wt',
        repoRoot: 'd:/repo-b2b4',
        runState: 'RUN_STATE_IDLE',
        archived: false,
        lastSummary: 'Round 2 completed after Stop hook failed.',
        lastCompletedAt: '2026-11-30T01:06:00Z',
        lastSyncedStepIndex: 10,
        pushedToCoordinatorAt: '2026-11-30T01:01:05Z',
        notifiedCoordinatorAt: '2026-11-30T01:01:05Z',
        lastStepCount: 25,
      },
    },
  };
  const prevGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const env = {
    ...process.env,
    ANTIGRAVITY_GEMINI_DIR: tmpRoot,
    ANTIGRAVITY_APP_DATA_DIR: appData,
  };

  try {
    process.env.ANTIGRAVITY_GEMINI_DIR = tmpRoot;
    process.env.ANTIGRAVITY_APP_DATA_DIR = appData;
    resetLsEndpointCache();
    saveRegistry(initialReg);
    closeStoreDb();

    // 1. Round 2 completion (step 25 > lastSyncedStepIndex 10) MUST be caught by PreInvocation
    const res1 = await runHook(
      'PreInvocation',
      { conversationId: coordConvId, initialNumSteps: 11 },
      env,
    );
    assert.ok(Array.isArray(res1.injectSteps) && res1.injectSteps.length === 1);
    assert.match(res1.injectSteps[0].systemMessage.systemMessage, /Multi-round worker/);

    const regAfter1 = loadRegistry({ bypassCache: true });
    closeStoreDb();
    assert.equal(regAfter1.threads['thr-001'].notifiedStepIndex, 25);
    assert.equal(regAfter1.coordinators['d:/repo-b2b4'].lastStepCount, 11);

    // 2. Next turn at step 13 (+2 < +6) should NOT re-inject Round 2 and should throttle lastStepCount write
    const res2 = await runHook(
      'PreInvocation',
      { conversationId: coordConvId, initialNumSteps: 13 },
      env,
    );
    assert.equal(res2.injectSteps, undefined);
    const regAfter2 = loadRegistry({ bypassCache: true });
    closeStoreDb();
    assert.equal(regAfter2.coordinators['d:/repo-b2b4'].lastStepCount, 11);

    // 3. Step 17 (+6 >= +6) SHOULD checkpoint lastStepCount
    const res3 = await runHook(
      'PreInvocation',
      { conversationId: coordConvId, initialNumSteps: 17 },
      env,
    );
    assert.equal(res3.injectSteps, undefined);
    const regAfter3 = loadRegistry({ bypassCache: true });
    closeStoreDb();
    assert.equal(regAfter3.coordinators['d:/repo-b2b4'].lastStepCount, 17);

    // 4. Compacted worktree worker (step 3 < 25) gets isolation + agy-fs.mjs reminder
    const resWorker = await runHook(
      'PreInvocation',
      { conversationId: workerConvId, initialNumSteps: 3 },
      env,
    );
    assert.ok(Array.isArray(resWorker.injectSteps) && resWorker.injectSteps.length === 1);
    const reminder = resWorker.injectSteps[0].systemMessage.systemMessage;
    assert.match(reminder, /Worker Thread Isolation Reminder/);
    assert.match(reminder, /d:\/repo-b2b4-wt/);
    assert.match(reminder, /agy-fs\.mjs/);
  } finally {
    closeStoreDb();
    if (prevGemini === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
    else process.env.ANTIGRAVITY_GEMINI_DIR = prevGemini;
    if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
    resetLsEndpointCache();
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('edit-integrity-guard, zh-CN default, 6500 summary preservation & getThreadDetail(includeFullReport)', async () => {
  const agentsMd = readFileSync(join(ROOT, 'rules', 'AGENTS.md'), 'utf8');
  assert.match(agentsMd, /agy-fs\.mjs/);

  const zhPrompt = buildWorkerPrompt({
    threadId: 'thr-001',
    localId: 'thr-001',
    title: '修复报表',
    taskPrompt: '请修复导出',
    worktreePath: 'D:/wt/thr-001',
    repoRoot: 'D:/repo',
    branch: 'thread/thr-001',
    baseRef: 'main',
  });
  assert.match(zhPrompt, /agy-fs\.mjs/);

  const enPrompt = buildWorkerPrompt({
    threadId: 'thr-002',
    localId: 'thr-002',
    title: 'Fix report',
    taskPrompt: 'Please fix export',
    worktreePath: 'D:/wt/thr-002',
    repoRoot: 'D:/repo',
    branch: 'thread/thr-002',
    baseRef: 'main',
  });
  assert.match(enPrompt, /agy-fs\.mjs/);

  assert.equal(DEFAULT_COORDINATOR_REPORT_MAX_CHARS, 6500);
  const longBody = 'A'.repeat(7500) + '\n\n### 线程总结\n- 根因已定位\n- 已验证通过';
  const report = buildCoordinatorReport(longBody);
  assert.ok(report.includes('### 线程总结'));
  assert.ok(report.includes('已验证通过'));
  assert.ok(report.includes('includeFullReport: true'));

  const tmpRoot = mkdtempSync(join(tmpdir(), 'apt-locale-report-'));
  const appData = join(tmpRoot, 'antigravity');
  mkdirSync(join(tmpRoot, 'config'), { recursive: true });
  mkdirSync(join(appData, 'apt'), { recursive: true });
  writeFileSync(join(tmpRoot, 'config', 'config.json'), JSON.stringify({ userSettings: {} }), 'utf8');

  const prevGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  try {
    process.env.ANTIGRAVITY_GEMINI_DIR = tmpRoot;
    process.env.ANTIGRAVITY_APP_DATA_DIR = appData;
    resetLsEndpointCache();
    assert.equal(resolveAppLocale(), 'zh-CN');

    const convId = 'conv-full-report-1';
    const logsDir = join(appData, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      JSON.stringify({
        step_index: 9,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-30T02:00:00Z',
        content: longBody,
        tool_calls: [],
      }) + '\n',
      'utf8',
    );

    const reg = loadRegistry({ bypassCache: true });
    reg.threads['thr-099'] = {
      threadId: 'thr-099',
      localId: 'thr-099',
      conversationId: convId,
      coordinatorId: 'coord-99',
      workspaceKey: 'd:/proj-99',
      title: 'Long report thread',
      runState: 'RUN_STATE_IDLE',
      archived: true,
      createdAt: '2026-11-30T01:50:00Z',
      updatedAt: '2026-11-30T02:00:00Z',
    };
    saveRegistry(reg);

    const fullDetail = await getThreadDetail({ threadId: 'thr-099', includeFullReport: true });
    assert.equal(fullDetail.fullReport, longBody);
    assert.equal(fullDetail.fullReportStepIndex, 9);
    assert.equal(fullDetail.fullReportLength, longBody.length);
    assert.equal(fullDetail.fullReportTruncated, false);

    const clippedDetail = await getThreadDetail({ threadId: 'thr-099', includeFullReport: true, maxReportChars: 100 });
    assert.equal(clippedDetail.fullReportTruncated, true);
    assert.ok(clippedDetail.fullReport.includes('maxReportChars=100'));
  } finally {
    if (prevGemini === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
    else process.env.ANTIGRAVITY_GEMINI_DIR = prevGemini;
    if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
    closeStoreDb();
    resetLsEndpointCache();
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Scheme 2 Codex backend: Invoke-CodexTask args, multi-repo worktree guard, legacy runs events, Desktop URL, and Fast settings', async () => {
  assert.equal(
    buildCodexDesktopUrl('019d0000-1111-7222-8333-444455556666'),
    'codex://threads/019d0000-1111-7222-8333-444455556666',
  );
  assert.equal(buildCodexDesktopUrl('not-a-uuid; calc.exe'), '');
  assert.match(formatWorkerDispatchErrorBanner('active_writer', 'lock busy'), /Codex Desktop/);
  assert.equal(normalizeWorkerDispatchTaskKind('', { threadType: 'review' }), 'review');
  assert.equal(normalizeWorkerDispatchTaskKind('plan', { threadType: 'readonly' }), 'plan');

  const multiRepoArgs = buildWorkerDispatchInvokeArgs({
    invokeScript: 'C:/scripts/Invoke-CodexTask.ps1',
    projectDir: 'D:/dev/code/fms269',
    codexTask: 'codex-thr-001',
    promptFile: 'C:/tmp/p.md',
    taskKind: 'implement',
    model: 'gpt-5.4',
    effort: 'xhigh',
    fast: true,
    aptManagedWorktree: false,
    createWorktree: true,
    skipGitRepoCheck: true,
  });
  assert.ok(multiRepoArgs.includes('-Mode') && multiRepoArgs.includes('yolo'));
  assert.ok(multiRepoArgs.includes('-WorktreeMode') && multiRepoArgs.includes('auto'));
  assert.ok(multiRepoArgs.includes('-Fast'));
  assert.ok(multiRepoArgs.includes('-SkipGitRepoCheck'));

  const singleRepoArgs = buildWorkerDispatchInvokeArgs({
    invokeScript: 'C:/scripts/Invoke-CodexTask.ps1',
    projectDir: 'D:/wt/thr-002',
    codexTask: 'codex-thr-002',
    promptFile: 'C:/tmp/p.md',
    taskKind: 'implement',
    aptManagedWorktree: true,
    createWorktree: true,
  });
  assert.ok(singleRepoArgs.includes('-NoWorktree'));
  assert.ok(!singleRepoArgs.includes('-WorktreeMode'));

  const reviewArgs = buildWorkerDispatchInvokeArgs({
    invokeScript: 'C:/scripts/Invoke-CodexTask.ps1',
    projectDir: 'D:/dev/code/fms269',
    codexTask: 'codex-thr-003',
    promptFile: 'C:/tmp/p.md',
    taskKind: 'review',
  });
  assert.ok(reviewArgs.includes('read-only') && reviewArgs.includes('off'));

  const tmpRoot = mkdtempSync(join(tmpdir(), 'apt-codex-s2-'));
  const appData = join(tmpRoot, 'antigravity');
  const multiRepoWt = join(tmpRoot, 'fms269', 'work', 'alpha', 'worktrees', 'codex-thr-10');
  mkdirSync(join(appData, 'apt'), { recursive: true });
  mkdirSync(multiRepoWt, { recursive: true });

  const prevGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  try {
    process.env.ANTIGRAVITY_GEMINI_DIR = tmpRoot;
    process.env.ANTIGRAVITY_APP_DATA_DIR = appData;
    resetLsEndpointCache();
    resetCodexEventsCache();

    // Multi-repo worktree without root .git is allowed when worktreeTopology === 'multi-repo'
    const wtCheck = assertCodexWorktreeAvailableForFollowUp({
      threadType: 'worktree',
      worktreePath: multiRepoWt,
      repoRoot: join(tmpRoot, 'fms269'),
      codex: { worktreeTopology: 'multi-repo' },
    });
    assert.equal(wtCheck.isWorktreeThread, true);

    // Legacy migrated project-threads Codex runs[] read-only compatibility
    const legacyEventsPath = join(tmpRoot, 'legacy-run-1.events.jsonl');
    writeFileSync(
      legacyEventsPath,
      [
        JSON.stringify({ type: 'thread.started', thread_id: '019d1111-2222-7333-8444-555566667777' }),
        JSON.stringify({
          type: 'item.completed',
          item: { id: 'msg-1', type: 'agent_message', text: '### Thread Summary\nLegacy Codex report preserved.' },
        }),
        JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 50 } }),
      ].join('\n') + '\n',
      'utf8',
    );
    const legacyThread = {
      threadId: 'thr-041',
      engine: 'codex',
      codex: {
        eventsFile: join(tmpRoot, 'does-not-exist-canonical.jsonl'),
        runs: [
          {
            round: 1,
            userMessage: 'Inspect legacy repo',
            eventsFile: legacyEventsPath,
            state: 'finished',
            exitCode: 0,
            startedAt: '2026-11-28T14:00:00Z',
            finishedAt: '2026-11-28T14:05:00Z',
          },
        ],
      },
    };
    const loaded = loadCodexEvents(legacyThread);
    assert.ok(loaded.events.length >= 4);
    const comp = extractCodexThreadCompletion(legacyThread);
    assert.match(comp.rawFullText, /Legacy Codex report preserved/);

    // Adapter uses worker-dispatch when resolveWorkerDispatchCodexScriptsDir returns a scripts dir
    let capturedSpawnOpts = null;
    const adapter = createCodexEngineAdapter({
      resolveWorkerDispatchCodexScriptsDir: () => join(tmpRoot, 'fake-scripts'),
      spawnWorkerDispatchCodexTurn: (opts) => {
        capturedSpawnOpts = opts;
        return { pid: 43210, pidStartedAt: '2026-11-30T03:00:00Z', spawnCommand: 'pwsh.exe' };
      },
    });
    const dispatchRes = await adapter.dispatch({
      threadId: 'thr-s2-1',
      title: 'Fix multi-repo',
      threadType: 'worktree',
      createWorktree: true,
      aptManagedWorktree: false,
      workDir: join(tmpRoot, 'fms269'),
      isGitRepo: false,
      fullPrompt: 'Do task',
      fast: true,
    });
    assert.equal(dispatchRes.codex.backend, 'worker-dispatch');
    assert.equal(dispatchRes.codex.fast, true);
    assert.match(dispatchRes.modelDisplayName, /\[Fast\]/);
    assert.equal(capturedSpawnOpts.fast, true);
    assert.equal(capturedSpawnOpts.aptManagedWorktree, false);

    // Settings codex.fast persistence
    await saveSettings({ scope: 'global', codex: { fast: true, worktreeSandboxMode: 'workspace-write' } });
    const eff = await getEffectiveSettings({});
    assert.equal(eff.codex.fast, true);
  } finally {
    if (prevGemini === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
    else process.env.ANTIGRAVITY_GEMINI_DIR = prevGemini;
    if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
    closeStoreDb();
    resetLsEndpointCache();
    resetCodexEventsCache();
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('No-schedule polling rule is enforced across AGENTS.md, SKILL.md, and hook-handler.mjs', () => {
  const agentsMd = readFileSync(join(ROOT, 'rules', 'AGENTS.md'), 'utf8');
  const skillMd = readFileSync(join(ROOT, 'skills', 'coord', 'SKILL.md'), 'utf8');
  const hookJs = readFileSync(join(ROOT, 'scripts', 'hook-handler.mjs'), 'utf8');
  assert.match(agentsMd, /No `schedule` Polling for Worker Threads/);
  assert.match(agentsMd, /\[THREAD_COMPLETION_SYNC\]/);
  assert.match(skillMd, /schedule.*list_threads|严禁.*schedule/);
  assert.match(hookJs, /NEVER use `schedule` to poll worker threads.*list_threads/);
  // No silent auto-archive on read-only research/review threads
  assert.match(agentsMd, /read-only.*`createWorktree: false`.*NOT.*silently auto-archive/i);
  assert.match(skillMd, /Read-only.*`createWorktree: false`.*NOT.*silently auto-archive/i);
  assert.match(hookJs, /Read-only.*createWorktree: false.*NOT.*silently auto-archive/i);
});

test('Coordinator session telemetry extracts M-tokens, compaction, total steps, and avg TPS from transcript & SessionMonitor JSON, and renders cleanly on goal card', () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'apt-coord-telemetry-'));
  const appData = join(tmpRoot, 'antigravity');
  const convId = 'coord-telemetry-test-01';
  const logsDir = join(appData, 'brain', convId, '.system_generated', 'logs');
  const tpsDir = join(tmpRoot, 'tmp', 'tps', 'sessions');
  mkdirSync(logsDir, { recursive: true });
  mkdirSync(tpsDir, { recursive: true });

  const steps = [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-01T00:00:00.000Z', content: 'start' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-01T00:00:10.000Z',
      model: 'gemini-4-neon-medium',
      input_tokens: 120000,
      cache_read_tokens: 380000,
      output_tokens: 600,
    },
    { step_index: 2, type: 'CHECKPOINT', created_at: '2026-12-01T00:00:15.000Z' },
    {
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-01T00:00:25.000Z',
      model: 'gemini-4-neon-medium',
      input_tokens: 40000,
      cache_read_tokens: 260000,
      output_tokens: 400,
    },
  ];
  const txPath = join(logsDir, 'transcript.jsonl');
  writeFileSync(txPath, steps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');

  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  try {
    process.env.ANTIGRAVITY_APP_DATA_DIR = appData;
    resetTranscriptCaches();

    // 1. Offline transcript-only mode
    const stepMetrics = extractCoordinatorMetricsFromSteps(steps);
    assert.equal(stepMetrics.totalTokens, 801000);
    assert.equal(stepMetrics.contextTokens, 300000);
    assert.equal(stepMetrics.compactCount, 1);
    assert.equal(stepMetrics.totalSteps, 6);
    assert.equal(stepMetrics.plannerSteps, 2);
    assert.equal(stepMetrics.avgTps, 50);

    const offline = extractCoordinatorTelemetry(convId, { geminiDir: '' });
    assert.equal(offline.source, 'transcript');
    assert.equal(offline.totalTokens, 801000);
    assert.equal(offline.compactLimit, 512000);
    assert.equal(offline.compactPercent, 59);
    assert.equal(offline.compactCount, 1);
    assert.equal(offline.totalSteps, 6);
    assert.equal(offline.plannerSteps, 2);
    assert.equal(offline.avgTps, 50);

    // 2. Combined SessionMonitor (agy-tps-monitor) + transcript mode
    writeFileSync(
      join(tpsDir, `${convId}.json`),
      JSON.stringify({
        conversationId: convId,
        avgTps: 63.4,
        tpsMode: 'decode',
        stepCount: 42,
        lastTpsStepIdx: 119,
        totalTokens: 52173525,
        totalInputTokens: 4350339,
        totalOutputTokens: 236182,
        totalCacheReadTokens: 47587004,
        compactionStats: { count: 2 },
        contextStats: {
          currentTokens: 420000,
          compactionThresholdTokens: 512000,
          lastStepIndex: 119,
        },
      }),
      'utf8',
    );

    const enriched = extractCoordinatorTelemetry(convId, { geminiDir: tmpRoot });
    assert.equal(enriched.source, 'tps');
    assert.equal(enriched.totalTokens, 52173525);
    assert.equal(enriched.contextTokens, 420000);
    assert.equal(enriched.compactLimit, 512000);
    assert.equal(enriched.compactPercent, 82);
    assert.equal(enriched.compactCount, 2);
    assert.equal(enriched.totalSteps, 120);
    assert.equal(enriched.plannerSteps, 42);
    assert.equal(enriched.avgTps, 63.4);
    assert.equal(enriched.tpsMode, 'decode');

    // 3. UI renderer verification via VM (zh-CN / zh-TW / en, zero middle-dot)
    const appSource = readFileSync(join(ROOT, 'sidecars', 'threads', 'app.js'), 'utf8');
    const extractFn = (name) => {
      const start = appSource.indexOf(`function ${name}(`);
      assert.notEqual(start, -1, `missing ${name}`);
      const bodyStart = appSource.indexOf('{', appSource.indexOf(')', start));
      let depth = 0;
      for (let i = bodyStart; i < appSource.length; i++) {
        if (appSource[i] === '{') depth++;
        else if (appSource[i] === '}') {
          depth--;
          if (depth === 0) return appSource.slice(start, i + 1);
        }
      }
      throw new Error(`unclosed ${name}`);
    };
    const i18nStart = appSource.indexOf('const I18N = {');
    let depth = 0;
    let inBrace = false;
    let i18nEnd = -1;
    for (let i = i18nStart; i < appSource.length; i++) {
      if (appSource[i] === '{') {
        depth++;
        inBrace = true;
      } else if (appSource[i] === '}') {
        depth--;
        if (inBrace && depth === 0) {
          i18nEnd = i + 1;
          break;
        }
      }
    }
    const ctx = {};
    vm.runInNewContext(
      `
      ${appSource.slice(i18nStart, i18nEnd)};
      let curLocale = 'zh-CN';
      const L = () => I18N[curLocale] || I18N.en;
      const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      ${extractFn('formatTokenCount')}
      ${extractFn('formatTokenMillions')}
      ${extractFn('renderCoordinatorUsageHtml')}
      this.setLocale = (loc) => { curLocale = loc; };
      this.formatTokenMillions = formatTokenMillions;
      this.renderCoordinatorUsageHtml = renderCoordinatorUsageHtml;
      `,
      ctx,
    );
    assert.equal(ctx.formatTokenMillions(52173525), '52.17M');
    assert.equal(ctx.formatTokenMillions(5000), '0.0050M');
    assert.equal(ctx.renderCoordinatorUsageHtml(null), '');

    ctx.setLocale('zh-CN');
    const zhHtml = ctx.renderCoordinatorUsageHtml({ usage: enriched });
    assert.match(zhHtml, /52\.17M/);
    assert.match(zhHtml, /420K \/ 512K \(82%\)/);
    assert.match(zhHtml, /class="warn" style="width:82%"/);
    assert.match(zhHtml, /2 次压缩/);
    assert.match(zhHtml, /总步数.*120/);
    assert.match(zhHtml, /平均TPS.*63\.4 tok\/s/);
    assert.equal(zhHtml.includes('·'), false, 'Coordinator usage row must never contain middle dot');

    ctx.setLocale('en');
    const enHtml = ctx.renderCoordinatorUsageHtml({ usage: enriched });
    assert.match(enHtml, /52\.17M/);
    assert.match(enHtml, /2 compacts/);
    assert.match(enHtml, /Steps.*120/);
    assert.match(enHtml, /Avg TPS.*63\.4 tok\/s/);
    assert.equal(enHtml.includes('·'), false);
  } finally {
    if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
    resetTranscriptCaches();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v2.3.1 local launcher & idle backoff: run-mcp.cmd boots MCP via agy-node and main.mjs throttles idle completion sync to 30s', () => {
  const mcpCfg = JSON.parse(readFileSync(join(ROOT, 'mcp_config.json'), 'utf8'));
  assert.equal(mcpCfg.mcpServers.coordinator.command, 'cmd.exe');
  assert.deepEqual(mcpCfg.mcpServers.coordinator.args, ['/d', '/c', '${PLUGIN_ROOT}/scripts/run-mcp.cmd']);
  const runMcp = readFileSync(join(ROOT, 'scripts', 'run-mcp.cmd'), 'utf8');
  assert.match(runMcp, /node:sqlite/);
  assert.match(runMcp, /agy-node\.cmd/);
  const mainSrc = readFileSync(join(ROOT, 'sidecars', 'threads', 'main.mjs'), 'utf8');
  assert.match(mainSrc, /COMPLETION_SYNC_IDLE_BACKOFF_MS\s*=\s*30_000/);
  assert.match(mainSrc, /hasAnyRunningThreadsInDb\(\)/);
  assert.match(mainSrc, /skipGitInspect:\s*true/);

  const mcpSrc = readFileSync(join(ROOT, 'mcp', 'server.mjs'), 'utf8');
  const enumMatches = [...mcpSrc.matchAll(/reasoningEffort:\s*\{[\s\S]*?enum:\s*(\[[^\]]+\])/g)];
  assert.equal(enumMatches.length, 2, 'Expected reasoningEffort enum on dispatch_thread and send_thread_message');
  for (const m of enumMatches) {
    assert.match(m[1], /'max'/);
    assert.match(m[1], /'ultra'/);
  }
  const maxArgs = buildWorkerDispatchInvokeArgs({
    invokeScript: 'C:/scripts/Invoke-CodexTask.ps1',
    projectDir: 'D:/dev/code/fms269',
    codexTask: 'codex-thr-max',
    promptFile: 'C:/tmp/p.md',
    taskKind: 'review',
    model: 'gpt-6.2-astra',
    effort: 'max',
    fast: true,
    createWorktree: false,
  });
  assert.ok(maxArgs.includes('-Effort') && maxArgs[maxArgs.indexOf('-Effort') + 1] === 'max');
  assert.ok(maxArgs.includes('-Fast'));
});
