import assert from 'node:assert/strict';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import vm from 'node:vm';

const REPO_ROOT = resolve(import.meta.dirname, '..');

function makeTempEnv() {
  const root = mkdtempSync(join(tmpdir(), 'apt-reports-test-'));
  const geminiDir = join(root, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  const workspaceDir = join(root, 'workspace');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(appDataDir, 'brain'), { recursive: true });
  mkdirSync(join(workspaceDir, 'work', 'alpha'), { recursive: true });
  mkdirSync(join(workspaceDir, 'docs'), { recursive: true });
  return { root, geminiDir, appDataDir, stateDir, workspaceDir };
}

function writeTranscript(appDataDir, convId, entries = []) {
  const logsDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const txPath = join(logsDir, 'transcript.jsonl');
  const content = entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : '');
  writeFileSync(txPath, content, 'utf8');
  return txPath;
}

describe('APT v2.6.0 Reports Discovery & Coordinator Recent Reports', () => {
  const tempRoots = [];
  const origAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const origGemini = process.env.ANTIGRAVITY_GEMINI_DIR;

  afterEach(async () => {
    try {
      const { closeStoreDb } = await import('../lib/db.mjs');
      closeStoreDb();
    } catch {
      // ignore
    }
    try {
      const { resetReportsIndexCaches } = await import('../lib/reports-index.mjs');
      resetReportsIndexCaches();
    } catch {
      // ignore
    }
    if (origAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = origAppData;
    if (origGemini === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
    else process.env.ANTIGRAVITY_GEMINI_DIR = origGemini;
    for (const r of tempRoots.splice(0)) {
      rmSync(r, { recursive: true, force: true });
    }
  });

  it('extracts written/agy-fs/artifact/codex/Confluence reports, filters noise, caches, and budgets cold scans', async () => {
    const env = makeTempEnv();
    tempRoots.push(env.root);
    process.env.ANTIGRAVITY_APP_DATA_DIR = env.appDataDir;
    process.env.ANTIGRAVITY_GEMINI_DIR = env.geminiDir;

    const { collectProjectReports, getThreadReports, resetReportsIndexCaches } = await import(
      '../lib/reports-index.mjs'
    );
    resetReportsIndexCaches();

    // Create real report files & noise files
    const md1 = join(env.workspaceDir, 'work', 'alpha', 'verify_report_20261209.md');
    const md2 = join(env.workspaceDir, 'docs', 'architecture_diff.md');
    const skillNoise = join(env.workspaceDir, 'SKILL.md');
    writeFileSync(md1, '# M1 Verify Report\nAll checks passed.\n', 'utf8');
    writeFileSync(md2, '# Arch Diff\nSummary.\n', 'utf8');
    writeFileSync(skillNoise, '# Skill\n', 'utf8');

    // Thread 1 (Antigravity active): agy-fs write + artifact + scratch noise + Confluence URL + Jira noise
    const conv1 = '11111111-1111-4111-8111-111111111111';
    const artDir = join(env.appDataDir, 'brain', conv1);
    mkdirSync(join(artDir, 'scratch'), { recursive: true });
    writeFileSync(join(artDir, 'analysis_artifact.md'), '# Artifact Report\n', 'utf8');
    writeFileSync(join(artDir, 'scratch', 'report_part1.md'), '# Scratch Noise\n', 'utf8');
    writeTranscript(env.appDataDir, conv1, [
      {
        type: 'PLANNER_RESPONSE',
        step_index: 5,
        created_at: '2026-12-09T06:00:00Z',
        tool_calls: [
          {
            name: 'run_command',
            args: {
              CommandLine: `node agy-fs.mjs apply --stdin {"ops":[{"op":"write","path":"${md1.replace(/\\/g, '/')}","content":"# ok"}]}`,
            },
          },
          {
            name: 'write_file',
            args: {
              Path: join(artDir, 'scratch', 'report_part1.md'),
            },
          },
          {
            name: 'write_file',
            args: {
              Path: skillNoise,
            },
          },
        ],
        content:
          '已输出报告 [M1 验收报告](work/alpha/verify_report_20261209.md) 并更新 Wiki https://wiki.example.com/pages/viewpage.action?pageId=98765 ，关联单 https://jira.example.com/browse/PDSTDTTA-15301 ，虚构示例 docs/nonexistent_demo.md。',
      },
    ]);

    // Thread 2 (Archived Codex historical thread): final.md + cited workspace report
    const codexDir = join(env.stateDir, 'codex-runs', 'run-hist-1');
    mkdirSync(codexDir, { recursive: true });
    const codexFinal = join(codexDir, 'run.final.md');
    writeFileSync(codexFinal, '# Codex Review\nReviewed docs/architecture_diff.md\n', 'utf8');

    const th1 = {
      threadId: 'th-1',
      localId: 'thr-001',
      title: 'M1 Verify',
      conversationId: conv1,
      workspacePath: env.workspaceDir,
      archived: false,
      engine: 'antigravity',
      taskId: 'tk-1',
      taskLocalId: 'tsk-001',
      updatedAt: '2026-12-09T06:05:00Z',
    };
    const th2 = {
      threadId: 'th-2',
      localId: 'thr-002',
      title: 'Historical Codex Review',
      conversationId: 'codex:run-hist-1',
      workspacePath: env.workspaceDir,
      archived: true,
      engine: 'codex',
      taskId: 'tk-1',
      taskLocalId: 'tsk-001',
      updatedAt: '2026-12-08T10:00:00Z',
      codex: {
        lastMessagePath: codexFinal,
        lastAssistantSnippet: `See ${md2.replace(/\\/g, '/')}`,
      },
    };
    const tasks = [{ taskKey: 'tk-1', localId: 'tsk-001', title: 'Full Scene Verify', status: 'active' }];

    // Cold scan with budget = 1 (scans th1, skips th2)
    const batch1 = collectProjectReports({
      threads: [th1, th2],
      tasks,
      baseDir: env.workspaceDir,
      maxColdScans: 1,
    });
    assert.equal(batch1.coldScanned, 1);
    assert.equal(batch1.skippedUncached, 1);
    assert.equal(batch1.hasMoreUnscanned, true);
    const titles1 = batch1.items.map((x) => x.fileName || x.url || x.title);
    assert.ok(titles1.some((s) => s.includes('verify_report_20261209.md')));
    assert.ok(titles1.some((s) => s.includes('analysis_artifact.md')));
    assert.ok(titles1.some((s) => s.includes('pageId=98765')));
    assert.ok(!titles1.some((s) => s.includes('report_part1.md')), 'scratch file must be excluded');
    assert.ok(!titles1.some((s) => s.includes('SKILL.md')), 'SKILL.md must be excluded');
    assert.ok(!titles1.some((s) => s.includes('PDSTDTTA-15301')), 'Jira browse URL must be excluded');
    assert.ok(!titles1.some((s) => s.includes('nonexistent_demo.md')), 'non-existent cited file must be excluded');

    // Batch 2 scans remaining th2 (now th1 hits cache -> coldScanned === 1)
    const batch2 = collectProjectReports({
      threads: [th1, th2],
      tasks,
      baseDir: env.workspaceDir,
      maxColdScans: 10,
    });
    assert.equal(batch2.coldScanned, 1);
    assert.equal(batch2.skippedUncached, 0);
    assert.equal(batch2.hasMoreUnscanned, false);
    assert.ok(batch2.items.some((x) => (x.fileName || '') === 'architecture_diff.md'));

    // Reload from persistent cache on disk -> coldScanned === 0!
    resetReportsIndexCaches();
    const warm = collectProjectReports({
      threads: [th1, th2],
      tasks,
      baseDir: env.workspaceDir,
      maxColdScans: 10,
    });
    assert.equal(warm.coldScanned, 0);
    assert.equal(warm.total, batch2.total);
    assert.ok(getThreadReports(th1, { baseDir: env.workspaceDir, cacheOnly: true }).length >= 3);
  });

  it('enforces safe report file reading boundaries (allows valid md, blocks traversal/sensitive/ext/outside/symlink)', async () => {
    const env = makeTempEnv();
    tempRoots.push(env.root);
    process.env.ANTIGRAVITY_APP_DATA_DIR = env.appDataDir;
    process.env.ANTIGRAVITY_GEMINI_DIR = env.geminiDir;

    const { readSafeReportFileContent } = await import('../lib/reports-index.mjs');

    const okFile = join(env.workspaceDir, 'work', 'alpha', 'ok.md');
    const envSecret = join(env.workspaceDir, '.env');
    const jsFile = join(env.workspaceDir, 'app.js');
    const outsideDir = mkdtempSync(join(tmpdir(), 'apt-outside-'));
    tempRoots.push(outsideDir);
    const outsideMd = join(outsideDir, 'leak.md');
    writeFileSync(okFile, '# Valid Report\nHello', 'utf8');
    writeFileSync(envSecret, 'SECRET=123\n', 'utf8');
    writeFileSync(jsFile, 'console.log(1);\n', 'utf8');
    writeFileSync(outsideMd, '# Outside\n', 'utf8');

    const okRes = readSafeReportFileContent({
      targetPath: okFile,
      workspacePath: env.workspaceDir,
      repoRoot: env.workspaceDir,
    });
    assert.equal(okRes.ok, true);
    assert.match(okRes.content, /Valid Report/);

    assert.throws(
      () => readSafeReportFileContent({ targetPath: envSecret, workspacePath: env.workspaceDir }),
      (e) => e.code === 'forbidden',
    );
    assert.throws(
      () => readSafeReportFileContent({ targetPath: jsFile, workspacePath: env.workspaceDir }),
      (e) => e.code === 'forbidden',
    );
    assert.throws(
      () => readSafeReportFileContent({ targetPath: outsideMd, workspacePath: env.workspaceDir }),
      (e) => e.code === 'forbidden',
    );
    assert.throws(
      () =>
        readSafeReportFileContent({
          targetPath: '../../etc/passwd',
          workspacePath: env.workspaceDir,
        }),
      (e) => e.code === 'forbidden' || e.code === 'not_found',
    );

    const linkPath = join(env.workspaceDir, 'work', 'alpha', 'sym.md');
    try {
      symlinkSync(outsideMd, linkPath);
      assert.throws(
        () => readSafeReportFileContent({ targetPath: linkPath, workspacePath: env.workspaceDir }),
        (e) => e.code === 'forbidden',
      );
    } catch {
      // Symlink creation may require privilege on some Windows setups; skip symlink assertion if OS denies creation
    }
  });

  it('incrementally indexes active + retired Coordinators, filters steering acks, and splits multi-card turns', async () => {
    const env = makeTempEnv();
    tempRoots.push(env.root);
    process.env.ANTIGRAVITY_APP_DATA_DIR = env.appDataDir;
    process.env.ANTIGRAVITY_GEMINI_DIR = env.geminiDir;

    const {
      getActiveCoordinatorReportSummary,
      queryCoordinatorReports,
      resetReportsIndexCaches,
    } = await import('../lib/reports-index.mjs');
    resetReportsIndexCaches();

    const activeCoord = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const retiredCoord = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const reportMd = join(env.workspaceDir, 'work', 'alpha', 'm1_done.md');
    writeFileSync(reportMd, '# M1 Done\n', 'utf8');

    // Retired Coordinator had a historical completion report for thr-148
    writeTranscript(env.appDataDir, retiredCoord, [
      {
        type: 'USER_INPUT',
        step_index: 10,
        created_at: '2026-12-03T10:00:00Z',
        content: '[THREAD_COMPLETION_SYNC] thr-148 finished',
      },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 11,
        created_at: '2026-12-03T10:01:00Z',
        content: '> **✅ [thr-148] Codex 增量复核已完成**\n\n结论：零阻塞问题，建议直接合入主干。',
      },
    ]);

    // Active Coordinator has a multi-card completion turn + a short steering ack that MUST be filtered
    const activeTx = writeTranscript(env.appDataDir, activeCoord, [
      {
        type: 'USER_INPUT',
        step_index: 20,
        created_at: '2026-12-09T06:10:00Z',
        content: '[THREAD_COMPLETION_SYNC] thr-387 and thr-388 finished',
      },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 21,
        created_at: '2026-12-09T06:11:00Z',
        content: [
          '> **✅ [thr-387] 压测方案已收口（tsk-051）**',
          '详情见 `work/alpha/m1_done.md`。',
          '',
          '---',
          '',
          '> **✅ [thr-388] M1 实机验收已完成（tsk-051）**',
          '核心结论：4 项基线全部通过。',
        ].join('\n'),
      },
      {
        type: 'USER_INPUT',
        step_index: 22,
        created_at: '2026-12-09T06:12:00Z',
        content: '暂停一下 thr-388',
      },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 23,
        created_at: '2026-12-09T06:12:05Z',
        content: '收到，我马上通知正在运行的 thr-388 立即暂停并停服。',
      },
    ]);

    const sum1 = getActiveCoordinatorReportSummary(activeCoord, { baseDir: env.workspaceDir });
    assert.equal(sum1.reportCount, 1, 'should capture the completion turn and filter out the short steering ack');
    assert.ok(sum1.latestByThread.has('thr-387'));
    assert.ok(sum1.latestByThread.has('thr-388'));
    assert.match(sum1.latestByThread.get('thr-387').markdown, /thr-387/);
    assert.doesNotMatch(sum1.latestByThread.get('thr-387').markdown, /M1 实机验收已完成/);
    assert.match(sum1.latestByThread.get('thr-388').markdown, /M1 实机验收已完成/);
    assert.doesNotMatch(sum1.latestByThread.get('thr-388').markdown, /压测方案已收口/);
    assert.deepEqual(sum1.latestReport.mentionedThreads, ['thr-387', 'thr-388']);

    // Append a new report incrementally to active transcript
    appendFileSync(
      activeTx,
      JSON.stringify({
        type: 'USER_INPUT',
        step_index: 24,
        created_at: '2026-12-09T06:20:00Z',
        content: '[THREAD_COMPLETION_SYNC] thr-390 finished',
      }) +
        '\n' +
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 25,
          created_at: '2026-12-09T06:21:00Z',
          content: '> **✅ [thr-390] MES v35 差异调研已完成**\n\n核心结论：已梳理 5 处接口差异。',
        }) +
        '\n',
      'utf8',
    );
    const sum2 = getActiveCoordinatorReportSummary(activeCoord, { baseDir: env.workspaceDir });
    assert.equal(sum2.reportCount, 2, 'incremental byte-offset tail read should pick up new report');
    assert.match(sum2.latestReport.headline, /thr-390/);

    // Query historical retired thread thr-148 across active + retired Coordinators
    const histRes = queryCoordinatorReports({
      activeCoordId: activeCoord,
      historicalCoordIds: [retiredCoord],
      includeRetired: true,
      threadLocalId: 'thr-148',
      baseDir: env.workspaceDir,
    });
    assert.equal(histRes.total, 1);
    assert.equal(histRes.items[0].isRetired, true);
    assert.match(histRes.items[0].markdown, /零阻塞问题/);
  });

  it('integrates end-to-end with SQLite store: snapshot enrichment, auto-merged View D task docs, and retired thread brief recall', async () => {
    const env = makeTempEnv();
    tempRoots.push(env.root);
    process.env.ANTIGRAVITY_APP_DATA_DIR = env.appDataDir;
    process.env.ANTIGRAVITY_GEMINI_DIR = env.geminiDir;

    const { openStoreDb, upsertCoordinator, upsertTaskInDb, upsertThreadInDb } = await import(
      '../lib/db.mjs'
    );
    const {
      buildCachedStateSnapshot,
      enrichTaskDossierWithAutoReports,
      listCoordinatorReportsForScope,
      listProjectReportsForScope,
      readProjectReportContentForScope,
      resetReportsIndexCaches,
    } = await import('../lib/store.mjs');
    resetReportsIndexCaches();

    const db = openStoreDb(env.stateDir);
    const scopeKey = resolve(env.workspaceDir);
    const activeCoordId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const retiredCoordId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const workerConvActive = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const workerConvArch = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

    upsertCoordinator(db, scopeKey, {
      conversationId: activeCoordId,
      workspacePath: env.workspaceDir,
      repoRoot: env.workspaceDir,
      projectName: 'DemoProj',
      updatedAt: '2026-12-09T07:00:00Z',
    });

    const repFile = join(env.workspaceDir, 'work', 'alpha', 'task1_summary.md');
    writeFileSync(repFile, '# Task 1 Summary\nDetails here.\n', 'utf8');

    writeTranscript(env.appDataDir, activeCoordId, [
      {
        type: 'USER_INPUT',
        step_index: 1,
        created_at: '2026-12-09T06:50:00Z',
        content: '[THREAD_COMPLETION_SYNC] thr-002 done',
      },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 2,
        created_at: '2026-12-09T06:51:00Z',
        content: '> **✅ [thr-002] 报告输出已完成（tsk-001）**\n\n已产出 `work/alpha/task1_summary.md`。',
      },
    ]);
    writeTranscript(env.appDataDir, retiredCoordId, [
      {
        type: 'USER_INPUT',
        step_index: 1,
        created_at: '2026-12-01T10:00:00Z',
        content: '[THREAD_COMPLETION_SYNC] thr-001 done',
      },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 2,
        created_at: '2026-12-01T10:01:00Z',
        content: '> **✅ [thr-001] 历史调研已收口（tsk-001）**\n\n历史结论已归档。',
      },
    ]);
    writeTranscript(env.appDataDir, workerConvActive, [
      {
        type: 'PLANNER_RESPONSE',
        step_index: 3,
        created_at: '2026-12-09T06:49:00Z',
        tool_calls: [{ name: 'write_file', args: { Path: repFile } }],
        content: '### 线程总结\n已写入 `work/alpha/task1_summary.md`。',
      },
    ]);
    writeTranscript(env.appDataDir, workerConvArch, [
      {
        type: 'PLANNER_RESPONSE',
        step_index: 2,
        created_at: '2026-12-01T09:59:00Z',
        content: '### 线程总结\n历史文档参考 https://wiki.example.com/pages/viewpage.action?pageId=54321',
      },
    ]);

    upsertThreadInDb(db, {
      threadId: 'th-hist-1',
      workspaceKey: scopeKey,
      projectSeq: 1,
      localId: 'thr-001',
      title: 'Historical Investigation',
      conversationId: workerConvArch,
      coordinatorId: retiredCoordId,
      workspacePath: env.workspaceDir,
      archived: true,
      taskId: 'tsk-key-1',
      createdAt: '2026-12-01T09:00:00Z',
      updatedAt: '2026-12-01T10:05:00Z',
    });
    upsertThreadInDb(db, {
      threadId: 'th-act-2',
      workspaceKey: scopeKey,
      projectSeq: 2,
      localId: 'thr-002',
      title: 'Active Verification',
      conversationId: workerConvActive,
      coordinatorId: activeCoordId,
      workspacePath: env.workspaceDir,
      archived: false,
      taskId: 'tsk-key-1',
      createdAt: '2026-12-09T06:30:00Z',
      updatedAt: '2026-12-09T06:55:00Z',
    });
    upsertTaskInDb(db, 'tsk-key-1', {
      taskKey: 'tsk-key-1',
      workspaceKey: scopeKey,
      seq: 1,
      localId: 'tsk-001',
      title: 'Demo Task',
      status: 'active',
      docs: [],
      threadIds: ['th-hist-1', 'th-act-2'],
      createdAt: '2026-12-01T09:00:00Z',
      updatedAt: '2026-12-09T06:55:00Z',
    });

    // 1. Project reports across active + archived
    const projRep = await listProjectReportsForScope({ workspaceKey: scopeKey });
    assert.equal(projRep.ok, true);
    assert.equal(projRep.total, 2, 'should find 1 file report + 1 historical Confluence URL report');
    const fileRep = projRep.items.find((x) => x.kind !== 'url');
    assert.equal(fileRep.relPath, 'work/alpha/task1_summary.md');

    // 2. Cached state snapshot carries latestCoordReport & thread reportCount / latestCoordReportAt
    const snap = buildCachedStateSnapshot({ workspacePath: env.workspaceDir, coordinatorId: activeCoordId, compact: true });
    assert.equal(snap.coordReportCount, 1);
    assert.match(snap.latestCoordReport.headline, /thr-002/);
    const actTh = snap.threads.find((t) => t.localId === 'thr-002');
    assert.ok(actTh);
    assert.equal(actTh.reportCount, 1);
    assert.ok(actTh.latestCoordReportAt);

    // 3. Retired Coordinator historical thread brief recall + threadReports + threadFullReport
    const histBrief = await listCoordinatorReportsForScope({
      workspaceKey: scopeKey,
      threadId: 'thr-001',
      includeRetired: true,
    });
    assert.equal(histBrief.ok, true);
    assert.equal(histBrief.historicalCoordCount, 1);
    assert.equal(histBrief.items.length, 1);
    assert.equal(histBrief.items[0].isRetired, true);
    assert.equal(histBrief.threadReports.length, 1);
    assert.match(histBrief.threadFullReport, /pageId=54321/);

    // 4. Task View D auto-merge without mutating DB docs
    const enriched = await enrichTaskDossierWithAutoReports(
      {
        ok: true,
        taskId: 'tsk-001',
        task: { taskKey: 'tsk-key-1', localId: 'tsk-001', title: 'Demo Task', threadIds: ['th-hist-1', 'th-act-2'] },
        docs: [],
      },
      { workspaceKey: scopeKey },
    );
    assert.equal(enriched.autoReportsCount, 2);
    assert.equal(enriched.docs.length, 2);
    const autoFileDoc = enriched.docs.find((d) => d.kind === 'file');
    assert.ok(autoFileDoc.docId.startsWith('auto:'));
    assert.equal(autoFileDoc.autoDiscovered, true);
    assert.deepEqual(autoFileDoc.sourceThreads, ['thr-002']);

    // 5. Safe content read for auto-discovered file doc
    const readRes = await readProjectReportContentForScope({
      workspaceKey: scopeKey,
      targetPath: autoFileDoc.absPath,
    });
    assert.equal(readRes.ok, true);
    assert.match(readRes.content, /Task 1 Summary/);
  });

  it('preserves static hygiene (LF on .mjs, zero U+00B7, 37 SERVER_CAPABILITIES) and UI hooks', () => {
    const mjsFiles = ['lib/reports-index.mjs', 'lib/store.mjs', 'sidecars/threads/main.mjs'];
    const uiFiles = ['sidecars/threads/index.html', 'sidecars/threads/theme.css', 'sidecars/threads/app.js'];
    for (const rel of mjsFiles) {
      const txt = readFileSync(join(REPO_ROOT, rel), 'utf8');
      assert.equal(txt.includes('\r\n'), false, `${rel} must use LF line endings`);
      assert.equal(txt.includes('\u00b7'), false, `${rel} must not contain U+00B7 middle dot`);
    }
    for (const rel of uiFiles) {
      const txt = readFileSync(join(REPO_ROOT, rel), 'utf8');
      assert.equal(txt.includes('\u00b7'), false, `${rel} must not contain U+00B7 middle dot`);
    }

    const mainSrc = readFileSync(join(REPO_ROOT, 'sidecars/threads/main.mjs'), 'utf8');
    const capsMatch = mainSrc.match(/const SERVER_CAPABILITIES = \[\s*([\s\S]*?)\];/);
    assert.ok(capsMatch);
    const capItems = capsMatch[1].match(/'[^']+'/g) || [];
    assert.equal(capItems.length, 37, 'SERVER_CAPABILITIES count must stay 37 for upstream test compat');
    assert.match(mainSrc, /app\.api\('\/api\/project_reports'/);
    assert.match(mainSrc, /app\.api\('\/api\/report_file'/);
    assert.match(mainSrc, /app\.api\('\/api\/report_open'/);
    assert.match(mainSrc, /app\.api\('\/api\/coord_reports'/);

    const htmlSrc = readFileSync(join(REPO_ROOT, 'sidecars/threads/index.html'), 'utf8');
    assert.match(htmlSrc, /id="tab-reports"/);
    assert.match(htmlSrc, /id="reports-pane"/);
    assert.match(htmlSrc, /id="coord-recent-report-bar"/);
    assert.match(htmlSrc, /id="pt-brief-modal-backdrop"/);

    // Evaluate normalizeDossierDocsList in VM to verify Windows absolute autoDiscovered path handling
    const appSrc = readFileSync(join(REPO_ROOT, 'sidecars/threads/app.js'), 'utf8');
    const startIdx = appSrc.indexOf('function normalizeDossierDocsList(');
    assert.ok(startIdx > 0);
    let depth = 0;
    let endIdx = startIdx;
    for (let i = appSrc.indexOf('{', startIdx); i < appSrc.length; i++) {
      if (appSrc[i] === '{') depth++;
      else if (appSrc[i] === '}') {
        depth--;
        if (depth === 0) {
          endIdx = i + 1;
          break;
        }
      }
    }
    const fnSrc = appSrc.slice(startIdx, endIdx);
    const ctx = vm.createContext({
      validateSafeDossierUrl: (u) => ({ ok: /^https?:\/\//i.test(u), value: u }),
      validateSafeRepoDocPath: (p) => ({ ok: Boolean(p) && !/^[a-zA-Z]:/.test(p) && !p.includes('..'), value: p }),
    });
    vm.runInContext(`${fnSrc}; this.fn = normalizeDossierDocsList;`, ctx);
    const normalized = ctx.fn(null, {
      docs: [
        {
          docId: 'auto:123',
          kind: 'file',
          path: 'C:/Users/OMEN/.gemini/antigravity/brain/conv1/report.md',
          absPath: 'C:/Users/OMEN/.gemini/antigravity/brain/conv1/report.md',
          label: 'Artifact Report',
          autoDiscovered: true,
          sourceThreads: ['thr-388'],
        },
        {
          docId: 'auto:456',
          kind: 'url',
          url: 'https://wiki.example.com/pages/viewpage.action?pageId=1',
          label: 'Wiki',
          autoDiscovered: true,
          sourceThreads: ['thr-377'],
        },
      ],
    });
    assert.equal(normalized.length, 2);
    assert.equal(normalized[0].kind, 'file', 'Windows drive autoDiscovered path must NOT be misclassified as URL');
    assert.equal(normalized[0].autoDiscovered, true);
    assert.deepEqual(normalized[0].sourceThreads, ['thr-388']);
    assert.equal(normalized[1].kind, 'url');
    assert.equal(normalized[1].autoDiscovered, true);

    // Verify latestCoordReport enrichment runs on single-scope live sync (!allWorkspaces) and goal-companion inline actions exist
    const storeSrc = readFileSync(join(REPO_ROOT, 'lib/store.mjs'), 'utf8');
    assert.match(storeSrc, /if \(!allWorkspaces && scope\.scopeKey\)/, 'single-scope /api/state sync must populate latestCoordReport even with backgroundSideEffects=true');
    assert.match(appSrc, /data-companion-action="track-dec-opt"/, 'goal-companion track rows must expose inline decision option buttons');
    assert.match(appSrc, /data-companion-action="track-mark-read"/, 'goal-companion waiting thread rows must expose inline mark-read button');
    assert.match(appSrc, /data-companion-action="track-brief"/, 'goal-companion track rows must expose inline brief button');
    assert.doesNotMatch(appSrc, /kind:\s*'decisions',[\s\S]{0,80}action:\s*'jump-decisions'/, 'redundant top decisions jump pill must be removed');
  });
});
