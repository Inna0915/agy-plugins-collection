import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const DATA_MOD_PATH = path.join(PLUGIN_ROOT, 'sidecars', 'jenkins_panel', 'lib', 'jenkins-data.mjs');

const {
  JenkinsAuthError,
  createJenkinsStore,
  fetchJenkinsBuilds,
  normalizeJobs,
  normalizeViewUrl,
  parseBuildCause,
  summarizeJobs,
  validateJenkinsUrl,
} = await import(pathToFileURL(DATA_MOD_PATH).href);

function makeTempPaths(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-jenkins-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return {
    dir,
    packageToolMonitorConfigPath: path.join(dir, 'monitor', 'config.json'),
    prefsPath: path.join(dir, 'agy-jenkins-monitor', 'prefs.json'),
    cachePath: path.join(dir, 'agy-jenkins-monitor', 'cache.json'),
  };
}

function jsonResponse(payload, status = 200) {
  return {
    status,
    async json() {
      return payload;
    },
  };
}

test('all plugin files are UTF-8 without BOM and LF-only', () => {
  const files = [
    'plugin.json',
    'README.md',
    'assets/logo.svg',
    'sidecars/jenkins_panel/sidecar.json',
    'sidecars/jenkins_panel/package.json',
    'sidecars/jenkins_panel/main.mjs',
    'sidecars/jenkins_panel/index.html',
    'sidecars/jenkins_panel/styles.css',
    'sidecars/jenkins_panel/app.js',
    'sidecars/jenkins_panel/lib/jenkins-data.mjs',
  ];
  for (const rel of files) {
    const buf = fs.readFileSync(path.join(PLUGIN_ROOT, rel));
    assert.equal(buf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, `${rel}: no UTF-8 BOM`);
    assert.equal(buf.includes(0x0d), false, `${rel}: LF-only`);
  }
});

test('normalizeViewUrl supports context path, /builds suffix, and rejects invalid schemes or embedded creds', () => {
  assert.equal(normalizeViewUrl('https://ci.test/jenkins/'), 'https://ci.test/jenkins/view/all');
  assert.equal(normalizeViewUrl('https://ci.test/view/team/builds?ignored=1'), 'https://ci.test/view/team');
  assert.equal(normalizeViewUrl('http://172.18.10.25:9005'), 'http://172.18.10.25:9005/view/all');
  assert.throws(() => validateJenkinsUrl('file:///tmp/jenkins'), /HTTP\/HTTPS/);
  assert.throws(() => validateJenkinsUrl('http://user:pass@ci.test'), /账号密码/);
});

test('parseBuildCause extracts branch, manual user, timer, and upstream triggers', () => {
  assert.deepEqual(
    parseBuildCause({
      actions: [{ causes: [{ shortDescription: 'Triggered by Bitbucket on branch test/pc-UPDATE' }] }],
    }),
    {
      branch: 'test/pc-UPDATE',
      triggerKind: 'git',
      causeSummary: 'test/pc-UPDATE',
      causeText: 'Triggered by Bitbucket on branch test/pc-UPDATE',
    },
  );
  assert.equal(
    parseBuildCause({ actions: [{ causes: [{ userName: 'wangph', shortDescription: 'Started by user wangph' }] }] })
      .causeSummary,
    '手动 · wangph',
  );
  assert.equal(
    parseBuildCause({ actions: [{ causes: [{ shortDescription: 'Started by timer' }] }] }).causeSummary,
    '定时触发',
  );
  assert.equal(
    parseBuildCause({ actions: [{ causes: [{ shortDescription: 'Started by upstream project "fms" build number 12' }] }] })
      .causeSummary,
    '上游 · fms',
  );
});

test('normalizeJobs sorts building first, queued second, then latest timestamp, and summarizes counts', () => {
  const raw = [
    { name: 'never-built', color: 'notbuilt' },
    { name: 'older-fail', color: 'red', lastBuild: { number: 3, result: 'FAILURE', timestamp: 1000, duration: 5000 } },
    { name: 'queued-job', color: 'blue', inQueue: true, lastBuild: { number: 8, result: 'SUCCESS', timestamp: 900 } },
    { name: 'recent-ok', color: 'blue', lastBuild: { number: 20, result: 'SUCCESS', timestamp: 5000, duration: 9000 } },
    { name: 'active-build', color: 'blue_anime', lastBuild: { number: 21, building: true, timestamp: 4000, estimatedDuration: 60000 } },
  ];
  const jobs = normalizeJobs(raw, 'http://ci.test');
  assert.deepEqual(
    jobs.map((j) => j.jobName),
    ['active-build', 'queued-job', 'recent-ok', 'older-fail', 'never-built'],
  );
  assert.equal(jobs[0].result, 'BUILDING');
  assert.equal(jobs[4].hasBuild, false);
  assert.deepEqual(summarizeJobs(jobs), {
    runningCount: 1,
    queuedCount: 1,
    failedCount: 1,
    successCount: 2,
    totalCount: 5,
  });
});

test('fetchJenkinsBuilds injects Basic auth server-side and handles auth/redirect/invalid payloads', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return jsonResponse({
      jobs: [
        {
          name: 'fms',
          url: 'https://ci.test/job/fms/',
          color: 'blue',
          lastBuild: { number: 65, timestamp: 1000, duration: 49000 },
        },
      ],
    });
  };

  const result = await fetchJenkinsBuilds(
    { jenkinsUrl: 'https://ci.test', jenkinsUser: 'alice', jenkinsSecret: 'cipher' },
    { fetchImpl, revealSecretFn: async () => 's3cr3t' },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.redirect, 'manual');
  assert.equal(
    calls[0].init.headers.Authorization,
    `Basic ${Buffer.from('alice:s3cr3t').toString('base64')}`,
  );
  assert.equal(JSON.stringify(result).includes('s3cr3t'), false);
  assert.equal(result.jobs[0].result, 'SUCCESS');

  await assert.rejects(
    () => fetchJenkinsBuilds({ jenkinsUrl: 'https://ci.test' }, { fetchImpl: async () => jsonResponse({}, 401) }),
    JenkinsAuthError,
  );
  await assert.rejects(
    () => fetchJenkinsBuilds({ jenkinsUrl: 'https://ci.test' }, { fetchImpl: async () => jsonResponse({}, 302) }),
    /重定向/,
  );
  await assert.rejects(
    () => fetchJenkinsBuilds({ jenkinsUrl: 'https://ci.test' }, { fetchImpl: async () => jsonResponse({}) }),
    /不是任务列表/,
  );
});

test('store reuses PackageTool config, throttles polls, retains stale jobs on error, and persists pins', async (t) => {
  const paths = makeTempPaths(t);
  fs.mkdirSync(path.dirname(paths.packageToolMonitorConfigPath), { recursive: true });
  fs.writeFileSync(
    paths.packageToolMonitorConfigPath,
    JSON.stringify({ jenkins_url: 'http://172.18.10.25:9005', jenkins_user: '', jenkins_secret: '' }),
  );

  let now = 10000;
  let fetchCalls = 0;
  let shouldFail = false;
  const store = createJenkinsStore({
    paths,
    nowFn: () => now,
    minPollIntervalMs: 4000,
    fetchImpl: async () => {
      fetchCalls += 1;
      if (shouldFail) throw new Error('network down');
      return jsonResponse({
        jobs: [
          {
            name: 'fms',
            url: 'http://172.18.10.25:9005/job/fms/',
            color: 'blue',
            lastBuild: { number: 213, result: 'SUCCESS', timestamp: 9000, duration: 12000 },
          },
        ],
      });
    },
  });

  const snap1 = await store.poll();
  assert.equal(fetchCalls, 1);
  assert.equal(snap1.config.source, 'package-tool');
  assert.equal(snap1.jobs.length, 1);

  // Throttled within 4s
  now += 1500;
  await store.poll();
  assert.equal(fetchCalls, 1);

  // Error after throttle preserves last known builds
  now += 5000;
  shouldFail = true;
  const snapErr = await store.poll();
  assert.equal(fetchCalls, 2);
  assert.match(snapErr.error, /无法连接 Jenkins/);
  assert.equal(snapErr.jobs.length, 1);
  assert.equal(snapErr.jobs[0].jobName, 'fms');

  // Pin persists to disk
  const pinRes = store.togglePin('fms');
  assert.equal(pinRes.pinned, true);
  assert.deepEqual(pinRes.snapshot.pinnedJobs, ['fms']);

  // New store instance hydrates disk cache and pinned jobs immediately
  const store2 = createJenkinsStore({ paths });
  const cached = store2.getCachedSnapshot();
  assert.deepEqual(cached.pinnedJobs, ['fms']);
  assert.equal(cached.jobs.length, 1);
  assert.equal(cached.jobs[0].number, 213);
});

test('saveSettings protects secret, discards stale in-flight polls, and reset preserves pinnedJobs', async (t) => {
  const paths = makeTempPaths(t);
  fs.mkdirSync(path.dirname(paths.packageToolMonitorConfigPath), { recursive: true });
  fs.writeFileSync(
    paths.packageToolMonitorConfigPath,
    JSON.stringify({ jenkins_url: 'http://pkg.local:9005', jenkins_user: '', jenkins_secret: '' }),
  );

  let releaseSlowPoll;
  const slowStarted = new Promise((resolve) => {
    releaseSlowPoll = resolve;
  });
  let resolveSlowFetch;
  const slowFetchGate = new Promise((resolve) => {
    resolveSlowFetch = resolve;
  });

  const store = createJenkinsStore({
    paths,
    protectSecretFn: async (plain) => `ENC(${plain})`,
    revealSecretFn: async (cipher) => cipher.replace(/^ENC\(|\)$/g, ''),
    fetchImpl: async (url) => {
      if (url.startsWith('http://pkg.local:9005')) {
        releaseSlowPoll();
        await slowFetchGate;
        return jsonResponse({ jobs: [{ name: 'pkg-job', lastBuild: { number: 1, result: 'SUCCESS', timestamp: 1 } }] });
      }
      return jsonResponse({ jobs: [{ name: 'custom-job', lastBuild: { number: 9, result: 'SUCCESS', timestamp: 9 } }] });
    },
  });

  store.togglePin('fms');
  const inflightOld = store.poll({ force: true });
  await slowStarted;

  const saved = await store.saveSettings({
    jenkinsUrl: 'http://custom.local:8080',
    jenkinsUser: 'bob',
    jenkinsSecret: 'my-token',
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.snapshot.config.source, 'custom');
  assert.equal(saved.snapshot.config.hasSecret, true);
  assert.equal(saved.snapshot.jobs[0].jobName, 'custom-job');

  // Release old slow fetch — must NOT overwrite custom-job state
  resolveSlowFetch();
  await inflightOld;
  assert.equal(store.getCachedSnapshot().jobs[0].jobName, 'custom-job');

  // Save again without secret retains existing secret
  const savedAgain = await store.saveSettings({ jenkinsUrl: 'http://custom.local:8080', jenkinsUser: 'bob' });
  assert.equal(savedAgain.snapshot.config.hasSecret, true);

  // Reset to PackageTool keeps pinnedJobs intact
  const resetRes = await store.resetToPackageTool();
  assert.equal(resetRes.snapshot.config.source, 'package-tool');
  assert.deepEqual(resetRes.snapshot.pinnedJobs, ['fms']);
  assert.equal(resetRes.snapshot.jobs[0].jobName, 'pkg-job');
});

test('openUrl enforces configured Jenkins origin and http/https scheme', (t) => {
  const paths = makeTempPaths(t);
  const spawned = [];
  const store = createJenkinsStore({
    paths,
    spawnImpl: (cmd, args) => {
      spawned.push({ cmd, args });
      return { unref() {} };
    },
  });

  const ok = store.openUrl('http://172.18.10.25:9005/job/fms/213/');
  assert.equal(ok.ok, true);
  assert.equal(spawned.length, 1);

  assert.throws(() => store.openUrl('https://evil.example.com/phish'), /当前配置的 Jenkins/);
  assert.throws(() => store.openUrl('file:///C:/Windows/win.ini'), /http\/https/);
});
