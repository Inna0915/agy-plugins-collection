import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const HTML_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'index.html');
const CSS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'theme.css');
const APP_JS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'app.js');
const MAIN_MJS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs');
const WHALE_ASSETS_DIR = join(REPO_ROOT, 'sidecars', 'threads', 'assets', 'whalechan');

function readLf(filePath) {
  return readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
}

function parseJpegDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return null;
  for (let i = 2; i + 9 < buf.length; ) {
    if (buf[i] !== 0xff) break;
    const marker = buf[i + 1];
    if (marker === 0xc0 || marker === 0xc2) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    const segLen = buf.readUInt16BE(i + 2);
    if (segLen < 2) break;
    i += 2 + segLen;
  }
  return null;
}

function extractBalancedFn(source, fnName) {
  const sig = `function ${fnName}(`;
  const idx = source.indexOf(sig);
  assert.ok(idx >= 0, `Missing function ${fnName}`);
  const parenOpen = source.indexOf('(', idx);
  let pDepth = 0;
  let parenClose = parenOpen;
  for (let i = parenOpen; i < source.length; i += 1) {
    if (source[i] === '(') pDepth += 1;
    else if (source[i] === ')') {
      pDepth -= 1;
      if (pDepth === 0) {
        parenClose = i;
        break;
      }
    }
  }
  const braceStart = source.indexOf('{', parenClose);
  assert.ok(braceStart > parenClose, `Missing opening brace for ${fnName}`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTpl = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  const tmplExprDepths = [];
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1] || '';
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inSingle) {
      if (ch === '\\') escaped = true;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inTpl) {
      if (ch === '\\') escaped = true;
      else if (ch === '$' && next === '{') {
        tmplExprDepths.push(depth);
        depth += 1;
        inTpl = false;
        i += 1;
      } else if (ch === '`') {
        inTpl = false;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '`') {
      inTpl = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (tmplExprDepths.length && depth === tmplExprDepths[tmplExprDepths.length - 1]) {
        tmplExprDepths.pop();
        inTpl = true;
      } else if (depth === 0) {
        return source.slice(idx, i + 1);
      }
    }
  }
  throw new Error(`Unclosed function ${fnName}`);
}

function httpGetRaw(urlStr) {
  return new Promise((resolvePromise, reject) => {
    const req = http.get(urlStr, { agent: false, headers: { Connection: 'close' } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolvePromise({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on('error', reject);
  });
}

test('Whale-chan bundled assets: plaintext 256x256 JPEGs with valid FF D8 FF header and compact size', () => {
  for (const name of ['running.jpg', 'idle.jpg', 'warn.jpg']) {
    const buf = readFileSync(join(WHALE_ASSETS_DIR, name));
    assert.ok(buf.length >= 10_000 && buf.length <= 40_000, `${name} size ${buf.length} should be 10KB-40KB`);
    assert.equal(buf[0], 0xff, `${name} must start with 0xFF (no encryption header)`);
    assert.equal(buf[1], 0xd8, `${name} must have JPEG SOI 0xD8`);
    assert.equal(buf[2], 0xff, `${name} must have JPEG marker 0xFF`);
    assert.equal(buf[buf.length - 2], 0xff, `${name} must end with JPEG EOI 0xFF`);
    assert.equal(buf[buf.length - 1], 0xd9, `${name} must end with JPEG EOI 0xD9`);
    const dims = parseJpegDimensions(buf);
    assert.deepEqual(dims, { width: 256, height: 256 }, `${name} must be 256x256`);
  }
});

test('Sidecar static route /assets/whalechan/* serves whitelisted JPEGs (200) and blocks invalid/traversal requests (400/404)', async (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'apt-whalechan-http-'));
  const geminiDir = join(tempRoot, 'gemini');
  const appDataDir = join(tempRoot, 'appdata');
  mkdirSync(geminiDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });
  let childProc = null;
  t.after(async () => {
    try {
      if (childProc && childProc.exitCode === null) {
        childProc.kill('SIGKILL');
        await new Promise((r) => {
          const tmr = setTimeout(r, 500);
          childProc.once('exit', () => {
            clearTimeout(tmr);
            r();
          });
        });
      }
    } catch {
      // ignore
    }
    try {
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
    } catch {
      // Windows SQLite WAL handle may release asynchronously after test
    }
  });

  const sdkStub = join(tempRoot, 'sdk-stub.mjs');
  writeFileSync(
    sdkStub,
    `export class Response {
  constructor(body, init = {}) {
    this.body = body;
    this.status = init.status || 200;
    this.contentType = init.contentType || 'text/plain';
    this.headers = init.headers || {};
  }
}
export class SidecarApp {
  constructor() {
    this.pages = new Map();
    globalThis.__PT_PAGES = this.pages;
  }
  page(path, handler) { this.pages.set(path, handler); }
  api() {}
  run() {}
}
`,
    'utf8',
  );

  const loader = join(tempRoot, 'loader.mjs');
  writeFileSync(
    loader,
    `import { pathToFileURL } from 'node:url';
export async function resolve(specifier, ctx, nextResolve) {
  if (specifier === 'sidecar_sdk') {
    return { url: pathToFileURL(${JSON.stringify(sdkStub)}).href, shortCircuit: true };
  }
  return nextResolve(specifier, ctx);
}
`,
    'utf8',
  );

  const driver = join(tempRoot, 'driver.mjs');
  writeFileSync(
    driver,
    `import http from 'node:http';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
register(pathToFileURL(${JSON.stringify(loader)}).href);
const mod = await import(${JSON.stringify(pathToFileURL(MAIN_MJS_PATH).href)});
const pages = globalThis.__PT_PAGES;
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  if (u.pathname === '/__shutdown') {
    res.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'close' });
    res.end('bye');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 50).unref();
    return;
  }
  if (u.pathname === '/__direct_check') {
    const name = u.searchParams.get('name') ?? '';
    const r = mod.serveWhalechanAsset(name);
    res.writeHead(r.status || 200, { 'Content-Type': r.contentType || 'text/plain', ...(r.headers || {}) });
    res.end(r.body);
    return;
  }
  if (req.method === 'GET' && pages.has(u.pathname)) {
    const r = await pages.get(u.pathname)();
    res.writeHead(r.status || 200, { 'Content-Type': r.contentType || 'text/plain', ...(r.headers || {}) });
    res.end(r.body);
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});
server.listen(0, '127.0.0.1', () => {
  process.stdout.write('READY:' + server.address().port + '\\n');
});
process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
});
`,
    'utf8',
  );

  const child = spawn(process.execPath, [driver], {
    env: {
      ...process.env,
      ANTIGRAVITY_GEMINI_DIR: geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
      ANTIGRAVITY_CSRF_TOKEN: 'test-token',
      ANTIGRAVITY_SIDECAR_WEB_PORT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  childProc = child;

  const port = await new Promise((resolvePort, rejectPort) => {
    let out = '';
    let errOut = '';
    const timer = setTimeout(() => rejectPort(new Error(`Timeout waiting for sidecar driver: ${errOut}`)), 10_000);
    child.stdout.on('data', (d) => {
      out += d.toString('utf8');
      const m = out.match(/READY:(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolvePort(Number(m[1]));
      }
    });
    child.stderr.on('data', (d) => {
      errOut += d.toString('utf8');
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      rejectPort(new Error(`Driver exited early (${code}): ${errOut}`));
    });
  });

  const base = `http://127.0.0.1:${port}`;
  for (const name of ['running.jpg', 'idle.jpg', 'warn.jpg']) {
    const res = await httpGetRaw(`${base}/assets/whalechan/${name}`);
    assert.equal(res.status, 200, `GET /assets/whalechan/${name} must return 200`);
    assert.equal(res.headers['content-type'], 'image/jpeg');
    assert.equal(res.headers['cache-control'], 'public, max-age=86400');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.body[0], 0xff);
    assert.equal(res.body[1], 0xd8);
    assert.equal(res.body[2], 0xff);
    assert.deepEqual(parseJpegDimensions(res.body), { width: 256, height: 256 });
  }

  // HTTP invalid filenames & path traversal must return 404 or 400
  for (const badPath of [
    '/assets/whalechan/evil.jpg',
    '/assets/whalechan/..%2Fmain.mjs',
    '/assets/whalechan/..%5Cmain.mjs',
    '/assets/whalechan/running.png',
  ]) {
    const badRes = await httpGetRaw(`${base}${badPath}`);
    assert.ok(badRes.status === 404 || badRes.status === 400, `${badPath} must return 404/400, got ${badRes.status}`);
  }

  // Direct serveWhalechanAsset guard against traversal & unknown names
  for (const badName of ['../main.mjs', '..\\main.mjs', '..%2Fmain.mjs', 'a/running.jpg', '']) {
    const r = await httpGetRaw(`${base}/__direct_check?name=${encodeURIComponent(badName)}`);
    assert.equal(r.status, 400, `Direct traversal ${JSON.stringify(badName)} must return 400`);
  }
  const unknownRes = await httpGetRaw(`${base}/__direct_check?name=unknown.jpg`);
  assert.equal(unknownRes.status, 404);

  await httpGetRaw(`${base}/__shutdown`).catch(() => {});
});

test('Static HTML & CSS redesign contracts: Slate Frost/Warm Paper/Deep Obsidian, elevated telemetry, 3px left bars, zero U+00B7, 19 infinite rules', () => {
  const html = readLf(HTML_PATH);
  const css = readLf(CSS_PATH);
  const appJs = readLf(APP_JS_PATH);

  // Zero U+00B7 hygiene across modified frontend files
  assert.equal(html.includes('\u00B7'), false, 'index.html must contain zero U+00B7');
  assert.equal(css.includes('\u00B7'), false, 'theme.css must contain zero U+00B7');
  assert.equal(appJs.includes('\u00B7'), false, 'app.js must contain zero U+00B7');

  // HTML mount: data-light-palette default + elevated #goal-coord-usage ABOVE #goal-companion
  assert.match(html, /<html\b[^>]*\bdata-light-palette="slate"/);
  const usageIdx = html.indexOf('id="goal-coord-usage"');
  const companionIdx = html.indexOf('id="goal-companion"');
  assert.ok(usageIdx > 0 && companionIdx > usageIdx, '#goal-coord-usage must appear above #goal-companion in #goal-card');
  assert.ok(html.includes('id="set-appearance-palette-seg"'));
  assert.ok(html.includes('data-light-palette="slate"'));
  assert.ok(html.includes('data-light-palette="warm"'));
  assert.ok(html.includes('id="set-appearance-task-actions"'));
  assert.ok(html.includes('id="set-appearance-skin-grid"'));

  // CSS 3 palettes: Deep Obsidian + Slate Frost + Warm Paper
  assert.ok(css.includes('--pt-bg: #0D1117;'), 'Deep Obsidian dark canvas required');
  assert.ok(css.includes('--pt-surface-1: #151B23;'), 'Deep Obsidian dark card required');
  assert.ok(css.includes('--pt-accent: #60A5FA;'), 'Deep Obsidian dark accent required');
  assert.ok(css.includes('--pt-bg: #F5F7FA;'), 'Slate Frost light canvas required');
  assert.ok(css.includes('--pt-accent: #2563EB;'), 'Slate Frost accent required');
  assert.ok(css.includes(':root[data-theme="light"][data-light-palette="warm"]'), 'Warm Paper selector required');
  assert.ok(css.includes('--pt-bg: #F7F6F2;'), 'Warm Paper canvas required');
  assert.ok(css.includes('--pt-accent: #2B59C3;'), 'Warm Paper accent required');

  // 3px semantic left emphasis bar & ghost buttons & overflow menu
  assert.ok(css.includes('inset 3px 0 0 var(--pt-accent)'), 'Running thread 3px semantic bar required');
  assert.ok(css.includes('inset 3px 0 0 var(--pt-warn)'), 'Attention thread 3px semantic bar required');
  assert.ok(css.includes('inset 3px 0 0 var(--pt-danger)'), 'Error thread 3px semantic bar required');
  assert.ok(css.includes('.pt-overflow-menu'));

  // CSS redlines preserved: 0 transition: all, 0 bare --pt-surface, strictly 19 infinite rules
  const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/transition\s*:\s*all\b/i.test(cssNoComments), false, 'Zero transition: all allowed');
  assert.equal(/--pt-surface\b(?!-)/.test(cssNoComments), false, 'Zero bare --pt-surface allowed');
  const infCount = (cssNoComments.match(/\binfinite\b/g) || []).length;
  assert.equal(infCount, 19, `Strictly 19 infinite rules expected (extended FX reuse shared loop classes), got ${infCount}`);
});

test('Behavioral VM: smart default fold, customizable pinned task actions, overflow menu, light palette, and all 11 companion FX + whale-chan 3-state mapping', () => {
  const appJs = readLf(APP_JS_PATH);
  const storeMap = new Map();
  const mockStorage = {
    getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => storeMap.set(k, String(v)),
  };
  const docAttrs = new Map();
  const mockDoc = {
    documentElement: {
      dataset: {},
      getAttribute: (k) => docAttrs.get(k) ?? null,
      setAttribute: (k, v) => docAttrs.set(k, String(v)),
    },
  };

  const snippet = [
    'const GOAL_COMPANION_SKIN_STORAGE_KEY = "apt.companionSkin";',
    'const GOAL_COMPANION_DEFAULT_SKIN = "whale-chan";',
    'const GOAL_COMPANION_PRIMARY_FX = ["whale-chan", "aurora", "wave", "gyro", "neural", "matrix", "radar", "dna", "spark", "ring", "cyberpet"];',
    'const GOAL_COMPANION_SKINS = [...GOAL_COMPANION_PRIMARY_FX, "orb", "pixel", "geo", "fluid", "pulse", "bot"];',
    'const LIGHT_PALETTE_STORAGE_KEY = "apt.lightPalette";',
    'const LIGHT_PALETTES = ["slate", "warm"];',
    'const PINNED_TASK_ACTIONS_STORAGE_KEY = "apt.pinnedTaskActions";',
    'const ALL_PINNABLE_TASK_ACTIONS = ["complete", "archive", "dispatch", "dossier", "edit", "link"];',
    'const DEFAULT_PINNED_TASK_ACTIONS = ["complete", "archive"];',
    'const threadOpenState = new Map();',
    'const collapsedTaskIds = new Set();',
    'const taskBusyKeys = new Set();',
    'let pinnedTaskActions = ["complete", "archive"];',
    'let lightPalette = "slate";',
    'let goalCompanionSkin = "whale-chan";',
    'const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");',
    'const ICONS = { chevronRight: "<svg></svg>", check: "<svg></svg>" };',
    'const supportsCoordinatorTaskDossier = () => true;',
    'const supportsCoordinatorTasks = () => true;',
    'const getTaskLocalDisplayId = (tk) => tk.localId || tk.taskKey;',
    'const getTaskStatusBadgeInfo = (st) => ({ cls: "is-active", label: st === "completed" ? "已完成" : "进行中" });',
    'const renderTaskIssueRefHtml = (ref) => ref ? `<span class="pt-ctask-issue">${esc(ref)}</span>` : "";',
    'const resolveTaskVisualStatus = () => "running";',
    'const buildTaskDetailCacheStamp = () => "stamp";',
    'const expandedArchivedTaskThreadIds = new Set();',
    'const cachedTaskDetailByKey = new Map();',
    'const getActiveMainWorkerConvId = () => "";',
    'const relTime = () => "1m";',
    'const renderSegmentedMbar = () => "";',
    'const cleanGoalSnippet = (th) => th.summary || "";',
    'const computeInlineSubtitle = () => "ready";',
    'const formatTokenMillions = (n) => `${(n / 1e6).toFixed(2)}M`;',
    'const formatModelDisplay = (m) => m || "Gemini";',
    'const renderThreadUsageRow = () => `<div class="o2-th-usage"></div>`;',
    'const buildThreadDurationTelemetry = () => ({ text: "12m" });',
    'const L = () => ({ coordTaskCountRunning: (n) => `${n} 运行`, coordTaskCountWaiting: (n) => `${n} 等待`, coordTaskCountActive: (n) => `${n} 活跃`, coordTaskCountArchived: (n) => `${n} 已归档`, coordTaskArchToggleLabel: (n) => `${n} 条已归档`, coordTaskActDispatch: "+ 派发线程", coordTaskActDispatchTip: "派发", coordTaskActDossier: "档案", coordTaskActDossierTip: "查看档案", coordTaskActEdit: "编辑", coordTaskActLink: "关联线程", coordTaskActComplete: "完成", coordTaskActReopen: "重开", coordTaskActArchive: "归档", coordTaskEmptyThreads: "暂无线程", overflowMoreTip: "更多操作", overflowAllPinned: "所有操作均已外露", stRunning: "执行中", stError: "异常", stConfirm: "待确认", stReview: "待审阅", stReady: "已就绪", actPreview: "预览", actArchive: "归档", actPopoutMain: "主窗打开", popoutTip: "主窗打开", threadBriefBtn: "汇报", threadBriefTip: "查看汇报", threadReportsBtn: (n) => `报告 (${n})`, syncCoord: "同步总控", syncTip: "同步", coordThreadAssignTaskBtn: "归属任务", coordThreadAssignTaskTip: "调整任务", foldTip: "展开或收起", nowLabel: "当前", waitLabel: "等待", statusLabel: "状态", codexBadgeLabel: "Codex", fEngineCodex: "Codex" });',
    extractBalancedFn(appJs, 'readGoalCompanionSkinPref'),
    extractBalancedFn(appJs, 'writeGoalCompanionSkinPref'),
    extractBalancedFn(appJs, 'readLightPalettePref'),
    extractBalancedFn(appJs, 'writeLightPalettePref'),
    extractBalancedFn(appJs, 'applyLightPalette'),
    extractBalancedFn(appJs, 'normalizePinnedTaskActionsList'),
    extractBalancedFn(appJs, 'readPinnedTaskActionsPref'),
    extractBalancedFn(appJs, 'writePinnedTaskActionsPref'),
    extractBalancedFn(appJs, 'getPinnedTaskActions'),
    extractBalancedFn(appJs, 'isThreadDefaultOpen'),
    extractBalancedFn(appJs, 'isThreadCardOpen'),
    extractBalancedFn(appJs, 'resolveCompanionFxState'),
    extractBalancedFn(appJs, 'getWhaleChanOverlayMarkup'),
    extractBalancedFn(appJs, 'renderGoalCompanionWhaleChanSvg'),
    extractBalancedFn(appJs, 'renderGoalCompanionAuroraSvg'),
    extractBalancedFn(appJs, 'renderGoalCompanionWaveSvg'),
    extractBalancedFn(appJs, 'renderGoalCompanionGyroSvg'),
    extractBalancedFn(appJs, 'renderGoalCompanionNeuralSvg'),
    extractBalancedFn(appJs, 'renderGoalCompanionMatrixSvg'),
    extractBalancedFn(appJs, 'renderGoalCompanionRadarSvg'),
    extractBalancedFn(appJs, 'renderGoalCompanionDnaSvg'),
    extractBalancedFn(appJs, 'renderGoalCompanionSparkSvg'),
    extractBalancedFn(appJs, 'renderGoalCompanionRingSvg'),
    extractBalancedFn(appJs, 'renderGoalCompanionCyberpetSvg'),
    extractBalancedFn(appJs, 'renderGoalCompanionCuteFaceSvg'),
    extractBalancedFn(appJs, 'getGoalCompanionOrbSymbolMarkup'),
    extractBalancedFn(appJs, 'renderGoalCompanionOrbSvg'),
    extractBalancedFn(appJs, 'renderGoalCompanionPixelSvg'),
    extractBalancedFn(appJs, 'renderGoalCompanionGeoSvg'),
    extractBalancedFn(appJs, 'renderGoalCompanionFluidSvg'),
    extractBalancedFn(appJs, 'renderGoalCompanionPulseSvg'),
    extractBalancedFn(appJs, 'renderGoalCompanionBotSvg'),
    extractBalancedFn(appJs, 'getGoalCompanionSkin'),
    extractBalancedFn(appJs, 'renderGoalCompanionSvg'),
    extractBalancedFn(appJs, 'renderO2ThreadCard'),
    extractBalancedFn(appJs, 'renderCoordTaskCardHtml'),
    'globalThis.__EXPORTS = { threadOpenState, setPinned: (v) => { pinnedTaskActions = normalizePinnedTaskActionsList(v); }, readGoalCompanionSkinPref, writeGoalCompanionSkinPref, readLightPalettePref, writeLightPalettePref, applyLightPalette, readPinnedTaskActionsPref, writePinnedTaskActionsPref, isThreadDefaultOpen, isThreadCardOpen, renderGoalCompanionSvg, renderO2ThreadCard, renderCoordTaskCardHtml, GOAL_COMPANION_PRIMARY_FX, GOAL_COMPANION_SKINS };',
  ].join('\n\n');

  const ctx = vm.createContext({
    document: mockDoc,
    getSafeLocalStorage: () => mockStorage,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Set,
    Map,
    JSON,
  });
  vm.runInContext(snippet, ctx);
  const ex = ctx.__EXPORTS;

  // 1. Smart default expand/collapse + user override persistence across polls
  const thRun = { threadId: 't-run', bucket: 'working' };
  const thWait = { threadId: 't-wait', bucket: 'waiting' };
  const thErr = { threadId: 't-err', bucket: 'idle', waitingReason: 'error' };
  const thStall = { threadId: 't-stall', bucket: 'idle', watchdog: { stalled: true } };
  const thIdle = { threadId: 't-idle', bucket: 'idle' };
  assert.equal(ex.isThreadCardOpen(thRun), true, 'running thread defaults open');
  assert.equal(ex.isThreadCardOpen(thWait), true, 'waiting thread defaults open');
  assert.equal(ex.isThreadCardOpen(thErr), true, 'error thread defaults open');
  assert.equal(ex.isThreadCardOpen(thStall), true, 'stalled thread defaults open');
  assert.equal(ex.isThreadCardOpen(thIdle), false, 'idle/ready thread defaults collapsed');

  // User manually expands idle and collapses running -> poll preserves choices
  ex.threadOpenState.set('t-idle', true);
  ex.threadOpenState.set('t-run', false);
  assert.equal(ex.isThreadCardOpen(thIdle), true, 'manual expand must persist across polls');
  assert.equal(ex.isThreadCardOpen(thRun), false, 'manual collapse must persist across polls');

  // 2. Light palette persistence & DOM attribute application
  assert.equal(ex.readLightPalettePref(), 'slate');
  ex.writeLightPalettePref('warm');
  assert.equal(ex.readLightPalettePref(), 'warm');
  ex.applyLightPalette('warm');
  assert.equal(docAttrs.get('data-light-palette'), 'warm');

  // 3. Task card default pinned actions (complete + archive outside, dispatch/dossier/edit/link in overflow)
  const sampleTask = {
    taskKey: 'tsk-050',
    localId: 'tsk-050',
    title: 'Sample Task',
    status: 'active',
    issueRef: 'PDSTDTTA-15521',
    counts: { archived: 1 },
  };
  const htmlDefault = ex.renderCoordTaskCardHtml(sampleTask, [thRun, thIdle]);
  const overflowSplitIdx = htmlDefault.indexOf('class="pt-overflow-menu"');
  assert.ok(overflowSplitIdx > 0, 'Task card must render overflow menu');
  const outsidePart = htmlDefault.slice(0, overflowSplitIdx);
  const menuPart = htmlDefault.slice(overflowSplitIdx);
  assert.ok(outsidePart.includes('data-action="coord-task-complete"'), 'complete exposed by default');
  assert.ok(outsidePart.includes('data-action="coord-task-archive"'), 'archive exposed by default');
  assert.equal(outsidePart.includes('data-action="coord-task-dispatch"'), false, 'dispatch hidden in overflow by default');
  assert.ok(menuPart.includes('data-action="coord-task-dispatch"'), 'dispatch inside overflow menu');
  assert.ok(menuPart.includes('data-action="coord-task-dossier"'), 'dossier inside overflow menu');
  assert.ok(menuPart.includes('data-action="coord-task-edit"'), 'edit inside overflow menu');
  assert.ok(menuPart.includes('data-action="coord-task-link"'), 'link inside overflow menu');

  // Customize pinned actions -> dispatch & dossier outside, archive inside overflow
  ex.writePinnedTaskActionsPref(['complete', 'dispatch', 'dossier']);
  assert.deepEqual([...ex.readPinnedTaskActionsPref()], ['complete', 'dispatch', 'dossier']);
  ex.setPinned(['complete', 'dispatch', 'dossier']);
  const htmlCustom = ex.renderCoordTaskCardHtml(sampleTask, [thRun]);
  const customSplit = htmlCustom.indexOf('class="pt-overflow-menu"');
  const customOut = htmlCustom.slice(0, customSplit);
  const customMenu = htmlCustom.slice(customSplit);
  assert.ok(customOut.includes('data-action="coord-task-dispatch"'));
  assert.ok(customOut.includes('data-action="coord-task-dossier"'));
  assert.ok(customMenu.includes('data-action="coord-task-archive"'));

  // 4. All 11 companion FX + 6 legacy presets + whale-chan 3-state sprite mapping
  assert.equal(ex.readGoalCompanionSkinPref(), 'whale-chan', 'whale-chan is the new default');
  assert.equal(ex.GOAL_COMPANION_PRIMARY_FX.length, 11);
  assert.equal(ex.GOAL_COMPANION_SKINS.length, 17);
  for (const fxId of ex.GOAL_COMPANION_SKINS) {
    for (const mood of ['working', 'idle', 'alert']) {
      const markup = ex.renderGoalCompanionSvg(fxId, mood, 88);
      assert.ok(markup.includes(`data-skin="${fxId}"`), `${fxId} (${mood}) must render with data-skin`);
    }
  }
  // Whale-chan 3-state exact mapping
  const wRun = ex.renderGoalCompanionSvg('whale-chan', 'working');
  assert.ok(wRun.includes('/assets/whalechan/running.jpg') && wRun.includes('data-whale-state="running"'));
  const wIdle = ex.renderGoalCompanionSvg('whale-chan', 'idle');
  assert.ok(wIdle.includes('/assets/whalechan/idle.jpg') && wIdle.includes('data-whale-state="idle"'));
  const wWarn = ex.renderGoalCompanionSvg('whale-chan', 'alert');
  assert.ok(wWarn.includes('/assets/whalechan/warn.jpg') && wWarn.includes('data-whale-state="warn"') && wWarn.includes('gc-whale-alert-badge'));

  // 5. Thread card action diet & collapsed single-row markup
  const idleCardNoRep = ex.renderO2ThreadCard({
    threadId: 'thr-idle-test',
    localId: 'thr-101',
    conversationId: 'conv-101',
    bucket: 'idle',
    title: 'Idle test thread',
    usage: { totalTokens: 1_500_000 },
    reportCount: 0,
    modelDisplayName: 'Gemini 4 Neon',
  });
  assert.equal(idleCardNoRep.includes('o2-th done open'), false, 'idle card defaults collapsed');
  assert.ok(idleCardNoRep.includes('o2-th-collapsed-meta'), 'collapsed single-row telemetry shown');
  assert.ok(idleCardNoRep.includes('o2-th-hover-acts'), 'collapsed hover quick actions shown');
  assert.equal(idleCardNoRep.includes('data-action="thread-reports"'), false, 'reports button omitted when count=0');
  const thSplit = idleCardNoRep.indexOf('class="pt-overflow-menu"');
  assert.ok(thSplit > 0);
  const thOut = idleCardNoRep.slice(0, thSplit);
  const thMenu = idleCardNoRep.slice(thSplit);
  assert.ok(thOut.includes('data-action="preview"') && thOut.includes('data-action="archive"'));
  assert.ok(thMenu.includes('data-action="popout"') && thMenu.includes('data-action="sync-th"') && thMenu.includes('data-action="thread-brief"'));

  const runCardWithRep = ex.renderO2ThreadCard({
    threadId: 'thr-run-test',
    localId: 'thr-102',
    conversationId: 'conv-102',
    bucket: 'working',
    title: 'Running test thread',
    reportCount: 2,
  });
  assert.ok(runCardWithRep.includes('o2-th running open'), 'running card defaults open');
  assert.ok(runCardWithRep.includes('data-action="thread-reports"') && runCardWithRep.includes('报告 (2)'));

  // Legacy saved skin compatibility
  ex.writeGoalCompanionSkinPref('orb');
  assert.equal(ex.readGoalCompanionSkinPref(), 'orb');

  // Verify all 11 FX have zh-CN / en / zh-TW names in app.js I18N
  for (const fxId of ex.GOAL_COMPANION_PRIMARY_FX) {
    const keyPattern = fxId.includes('-') ? `'${fxId}':` : `${fxId}:`;
    const count = appJs.split(keyPattern).length - 1;
    assert.ok(count >= 3, `FX ${fxId} must have I18N entries across en/zh-CN/zh-TW (found ${count})`);
  }
});
