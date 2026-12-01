import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_MONITOR_PATH = path.resolve(__dirname, '..', 'sidecars', 'sb_panel', 'lib', 'monitor.mjs');
const INSTALLED_MONITOR_PATH = path.join(
  os.homedir(),
  '.gemini',
  'config',
  'plugins',
  'agy-springboot-monitor',
  'sidecars',
  'sb_panel',
  'lib',
  'monitor.mjs'
);
const SB_SCRIPTS_DIR = path.join(os.homedir(), '.agents', 'skills', 'springboot-ctl', 'scripts');
const SB_CLI_PATH = path.join(SB_SCRIPTS_DIR, 'sb.mjs');
const MAVEN_LIB_PATH = path.join(SB_SCRIPTS_DIR, 'lib', 'maven.mjs');

const repoMonitor = await import(pathToFileURL(REPO_MONITOR_PATH).href);
const installedMonitor = fs.existsSync(INSTALLED_MONITOR_PATH)
  ? await import(pathToFileURL(INSTALLED_MONITOR_PATH).href)
  : null;
const mavenMod = await import(pathToFileURL(MAVEN_LIB_PATH).href);

test('repo and installed monitor.mjs are byte-identical, UTF-8 without BOM, LF-only', () => {
  const repoBuf = fs.readFileSync(REPO_MONITOR_PATH);
  assert.equal(repoBuf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, 'no UTF-8 BOM');
  assert.equal(repoBuf.includes(0x0d), false, 'LF line endings only in repo monitor.mjs');

  if (fs.existsSync(INSTALLED_MONITOR_PATH)) {
    const instBuf = fs.readFileSync(INSTALLED_MONITOR_PATH);
    assert.equal(instBuf.equals(repoBuf), true, 'installed monitor.mjs must match repo monitor.mjs');
  }

  const mavenBuf = fs.readFileSync(MAVEN_LIB_PATH);
  assert.equal(mavenBuf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, 'no UTF-8 BOM in maven.mjs');
  assert.equal(mavenBuf.includes(0x0d), false, 'LF line endings only in maven.mjs');
});

test('buildSbRunArgs forces --update-snapshots and --refresh-cp on normal start and restart', () => {
  const modulesToTest = [
    { name: 'repo', mod: repoMonitor },
    ...(installedMonitor ? [{ name: 'installed', mod: installedMonitor }] : [])
  ];

  for (const { name, mod } of modulesToTest) {
    const startArgs = mod.buildSbRunArgs({
      workspace: os.tmpdir(),
      id: 'fms269',
      db: 'fms269',
      localMode: 'custom',
      localModules: 'fms-common,fms-platform,fms-project-starter',
      noBuild: false
    });
    assert.equal(startArgs.includes('--update-snapshots'), true, `${name}: normal start must pass --update-snapshots`);
    assert.equal(startArgs.includes('--refresh-cp'), true, `${name}: normal start must pass --refresh-cp`);
    assert.equal(startArgs.includes('--no-build'), false, `${name}: normal start must not pass --no-build`);

    const restartArgs = mod.buildSbRunArgs({
      workspace: os.tmpdir(),
      id: 'fms269',
      db: 'fms269',
      noBuild: false
    });
    assert.equal(restartArgs.includes('--update-snapshots'), true, `${name}: restart must pass --update-snapshots`);
    assert.equal(restartArgs.includes('--refresh-cp'), true, `${name}: restart must pass --refresh-cp`);

    const quickRestartArgs = mod.buildSbRunArgs({
      workspace: os.tmpdir(),
      id: 'fms269',
      noBuild: true
    });
    assert.equal(quickRestartArgs.includes('--no-build'), true, `${name}: quick-restart must pass --no-build`);
    assert.equal(quickRestartArgs.includes('--update-snapshots'), false, `${name}: quick-restart must not force snapshot pull`);
    assert.equal(quickRestartArgs.includes('--refresh-cp'), false, `${name}: quick-restart must not force cp refresh`);

    const optOutArgs = mod.buildSbRunArgs({
      workspace: os.tmpdir(),
      noBuild: false,
      updateSnapshots: false
    });
    assert.equal(optOutArgs.includes('--update-snapshots'), false, `${name}: explicit updateSnapshots=false respected`);
    assert.equal(optOutArgs.includes('--refresh-cp'), false, `${name}: refreshCp follows explicit updateSnapshots=false`);

    const refreshOnlyArgs = mod.buildSbRunArgs({
      workspace: os.tmpdir(),
      noBuild: false,
      updateSnapshots: false,
      refreshCp: true
    });
    assert.equal(refreshOnlyArgs.includes('--update-snapshots'), false, `${name}: explicit refreshCp only omits -U`);
    assert.equal(refreshOnlyArgs.includes('--refresh-cp'), true, `${name}: explicit refreshCp=true kept`);
  }
});

test('buildClasspathMavenSteps puts -U only on Step 1 and -nsu on Step 2 to avoid double remote poll', () => {
  const { runtimeStepArgs, compileStepArgs } = mavenMod.buildClasspathMavenSteps({
    reactorPomPath: '/tmp/reactor/pom.xml',
    starterRel: '../starter',
    clean: false,
    updateSnapshots: true,
    offline: false,
    rtOut: '/tmp/cp-runtime.txt',
    cpOut: '/tmp/cp-compile.txt'
  });

  assert.equal(runtimeStepArgs.includes('-B'), true);
  assert.equal(runtimeStepArgs.includes('-U'), true, 'Step 1 must force SNAPSHOT updates with -U');
  assert.equal(runtimeStepArgs.includes('-nsu'), false);
  assert.equal(runtimeStepArgs.includes('-DincludeScope=runtime'), true);

  assert.equal(compileStepArgs.includes('-B'), true);
  assert.equal(compileStepArgs.includes('-U'), false, 'Step 2 must NOT repeat -U remote SNAPSHOT poll');
  assert.equal(compileStepArgs.includes('-nsu'), true, 'Step 2 must use -nsu after Step 1 already updated SNAPSHOTs');
  assert.equal(compileStepArgs.includes('-Dmaven.main.skip=true'), true);
  assert.equal(compileStepArgs.includes('-DincludeScope=compile'), true);

  const offlineSteps = mavenMod.buildClasspathMavenSteps({
    reactorPomPath: '/tmp/reactor/pom.xml',
    starterRel: '../starter',
    clean: true,
    updateSnapshots: false,
    offline: true,
    rtOut: '/tmp/cp-runtime.txt',
    cpOut: '/tmp/cp-compile.txt'
  });
  assert.equal(offlineSteps.runtimeStepArgs.includes('-o'), true);
  assert.equal(offlineSteps.runtimeStepArgs.includes('clean'), true);
  assert.equal(offlineSteps.runtimeStepArgs.includes('-U'), false);
  assert.equal(offlineSteps.compileStepArgs.includes('-o'), true);
  assert.equal(offlineSteps.compileStepArgs.includes('-U'), false);
  assert.equal(offlineSteps.compileStepArgs.includes('clean'), false);
});

test('isRemoteRepoNetworkError detects network/Nexus outages without masking compile or 404 errors', () => {
  assert.equal(
    mavenMod.isRemoteRepoNetworkError(
      '[ERROR] Failed to execute goal on project demo: Could not transfer metadata com.cyzn.fms:fms-front:8.27.3-SNAPSHOT/maven-metadata.xml from/to ykeey-public (http://172.18.10.229:8081): UnknownHostException'
    ),
    true
  );
  assert.equal(
    mavenMod.isRemoteRepoNetworkError('Transfer failed for http://nexus.local/repo/a.pom 503 Service Unavailable status code: 503'),
    true
  );
  assert.equal(
    mavenMod.isRemoteRepoNetworkError('ConnectException: Connection timed out: connect'),
    true
  );
  assert.equal(
    mavenMod.isRemoteRepoNetworkError(
      '[ERROR] COMPILATION ERROR : \n[ERROR] Demo.java:[10,5] cannot find symbol\nUnknownHostException'
    ),
    false,
    'must never mask Java compilation error even if identifier mentions UnknownHostException'
  );
  assert.equal(
    mavenMod.isRemoteRepoNetworkError(
      '[ERROR] Failed to execute goal org.apache.maven.plugins:maven-compiler-plugin:3.8.1:compile'
    ),
    false
  );
  assert.equal(
    mavenMod.isRemoteRepoNetworkError(
      '[ERROR] Could not find artifact com.example:nonexistent:jar:9.9.9 in ykeey-public'
    ),
    false
  );
});

function createTempSpringFixture(baseTmp) {
  const wsDir = path.join(baseTmp, 'ws');
  const starterDir = path.join(wsDir, 'demo-starter');
  const classesDir = path.join(starterDir, 'target', 'classes');
  const javaDir = path.join(starterDir, 'src', 'main', 'java', 'com', 'example');
  const m2Dir = path.join(baseTmp, 'm2');
  const cacheDir = path.join(baseTmp, 'cache');

  fs.mkdirSync(classesDir, { recursive: true });
  fs.mkdirSync(javaDir, { recursive: true });
  fs.mkdirSync(m2Dir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });

  fs.writeFileSync(
    path.join(starterDir, 'pom.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.example</groupId>
  <artifactId>demo-starter</artifactId>
  <version>1.0.0-SNAPSHOT</version>
  <dependencies>
    <dependency>
      <groupId>com.cyzn.fms</groupId>
      <artifactId>fms-front</artifactId>
      <version>8.27.3-SNAPSHOT</version>
    </dependency>
  </dependencies>
</project>
`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(javaDir, 'DemoApplication.java'),
    `package com.example;
@SpringBootApplication
public class DemoApplication {
  public static void main(String[] args) { SpringApplication.run(DemoApplication.class, args); }
}
`,
    'utf8'
  );

  const frontJar = path.join(m2Dir, 'fms-front-8.27.3-SNAPSHOT.jar');
  const newTransitiveJar = path.join(m2Dir, 'new-transitive-1.0.0.jar');
  const tomcatJar = path.join(m2Dir, 'tomcat-embed-core-9.0.83.jar');
  fs.writeFileSync(frontJar, 'jar-placeholder', 'utf8');
  fs.writeFileSync(newTransitiveJar, 'jar-placeholder', 'utf8');
  fs.writeFileSync(tomcatJar, 'jar-placeholder', 'utf8');

  const discovery = mavenMod.discoverWorkspace(wsDir);
  const app = discovery.apps[0];
  const selection = mavenMod.resolveLocalSelection(discovery, app.starterPom, {}, {});
  return { wsDir, starterDir, cacheDir, frontJar, newTransitiveJar, tomcatJar, discovery, app, selection };
}

test('prepareLaunchArtifacts forces -U + refreshes classpath-cache.json even when pomSig is unchanged, and falls back offline on network error', () => {
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-monitor-test-'));
  try {
    const fx = createTempSpringFixture(baseTmp);
    const sep = process.platform === 'win32' ? ';' : ':';

    // 1. Seed initial classpath cache (simulating 09:04 old cache without newTransitiveJar)
    const calls1 = [];
    const res1 = mavenMod.prepareLaunchArtifacts({
      discovery: fx.discovery,
      app: fx.app,
      selection: fx.selection,
      jdk: { home: baseTmp, major: 17 },
      mvnCmd: 'mvn.cmd',
      instanceId: 'demo',
      updateSnapshots: false,
      refreshCp: false,
      quietMaven: true,
      _cacheDir: fx.cacheDir,
      _runMaven: (_cmd, args) => {
        calls1.push(args);
        const outFlag = args.find((a) => a.startsWith('-Dmdep.outputFile='));
        const outPath = outFlag.slice('-Dmdep.outputFile='.length);
        if (args.includes('-DincludeScope=runtime')) {
          fs.writeFileSync(outPath, fx.frontJar, 'utf8');
        } else {
          fs.writeFileSync(outPath, `${fx.frontJar}${sep}${fx.tomcatJar}`, 'utf8');
        }
      }
    });
    assert.equal(res1.cpCacheHit, false);
    assert.equal(calls1.length, 2);
    assert.equal(calls1[0].includes('-nsu'), true);
    assert.equal(calls1[1].includes('-nsu'), true);

    const legacyCachePath = path.join(res1.projCacheDir, 'classpath-cache.json');
    const oldCache = JSON.parse(fs.readFileSync(legacyCachePath, 'utf8'));
    assert.equal(oldCache.classpathEntries.some((p) => p.endsWith('new-transitive-1.0.0.jar')), false);

    // 2. Quick restart (--no-build, no updateSnapshots) hits cache with zero Maven invocations
    const callsNoBuild = [];
    const resNoBuild = mavenMod.prepareLaunchArtifacts({
      discovery: fx.discovery,
      app: fx.app,
      selection: fx.selection,
      jdk: { home: baseTmp, major: 17 },
      mvnCmd: 'mvn.cmd',
      instanceId: 'demo',
      noBuild: true,
      updateSnapshots: false,
      refreshCp: false,
      quietMaven: true,
      _cacheDir: fx.cacheDir,
      _runMaven: (_cmd, args) => callsNoBuild.push(args)
    });
    assert.equal(resNoBuild.cpCacheHit, true);
    assert.equal(resNoBuild.buildMode, 'skip:no-build');
    assert.equal(callsNoBuild.length, 0);

    // 3. Plugin start/restart (--update-snapshots --refresh-cp) bypasses unchanged pomSig cache,
    //    runs Step 1 with -U and Step 2 with -nsu, and updates classpath-cache.json!
    const callsUpdate = [];
    const logsUpdate = [];
    const resUpdate = mavenMod.prepareLaunchArtifacts({
      discovery: fx.discovery,
      app: fx.app,
      selection: fx.selection,
      jdk: { home: baseTmp, major: 17 },
      mvnCmd: 'mvn.cmd',
      instanceId: 'demo',
      noBuild: false,
      updateSnapshots: true,
      refreshCp: true,
      quietMaven: true,
      onLog: (m) => logsUpdate.push(m),
      _cacheDir: fx.cacheDir,
      _runMaven: (_cmd, args) => {
        callsUpdate.push(args);
        const outFlag = args.find((a) => a.startsWith('-Dmdep.outputFile='));
        const outPath = outFlag.slice('-Dmdep.outputFile='.length);
        if (args.includes('-DincludeScope=runtime')) {
          fs.writeFileSync(outPath, `${fx.frontJar}${sep}${fx.newTransitiveJar}`, 'utf8');
        } else {
          fs.writeFileSync(outPath, `${fx.frontJar}${sep}${fx.tomcatJar}`, 'utf8');
        }
      }
    });
    assert.equal(resUpdate.cpCacheHit, false, 'updateSnapshots+refreshCp must invalidate cache');
    assert.equal(resUpdate.buildMode, 'maven-full');
    assert.equal(resUpdate.snapshotFallback, false);
    assert.equal(callsUpdate.length, 2, 'must run exactly 2 Maven steps (runtime + provided)');
    assert.equal(callsUpdate[0].includes('-U'), true, 'Step 1 must carry -U');
    assert.equal(callsUpdate[1].includes('-U'), false, 'Step 2 must NOT carry -U');
    assert.equal(callsUpdate[1].includes('-nsu'), true, 'Step 2 must carry -nsu');
    assert.equal(logsUpdate.some((l) => l.includes('-U')), true);

    const refreshedCache = JSON.parse(fs.readFileSync(legacyCachePath, 'utf8'));
    assert.equal(
      refreshedCache.classpathEntries.some((p) => p.endsWith('new-transitive-1.0.0.jar')),
      true,
      'classpath-cache.json must contain newly resolved transitive dependency'
    );
    assert.equal(
      refreshedCache.classpathEntries.some((p) => p.endsWith('tomcat-embed-core-9.0.83.jar')),
      true,
      'provided Tomcat must still be preserved in refreshed classpath'
    );

    // 4. Offline / Nexus unreachable fallback: -U fails with UnknownHostException -> falls back to -o
    const callsFallback = [];
    const logsFallback = [];
    const resFallback = mavenMod.prepareLaunchArtifacts({
      discovery: fx.discovery,
      app: fx.app,
      selection: fx.selection,
      jdk: { home: baseTmp, major: 17 },
      mvnCmd: 'mvn.cmd',
      instanceId: 'demo',
      noBuild: false,
      updateSnapshots: true,
      refreshCp: true,
      quietMaven: true,
      onLog: (m) => logsFallback.push(m),
      _cacheDir: fx.cacheDir,
      _runMaven: (_cmd, args) => {
        callsFallback.push(args);
        if (args.includes('-U')) {
          const err = new Error('Maven command failed (exit 1)');
          err.mavenOutput = '[ERROR] Could not transfer metadata from/to ykeey-public: java.net.UnknownHostException: nexus.internal';
          throw err;
        }
        const outFlag = args.find((a) => a.startsWith('-Dmdep.outputFile='));
        const outPath = outFlag.slice('-Dmdep.outputFile='.length);
        fs.writeFileSync(outPath, `${fx.frontJar}${sep}${fx.tomcatJar}`, 'utf8');
      }
    });
    assert.equal(resFallback.snapshotFallback, true);
    assert.equal(resFallback.buildMode, 'maven-full-offline-fallback');
    assert.equal(callsFallback.length, 3, '1 failed -U attempt + 2 offline -o fallback steps');
    assert.equal(callsFallback[0].includes('-U'), true);
    assert.equal(callsFallback[1].includes('-o'), true);
    assert.equal(callsFallback[2].includes('-o'), true);
    assert.equal(logsFallback.some((l) => l.includes('自动降级为离线模式')), true);

    // 5. Compilation error during -U must NOT trigger offline fallback
    const callsCompileErr = [];
    assert.throws(
      () =>
        mavenMod.prepareLaunchArtifacts({
          discovery: fx.discovery,
          app: fx.app,
          selection: fx.selection,
          jdk: { home: baseTmp, major: 17 },
          mvnCmd: 'mvn.cmd',
          instanceId: 'demo',
          noBuild: false,
          updateSnapshots: true,
          refreshCp: true,
          quietMaven: true,
          _cacheDir: fx.cacheDir,
          _runMaven: (_cmd, args) => {
            callsCompileErr.push(args);
            const err = new Error('Maven command failed (exit 1): COMPILATION ERROR');
            err.mavenOutput = '[ERROR] COMPILATION ERROR : cannot find symbol';
            throw err;
          }
        }),
      /COMPILATION ERROR/
    );
    assert.equal(callsCompileErr.length, 1, 'compile error must fail fast without offline retry');
  } finally {
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
});

test('sb.mjs CLI parses cleanly and documents --update-snapshots / --refresh-cp', () => {
  const out = execFileSync(process.execPath, [SB_CLI_PATH, 'help'], {
    encoding: 'utf8',
    windowsHide: true
  });
  assert.equal(out.includes('--update-snapshots'), true);
  assert.equal(out.includes('--refresh-cp'), true);
});
