import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import { closeStoreDb } from '../lib/db.mjs';
import { resetCodexProbeCache } from '../lib/engines/codex-client.mjs';
import {
  createCodexEngineAdapter,
  resetCodexCrossProcessGraceCache,
} from '../lib/engines/codex-engine.mjs';
import {
  extractCodexThreadCompletion,
  extractCodexUsage,
  loadCodexEvents,
  parseCodexThreadTimeline,
  peekCodexLiveActivity,
  resetCodexEventsCache,
} from '../lib/engines/codex-events.mjs';
import {
  parseWorkerStartupLine,
  readWorkerDispatchFinalMessageSafe,
  resolvePwshExe,
  spawnWorkerDispatchCodexTurn,
  syncWorkerDispatchSourceEvents,
} from '../lib/engines/codex-worker-dispatch.mjs';
import { resetLsEndpointCache, resetModelConfigCache } from '../lib/ls-client.mjs';
import {
  applySyncedThreadFieldsToFresh,
  dispatchThread,
  loadRegistry,
  mutateRegistry,
  normalizeKey,
  saveRegistry,
  sendThreadMessage,
  syncCompletionToCoordinator,
  syncThreads,
} from '../lib/store.mjs';
import { resetTranscriptCaches } from '../lib/transcript.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

function makeEnv(t, prefix = 'pt-codex-sync-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  const codexHome = join(tempRoot, '.codex');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'ANTIGRAVITY_AGENTAPI_EXE',
    'CODEX_HOME',
    'APT_CODEX_BACKEND',
    'APT_CODEX_WORKER_SCRIPTS_DIR',
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  process.env.CODEX_HOME = codexHome;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
  delete process.env.APT_CODEX_BACKEND;
  delete process.env.APT_CODEX_WORKER_SCRIPTS_DIR;
  closeStoreDb();
  resetLsEndpointCache();
  resetModelConfigCache();
  resetTranscriptCaches();
  resetCodexProbeCache();
  resetCodexEventsCache();
  resetCodexCrossProcessGraceCache();

  writeFileSync(
    join(codexHome, 'config.toml'),
    'model = "gpt-5.4"\nmodel_reasoning_effort = "medium"\n',
    'utf8',
  );
  writeFileSync(
    join(codexHome, 'models_cache.json'),
    JSON.stringify({
      models: [
        {
          slug: 'gpt-5.4',
          display_name: 'GPT-5.4',
          default_reasoning_level: 'medium',
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
          context_window: 272000,
          auto_compact_token_limit: 244800,
          visibility: 'list',
          priority: 0,
        },
      ],
    }),
    'utf8',
  );

  t.after(() => {
    closeStoreDb();
    resetLsEndpointCache();
    resetModelConfigCache();
    resetTranscriptCaches();
    resetCodexProbeCache();
    resetCodexEventsCache();
    resetCodexCrossProcessGraceCache();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir, codexHome };
}

function seedCoordinator(repoDir, coordId = 'coord-sync-1') {
  const key = normalizeKey(repoDir);
  mutateRegistry((reg) => {
    reg.coordinators[key] = {
      key,
      conversationId: coordId,
      workspacePath: repoDir,
      repoRoot: repoDir,
      title: '[Coordinator] Sync Test',
      directiveVersion: 22,
      lastStepCount: 5,
      updatedAt: new Date().toISOString(),
    };
  });
  return key;
}

function writeMockAgentApi(tempRoot, logFile) {
  const jsFile = join(tempRoot, 'mock-agentapi.mjs');
  writeFileSync(
    jsFile,
    `import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ at: new Date().toISOString(), args }) + '\\n');
process.stdout.write(JSON.stringify({ response: { sendMessage: { recipientId: 'ok' } } }));
`,
    'utf8',
  );
  if (process.platform === 'win32') {
    const cmdFile = join(tempRoot, 'mock-agentapi.cmd');
    writeFileSync(cmdFile, `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`, 'utf8');
    return cmdFile;
  }
  const shFile = join(tempRoot, 'mock-agentapi.sh');
  writeFileSync(shFile, `#!/bin/sh\nexec "${process.execPath}" "${jsFile}" "$@"\n`, 'utf8');
  return shFile;
}

function readAgentApiLog(logFile) {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function extractSentMessage(entry) {
  const args = Array.isArray(entry?.args) ? entry.args : [];
  const idx = args.indexOf('--message');
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  for (const a of args) {
    if (typeof a === 'string' && a.includes('[THREAD_COMPLETION_SYNC]')) return a;
  }
  return args.join(' ');
}

async function waitFor(predicate, { timeoutMs = 8000, intervalMs = 30, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function runHookHandler(eventName, payload, env) {
  return new Promise((resolvePromise, reject) => {
    const child = execFile(
      process.execPath,
      [join(ROOT, 'scripts', 'hook-handler.mjs'), eventName],
      { cwd: ROOT, env, timeout: 10000, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`hook-handler failed: ${err.message} stderr=${stderr}`));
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

function hasWorkingPwsh() {
  if (process.platform !== 'win32') return false;
  try {
    execFileSync(
      resolvePwshExe(),
      ['-NonInteractive', '-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'],
      { timeout: 5000, windowsHide: true, stdio: 'ignore' },
    );
    return true;
  } catch {
    return false;
  }
}

test('Scenario 1: WORKER_STARTUP space & equals formats, CODEX_DESKTOP_URL, stdout fallback, metadata persistence, and end-to-end callback delivery', async (t) => {
  const { tempRoot } = makeEnv(t, 'pt-codex-s1-');

  // 1a. Unit protocol parser checks
  const spaceParsed = parseWorkerStartupLine(
    '\uFEFFWORKER_STARTUP {"worker":"codex","runnerPid":4242,"statusFile":"D:/tmp/status.json","eventsFile":"D:/tmp/events.jsonl","worktreeUsed":true}\r',
  );
  assert.ok(spaceParsed);
  assert.equal(spaceParsed.runnerPid, 4242);
  assert.equal(spaceParsed.statusFile, 'D:/tmp/status.json');
  assert.equal(spaceParsed.eventsFile, 'D:/tmp/events.jsonl');
  assert.equal(spaceParsed.worktreeUsed, true);

  const equalsParsed = parseWorkerStartupLine(
    'WORKER_STARTUP={"runnerPid":5151,"statusFile":"D:/tmp/s2.json","eventsFile":"D:/tmp/e2.jsonl","finalFile":"D:/tmp/f2.md","worktree":{"used":false}}',
  );
  assert.ok(equalsParsed);
  assert.equal(equalsParsed.runnerPid, 5151);
  assert.equal(equalsParsed.finalFile, 'D:/tmp/f2.md');
  assert.equal(equalsParsed.worktreeUsed, false);

  assert.equal(parseWorkerStartupLine('WORKER_STARTUP not-json'), null);
  assert.equal(parseWorkerStartupLine('unrelated line'), null);

  // 1b. End-to-end dispatchThread with space-format WORKER_STARTUP + real Invoke-CodexTask.ps1 stub (when pwsh available)
  const repoDir = join(tempRoot, 'demo-repo');
  mkdirSync(repoDir, { recursive: true });
  seedCoordinator(repoDir, 'coord-s1');
  const agentApiLog = join(tempRoot, 'agentapi-s1.jsonl');
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, agentApiLog);

  if (hasWorkingPwsh()) {
    const scriptsDir = join(tempRoot, 'fake-worker-dispatch');
    const workLogsDir = join(tempRoot, 'wd-logs');
    mkdirSync(scriptsDir, { recursive: true });
    mkdirSync(workLogsDir, { recursive: true });
    const srcEvents = join(workLogsDir, 'run-1.events.jsonl');
    const srcStatus = join(workLogsDir, 'run-1.status.json');
    const srcFinal = join(workLogsDir, 'run-1.final.md');
    const sid = '019cf055-1111-4111-8111-111111111111';

    // Stub #1: emits real Invoke-CodexTask.ps1 space-format WORKER_STARTUP + CODEX_DESKTOP_URL=
    const ps1Stub = [
      'param([Parameter(ValueFromRemainingArguments=$true)]$Rest)',
      `$eventsPath = '${srcEvents.replace(/'/g, "''")}'`,
      `$statusPath = '${srcStatus.replace(/'/g, "''")}'`,
      `$finalPath = '${srcFinal.replace(/'/g, "''")}'`,
      `$sid = '${sid}'`,
      '$st = [ordered]@{ state = "running"; exitCode = $null; turnCompleted = $false; events = $eventsPath; final = $finalPath; runnerPid = $PID; sessionId = $sid; desktopUrl = "codex://threads/$sid" }',
      '[IO.File]::WriteAllText($statusPath, ($st | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))',
      `$payload = [ordered]@{ worker = "codex"; runnerPid = $PID; statusFile = $statusPath; eventsFile = $eventsPath; cwd = '${repoDir.replace(/'/g, "''")}'; worktreeUsed = $false }`,
      "[Console]::Error.WriteLine('WORKER_STARTUP ' + ($payload | ConvertTo-Json -Compress))",
      '[Console]::Error.WriteLine("CODEX_DESKTOP_URL=codex://threads/$sid")',
      '$evLines = @(',
      '  (\'{"type":"thread.started","thread_id":"\' + $sid + \'"}\'),',
      '  \'{"type":"turn.started"}\',',
      '  \'{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"### 线程总结\\nSpace-format startup parsed cleanly."}}\',',
      '  \'{"type":"turn.completed","usage":{"input_tokens":100,"output_tokens":20}}\'',
      ')',
      '[IO.File]::WriteAllText($eventsPath, ($evLines -join "`n") + "`n", [Text.UTF8Encoding]::new($false))',
      '[IO.File]::WriteAllText($finalPath, "### 线程总结`nSpace-format final report body.", [Text.UTF8Encoding]::new($false))',
      '$st.state = "finished"',
      '$st.exitCode = 0',
      '$st.turnCompleted = $true',
      '$st.finishedAt = (Get-Date).ToString("o")',
      '[IO.File]::WriteAllText($statusPath, ($st | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))',
      'exit 0',
    ].join('\n');
    writeFileSync(join(scriptsDir, 'Invoke-CodexTask.ps1'), ps1Stub, 'utf8');
    process.env.APT_CODEX_WORKER_SCRIPTS_DIR = scriptsDir;

    const dispatched = await dispatchThread({
      workspacePath: repoDir,
      coordinatorId: 'coord-s1',
      title: 'Space format startup E2E',
      taskPrompt: 'Verify real space-format WORKER_STARTUP protocol',
      createWorktree: false,
      threadType: 'review',
      engine: 'codex',
    });

    const finished = await waitFor(
      () => {
        const cur = loadRegistry({ bypassCache: true }).threads[dispatched.threadId];
        return cur?.runState === 'RUN_STATE_IDLE' && cur.pushedToCoordinatorAt ? cur : null;
      },
      { timeoutMs: 12000, label: 'space-format worker-dispatch completion & callback' },
    );

    assert.equal(finished.codex.abnormalExit, false);
    assert.equal(finished.codex.exitCode, 0);
    assert.equal(finished.codex.statusFile, srcStatus);
    assert.equal(finished.codex.sourceEventsFile, srcEvents);
    assert.equal(finished.codex.finalFile, srcFinal);
    assert.ok(finished.codex.runnerPid > 0);
    assert.equal(finished.codex.worktreeUsed, false);
    assert.equal(finished.codex.desktopUrl, `codex://threads/${sid}`);

    const { events } = loadCodexEvents(finished);
    const forwarded = events.filter((e) => e.type === 'turn.completed' || e.type === 'item.completed');
    assert.equal(forwarded.length, 2);
    for (const ev of forwarded) {
      assert.ok(ev.ptTimestamp, 'Forwarded event must have ptTimestamp');
      assert.ok(Number(ev.ptSourceOffset) > 0, 'Forwarded event must record ptSourceOffset');
    }
    const turnLastMsg = join(finished.codex.runDir, 'turn-001.last-message.md');
    assert.equal(existsSync(turnLastMsg), true, 'turn-001.last-message.md must be synced from finalFile');
    assert.match(readFileSync(turnLastMsg, 'utf8'), /Space-format final report body/);

    const apiCalls = readAgentApiLog(agentApiLog);
    assert.equal(apiCalls.length, 1);
    assert.match(extractSentMessage(apiCalls[0]), /\[THREAD_COMPLETION_SYNC\]/);
    assert.match(extractSentMessage(apiCalls[0]), /Space-format startup parsed cleanly/);

    // Stub #2: WORKER_STARTUP missing from stderr -> stdout secondary fallback (状态：/进度：/桌面直达：/最终报告：)
    const scriptsDir2 = join(tempRoot, 'fake-worker-dispatch-stdout');
    mkdirSync(scriptsDir2, { recursive: true });
    const srcEvents2 = join(workLogsDir, 'run-2.events.jsonl');
    const srcStatus2 = join(workLogsDir, 'run-2.status.json');
    const srcFinal2 = join(workLogsDir, 'run-2.final.md');
    const sid2 = '019cf055-2222-4222-8222-222222222222';
    const ps1StdoutFallback = [
      'param([Parameter(ValueFromRemainingArguments=$true)]$Rest)',
      '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
      `$eventsPath = '${srcEvents2.replace(/'/g, "''")}'`,
      `$statusPath = '${srcStatus2.replace(/'/g, "''")}'`,
      `$finalPath = '${srcFinal2.replace(/'/g, "''")}'`,
      `$sid = '${sid2}'`,
      '$st = [ordered]@{ state = "finished"; exitCode = 0; turnCompleted = $true; events = $eventsPath; final = $finalPath; runnerPid = $PID; sessionId = $sid }',
      '[IO.File]::WriteAllText($statusPath, ($st | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))',
      '[IO.File]::WriteAllText($eventsPath, \'{"type":"turn.started"}\' + "`n" + \'{"type":"turn.completed"}\' + "`n", [Text.UTF8Encoding]::new($false))',
      '[IO.File]::WriteAllText($finalPath, "Stdout fallback recovered final body.", [Text.UTF8Encoding]::new($false))',
      'Write-Output "状态：$statusPath"',
      'Write-Output "进度：$eventsPath"',
      'Write-Output "桌面直达：codex://threads/$sid"',
      'Write-Output "结束：finished，exit=0；最终报告：$finalPath"',
      'exit 0',
    ].join('\n');
    writeFileSync(join(scriptsDir2, 'Invoke-CodexTask.ps1'), ps1StdoutFallback, 'utf8');
    const runDir2 = join(tempRoot, 'apt-run-2');
    mkdirSync(runDir2, { recursive: true });
    const aptEvents2 = join(runDir2, 'events.jsonl');
    const aptStderr2 = join(runDir2, 'turn-001.stderr.log');
    const aptLastMsg2 = join(runDir2, 'turn-001.last-message.md');
    const capturedMeta = [];
    const capturedDesktop = [];
    const exitOut = await new Promise((resolveExit) => {
      spawnWorkerDispatchCodexTurn({
        scriptsDir: scriptsDir2,
        projectDir: repoDir,
        codexTask: 'stdout-fallback-test',
        promptText: 'Test stdout fallback',
        promptFilePath: join(runDir2, 'turn-001.prompt.md'),
        eventsFilePath: aptEvents2,
        stderrFilePath: aptStderr2,
        lastMsgFilePath: aptLastMsg2,
        taskKind: 'review',
        onStartupMeta: (m) => capturedMeta.push(m),
        onDesktopUrl: (d) => capturedDesktop.push(d),
        onExit: (res) => resolveExit(res),
      });
    });
    assert.equal(exitOut.code, 0);
    assert.equal(exitOut.statusMeta.statusFile, srcStatus2);
    assert.equal(exitOut.statusMeta.sourceEventsFile, srcEvents2);
    assert.equal(exitOut.statusMeta.finalFile, srcFinal2);
    assert.ok(capturedMeta.some((m) => m.statusFile === srcStatus2 && m.eventsFile === srcEvents2));
    assert.ok(capturedDesktop.some((d) => d.desktopUrl === `codex://threads/${sid2}`));
    assert.match(readFileSync(aptLastMsg2, 'utf8'), /Stdout fallback recovered final body/);
  }
});

test('Scenario 2: cross-process exit race — status.json truth beats dead-PID, 3s grace holds synthetic abnormal, and authoritative code=0 overrides polluted synthetic exit', async (t) => {
  const { tempRoot, stateDir } = makeEnv(t, 'pt-codex-s2-');
  const repoDir = join(tempRoot, 'race-repo');
  mkdirSync(repoDir, { recursive: true });
  seedCoordinator(repoDir, 'coord-s2');
  const agentApiLog = join(tempRoot, 'agentapi-s2.jsonl');
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, agentApiLog);

  const sidecarAdapter = createCodexEngineAdapter({
    isPidAlive: () => false,
  });

  // 2a. Dead PID + no in-memory child + status.json finished/exitCode=0 -> clean IDLE recovery without abnormalExit
  const tidClean = 'thr-s2-clean';
  const runDirClean = join(stateDir, 'codex-runs', tidClean);
  const evClean = join(runDirClean, 'events.jsonl');
  const wdDirClean = join(tempRoot, 'wd-clean');
  mkdirSync(runDirClean, { recursive: true });
  mkdirSync(wdDirClean, { recursive: true });
  const srcEvClean = join(wdDirClean, 'events.jsonl');
  const srcStatusClean = join(wdDirClean, 'status.json');
  const srcFinalClean = join(wdDirClean, 'final.md');
  writeFileSync(
    evClean,
    JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Run review', createdAt: '2026-12-10T01:00:00.000Z' }) + '\n',
    'utf8',
  );
  writeFileSync(
    srcEvClean,
    [
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'a1', type: 'agent_message', text: 'Clean disk truth summary.' } }),
    ].join('\n') + '\n',
    'utf8',
  );
  writeFileSync(srcFinalClean, 'Clean disk truth final report.', 'utf8');
  writeFileSync(
    srcStatusClean,
    JSON.stringify({
      state: 'finished',
      exitCode: 0,
      turnCompleted: true,
      events: srcEvClean,
      final: srcFinalClean,
      finishedAt: '2026-12-10T01:00:10.000Z',
    }),
    'utf8',
  );
  const threadClean = {
    threadId: tidClean,
    runState: 'RUN_STATE_RUNNING',
    codex: {
      backend: 'worker-dispatch',
      runDir: runDirClean,
      eventsFile: evClean,
      statusFile: srcStatusClean,
      sourceEventsFile: srcEvClean,
      finalFile: srcFinalClean,
      turnSeq: 1,
      sourceTurnSeq: 1,
      pid: 999991,
      pidStartedAt: '2026-12-10T01:00:00.000Z',
      exitedAt: '',
      exitCode: null,
      exitSignal: '',
      abnormalExit: false,
      lastError: '',
    },
  };
  const outClean = sidecarAdapter.syncStatus(threadClean, { nowMs: 1_700_000_000_000 });
  assert.equal(outClean.dirty, true);
  assert.equal(threadClean.runState, 'RUN_STATE_IDLE');
  assert.equal(threadClean.codex.abnormalExit, false);
  assert.equal(threadClean.codex.exitCode, 0);
  assert.equal(existsSync(join(runDirClean, 'turn-001.last-message.md')), true);
  const cleanEvents = loadCodexEvents(threadClean, { overrideEventsPath: evClean }).events;
  const cleanExitEv = cleanEvents.find((e) => e.type === 'pt.turn_exit' && e.turn === 1);
  assert.ok(cleanExitEv);
  assert.equal(cleanExitEv.exitCode, 0);
  assert.equal(cleanExitEv.abnormal, false);

  // 2b. Dead PID + status.json still running -> 3s in-memory grace period holds synthetic abnormalExit
  const tidGrace = 'thr-s2-grace';
  const runDirGrace = join(stateDir, 'codex-runs', tidGrace);
  const evGrace = join(runDirGrace, 'events.jsonl');
  const wdDirGrace = join(tempRoot, 'wd-grace');
  mkdirSync(runDirGrace, { recursive: true });
  mkdirSync(wdDirGrace, { recursive: true });
  const srcStatusGrace = join(wdDirGrace, 'status.json');
  writeFileSync(
    evGrace,
    JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Grace test', createdAt: '2026-12-10T01:01:00.000Z' }) + '\n',
    'utf8',
  );
  writeFileSync(srcStatusGrace, JSON.stringify({ state: 'running', exitCode: null, turnCompleted: false }), 'utf8');
  const threadGrace = {
    threadId: tidGrace,
    runState: 'RUN_STATE_RUNNING',
    codex: {
      backend: 'worker-dispatch',
      runDir: runDirGrace,
      eventsFile: evGrace,
      statusFile: srcStatusGrace,
      turnSeq: 1,
      sourceTurnSeq: 1,
      pid: 999992,
      pidStartedAt: '2026-12-10T01:01:00.000Z',
      exitedAt: '',
      exitCode: null,
      exitSignal: '',
      abnormalExit: false,
      lastError: '',
    },
  };
  const t0 = 1_700_000_100_000;
  const g1 = sidecarAdapter.syncStatus(threadGrace, { nowMs: t0, crossProcessGraceMs: 3000 });
  assert.equal(g1.awaitingCrossProcessExitGrace, true);
  assert.equal(threadGrace.runState, 'RUN_STATE_RUNNING');
  assert.equal(threadGrace.codex.abnormalExit, false);
  assert.equal(loadCodexEvents(threadGrace, { overrideEventsPath: evGrace }).events.some((e) => e.type === 'pt.turn_exit'), false);

  const g2 = sidecarAdapter.syncStatus(threadGrace, { nowMs: t0 + 2500, crossProcessGraceMs: 3000 });
  assert.equal(g2.awaitingCrossProcessExitGrace, true);
  assert.equal(threadGrace.runState, 'RUN_STATE_RUNNING');
  assert.equal(threadGrace.codex.abnormalExit, false);

  const g3 = sidecarAdapter.syncStatus(threadGrace, { nowMs: t0 + 3100, crossProcessGraceMs: 3000 });
  assert.equal(g3.awaitingCrossProcessExitGrace, undefined);
  assert.equal(threadGrace.runState, 'RUN_STATE_IDLE');
  assert.equal(threadGrace.codex.abnormalExit, true);
  const graceExitEv = loadCodexEvents(threadGrace, { overrideEventsPath: evGrace }).events.find((e) => e.type === 'pt.turn_exit');
  assert.ok(graceExitEv && graceExitEv.abnormal === true && graceExitEv.exitCode === null);

  // 2c. Polluted by earlier synthetic pt.turn_exit(exitCode: null, abnormal: true) -> MCP code=0 overrides and delivers callback
  let triggerExit = null;
  let capturedEventsPath = '';
  let capturedLastMsgPath = '';
  const dispatched = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'coord-s2',
    title: 'Authoritative override after synthetic abnormal',
    taskPrompt: 'Override synthetic abnormal exit',
    createWorktree: false,
    threadType: 'review',
    engine: 'codex',
    codexDeps: {
      resolveWorkerDispatchCodexScriptsDir: () => join(tempRoot, 'mock-wd-dir'),
      spawnWorkerDispatchCodexTurn: ({ eventsFilePath, lastMsgFilePath, onExit }) => {
        capturedEventsPath = eventsFilePath;
        capturedLastMsgPath = lastMsgFilePath;
        triggerExit = onExit;
        return { pid: 999993, pidStartedAt: new Date().toISOString(), spawnCommand: 'pwsh.exe' };
      },
    },
  });

  // Simulate early Sidecar polluting events.jsonl + SQLite with synthetic abnormal exit before MCP onExit fires
  appendFileSync(
    capturedEventsPath,
    JSON.stringify({
      type: 'pt.turn_exit',
      turn: 1,
      exitCode: null,
      signal: '',
      abnormal: true,
      synthetic: true,
      endedAt: new Date().toISOString(),
    }) + '\n',
    'utf8',
  );
  mutateRegistry((reg) => {
    const thr = reg.threads[dispatched.threadId];
    thr.runState = 'RUN_STATE_IDLE';
    thr.codex.abnormalExit = true;
    thr.codex.lastError = 'Codex CLI process exited unexpectedly without completing the turn.';
    thr.lastSummary = '[Codex 异常退出] Codex CLI process exited unexpectedly without completing the turn.';
  });
  writeFileSync(capturedLastMsgPath, '### 线程总结\nAuthoritative exit recovered cleanly.', 'utf8');

  // Now MCP receives real code=0 exit
  triggerExit({ code: 0, signal: '', statusMeta: { state: 'finished', exitCode: 0, turnCompleted: true } });

  const healed = await waitFor(
    () => {
      const cur = loadRegistry({ bypassCache: true }).threads[dispatched.threadId];
      return cur?.pushedToCoordinatorAt && cur.codex?.abnormalExit === false ? cur : null;
    },
    { timeoutMs: 8000, label: 'authoritative exit override and callback sync' },
  );
  assert.equal(healed.codex.abnormalExit, false);
  assert.equal(healed.codex.exitCode, 0);
  assert.equal(healed.codex.lastError, '');
  assert.ok(!String(healed.lastSummary || '').startsWith('[Codex 异常退出]'));

  const actAfter = peekCodexLiveActivity(healed, { overrideEventsPath: capturedEventsPath, runState: 'RUN_STATE_IDLE' });
  assert.equal(actAfter.hasTurnError, false);
  assert.equal(actAfter.turnExitCode, 0);
  const timeline = parseCodexThreadTimeline(healed, [], { overrideEventsPath: capturedEventsPath, runState: 'RUN_STATE_IDLE' });
  assert.equal(timeline.items.some((it) => it.kind === 'error'), false, 'Synthetic error item must be cleared from timeline');

  const calls = readAgentApiLog(agentApiLog);
  assert.equal(calls.length, 1);
  assert.match(extractSentMessage(calls[0]), /Authoritative exit recovered cleanly/);
});

test('Scenario 3: status.final direct fallback read and empty-body minimal completion receipt without silent skip', async (t) => {
  const { tempRoot, stateDir } = makeEnv(t, 'pt-codex-s3-');
  const repoDir = join(tempRoot, 'empty-body-repo');
  mkdirSync(repoDir, { recursive: true });
  seedCoordinator(repoDir, 'coord-s3');
  const agentApiLog = join(tempRoot, 'agentapi-s3.jsonl');
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, agentApiLog);

  // 3a. events.jsonl has no agent_message and turn-001.last-message.md is absent -> read directly from status.final
  const tidFinal = 'thr-s3-final';
  const runDirFinal = join(stateDir, 'codex-runs', tidFinal);
  const evFinal = join(runDirFinal, 'events.jsonl');
  const wdDir = join(tempRoot, 'wd-s3');
  mkdirSync(runDirFinal, { recursive: true });
  mkdirSync(wdDir, { recursive: true });
  const rawFinalPath = join(wdDir, 'run-final.md');
  const rawStatusPath = join(wdDir, 'run-status.json');
  writeFileSync(rawFinalPath, '### 线程总结\nDirect fallback read from status.final.', 'utf8');
  writeFileSync(rawStatusPath, JSON.stringify({ state: 'finished', exitCode: 0, final: rawFinalPath }), 'utf8');
  writeFileSync(
    evFinal,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Test final fallback' }),
      JSON.stringify({ type: 'pt.turn_exit', turn: 1, exitCode: 0, signal: '', abnormal: false, endedAt: '2026-12-10T02:00:00.000Z' }),
    ].join('\n') + '\n',
    'utf8',
  );
  const compFromStatus = extractCodexThreadCompletion(
    {
      threadId: tidFinal,
      codex: {
        runDir: runDirFinal,
        eventsFile: evFinal,
        statusFile: rawStatusPath,
        turnSeq: 1,
        sourceTurnSeq: 1,
        exitCode: 0,
        abnormalExit: false,
      },
    },
    { overrideEventsPath: evFinal },
  );
  assert.match(compFromStatus.fullReport, /Direct fallback read from status\.final/);
  assert.ok(compFromStatus.stepIndex >= 0);

  // Verify symlink safety check on readWorkerDispatchFinalMessageSafe (inside isolated temp dir only)
  const symlinkCandidate = join(wdDir, 'sym-final.md');
  let symlinkCreated = false;
  try {
    symlinkSync(rawFinalPath, symlinkCandidate, 'file');
    symlinkCreated = true;
  } catch {
    // Windows without Developer Mode / SeCreateSymbolicLinkPrivilege may reject symlink creation
  }
  if (symlinkCreated) {
    assert.equal(readWorkerDispatchFinalMessageSafe(symlinkCandidate), '', 'Symlink finalFile must be rejected');
  }

  // 3b. Clean exitCode=0 with completely empty body -> pushes minimal readable completion receipt once
  let triggerEmptyExit = null;
  const statusHintPath = join(wdDir, 'empty-status.json');
  const eventsHintPath = join(wdDir, 'empty-events.jsonl');
  const dispatchedEmpty = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'coord-s3',
    title: 'Clean exit empty body',
    taskPrompt: 'Produce no output',
    createWorktree: false,
    threadType: 'review',
    engine: 'codex',
    codexDeps: {
      resolveWorkerDispatchCodexScriptsDir: () => join(tempRoot, 'mock-wd-empty'),
      spawnWorkerDispatchCodexTurn: ({ onStartupMeta, onExit }) => {
        onStartupMeta?.({
          statusFile: statusHintPath,
          eventsFile: eventsHintPath,
          runnerPid: 8888,
          worktreeUsed: false,
        });
        triggerEmptyExit = onExit;
        return { pid: 999994, pidStartedAt: new Date().toISOString(), spawnCommand: 'pwsh.exe' };
      },
    },
  });

  triggerEmptyExit({ code: 0, signal: '', statusMeta: { statusFile: statusHintPath, sourceEventsFile: eventsHintPath } });

  const syncedEmpty = await waitFor(
    () => {
      const cur = loadRegistry({ bypassCache: true }).threads[dispatchedEmpty.threadId];
      return cur?.pushedToCoordinatorAt ? cur : null;
    },
    { timeoutMs: 8000, label: 'empty-body minimal completion receipt push' },
  );
  assert.equal(syncedEmpty.codex.abnormalExit, false);
  assert.equal(syncedEmpty.codex.exitCode, 0);
  const calls = readAgentApiLog(agentApiLog);
  assert.equal(calls.length, 1);
  const body = extractSentMessage(calls[0]);
  assert.match(body, /\[THREAD_COMPLETION_SYNC\]/);
  assert.match(body, /exitCode=0/);
  assert.ok(body.includes(statusHintPath), 'Minimal receipt must include statusFile hint');
  assert.ok(body.includes(eventsHintPath), 'Minimal receipt must include sourceEventsFile hint');

  // Repeat sync must deduplicate cleanly without re-sending
  const repeatRes = await syncCompletionToCoordinator({ threadId: dispatchedEmpty.threadId, force: false });
  assert.equal(repeatRes.ok, true);
  assert.equal(repeatRes.synced, false);
  assert.equal(repeatRes.reason, 'already_synced');
  assert.equal(readAgentApiLog(agentApiLog).length, 1);
});

test('Scenario 4: Sidecar independent recovery backfills sourceEventsFile idempotently without duplicate events and guards live MCP contention', async (t) => {
  const { tempRoot, stateDir } = makeEnv(t, 'pt-codex-s4-');
  const tid = 'thr-s4-idempotent';
  const runDir = join(stateDir, 'codex-runs', tid);
  const aptEvents = join(runDir, 'events.jsonl');
  const wdDir = join(tempRoot, 'wd-s4');
  mkdirSync(runDir, { recursive: true });
  mkdirSync(wdDir, { recursive: true });
  const srcEvents = join(wdDir, 'source.events.jsonl');
  const srcStatus = join(wdDir, 'source.status.json');
  const srcFinal = join(wdDir, 'source.final.md');

  writeFileSync(aptEvents, JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Test idempotency' }) + '\n', 'utf8');
  const line1 = JSON.stringify({ type: 'thread.started', thread_id: '019cf055-4444-4444-8444-444444444444' }) + '\n';
  const line2 = JSON.stringify({ type: 'turn.started' }) + '\n';
  const line3 = JSON.stringify({ type: 'item.completed', item: { id: 'm4', type: 'agent_message', text: 'Idempotent result' } }) + '\n';
  const line4 = JSON.stringify({ type: 'turn.completed' }) + '\n';
  writeFileSync(srcEvents, line1 + line2, 'utf8');

  // 4a. Initial partial forward (first 2 events forwarded by MCP)
  const r1 = syncWorkerDispatchSourceEvents({
    sourceEventsFile: srcEvents,
    targetEventsFile: aptEvents,
    startOffset: 0,
  });
  assert.equal(r1.appendedCount, 2);

  // 4b. Live process + fresh source mtime (<12s) -> Sidecar MUST NOT backfill while MCP is actively writing
  const freshNow = Date.now();
  utimesSync(aptEvents, new Date(freshNow - 500), new Date(freshNow - 500));
  appendFileSync(srcEvents, line3, 'utf8');
  utimesSync(srcEvents, new Date(freshNow), new Date(freshNow));
  const aliveAdapter = createCodexEngineAdapter({ isPidAlive: () => true });
  const liveThread = {
    threadId: tid,
    runState: 'RUN_STATE_RUNNING',
    codex: {
      backend: 'worker-dispatch',
      runDir,
      eventsFile: aptEvents,
      statusFile: srcStatus,
      sourceEventsFile: srcEvents,
      finalFile: srcFinal,
      turnSeq: 1,
      sourceTurnSeq: 1,
      pid: 999995,
      pidStartedAt: '2026-12-10T03:00:00.000Z',
      abnormalExit: false,
    },
  };
  aliveAdapter.syncStatus(liveThread, { nowMs: freshNow + 5000, staleEventsBackfillMs: 12000 });
  const afterFreshCheck = loadCodexEvents(liveThread, { overrideEventsPath: aptEvents }).events;
  assert.equal(afterFreshCheck.some((e) => e.type === 'item.completed'), false, 'Fresh source lag (<12s) must defer to live MCP tailer');

  // Once source has newer unread data lagging >=12s behind, Sidecar safely backfills line3 without duplicating line1/line2
  aliveAdapter.syncStatus(liveThread, { nowMs: freshNow + 13000, staleEventsBackfillMs: 12000 });
  const afterStaleBackfill = loadCodexEvents(liveThread, { overrideEventsPath: aptEvents }).events;
  assert.equal(afterStaleBackfill.filter((e) => e.type === 'thread.started').length, 1);
  assert.equal(afterStaleBackfill.filter((e) => e.type === 'turn.started').length, 1);
  assert.equal(afterStaleBackfill.filter((e) => e.type === 'item.completed').length, 1);

  // 4c. Process finishes and writes line4 + status.json + final.md; Sidecar runs syncStatus 3 times -> zero duplicates
  appendFileSync(srcEvents, line4, 'utf8');
  writeFileSync(srcFinal, 'Idempotent final file content.', 'utf8');
  writeFileSync(
    srcStatus,
    JSON.stringify({ state: 'finished', exitCode: 0, turnCompleted: true, events: srcEvents, final: srcFinal }),
    'utf8',
  );
  const deadAdapter = createCodexEngineAdapter({ isPidAlive: () => false });
  deadAdapter.syncStatus(liveThread, { nowMs: freshNow + 6000 });
  deadAdapter.syncStatus(liveThread, { nowMs: freshNow + 7000 });
  deadAdapter.syncStatus(liveThread, { nowMs: freshNow + 8000 });
  const finalEvents = loadCodexEvents(liveThread, { overrideEventsPath: aptEvents }).events;
  assert.equal(finalEvents.filter((e) => e.type === 'thread.started').length, 1);
  assert.equal(finalEvents.filter((e) => e.type === 'turn.started').length, 1);
  assert.equal(finalEvents.filter((e) => e.type === 'item.completed').length, 1);
  assert.equal(finalEvents.filter((e) => e.type === 'turn.completed').length, 1);
  assert.equal(liveThread.runState, 'RUN_STATE_IDLE');
  assert.equal(liveThread.codex.abnormalExit, false);

  // 4d. Legacy events.jsonl without ptSourceOffset -> dedupes existing lines by normalized signature
  const legacyApt = join(runDir, 'legacy.events.jsonl');
  const legacySrc = join(wdDir, 'legacy.source.jsonl');
  writeFileSync(
    legacyApt,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Legacy' }),
      JSON.stringify({ type: 'turn.started' }),
    ].join('\n') + '\n',
    'utf8',
  );
  writeFileSync(
    legacySrc,
    [
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'turn.completed' }),
    ].join('\n') + '\n',
    'utf8',
  );
  const legRes = syncWorkerDispatchSourceEvents({
    sourceEventsFile: legacySrc,
    targetEventsFile: legacyApt,
    startOffset: null,
  });
  assert.equal(legRes.appendedCount, 1);
  const legAll = readFileSync(legacyApt, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(legAll.filter((e) => e.type === 'turn.started').length, 1);
  assert.equal(legAll.filter((e) => e.type === 'turn.completed').length, 1);
});

test('Scenario 5: PreInvocation scalar+statSync pre-filter skips unchanged notified big transcripts and timeout budget guard protects notified_coordinator_at', async (t) => {
  const { tempRoot, appDataDir } = makeEnv(t, 'pt-codex-s5-');
  const coordConvId = 'coord-s5-hook';
  const repoKey = 'd:/repo-s5';
  const oldNotifyIso = '2026-12-09T10:00:00.000Z';
  const oldCompletedIso = '2026-12-09T09:59:50.000Z';
  const oldFileTime = new Date('2026-12-09T09:59:45.000Z');

  const threadsMap = {};
  const bigPadding = 'X'.repeat(400_000);
  // 5a. Seed 25 already-notified threads with large backdated transcripts (mtime < pushedToCoordinatorAt)
  // Deliberately include step_index=99 inside these backdated files to prove PreInvocation pre-filter skipped reading them!
  for (let i = 1; i <= 25; i++) {
    const tid = `thr-old-${String(i).padStart(3, '0')}`;
    const convId = `worker-old-${i}`;
    const logsDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const txPath = join(logsDir, 'transcript.jsonl');
    writeFileSync(
      txPath,
      [
        JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-12-09T09:50:00Z', content: bigPadding }),
        JSON.stringify({ step_index: 99, type: 'PLANNER_RESPONSE', created_at: '2026-12-09T09:59:40Z', content: `Unchanged big thread ${i}`, tool_calls: [] }),
      ].join('\n') + '\n',
      'utf8',
    );
    utimesSync(txPath, oldFileTime, oldFileTime);
    threadsMap[tid] = {
      threadId: tid,
      localId: tid,
      conversationId: convId,
      coordinatorId: coordConvId,
      workspaceKey: repoKey,
      title: `Already notified thread ${i}`,
      runState: 'RUN_STATE_IDLE',
      archived: false,
      lastSummary: `Done ${i}`,
      lastCompletedAt: oldCompletedIso,
      lastSyncedStepIndex: 10,
      pushedToCoordinatorAt: oldNotifyIso,
      notifiedCoordinatorAt: oldNotifyIso,
    };
  }

  // Plus 1 genuinely updated Round-2 thread (mtime > pushedToCoordinatorAt)
  const freshConvId = 'worker-fresh-r2';
  const freshLogs = join(appDataDir, 'brain', freshConvId, '.system_generated', 'logs');
  mkdirSync(freshLogs, { recursive: true });
  writeFileSync(
    join(freshLogs, 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 10, type: 'PLANNER_RESPONSE', created_at: '2026-12-09T09:55:00Z', content: 'Round 1 done', tool_calls: [] }),
      JSON.stringify({ step_index: 22, type: 'PLANNER_RESPONSE', created_at: '2026-12-10T01:00:00Z', content: 'Round 2 genuinely updated', tool_calls: [] }),
    ].join('\n') + '\n',
    'utf8',
  );
  threadsMap['thr-fresh-r2'] = {
    threadId: 'thr-fresh-r2',
    localId: 'thr-fresh-r2',
    conversationId: freshConvId,
    coordinatorId: coordConvId,
    workspaceKey: repoKey,
    title: 'Fresh Round-2 Thread',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    lastSummary: 'Round 2 genuinely updated',
    lastCompletedAt: oldCompletedIso,
    lastSyncedStepIndex: 10,
    pushedToCoordinatorAt: oldNotifyIso,
    notifiedCoordinatorAt: oldNotifyIso,
  };

  saveRegistry({
    seq: 26,
    coordinators: {
      [repoKey]: {
        key: repoKey,
        conversationId: coordConvId,
        title: '[Coordinator] S5',
        workspacePath: repoKey,
        repoRoot: repoKey,
        directiveVersion: 22,
        lastStepCount: 10,
      },
    },
    threads: threadsMap,
  });
  closeStoreDb();

  const baseHookEnv = {
    ...process.env,
    ANTIGRAVITY_GEMINI_DIR: join(tempRoot, '.gemini'),
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
  };

  const startedMs = Date.now();
  const preRes = await runHookHandler('PreInvocation', { conversationId: coordConvId, initialNumSteps: 11 }, baseHookEnv);
  const elapsedMs = Date.now() - startedMs;
  assert.ok(Array.isArray(preRes.injectSteps) && preRes.injectSteps.length === 1);
  const msg = preRes.injectSteps[0].systemMessage.systemMessage;
  assert.match(msg, /Fresh Round-2 Thread/);
  assert.ok(!msg.includes('Already notified thread'), 'Pre-filter must skip all 25 unchanged backdated threads');
  assert.ok(elapsedMs < 6000, `PreInvocation with 25 large unchanged threads should finish quickly (took ${elapsedMs}ms)`);

  // 5b. Timeout budget guard: when remaining budget < write reserve, stdout still emits notice but SQLite notifiedCoordinatorAt is NOT polluted
  const budgetConvId = 'worker-budget-codex';
  const budgetRunDir = join(appDataDir, 'apt', 'codex-runs', 'thr-budget-01');
  mkdirSync(budgetRunDir, { recursive: true });
  const budgetEvPath = join(budgetRunDir, 'events.jsonl');
  writeFileSync(
    budgetEvPath,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Budget guard' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'mb1', type: 'agent_message', text: 'Budget guard finished.' } }),
      JSON.stringify({ type: 'turn.completed', ptTimestamp: '2026-12-10T03:00:00.000Z' }),
    ].join('\n') + '\n',
    'utf8',
  );
  mutateRegistry((reg) => {
    reg.threads['thr-budget-01'] = {
      threadId: 'thr-budget-01',
      localId: 'thr-budget-01',
      conversationId: `codex:${budgetConvId}`,
      coordinatorId: coordConvId,
      workspaceKey: repoKey,
      engine: 'codex',
      title: 'Budget Guard Codex Thread',
      runState: 'RUN_STATE_IDLE',
      archived: false,
      lastSummary: 'Budget guard finished.',
      lastCompletedAt: '2026-12-10T03:00:00.000Z',
      pushedToCoordinatorAt: '',
      notifiedCoordinatorAt: '',
      codex: {
        runDir: budgetRunDir,
        eventsFile: budgetEvPath,
        turnSeq: 1,
        exitCode: 0,
        abnormalExit: false,
      },
    };
  });
  closeStoreDb();

  // Simulate budget near exhaustion before write reserve (budget=800ms, scanReserve=200ms, writeReserve=1000ms -> scan runs, DB mark skipped!)
  const tightBudgetEnv = {
    ...baseHookEnv,
    APT_PRE_INVOCATION_BUDGET_MS: '800',
    APT_PRE_INVOCATION_SCAN_RESERVE_MS: '200',
    APT_PRE_INVOCATION_WRITE_RESERVE_MS: '1000',
  };
  const tightRes = await runHookHandler('PreInvocation', { conversationId: coordConvId, initialNumSteps: 12 }, tightBudgetEnv);
  assert.ok(Array.isArray(tightRes.injectSteps) && tightRes.injectSteps.length === 1);
  assert.match(tightRes.injectSteps[0].systemMessage.systemMessage, /Budget Guard Codex Thread/);

  const regAfterTight = loadRegistry({ bypassCache: true });
  closeStoreDb();
  assert.equal(
    regAfterTight.threads['thr-budget-01'].notifiedCoordinatorAt || '',
    '',
    'Tight timeout budget must NOT pollute notifiedCoordinatorAt in SQLite',
  );

  // Subsequent normal-budget PreInvocation still catches it and persists notifiedCoordinatorAt cleanly
  const normalRes = await runHookHandler('PreInvocation', { conversationId: coordConvId, initialNumSteps: 13 }, baseHookEnv);
  assert.ok(Array.isArray(normalRes.injectSteps) && normalRes.injectSteps.length === 1);
  assert.match(normalRes.injectSteps[0].systemMessage.systemMessage, /Budget Guard Codex Thread/);
  const regAfterNormal = loadRegistry({ bypassCache: true });
  closeStoreDb();
  assert.ok(regAfterNormal.threads['thr-budget-01'].notifiedCoordinatorAt, 'Normal PreInvocation must persist notifiedCoordinatorAt');
});

test('Scenario 6 (P0-1): lastTargetSize init race prevents double-writes, reduceCodexEvents dedupes ptSourceOffset without doubling tokens, and UTF-8 partial-line chunking keeps exact byte offsets', async (t) => {
  const { tempRoot, stateDir } = makeEnv(t, 'pt-codex-s6-');
  const tid = 'thr-s6-dedup';
  const runDir = join(stateDir, 'codex-runs', tid);
  const aptEvents = join(runDir, 'events.jsonl');
  const wdDir = join(tempRoot, 'wd-s6');
  mkdirSync(runDir, { recursive: true });
  mkdirSync(wdDir, { recursive: true });

  // 6a. Empty source file must return real targetSizeBefore (never -1)
  writeFileSync(aptEvents, JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'P0-1 check' }) + '\n', 'utf8');
  const initialAptSize = statSync(aptEvents).size;
  const emptySrc = join(wdDir, 'empty.events.jsonl');
  writeFileSync(emptySrc, '', 'utf8');
  const emptyRes = syncWorkerDispatchSourceEvents({
    sourceEventsFile: emptySrc,
    targetEventsFile: aptEvents,
    startOffset: 0,
  });
  assert.equal(emptyRes.appendedCount, 0);
  assert.equal(emptyRes.targetSizeAfter, initialAptSize, 'Empty source file must report real targetSizeAfter, never -1');

  // 6b. Multi-byte UTF-8 Chinese characters + split trailing partial line without \n
  const utf8Src = join(wdDir, 'utf8.events.jsonl');
  const utf8Target = join(runDir, 'utf8.target.jsonl');
  writeFileSync(utf8Target, JSON.stringify({ type: 'pt.turn_input', turn: 1, text: '中文分片测试' }) + '\n', 'utf8');
  const completeLine = JSON.stringify({
    type: 'item.completed',
    item: { id: 'cn-1', type: 'agent_message', text: '第一行中文结果：一切正常' },
  }) + '\n';
  const fullSecondLine = JSON.stringify({
    type: 'item.completed',
    item: { id: 'cn-2', type: 'agent_message', text: '第二行中文结果：跨分片完整解码' },
  });
  const halfCut = Math.floor(fullSecondLine.length / 2);
  writeFileSync(utf8Src, completeLine + fullSecondLine.slice(0, halfCut), 'utf8');

  const firstChunk = syncWorkerDispatchSourceEvents({
    sourceEventsFile: utf8Src,
    targetEventsFile: utf8Target,
    startOffset: 0,
    allowIncompleteTail: false,
  });
  assert.equal(firstChunk.appendedCount, 1);
  assert.equal(firstChunk.nextOffset, Buffer.byteLength(completeLine, 'utf8'));

  // Append remaining half WITHOUT trailing newline, flush with allowIncompleteTail=true
  appendFileSync(utf8Src, fullSecondLine.slice(halfCut), 'utf8');
  const secondChunk = syncWorkerDispatchSourceEvents({
    sourceEventsFile: utf8Src,
    targetEventsFile: utf8Target,
    startOffset: firstChunk.nextOffset,
    allowIncompleteTail: true,
  });
  assert.equal(secondChunk.appendedCount, 1);
  const parsedUtf8 = readFileSync(utf8Target, 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  const cnMsgs = parsedUtf8.filter((e) => e.type === 'item.completed').map((e) => e.item.text);
  assert.deepEqual(cnMsgs, ['第一行中文结果：一切正常', '第二行中文结果：跨分片完整解码']);
  assert.equal(cnMsgs.join('').includes('\uFFFD'), false, 'UTF-8 decoding must not produce replacement chars');

  // 6c. Read-side idempotency: duplicated ptSourceOffset lines in events.jsonl must NOT double tokens or timeline items
  const dupEventsPath = join(runDir, 'dup.events.jsonl');
  const dupTurnCompleted = {
    type: 'turn.completed',
    ptTimestamp: '2026-12-10T04:00:05.000Z',
    ptSourceOffset: 512,
    usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 25 },
  };
  const dupMsg = {
    type: 'item.completed',
    ptTimestamp: '2026-12-10T04:00:04.000Z',
    ptSourceOffset: 256,
    item: { id: 'm-dup', type: 'agent_message', text: 'Only once in timeline.' },
  };
  writeFileSync(
    dupEventsPath,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Dedup tokens' }),
      JSON.stringify(dupMsg),
      JSON.stringify(dupMsg),
      JSON.stringify(dupTurnCompleted),
      JSON.stringify(dupTurnCompleted),
    ].join('\n') + '\n',
    'utf8',
  );
  const usage = extractCodexUsage({ threadId: 'thr-dup' }, { overrideEventsPath: dupEventsPath });
  assert.ok(usage);
  assert.equal(usage.inputTokens, 80, 'Uncached input tokens must not double on duplicate ptSourceOffset');
  assert.equal(usage.cacheReadTokens, 20, 'Cached tokens must not double on duplicate ptSourceOffset');
  assert.equal(usage.outputTokens, 25, 'Output tokens must not double on duplicate ptSourceOffset');
  const tl = parseCodexThreadTimeline({ threadId: 'thr-dup' }, [], { overrideEventsPath: dupEventsPath });
  assert.equal(tl.items.filter((it) => it.kind === 'assistant').length, 1);

  // 6d. Live MCP + Sidecar initial race: Sidecar writes into aptEvents after spawn initializes lastTargetSize, before MCP first flush
  if (hasWorkingPwsh()) {
    const raceScripts = join(tempRoot, 'wd-s6-race');
    const raceRun = join(tempRoot, 'run-s6-race');
    mkdirSync(raceScripts, { recursive: true });
    mkdirSync(raceRun, { recursive: true });
    const raceAptEv = join(raceRun, 'events.jsonl');
    const raceSrcEv = join(wdDir, 'race.src.events.jsonl');
    const raceSrcSt = join(wdDir, 'race.src.status.json');
    writeFileSync(raceAptEv, JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Race init' }) + '\n', 'utf8');
    const raceLines = [
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'r1', type: 'agent_message', text: 'Race message' } }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 50, output_tokens: 10 } }),
    ].join('\n') + '\n';
    writeFileSync(raceSrcEv, raceLines, 'utf8');
    writeFileSync(
      raceSrcSt,
      JSON.stringify({ state: 'finished', exitCode: 0, turnCompleted: true, events: raceSrcEv }),
      'utf8',
    );
    const ps1Race = [
      'param([Parameter(ValueFromRemainingArguments=$true)]$Rest)',
      `$eventsPath = '${raceSrcEv.replace(/'/g, "''")}'`,
      `$statusPath = '${raceSrcSt.replace(/'/g, "''")}'`,
      'Start-Sleep -Milliseconds 400',
      '$payload = [ordered]@{ worker = "codex"; runnerPid = $PID; statusFile = $statusPath; eventsFile = $eventsPath; worktreeUsed = $false }',
      "[Console]::Error.WriteLine('WORKER_STARTUP ' + ($payload | ConvertTo-Json -Compress))",
      'exit 0',
    ].join('\n');
    writeFileSync(join(raceScripts, 'Invoke-CodexTask.ps1'), ps1Race, 'utf8');

    const exitPromise = new Promise((resolveExit) => {
      spawnWorkerDispatchCodexTurn({
        scriptsDir: raceScripts,
        projectDir: tempRoot,
        codexTask: 'race-init-test',
        promptText: 'Test init race',
        promptFilePath: join(raceRun, 'turn-001.prompt.md'),
        eventsFilePath: raceAptEv,
        stderrFilePath: join(raceRun, 'turn-001.stderr.log'),
        lastMsgFilePath: join(raceRun, 'turn-001.last-message.md'),
        taskKind: 'review',
        onExit: (res) => resolveExit(res),
      });
    });

    // Simulate Sidecar proactively backfilling raceSrcEv -> raceAptEv while pwsh is sleeping BEFORE MCP's first flush!
    const sidecarBackfill = syncWorkerDispatchSourceEvents({
      sourceEventsFile: raceSrcEv,
      targetEventsFile: raceAptEv,
      startOffset: null,
    });
    assert.equal(sidecarBackfill.appendedCount, 3);

    const exitOut = await exitPromise;
    assert.equal(exitOut.code, 0);
    const allLines = readFileSync(raceAptEv, 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    assert.equal(allLines.filter((e) => e.type === 'turn.started').length, 1, 'MCP must detect external target growth and not duplicate turn.started');
    assert.equal(allLines.filter((e) => e.type === 'item.completed').length, 1, 'MCP must not duplicate item.completed');
    assert.equal(allLines.filter((e) => e.type === 'turn.completed').length, 1, 'MCP must not duplicate turn.completed');
  }
});

test('Scenario 7 (P0-2): empty-body minimal receipt closes lastSyncedStepIndex against syncThreads loops and Turn 2 empty-body clears Turn 1 summary without bodyHash collision', async (t) => {
  const { tempRoot } = makeEnv(t, 'pt-codex-s7-');
  const repoDir = join(tempRoot, 'multi-empty-repo');
  mkdirSync(repoDir, { recursive: true });
  seedCoordinator(repoDir, 'coord-s7');
  const agentApiLog = join(tempRoot, 'agentapi-s7.jsonl');
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, agentApiLog);

  let triggerTurn1Exit = null;
  let triggerTurn2Exit = null;
  const mockWdDir = join(tempRoot, 'mock-wd-s7');
  mkdirSync(mockWdDir, { recursive: true });
  writeFileSync(join(mockWdDir, 'Invoke-CodexTask.ps1'), 'exit 0\n', 'utf8');

  const dispatched = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'coord-s7',
    title: 'Multi-turn empty-body Codex',
    taskPrompt: 'Turn 1 empty body',
    createWorktree: false,
    threadType: 'review',
    engine: 'codex',
    codexDeps: {
      resolveWorkerDispatchCodexScriptsDir: () => mockWdDir,
      spawnWorkerDispatchCodexTurn: ({ onExit }) => {
        triggerTurn1Exit = onExit;
        return { pid: 999971, pidStartedAt: new Date().toISOString(), spawnCommand: 'pwsh.exe' };
      },
    },
  });

  // Turn 1 clean exit with empty body
  triggerTurn1Exit({ code: 0, signal: '', statusMeta: { state: 'finished', exitCode: 0 } });
  const afterT1 = await waitFor(
    () => {
      const cur = loadRegistry({ bypassCache: true }).threads[dispatched.threadId];
      return cur?.pushedToCoordinatorAt ? cur : null;
    },
    { timeoutMs: 8000, label: 'Turn 1 empty-body completion sync' },
  );
  const actT1 = peekCodexLiveActivity(afterT1, { runState: 'RUN_STATE_IDLE' });
  assert.ok(afterT1.lastSyncedStepIndex >= 0, 'Empty-body sync must persist non-negative lastSyncedStepIndex');
  assert.equal(afterT1.lastSyncedStepIndex, actT1.lastStepIndex, 'lastSyncedStepIndex must align with liveAct.lastStepIndex');
  const callsAfterT1 = readAgentApiLog(agentApiLog);
  assert.equal(callsAfterT1.length, 1);
  assert.match(extractSentMessage(callsAfterT1[0]), /第 1 轮/);

  // Sidecar syncThreads repeated polls MUST NOT re-push Turn 1
  await syncThreads({ workspacePath: repoDir, backgroundSideEffects: false });
  await syncThreads({ workspacePath: repoDir, backgroundSideEffects: false });
  assert.equal(readAgentApiLog(agentApiLog).length, 1, 'syncThreads must not infinitely re-enqueue empty-body completed thread');

  // Seed a realistic non-empty summary before Turn 2 follow-up to prove Turn 2 clears it and never replays Turn 1 summary
  mutateRegistry((reg) => {
    reg.threads[dispatched.threadId].lastSummary = 'Turn 1 legacy summary that must not leak into Turn 2';
  });

  const sentT2 = await sendThreadMessage({
    threadId: dispatched.threadId,
    workspacePath: repoDir,
    coordinatorId: 'coord-s7',
    message: 'Turn 2 empty follow-up',
    codexDeps: {
      resolveWorkerDispatchCodexScriptsDir: () => mockWdDir,
      isPidAlive: () => false,
      spawnWorkerDispatchCodexTurn: ({ onExit }) => {
        triggerTurn2Exit = onExit;
        return { pid: 999972, pidStartedAt: new Date().toISOString(), spawnCommand: 'pwsh.exe' };
      },
    },
  });
  assert.equal(sentT2.thread.lastSummary, '', 'Codex follow-up sendThreadMessage must clear previous turn lastSummary');
  assert.equal(sentT2.thread.codex.turnSeq, 2);

  // Turn 2 exits cleanly with empty body -> must NOT replay Turn 1 summary and must NOT collide with Turn 1 bodyHash
  triggerTurn2Exit({ code: 0, signal: '', statusMeta: { state: 'finished', exitCode: 0 } });
  const afterT2 = await waitFor(
    () => {
      const cur = loadRegistry({ bypassCache: true }).threads[dispatched.threadId];
      return cur && cur.lastSyncedStepIndex > afterT1.lastSyncedStepIndex && readAgentApiLog(agentApiLog).length >= 2
        ? cur
        : null;
    },
    { timeoutMs: 8000, label: 'Turn 2 empty-body completion callback and SQLite commit' },
  );
  const callsAfterT2 = readAgentApiLog(agentApiLog);
  assert.equal(callsAfterT2.length, 2);
  const t2Msg = extractSentMessage(callsAfterT2[1]);
  assert.match(t2Msg, /第 2 轮/, 'Turn 2 minimal receipt must include turn number');
  assert.ok(!t2Msg.includes('Turn 1 legacy summary'), 'Turn 2 must never replay Turn 1 summary');
  assert.ok(afterT2.lastSyncedStepIndex > afterT1.lastSyncedStepIndex, 'Turn 2 lastSyncedStepIndex must advance past Turn 1');
});

test('Scenario 8 (P0-3): applySyncedThreadFieldsToFresh protects authoritative Codex exit against stale synthetic abnormal and 3s-grace RUNNING snapshots', () => {
  // 8a. Stale synthetic abnormal snapshot must NOT overwrite clean lastSummary/waitingReason/bucket/codex exit fields, while backfilling additive metadata
  const freshClean = {
    threadId: 'thr-s8-a',
    engine: 'codex',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    waitingReason: '',
    lastSummary: '权威正常完成摘要',
    lastCompletedAt: '2026-12-10T04:10:00.000Z',
    updatedAt: '2026-12-10T04:10:00.000Z',
    archived: false,
    codex: {
      turnSeq: 1,
      exitedTurnSeq: 1,
      exitedAt: '2026-12-10T04:10:00.000Z',
      exitCode: 0,
      exitSignal: '',
      abnormalExit: false,
      lastError: '',
      errorKind: '',
      statusFile: '',
      sessionId: '',
    },
  };
  const staleSyntheticAbnormal = {
    threadId: 'thr-s8-a',
    engine: 'codex',
    runState: 'RUN_STATE_IDLE',
    bucket: 'waiting',
    waitingReason: 'error',
    lastSummary: '[Codex 异常退出] Codex CLI process exited unexpectedly without completing the turn.',
    updatedAt: '2026-12-10T04:10:01.000Z',
    archived: false,
    codex: {
      turnSeq: 1,
      exitedTurnSeq: 1,
      exitedAt: '2026-12-10T04:09:59.000Z',
      exitCode: null,
      exitSignal: '',
      abnormalExit: true,
      lastError: 'stale synthetic error',
      statusFile: 'D:/meta/status.json',
      sessionId: '019cf055-8888-4888-8888-888888888881',
    },
  };
  applySyncedThreadFieldsToFresh(freshClean, staleSyntheticAbnormal, '', '', 'RUN_STATE_RUNNING', '2026-12-10T04:09:50.000Z');
  assert.equal(freshClean.runState, 'RUN_STATE_IDLE');
  assert.equal(freshClean.bucket, 'idle');
  assert.equal(freshClean.waitingReason, '');
  assert.equal(freshClean.lastSummary, '权威正常完成摘要');
  assert.equal(freshClean.codex.abnormalExit, false);
  assert.equal(freshClean.codex.exitCode, 0);
  assert.equal(freshClean.codex.lastError, '');
  assert.equal(freshClean.codex.statusFile, 'D:/meta/status.json', 'Additive statusFile metadata should still backfill');
  assert.equal(freshClean.codex.sessionId, '019cf055-8888-4888-8888-888888888881');

  // 8b. Stale 3s-grace RUNNING snapshot must NOT revert same-turn authoritative IDLE + exitCode=0 back to RUNNING
  const freshExited = {
    threadId: 'thr-s8-b',
    engine: 'codex',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    waitingReason: '',
    activeTool: '',
    activeToolObj: null,
    lastSummary: '本轮已完成',
    lastCompletedAt: '2026-12-10T04:11:00.000Z',
    updatedAt: '2026-12-10T04:11:00.000Z',
    archived: false,
    duration: { totalMs: 5200, completedMs: 5200, currentTurnMs: 5200, activeRunStartedAt: null },
    codex: {
      turnSeq: 1,
      exitedTurnSeq: 1,
      exitedAt: '2026-12-10T04:11:00.000Z',
      exitCode: 0,
      exitSignal: '',
      abnormalExit: false,
      lastError: '',
      desktopUrl: '',
    },
  };
  const staleGraceRunning = {
    threadId: 'thr-s8-b',
    engine: 'codex',
    runState: 'RUN_STATE_RUNNING',
    bucket: 'working',
    waitingReason: '',
    activeTool: 'Thinking',
    activeToolObj: { category: 'thinking', target: 'Thinking' },
    lastSummary: '',
    updatedAt: '2026-12-10T04:11:01.000Z',
    archived: false,
    duration: { totalMs: 4000, completedMs: 0, currentTurnMs: 4000, activeRunStartedAt: '2026-12-10T04:10:56.000Z' },
    codex: {
      turnSeq: 1,
      exitedTurnSeq: 0,
      exitedAt: '',
      exitCode: null,
      exitSignal: '',
      abnormalExit: false,
      desktopUrl: 'codex://threads/019cf055-8888-4888-8888-888888888882',
    },
  };
  applySyncedThreadFieldsToFresh(freshExited, staleGraceRunning, '', '', 'RUN_STATE_RUNNING', '2026-12-10T04:10:55.000Z');
  assert.equal(freshExited.runState, 'RUN_STATE_IDLE', 'Stale RUNNING snapshot must not revert IDLE');
  assert.equal(freshExited.bucket, 'idle');
  assert.equal(freshExited.activeTool, '');
  assert.equal(freshExited.duration.activeRunStartedAt, null, 'Frozen completed duration must not revert to active');
  assert.equal(freshExited.codex.exitCode, 0);
  assert.equal(freshExited.codex.exitedAt, '2026-12-10T04:11:00.000Z');
  assert.equal(freshExited.codex.desktopUrl, 'codex://threads/019cf055-8888-4888-8888-888888888882');
});

test('Scenario 9 (P1-1 ~ P1-5): synthetic exit self-heal, real failure preservation, Hook budget/1s tolerance/finalFile, run-hook.cmd fallback & caret guard, stdout anchoring, and legacy sourceTurnSeq isolation', async (t) => {
  const { tempRoot, geminiDir, appDataDir, stateDir } = makeEnv(t, 'pt-codex-s9-');

  // 9a. P1-1: synthetic pt.turn_exit followed by turn.completed + authoritative exit(0) clears error & sets turnCompletedInCurrentTurn=true; real failures NEVER cleared; Sidecar heals IDLE synthetic abnormal via status.json
  const p11Dir = join(stateDir, 'codex-runs', 'thr-s9-p11');
  mkdirSync(p11Dir, { recursive: true });
  const evSyntheticThenCompleted = join(p11Dir, 'synth-then-ok.jsonl');
  writeFileSync(
    evSyntheticThenCompleted,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Late backfill test' }),
      JSON.stringify({ type: 'pt.turn_exit', turn: 1, exitCode: null, signal: '', abnormal: true, synthetic: true, endedAt: '2026-12-10T05:00:01.000Z' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'm9', type: 'agent_message', text: 'Backfilled reply' } }),
      JSON.stringify({ type: 'turn.completed', ptTimestamp: '2026-12-10T05:00:02.000Z' }),
      JSON.stringify({ type: 'pt.turn_exit', turn: 1, exitCode: 0, signal: '', abnormal: false, authoritative: true, endedAt: '2026-12-10T05:00:03.000Z' }),
    ].join('\n') + '\n',
    'utf8',
  );
  const actOk = peekCodexLiveActivity({ threadId: 'thr-s9-p11' }, { overrideEventsPath: evSyntheticThenCompleted, runState: 'RUN_STATE_IDLE' });
  assert.equal(actOk.turnCompletedInCurrentTurn, true, 'Late turn.completed after synthetic exit must set turnCompletedInCurrentTurn=true');
  assert.equal(actOk.hasTurnError, false);
  assert.equal(actOk.turnExitCode, 0);

  const evRealFailed = join(p11Dir, 'real-failed.jsonl');
  writeFileSync(
    evRealFailed,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Real failure' }),
      JSON.stringify({ type: 'turn.failed', error: { message: 'Hard model failure' } }),
      JSON.stringify({ type: 'pt.turn_exit', turn: 1, exitCode: 0, signal: '', abnormal: false, authoritative: true, endedAt: '2026-12-10T05:00:04.000Z' }),
    ].join('\n') + '\n',
    'utf8',
  );
  const actRealFail = peekCodexLiveActivity({ threadId: 'thr-s9-p11-rf' }, { overrideEventsPath: evRealFailed, runState: 'RUN_STATE_IDLE' });
  assert.equal(actRealFail.hasTurnError, true, 'Real turn.failed must NEVER be cleared by a subsequent exitCode=0');

  const evNonZero = join(p11Dir, 'nonzero-then-zero.jsonl');
  writeFileSync(
    evNonZero,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Real exit 1' }),
      JSON.stringify({ type: 'pt.turn_exit', turn: 1, exitCode: 1, signal: '', abnormal: true, endedAt: '2026-12-10T05:00:05.000Z' }),
      JSON.stringify({ type: 'pt.turn_exit', turn: 1, exitCode: 0, signal: '', abnormal: false, authoritative: true, endedAt: '2026-12-10T05:00:06.000Z' }),
    ].join('\n') + '\n',
    'utf8',
  );
  const actNonZero = peekCodexLiveActivity({ threadId: 'thr-s9-p11-nz' }, { overrideEventsPath: evNonZero, runState: 'RUN_STATE_IDLE' });
  assert.equal(actNonZero.hasTurnError, true, 'Real non-zero exitCode=1 must NEVER be cleared by exitCode=0');

  // Sidecar self-heal on IDLE thread with synthetic abnormalExit when status.json confirms finished/exitCode=0
  const healDir = join(stateDir, 'codex-runs', 'thr-s9-heal');
  const healWd = join(tempRoot, 'wd-s9-heal');
  mkdirSync(healDir, { recursive: true });
  mkdirSync(healWd, { recursive: true });
  const healEv = join(healDir, 'events.jsonl');
  const healStatus = join(healWd, 'status.json');
  const healFinal = join(healWd, 'final.md');
  writeFileSync(
    healEv,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Self-heal idle synthetic' }),
      JSON.stringify({ type: 'pt.turn_exit', turn: 1, exitCode: null, signal: '', abnormal: true, synthetic: true, endedAt: '2026-12-10T05:01:00.000Z' }),
    ].join('\n') + '\n',
    'utf8',
  );
  writeFileSync(healFinal, 'Recovered from status.json after MCP crash.', 'utf8');
  writeFileSync(
    healStatus,
    JSON.stringify({ state: 'finished', exitCode: 0, turnCompleted: true, final: healFinal, finishedAt: '2026-12-10T05:01:02.000Z' }),
    'utf8',
  );
  const idleSyntheticThread = {
    threadId: 'thr-s9-heal',
    runState: 'RUN_STATE_IDLE',
    waitingReason: 'error',
    lastSummary: '[Codex 异常退出] Codex CLI process exited unexpectedly without completing the turn.',
    codex: {
      backend: 'worker-dispatch',
      runDir: healDir,
      eventsFile: healEv,
      statusFile: healStatus,
      finalFile: healFinal,
      turnSeq: 1,
      sourceTurnSeq: 1,
      pid: 999981,
      exitedAt: '2026-12-10T05:01:00.000Z',
      exitCode: null,
      exitSignal: '',
      abnormalExit: true,
      lastError: 'stale synthetic error',
    },
  };
  const sidecarHealAdapter = createCodexEngineAdapter({ isPidAlive: () => false });
  const healOut = sidecarHealAdapter.syncStatus(idleSyntheticThread, { nowMs: Date.now() });
  assert.equal(healOut.dirty, true);
  assert.equal(idleSyntheticThread.codex.abnormalExit, false, 'Sidecar must self-heal IDLE synthetic abnormal via status.json');
  assert.equal(idleSyntheticThread.codex.exitCode, 0);
  assert.equal(idleSyntheticThread.waitingReason, '');
  assert.equal(existsSync(join(healDir, 'turn-001.last-message.md')), true);

  // 9b. P1-2: production defaults scanCutoffReserveMs > writeReserveMs, 1s tolerance, and Codex finalFile update detection
  const hookSrc = readFileSync(join(ROOT, 'scripts', 'hook-handler.mjs'), 'utf8');
  const budgetMatch = hookSrc.match(/DEFAULT_PRE_INVOCATION_BUDGET_MS\s*=\s*(\d+)/);
  const scanResMatch = hookSrc.match(/DEFAULT_PRE_INVOCATION_SCAN_RESERVE_MS\s*=\s*(\d+)/);
  const writeResMatch = hookSrc.match(/DEFAULT_PRE_INVOCATION_WRITE_RESERVE_MS\s*=\s*(\d+)/);
  assert.ok(budgetMatch && scanResMatch && writeResMatch);
  assert.equal(Number(budgetMatch[1]), 7500);
  assert.ok(Number(scanResMatch[1]) > Number(writeResMatch[1]), 'scanCutoffReserveMs must exceed writeReserveMs so scan stops before DB write cutoff');

  const coordP12 = 'coord-s9-p12';
  const repoP12 = 'd:/repo-s9-p12';
  const baseNotifyMs = Date.parse('2026-12-10T05:10:00.000Z');
  const baseNotifyIso = new Date(baseNotifyMs).toISOString();
  const baseCompletedIso = new Date(baseNotifyMs - 5000).toISOString();

  // Thread A: transcript mtime is 400ms before notifyIso (within 1s tolerance!) with new step 30 -> MUST be checked & reported
  const tolConv = 'worker-s9-tol';
  const tolLogs = join(appDataDir, 'brain', tolConv, '.system_generated', 'logs');
  mkdirSync(tolLogs, { recursive: true });
  const tolTx = join(tolLogs, 'transcript.jsonl');
  writeFileSync(
    tolTx,
    JSON.stringify({ step_index: 30, type: 'PLANNER_RESPONSE', created_at: baseNotifyIso, content: 'Within 1s tolerance update', tool_calls: [] }) + '\n',
    'utf8',
  );
  utimesSync(tolTx, new Date(baseNotifyMs - 400), new Date(baseNotifyMs - 400));

  // Thread B: Codex events.jsonl backdated 10s older than notifyIso, but finalFile freshly updated -> MUST NOT skip!
  const finalUpdDir = join(stateDir, 'codex-runs', 'thr-s9-finalupd');
  mkdirSync(finalUpdDir, { recursive: true });
  const finalUpdEv = join(finalUpdDir, 'events.jsonl');
  const finalUpdFile = join(tempRoot, 'wd-s9-finalupd.md');
  writeFileSync(
    finalUpdEv,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Old events' }),
      JSON.stringify({ type: 'pt.turn_exit', turn: 1, exitCode: 0, signal: '', abnormal: false, endedAt: baseCompletedIso }),
    ].join('\n') + '\n',
    'utf8',
  );
  utimesSync(finalUpdEv, new Date(baseNotifyMs - 10_000), new Date(baseNotifyMs - 10_000));
  writeFileSync(finalUpdFile, 'Freshly updated finalFile content.', 'utf8');
  utimesSync(finalUpdFile, new Date(baseNotifyMs + 5000), new Date(baseNotifyMs + 5000));

  saveRegistry({
    seq: 2,
    coordinators: {
      [repoP12]: {
        key: repoP12,
        conversationId: coordP12,
        title: '[Coordinator] P1-2',
        workspacePath: repoP12,
        repoRoot: repoP12,
        directiveVersion: 22,
        lastStepCount: 10,
      },
    },
    threads: {
      'thr-s9-tol': {
        threadId: 'thr-s9-tol',
        localId: 'thr-s9-tol',
        conversationId: tolConv,
        coordinatorId: coordP12,
        workspaceKey: repoP12,
        title: 'Tolerance 1s Thread',
        runState: 'RUN_STATE_IDLE',
        archived: false,
        lastSummary: 'Within 1s tolerance update',
        lastCompletedAt: baseCompletedIso,
        lastSyncedStepIndex: 10,
        pushedToCoordinatorAt: baseNotifyIso,
        notifiedCoordinatorAt: baseNotifyIso,
      },
      'thr-s9-finalupd': {
        threadId: 'thr-s9-finalupd',
        localId: 'thr-s9-finalupd',
        conversationId: 'codex:thr-s9-finalupd',
        coordinatorId: coordP12,
        workspaceKey: repoP12,
        engine: 'codex',
        title: 'Codex FinalFile Updated Thread',
        runState: 'RUN_STATE_IDLE',
        archived: false,
        lastSummary: 'Freshly updated finalFile content.',
        lastCompletedAt: baseCompletedIso,
        lastSyncedStepIndex: 0,
        pushedToCoordinatorAt: baseNotifyIso,
        notifiedCoordinatorAt: baseNotifyIso,
        codex: {
          runDir: finalUpdDir,
          eventsFile: finalUpdEv,
          finalFile: finalUpdFile,
          turnSeq: 1,
          sourceTurnSeq: 1,
          exitCode: 0,
          abnormalExit: false,
        },
      },
    },
  });
  closeStoreDb();

  const p12Res = await runHookHandler(
    'PreInvocation',
    { conversationId: coordP12, initialNumSteps: 11 },
    { ...process.env, ANTIGRAVITY_GEMINI_DIR: geminiDir, ANTIGRAVITY_APP_DATA_DIR: appDataDir },
  );
  assert.ok(Array.isArray(p12Res.injectSteps) && p12Res.injectSteps.length === 1);
  const p12Msg = p12Res.injectSteps[0].systemMessage.systemMessage;
  assert.match(p12Msg, /Tolerance 1s Thread/, '1s mtime tolerance must inspect threads within 1s of lastNotifyIso');
  assert.match(p12Msg, /Codex FinalFile Updated Thread/, 'Pre-filter must check Codex finalFile mtime');

  // 9c. P1-3 (win32): broken agy-node.cmd falls back to working runtime, and caret `^` in .cmd path is safely rejected
  if (process.platform === 'win32') {
    const brokenUserData = join(tempRoot, 'broken-agy-ud');
    const brokenBin = join(brokenUserData, 'bin');
    const validAppData = join(tempRoot, 'valid-agy-appdata');
    const validBin = join(validAppData, 'Antigravity', 'bin');
    mkdirSync(brokenBin, { recursive: true });
    mkdirSync(validBin, { recursive: true });
    writeFileSync(join(brokenBin, 'agy-node.cmd'), '@echo off\r\nexit /b 1\r\n', 'utf8');
    writeFileSync(
      join(validBin, 'agy-node.cmd'),
      `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" %*\r\n`,
      'utf8',
    );

    // Seed an un-notified completed thread so we prove fallback actually executed hook-handler.mjs (not empty fail-open `{}`)
    mutateRegistry((reg) => {
      reg.threads['thr-s9-fallback-check'] = {
        threadId: 'thr-s9-fallback-check',
        localId: 'thr-s9-fallback-check',
        conversationId: 'worker-s9-fb',
        coordinatorId: coordP12,
        workspaceKey: repoP12,
        title: 'RunHook Fallback Proof Thread',
        runState: 'RUN_STATE_IDLE',
        archived: false,
        lastSummary: 'Fallback worked!',
        lastCompletedAt: new Date(baseNotifyMs + 20_000).toISOString(),
        pushedToCoordinatorAt: '',
        notifiedCoordinatorAt: '',
      };
    });
    closeStoreDb();
    const fbLogs = join(appDataDir, 'brain', 'worker-s9-fb', '.system_generated', 'logs');
    mkdirSync(fbLogs, { recursive: true });
    writeFileSync(
      join(fbLogs, 'transcript.jsonl'),
      JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', created_at: new Date(baseNotifyMs + 20_000).toISOString(), content: 'Fallback worked!', tool_calls: [] }) + '\n',
      'utf8',
    );

    const fbEnv = buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        ANTIGRAVITY_USER_DATA_DIR: brokenUserData,
        APPDATA: validAppData,
        PATH: `${process.env.SystemRoot || 'C:\\Windows'}\\System32`,
      },
      { tempRoot },
    );
    const fbOut = spawnSync(
      'cmd.exe',
      ['/d', '/c', join(ROOT, 'scripts', 'run-hook.cmd'), 'PreInvocation'],
      {
        cwd: ROOT,
        env: fbEnv,
        input: JSON.stringify({ conversationId: coordP12, initialNumSteps: 12 }),
        encoding: 'utf8',
        windowsHide: true,
      },
    );
    assert.equal(fbOut.status, 0, fbOut.stderr);
    const fbParsed = JSON.parse(String(fbOut.stdout || '{}').trim());
    assert.ok(Array.isArray(fbParsed.injectSteps) && fbParsed.injectSteps.length === 1, 'Broken agy-node.cmd must fall back to working runtime and run hook-handler');
    assert.match(fbParsed.injectSteps[0].systemMessage.systemMessage, /RunHook Fallback Proof Thread/);

    // Caret `^` in .cmd path must be rejected without executing the shim
    const caretMarker = join(tempRoot, 'caret-executed.txt');
    const caretDir = join(tempRoot, 'dir^caret');
    const caretBin = join(caretDir, 'bin');
    mkdirSync(caretBin, { recursive: true });
    writeFileSync(join(caretBin, 'agy-node.cmd'), `@echo off\r\necho PWN>"${caretMarker}"\r\nexit /b 0\r\n`, 'utf8');
    const caretEnv = buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        ANTIGRAVITY_USER_DATA_DIR: caretDir,
        APPDATA: join(tempRoot, 'empty-appdata-caret'),
        LOCALAPPDATA: join(tempRoot, 'empty-local-caret'),
        ProgramFiles: join(tempRoot, 'empty-pf-caret'),
        'ProgramFiles(x86)': join(tempRoot, 'empty-pf86-caret'),
        NVM_SYMLINK: join(tempRoot, 'empty-nvm-caret'),
        PATH: `${process.env.SystemRoot || 'C:\\Windows'}\\System32`,
      },
      { tempRoot },
    );
    const caretOut = spawnSync(
      'cmd.exe',
      ['/d', '/c', join(ROOT, 'scripts', 'run-hook.cmd'), 'PreInvocation'],
      {
        cwd: ROOT,
        env: caretEnv,
        input: '{}',
        encoding: 'utf8',
        windowsHide: true,
      },
    );
    assert.equal(caretOut.status, 0);
    assert.equal(caretOut.stdout.trim(), '{}');
    assert.equal(existsSync(caretMarker), false, 'Caret `^` in .cmd path MUST be rejected without execution');
  }

  // 9d. P1-4: stdout noisy error lines with `最终报告：缺失` or relative paths must NOT overwrite valid paths
  if (hasWorkingPwsh()) {
    const p14Scripts = join(tempRoot, 'wd-s9-p14');
    const p14Run = join(tempRoot, 'run-s9-p14');
    mkdirSync(p14Scripts, { recursive: true });
    mkdirSync(p14Run, { recursive: true });
    const realFinalPath = join(p14Run, 'real-final.md');
    writeFileSync(realFinalPath, 'Valid anchored final report.', 'utf8');
    const ps1Noisy = [
      'param([Parameter(ValueFromRemainingArguments=$true)]$Rest)',
      '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
      'Write-Output "状态：relative-status.json"',
      'Write-Output "进度：relative-events.jsonl"',
      'Write-Output "错误：解析失败，最终报告：缺失"',
      `Write-Output "结束：finished，exit=0；最终报告：${realFinalPath.replace(/'/g, "''")}"`,
      'exit 0',
    ].join('\n');
    writeFileSync(join(p14Scripts, 'Invoke-CodexTask.ps1'), ps1Noisy, 'utf8');
    const p14Exit = await new Promise((resolveExit) => {
      spawnWorkerDispatchCodexTurn({
        scriptsDir: p14Scripts,
        projectDir: tempRoot,
        codexTask: 'p14-stdout-anchor',
        promptText: 'Test anchored stdout parsing',
        promptFilePath: join(p14Run, 'turn-001.prompt.md'),
        eventsFilePath: join(p14Run, 'events.jsonl'),
        stderrFilePath: join(p14Run, 'turn-001.stderr.log'),
        lastMsgFilePath: join(p14Run, 'turn-001.last-message.md'),
        taskKind: 'review',
        onExit: (res) => resolveExit(res),
      });
    });
    assert.equal(p14Exit.statusMeta.statusFile, '', 'Relative status path must be rejected');
    assert.equal(p14Exit.statusMeta.sourceEventsFile, '', 'Relative events path must be rejected');
    assert.equal(p14Exit.statusMeta.finalFile, realFinalPath, 'Anchored valid absolute final path must be accepted over noisy error line');
  }

  // 9e. P1-5: legacy DB record with turnSeq=2 and missing sourceTurnSeq must NOT read Turn 1 statusFile/finalFile
  const p15Dir = join(stateDir, 'codex-runs', 'thr-s9-p15');
  const p15Wd = join(tempRoot, 'wd-s9-p15');
  mkdirSync(p15Dir, { recursive: true });
  mkdirSync(p15Wd, { recursive: true });
  const p15Ev = join(p15Dir, 'events.jsonl');
  const p15T1Status = join(p15Wd, 'turn1.status.json');
  const p15T1Final = join(p15Wd, 'turn1.final.md');
  writeFileSync(p15T1Final, 'Turn 1 secret final content that MUST NOT leak to Turn 2.', 'utf8');
  writeFileSync(
    p15T1Status,
    JSON.stringify({ state: 'finished', exitCode: 0, turnCompleted: true, final: p15T1Final }),
    'utf8',
  );
  writeFileSync(
    p15Ev,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'T1' }),
      JSON.stringify({ type: 'turn.completed' }),
      JSON.stringify({ type: 'pt.turn_exit', turn: 1, exitCode: 0, signal: '', endedAt: '2026-12-10T05:20:00.000Z' }),
      JSON.stringify({ type: 'pt.turn_input', turn: 2, text: 'T2' }),
    ].join('\n') + '\n',
    'utf8',
  );
  const legacyTurn2Thread = {
    threadId: 'thr-s9-p15',
    runState: 'RUN_STATE_RUNNING',
    codex: {
      backend: 'worker-dispatch',
      runDir: p15Dir,
      eventsFile: p15Ev,
      statusFile: p15T1Status,
      finalFile: p15T1Final,
      turnSeq: 2,
      // Intentionally omit sourceTurnSeq to simulate legacy DB row
      pid: 999982,
      pidStartedAt: '2026-12-10T05:21:00.000Z',
      exitedAt: '',
      exitCode: null,
      exitSignal: '',
      abnormalExit: false,
    },
  };
  const compLegacyT2 = extractCodexThreadCompletion(legacyTurn2Thread, { overrideEventsPath: p15Ev });
  assert.equal(compLegacyT2.fullReport, '', 'Legacy turnSeq=2 without sourceTurnSeq must NOT read Turn 1 finalFile');

  const p15Adapter = createCodexEngineAdapter({ isPidAlive: () => false });
  const tStart = 1_700_000_500_000;
  const p15Sync1 = p15Adapter.syncStatus(legacyTurn2Thread, { nowMs: tStart, crossProcessGraceMs: 3000 });
  assert.equal(p15Sync1.awaitingCrossProcessExitGrace, true, 'Legacy turnSeq=2 must ignore Turn 1 finished status.json and enter grace period');
  assert.equal(legacyTurn2Thread.runState, 'RUN_STATE_RUNNING');
  assert.equal(legacyTurn2Thread.codex.exitCode, null);
});

