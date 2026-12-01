import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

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
  parseThreadTranscript,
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

test('A1 & UI defaults: app.js bounds getWorkspaceUris, defaults zh-CN, collapses trace boxes, and exposes Codex desktop/fast UI', () => {
  const appJs = readFileSync(join(ROOT, 'sidecars', 'threads', 'app.js'), 'utf8');
  const html = readFileSync(join(ROOT, 'sidecars', 'threads', 'index.html'), 'utf8');
  assert.match(appJs, /INITIAL_WORKSPACE_TIMEOUT_MS\s*=\s*800/);
  assert.match(appJs, /applyLocale\('zh-CN'\)/);
  assert.match(appJs, /const shouldOpen = openTraceIds\.has\(it\.id\);/);
  const onWsIdx = appJs.indexOf('window.sidecar.onWorkspaceChange(');
  const getWsIdx = appJs.indexOf('window.sidecar.getWorkspaceUris()');
  assert.ok(onWsIdx > 0 && getWsIdx > onWsIdx, 'onWorkspaceChange must register before getWorkspaceUris race');
  assert.ok(html.includes('id="btn-open-codex-desktop"'));
  assert.ok(html.includes('id="f-codex-fast"'));
  assert.ok(html.includes('id="set-codex-fast"'));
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
        directiveVersion: 19,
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
  writeFileSync(join(stateDir, 'registry.json'), JSON.stringify(initialReg, null, 2), 'utf8');

  const env = {
    ...process.env,
    ANTIGRAVITY_GEMINI_DIR: tmpRoot,
    ANTIGRAVITY_APP_DATA_DIR: appData,
  };

  try {
    // 1. Round 2 completion (step 25 > lastSyncedStepIndex 10) MUST be caught by PreInvocation
    const res1 = await runHook(
      'PreInvocation',
      { conversationId: coordConvId, initialNumSteps: 11 },
      env,
    );
    assert.ok(Array.isArray(res1.injectSteps) && res1.injectSteps.length === 1);
    assert.match(res1.injectSteps[0].systemMessage.systemMessage, /Multi-round worker/);

    const regAfter1 = JSON.parse(readFileSync(join(stateDir, 'registry.json'), 'utf8'));
    assert.equal(regAfter1.threads['thr-001'].notifiedStepIndex, 25);
    assert.equal(regAfter1.coordinators['d:/repo-b2b4'].lastStepCount, 11);

    // 2. Next turn at step 13 (+2 < +6) should NOT re-inject Round 2 and should throttle lastStepCount write
    const res2 = await runHook(
      'PreInvocation',
      { conversationId: coordConvId, initialNumSteps: 13 },
      env,
    );
    assert.equal(res2.injectSteps, undefined);
    const regAfter2 = JSON.parse(readFileSync(join(stateDir, 'registry.json'), 'utf8'));
    assert.equal(regAfter2.coordinators['d:/repo-b2b4'].lastStepCount, 11);

    // 3. Step 17 (+6 >= +6) SHOULD checkpoint lastStepCount
    const res3 = await runHook(
      'PreInvocation',
      { conversationId: coordConvId, initialNumSteps: 17 },
      env,
    );
    assert.equal(res3.injectSteps, undefined);
    const regAfter3 = JSON.parse(readFileSync(join(stateDir, 'registry.json'), 'utf8'));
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
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('edit-integrity-guard, no-schedule-polling rule, zh-CN default, 6500 summary preservation & getThreadDetail(includeFullReport)', async () => {
  const agentsMd = readFileSync(join(ROOT, 'rules', 'AGENTS.md'), 'utf8');
  const skillMd = readFileSync(join(ROOT, 'skills', 'coord', 'SKILL.md'), 'utf8');
  const hookJs = readFileSync(join(ROOT, 'scripts', 'hook-handler.mjs'), 'utf8');
  assert.match(agentsMd, /agy-fs\.mjs/);
  assert.match(agentsMd, /No `schedule` Polling for Worker Threads/);
  assert.match(skillMd, /No `schedule` Polling/);
  assert.match(hookJs, /NEVER use `schedule` to poll worker threads/);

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
    resetLsEndpointCache();
    rmSync(tmpRoot, { recursive: true, force: true });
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
    resetLsEndpointCache();
    resetCodexEventsCache();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
