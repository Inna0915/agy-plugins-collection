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
        const prefix = idx >= 6 && source.slice(idx - 6, idx) === 'async ' ? 'async ' : '';
        return prefix + source.slice(idx, i + 1);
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

function extractI18nLiteral(source) {
  const start = source.indexOf('const I18N = {');
  assert.ok(start >= 0, 'Missing const I18N = {');
  const braceStart = source.indexOf('{', start);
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
        return source.slice(start, i + 1) + ';';
      }
    }
  }
  throw new Error('Unclosed I18N object');
}

function createWhalePokeDomHarness() {
  const byId = new Map();
  const VOID_TAGS = new Set(['IMG', 'BR', 'HR', 'INPUT', 'META', 'LINK', 'CIRCLE', 'PATH', 'RECT', 'LINE', 'POLYLINE']);

  function parseAttrs(attrText) {
    const map = new Map();
    const re = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let m;
    while ((m = re.exec(attrText)) !== null) {
      const name = m[1];
      const raw = m[2] ?? m[3] ?? m[4] ?? '';
      const val = raw
        .replace(/&quot;/g, '"')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
      map.set(name, val);
    }
    return map;
  }

  class MiniClassList {
    constructor(el) {
      this._el = el;
      this._set = new Set();
    }
    _syncFromAttr(str) {
      this._set = new Set(String(str || '').trim().split(/\s+/).filter(Boolean));
    }
    _writeAttr() {
      const val = [...this._set].join(' ');
      this._el._className = val;
      if (val) this._el._attrs.set('class', val);
      else this._el._attrs.delete('class');
    }
    add(...cls) {
      for (const c of cls) if (c) this._set.add(String(c));
      this._writeAttr();
    }
    remove(...cls) {
      for (const c of cls) this._set.delete(String(c));
      this._writeAttr();
    }
    toggle(c, force) {
      const want = force === undefined ? !this._set.has(c) : Boolean(force);
      if (want) this._set.add(c);
      else this._set.delete(c);
      this._writeAttr();
      return want;
    }
    contains(c) {
      return this._set.has(c);
    }
  }

  function matchesSingleSelector(el, sel) {
    const raw = sel.trim();
    if (!raw) return false;
    let rest = raw;
    const tagMatch = rest.match(/^([a-zA-Z][a-zA-Z0-9_-]*)/);
    if (tagMatch) {
      if (el.tagName !== tagMatch[1].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    const idRe = /#([a-zA-Z0-9_-]+)/g;
    let m;
    while ((m = idRe.exec(rest)) !== null) {
      if (el.id !== m[1]) return false;
    }
    const clsRe = /\.([a-zA-Z0-9_-]+)/g;
    while ((m = clsRe.exec(rest)) !== null) {
      if (!el.classList.contains(m[1])) return false;
    }
    const attrRe = /\[([a-zA-Z0-9_:-]+)(?:=["']?([^"'\]]*)["']?)?\]/g;
    while ((m = attrRe.exec(rest)) !== null) {
      const attrVal = el.getAttribute(m[1]);
      if (m[2] === undefined) {
        if (attrVal === null) return false;
      } else if (attrVal !== m[2]) {
        return false;
      }
    }
    return true;
  }

  function matchesSelector(el, selector) {
    return selector.split(',').some((part) => {
      const chain = part.trim().split(/\s+/).filter(Boolean);
      if (!chain.length) return false;
      if (!matchesSingleSelector(el, chain[chain.length - 1])) return false;
      let cur = el.parentElement;
      for (let i = chain.length - 2; i >= 0; i -= 1) {
        let found = false;
        while (cur) {
          if (matchesSingleSelector(cur, chain[i])) {
            found = true;
            cur = cur.parentElement;
            break;
          }
          cur = cur.parentElement;
        }
        if (!found) return false;
      }
      return true;
    });
  }

  function parseFragment(html, ownerDoc) {
    const root = new MiniElement('DIV', ownerDoc);
    const stack = [root];
    const tokenRe = /<\/?[a-zA-Z][^>]*>|[^<]+/g;
    let m;
    while ((m = tokenRe.exec(String(html || ''))) !== null) {
      const tok = m[0];
      const parent = stack[stack.length - 1];
      if (tok.startsWith('</')) {
        if (stack.length > 1) stack.pop();
      } else if (tok.startsWith('<')) {
        const selfClose = tok.endsWith('/>');
        const tagM = tok.match(/^<([a-zA-Z0-9_-]+)([\s\S]*?)\/?\s*>$/);
        if (!tagM) continue;
        const el = new MiniElement(tagM[1], ownerDoc);
        for (const [k, v] of parseAttrs(tagM[2]).entries()) {
          el.setAttribute(k, v);
        }
        parent.appendChild(el);
        if (!selfClose && !VOID_TAGS.has(el.tagName)) {
          stack.push(el);
        }
      } else {
        const decoded = tok
          .replace(/&quot;/g, '"')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&amp;/g, '&');
        parent._textContent += decoded;
      }
    }
    return [...root.children];
  }

  class MiniElement {
    constructor(tagName, ownerDoc) {
      this.nodeType = 1;
      this.tagName = String(tagName || 'DIV').toUpperCase();
      this._ownerDoc = ownerDoc;
      this._id = '';
      this._className = '';
      this._attrs = new Map();
      this.classList = new MiniClassList(this);
      this.children = [];
      this.parentNode = null;
      this._textContent = '';
      this.style = {};
      this.disabled = false;
      this.title = '';
      this.src = '';
      this.alt = '';
      this._listeners = [];
      this.dataset = new Proxy(
        {},
        {
          get: (_t, prop) => {
            if (typeof prop !== 'string') return undefined;
            const k = `data-${prop.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}`;
            return this._attrs.get(k);
          },
          set: (_t, prop, val) => {
            if (typeof prop !== 'string') return true;
            const k = `data-${prop.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}`;
            this._attrs.set(k, String(val));
            return true;
          },
          deleteProperty: (_t, prop) => {
            if (typeof prop !== 'string') return true;
            const k = `data-${prop.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}`;
            this._attrs.delete(k);
            return true;
          },
        },
      );
    }
    get id() {
      return this._id;
    }
    set id(v) {
      const next = String(v || '');
      if (this._id && byId.get(this._id) === this) byId.delete(this._id);
      this._id = next;
      if (next) {
        this._attrs.set('id', next);
        byId.set(next, this);
      } else {
        this._attrs.delete('id');
      }
    }
    get className() {
      return this._className;
    }
    set className(v) {
      this._className = String(v || '');
      this.classList._syncFromAttr(this._className);
      if (this._className) this._attrs.set('class', this._className);
      else this._attrs.delete('class');
    }
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this.children = [];
      this._textContent = String(v ?? '');
    }
    get innerHTML() {
      if (this.children.length === 0 && !this._textContent) return '';
      const childHtml = this.children
        .map((c) => `<${c.tagName.toLowerCase()}>${c.innerHTML}</${c.tagName.toLowerCase()}>`)
        .join('');
      return this._textContent + childHtml;
    }
    set innerHTML(html) {
      this.children = [];
      this._textContent = '';
      const nodes = parseFragment(html, this._ownerDoc);
      for (const n of nodes) this.appendChild(n);
    }
    insertAdjacentHTML(_pos, html) {
      const nodes = parseFragment(html, this._ownerDoc);
      for (const n of nodes) this.appendChild(n);
    }
    appendChild(child) {
      if (child.parentNode) child.remove();
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (child.parentNode) child.remove();
      child.parentNode = this;
      const idx = this.children.indexOf(ref);
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    setAttribute(k, v) {
      const s = String(v ?? '');
      this._attrs.set(k, s);
      if (k === 'id') this.id = s;
      else if (k === 'class') this.className = s;
      else if (k === 'title') this.title = s;
      else if (k === 'src') this.src = s;
      else if (k === 'alt') this.alt = s;
      else if (k === 'disabled') this.disabled = true;
    }
    getAttribute(k) {
      return this._attrs.has(k) ? this._attrs.get(k) : null;
    }
    removeAttribute(k) {
      this._attrs.delete(k);
      if (k === 'title') this.title = '';
      if (k === 'disabled') this.disabled = false;
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (matchesSelector(cur, sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const ch of node.children) {
          if (matchesSelector(ch, sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    addEventListener(type, fn, opts = false) {
      this._listeners.push({ type, fn, capture: Boolean(typeof opts === 'object' ? opts.capture : opts) });
    }
    removeEventListener(type, fn, opts = false) {
      const cap = Boolean(typeof opts === 'object' ? opts.capture : opts);
      this._listeners = this._listeners.filter((l) => !(l.type === type && l.fn === fn && l.capture === cap));
    }
    dispatchEvent(evt) {
      const e = {
        type: evt.type,
        target: this,
        currentTarget: this,
        bubbles: evt.bubbles !== false,
        shiftKey: Boolean(evt.shiftKey),
        key: evt.key || '',
        animationName: evt.animationName || '',
        _stopped: false,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {
          this._stopped = true;
        },
      };
      let cur = this;
      while (cur) {
        e.currentTarget = cur;
        for (const l of [...cur._listeners]) {
          if (l.type === e.type) l.fn(e);
        }
        if (!e.bubbles || e._stopped) break;
        cur = cur.parentElement;
      }
      if (
        e.type === 'keydown' &&
        !e.defaultPrevented &&
        !this.disabled &&
        this.tagName === 'BUTTON' &&
        (e.key === 'Enter' || e.key === ' ')
      ) {
        this.click({ shiftKey: e.shiftKey });
      }
      return true;
    }
    click(opts = {}) {
      return this.dispatchEvent({ type: 'click', bubbles: true, shiftKey: Boolean(opts.shiftKey) });
    }
    focus() {}
    getBoundingClientRect() {
      if (typeof this._rectFn === 'function') return this._rectFn(this);
      if (this._rect) return { ...this._rect };
      if (typeof this._ownerDoc?._resolveRect === 'function') {
        const r = this._ownerDoc._resolveRect(this);
        if (r) return r;
      }
      return { left: 10, top: 80, right: 320, bottom: 112, width: 310, height: 32 };
    }
  }

  const layoutState = {
    sidebarWidth: 420,
    boardTop: 48,
    boardBottom: 720,
    gcTopY: 138,
    titleBottom: 84,
    telemetryBottom: 122,
    bubbleHeight: 46,
  };

  const doc = {
    documentElement: new MiniElement('HTML', null),
    body: new MiniElement('BODY', null),
    activeElement: null,
    _listeners: [],
    _layoutState: layoutState,
    _resolveRect(el) {
      const sw = layoutState.sidebarWidth;
      const padX = sw <= 260 ? 12 : 34;
      const topLeft = padX;
      const topRight = Math.max(topLeft + 140, sw - padX);
      const topW = topRight - topLeft;
      const topY = layoutState.gcTopY;
      const topH = 52;
      if (el.classList?.contains?.('board-body')) {
        return { left: 0, top: layoutState.boardTop, right: sw, bottom: layoutState.boardBottom, width: sw, height: layoutState.boardBottom - layoutState.boardTop };
      }
      if (el.id === 'goal-title') {
        return { left: padX, top: layoutState.titleBottom - 24, right: topRight, bottom: layoutState.titleBottom, width: topW, height: 24 };
      }
      if (el.id === 'goal-coord-usage') {
        return { left: padX, top: layoutState.telemetryBottom - 34, right: topRight, bottom: layoutState.telemetryBottom, width: topW, height: 34 };
      }
      if (el.classList?.contains?.('gc-top')) {
        return { left: topLeft, top: topY, right: topRight, bottom: topY + topH, width: topW, height: topH };
      }
      if (el.classList?.contains?.('gc-avatar-btn')) {
        const aw = el.getAttribute?.('data-skin') === 'whale-chan' ? 52 : 44;
        return { left: topLeft, top: topY, right: topLeft + aw, bottom: topY + aw, width: aw, height: aw };
      }
      if (el.classList?.contains?.('gc-speech-bubble')) {
        const placement = el.getAttribute?.('data-placement') || 'right';
        const leftPx = parseFloat(el.style?.left) || (placement === 'right' ? 61 : 0);
        const maxW = parseFloat(el.style?.maxWidth) || Math.min(276, topW - leftPx);
        const w = Math.min(maxW, Math.max(120, Math.min(240, maxW)));
        const h = layoutState.bubbleHeight;
        const bLeft = topLeft + leftPx;
        let bTop = topY;
        if (placement === 'bottom') {
          bTop = topY + topH + 8;
        } else if (placement === 'top') {
          bTop = topY - 8 - h;
        } else {
          bTop = topY + (parseFloat(el.style?.top) || 0);
        }
        return { left: bLeft, top: bTop, right: bLeft + w, bottom: bTop + h, width: w, height: h };
      }
      return null;
    },
    createElement(tag) {
      return new MiniElement(tag, doc);
    },
    getElementById(id) {
      return byId.get(id) || null;
    },
    querySelector(sel) {
      return doc.body.querySelector(sel);
    },
    querySelectorAll(sel) {
      return doc.body.querySelectorAll(sel);
    },
    addEventListener(type, fn, opts = false) {
      doc._listeners.push({ type, fn, capture: Boolean(typeof opts === 'object' ? opts.capture : opts) });
    },
    removeEventListener(type, fn, opts = false) {
      const cap = Boolean(typeof opts === 'object' ? opts.capture : opts);
      doc._listeners = doc._listeners.filter((l) => !(l.type === type && l.fn === fn && l.capture === cap));
    },
  };
  doc.documentElement._ownerDoc = doc;
  doc.body._ownerDoc = doc;
  // Mirror real index.html:2 `<html data-status-tint="off" data-light-palette="slate">` parent chain
  doc.documentElement.setAttribute('data-status-tint', 'off');
  doc.documentElement.setAttribute('data-light-palette', 'slate');
  doc.documentElement.appendChild(doc.body);

  const boardBody = doc.createElement('div');
  boardBody.className = 'board-body';
  const threadsPane = doc.createElement('div');
  threadsPane.id = 'threads-pane';
  const reportsPane = doc.createElement('div');
  reportsPane.id = 'reports-pane';
  reportsPane.hidden = true;
  const goalCard = doc.createElement('div');
  goalCard.id = 'goal-card';
  goalCard.className = 'pt-card goal-card';
  const goalTitle = doc.createElement('div');
  goalTitle.id = 'goal-title';
  goalTitle.className = 'goal-title';
  const goalCoordUsage = doc.createElement('div');
  goalCoordUsage.id = 'goal-coord-usage';
  goalCoordUsage.className = 'goal-coord-usage';
  const goalCompanion = doc.createElement('div');
  goalCompanion.id = 'goal-companion';
  goalCompanion.className = 'goal-companion';
  goalCard.appendChild(goalTitle);
  goalCard.appendChild(goalCoordUsage);
  goalCard.appendChild(goalCompanion);
  threadsPane.appendChild(goalCard);
  boardBody.appendChild(threadsPane);
  boardBody.appendChild(reportsPane);
  doc.body.appendChild(boardBody);

  // Mount Settings Appearance Card inside doc.body (under <html data-light-palette="slate">)
  const settingsCard = doc.createElement('div');
  settingsCard.id = 'settings-appearance-card';
  settingsCard.className = 'pt-card appearance-card';
  settingsCard.innerHTML =
    '<div id="set-appearance-palette-seg" class="seg-group">' +
    '<button type="button" role="radio" class="seg-btn active" data-light-palette="slate" id="btn-palette-slate">Slate Frost</button>' +
    '<button type="button" role="radio" class="seg-btn" data-light-palette="warm" id="btn-palette-warm">Warm Paper</button>' +
    '</div>' +
    '<div id="set-appearance-task-actions"></div>' +
    '<div id="set-appearance-skin-grid" class="appearance-skin-grid" role="radiogroup"></div>' +
    '<div id="set-appearance-motion-seg" class="seg-group">' +
    '<button type="button" role="radio" class="seg-btn active" data-motion-pref="normal" id="btn-motion-normal">Standard</button>' +
    '<button type="button" role="radio" class="seg-btn" data-motion-pref="soft" id="btn-motion-soft">Soft</button>' +
    '<button type="button" role="radio" class="seg-btn" data-motion-pref="off" id="btn-motion-off">Off</button>' +
    '</div>' +
    '<button type="button" id="btn-appearance-status-tint" class="pt-switch"></button>' +
    '<button type="button" id="btn-appearance-reset" class="row-act">Reset</button>';
  doc.body.appendChild(settingsCard);

  return { doc, boardBody, goalCard, goalTitle, goalCoordUsage, goalCompanion, settingsCard, layoutState };
}

function extractCssRuleBlock(cssSrc, selectorPrefix) {
  const idx = cssSrc.indexOf(selectorPrefix);
  assert.ok(idx >= 0, `Missing CSS rule block: ${selectorPrefix}`);
  const braceOpen = cssSrc.indexOf('{', idx);
  assert.ok(braceOpen > idx, `Missing opening brace for ${selectorPrefix}`);
  let depth = 0;
  for (let i = braceOpen; i < cssSrc.length; i += 1) {
    if (cssSrc[i] === '{') depth += 1;
    else if (cssSrc[i] === '}') {
      depth -= 1;
      if (depth === 0) return cssSrc.slice(idx, i + 1);
    }
  }
  throw new Error(`Unclosed CSS rule block: ${selectorPrefix}`);
}

test('Whale-chan v2 static hygiene: exact CSS rule blocks, 3-locale dialogue pools (incl. waiting & zero-count-free), 19 infinite cap, and zero U+00B7', () => {
  const appJs = readLf(APP_JS_PATH);
  const css = readLf(CSS_PATH);
  const selfSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');

  assert.equal(appJs.includes('\u00B7'), false, 'app.js must contain zero U+00B7');
  assert.equal(css.includes('\u00B7'), false, 'theme.css must contain zero U+00B7');
  assert.equal(selfSrc.includes('\u00B7'), false, 'test file must contain zero U+00B7');
  assert.equal(/[\u25B2-\u25BF\u25C0-\u25C5]/.test(css), false, 'theme.css must contain zero Unicode triangles');
  assert.equal(/[\u25B2-\u25BF\u25C0-\u25C5]/.test(appJs), false, 'app.js must contain zero Unicode triangles');

  const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const infCount = (cssNoComments.match(/\binfinite\b/g) || []).length;
  assert.equal(infCount, 19, `theme.css must preserve strictly 19 infinite rules, got ${infCount}`);
  assert.equal(/transition\s*:\s*all\b/i.test(cssNoComments), false, 'Zero transition: all allowed');
  assert.equal(/--pt-surface\b(?!-)/.test(cssNoComments), false, 'Zero bare --pt-surface allowed');

  // Exact CSS rule-block assertions (inline flow slot directly below .gc-top: zero occlusion, zero top-clip)
  assert.equal(appJs.includes('function positionGoalCompanionBubble'), false, 'Fragile floating coordinate guesswork must be removed');
  const bubbleBlock = extractCssRuleBlock(cssNoComments, '.gc-speech-bubble {');
  assert.match(bubbleBlock, /position\s*:\s*relative\s*;/, '.gc-speech-bubble must be inline flow position: relative');
  assert.match(bubbleBlock, /display\s*:\s*block\s*;/, '.gc-speech-bubble must render as block slot');
  assert.match(bubbleBlock, /width\s*:\s*100%\s*;/, '.gc-speech-bubble must fill inline slot width cleanly');
  assert.equal(/position\s*:\s*absolute/i.test(bubbleBlock), false, '.gc-speech-bubble must NOT float over .gc-focus-btn or telemetry');
  const bubbleBeforeBlock = extractCssRuleBlock(cssNoComments, '.gc-speech-bubble::before {');
  assert.match(bubbleBeforeBlock, /top\s*:\s*-5px\s*;/, 'Inline speech bubble pointer triangle must point upward at avatar');
  const settledBlock = extractCssRuleBlock(cssNoComments, '.gc-speech-bubble.is-settled {');
  assert.match(settledBlock, /animation\s*:\s*none\s*;/);
  assert.match(settledBlock, /opacity\s*:\s*1\s*;/);
  const settledStickerBlock = extractCssRuleBlock(cssNoComments, '.gc-whale-reaction-sticker.is-settled .gc-sticker-el {');
  assert.match(settledStickerBlock, /opacity\s*:\s*0\.92\s*;/, 'Settled sticker must stay visible instead of opacity: 0');
  const motionOffStickerBlock = extractCssRuleBlock(cssNoComments, ':root[data-motion="off"] .gc-whale-reaction-sticker .gc-sticker-el,');
  assert.match(motionOffStickerBlock, /opacity\s*:\s*0\.92\s*!important\s*;/, 'data-motion=off must keep reaction sticker statically visible');
  const liveBlock = extractCssRuleBlock(cssNoComments, '.gc-speech-live.sr-only {');
  assert.match(liveBlock, /position\s*:\s*absolute\s*;/);

  // Soft mode preserves distinct reaction animations & aligns leaving fade-out duration (0.36s)
  assert.match(extractCssRuleBlock(cssNoComments, ':root[data-motion="soft"] .gc-avatar-btn.is-poked.whale-poke-hop .gc-svg {'), /ptGcWhalePokeHopSoft/);
  assert.match(extractCssRuleBlock(cssNoComments, ':root[data-motion="soft"] .gc-avatar-btn.is-poked.whale-poke-shy .gc-svg {'), /ptGcWhalePokeShySoft/);
  assert.match(extractCssRuleBlock(cssNoComments, ':root[data-motion="soft"] .gc-avatar-btn.is-poked.whale-poke-proud .gc-svg {'), /ptGcWhalePokeProudSoft/);
  assert.match(extractCssRuleBlock(cssNoComments, ':root[data-motion="soft"] .gc-avatar-btn.is-poked.whale-poke-shake .gc-svg {'), /ptGcWhalePokeShakeSoft/);
  assert.match(extractCssRuleBlock(cssNoComments, ':root[data-motion="soft"] .gc-speech-bubble.is-leaving {'), /animation-duration\s*:\s*0\.36s\s*;/);

  // 3 palettes & pause/off gates (including .gc-poke-burst under :root.pt-anim-paused)
  assert.ok(extractCssRuleBlock(cssNoComments, ':root[data-theme="light"] .gc-speech-bubble {'));
  assert.ok(extractCssRuleBlock(cssNoComments, ':root[data-theme="light"][data-light-palette="warm"] .gc-speech-bubble {'));
  assert.ok(extractCssRuleBlock(cssNoComments, ':root[data-motion="off"] .gc-speech-bubble {'));
  const pausedPokeIdx = cssNoComments.indexOf(':root.pt-anim-paused .gc-avatar-btn.whale-poke-hop .gc-svg');
  assert.ok(pausedPokeIdx > 0);
  const pausedPokeBlock = cssNoComments.slice(pausedPokeIdx, cssNoComments.indexOf('}', pausedPokeIdx) + 1);
  assert.ok(pausedPokeBlock.includes(':root.pt-anim-paused .gc-poke-burst'), '.gc-poke-burst must be paused under :root.pt-anim-paused');

  // 3-locale I18N symmetry & pool capacities (including waiting pool & zero-count-free fx running templates)
  const i18nCtx = vm.createContext({ Math, Number, String, Boolean, Array, Object });
  vm.runInContext(`${extractI18nLiteral(appJs)}\nglobalThis.__I18N = I18N;`, i18nCtx);
  const i18n = i18nCtx.__I18N;
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    const d = i18n[loc];
    assert.ok(d, `Missing locale ${loc}`);
    assert.ok(String(d.gcWhalePokeTip || '').trim().length > 0, `${loc}.gcWhalePokeTip required`);
    assert.ok(String(d.gcFxPokeTip || '').trim().length > 0, `${loc}.gcFxPokeTip required`);
    assert.ok(String(d.gcBubbleDismissAria || '').trim().length > 0, `${loc}.gcBubbleDismissAria required`);
    assert.ok(Array.isArray(d.gcSwitchingBubbleLines) && d.gcSwitchingBubbleLines.length >= 2, `${loc}.gcSwitchingBubbleLines >= 2 required`);
    assert.ok(d.gcWhaleDialogues.running.length >= 6, `${loc}.gcWhaleDialogues.running must have >= 6 lines`);
    assert.ok(d.gcWhaleDialogues.idle.length >= 6, `${loc}.gcWhaleDialogues.idle must have >= 6 lines`);
    assert.ok(d.gcWhaleDialogues.waiting.length >= 4, `${loc}.gcWhaleDialogues.waiting must have >= 4 lines`);
    assert.ok(d.gcWhaleDialogues.warn.length >= 4, `${loc}.gcWhaleDialogues.warn must have >= 4 lines`);
    assert.ok(d.gcWhaleDialogues.combo.length >= 5, `${loc}.gcWhaleDialogues.combo must have >= 5 lines`);
    for (const poolName of ['running', 'idle', 'waiting', 'warn', 'combo']) {
      assert.ok(d.gcCyberpetDialogues[poolName].length >= 3, `${loc}.gcCyberpetDialogues.${poolName} >= 3`);
      assert.ok(d.gcFxPulseDialogues[poolName].length >= 3, `${loc}.gcFxPulseDialogues.${poolName} >= 3`);
    }
    assert.ok(
      d.gcFxPulseDialogues.running.some((s) => !s.includes('{running}') && !s.includes('{total}')),
      `${loc}.gcFxPulseDialogues.running must include zero-count-free coordinator-only fallback`,
    );
  }
});

test('Whale-chan v2 interactive VM: inline flow bubble slot, Settings click not hijacked, reaction order preserved across auto/manual close, stale scopeEpoch guard, full-rebuild sticker preservation, real refreshBoard poll, coordinatorLive.isRunning, unread vs decision, soft sync & a11y', async () => {
  const appJs = readLf(APP_JS_PATH);
  const { doc, boardBody, goalTitle, goalCoordUsage, goalCompanion, settingsCard, layoutState } = createWhalePokeDomHarness();
  const storeMap = new Map();
  const mockStorage = {
    getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => storeMap.set(k, String(v)),
  };

  let nowMs = 1_700_000_000_000;
  let nextTimerId = 1;
  const timers = new Map();
  const fakeSetTimeout = (fn, delay = 0) => {
    const id = nextTimerId;
    nextTimerId += 1;
    timers.set(id, { id, fn, dueAt: nowMs + Math.max(0, Number(delay) || 0) });
    return id;
  };
  const fakeClearTimeout = (id) => {
    timers.delete(id);
  };
  const advanceTimers = (ms) => {
    const target = nowMs + ms;
    while (true) {
      let earliest = null;
      for (const entry of timers.values()) {
        if (entry.dueAt <= target && (!earliest || entry.dueAt < earliest.dueAt)) {
          earliest = entry;
        }
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      nowMs = earliest.dueAt;
      earliest.fn();
    }
    nowMs = target;
  };

  const constStart = appJs.indexOf('const GOAL_COMPANION_POKE_COMBO_WINDOW_MS = 3000;');
  const constEnd = appJs.indexOf('function resolveCompanionFxState(', constStart);
  assert.ok(constStart > 0 && constEnd > constStart, 'Missing Whale-chan expression constants block');
  const whaleConstsBlock = appJs.slice(constStart, constEnd);

  const fnNames = [
    'readGoalCompanionSkinPref',
    'writeGoalCompanionSkinPref',
    'readMotionPreference',
    'writeMotionPreference',
    'readLightPalettePref',
    'writeLightPalettePref',
    'applyLightPalette',
    'applyMotionPreference',
    'resolveGoalCompanionSegCount',
    'getGoalCompanionStateSegCount',
    'getGoalCompanionSkin',
    'getNextGoalCompanionSkin',
    'getMotionPreference',
    'isGoalCompanionMotionReduced',
    'getGoalCompanionMotionTierScale',
    'detachGoalCompanionAnimListener',
    'clearGoalCompanionPokeAnimBinding',
    'clearGoalCompanionPokeBurstBinding',
    'clearGoalCompanionEnterAnimBinding',
    'clearGoalCompanionPokeTimers',
    'clearGoalCompanionTransitionTimers',
    'clearGoalCompanionTransientDom',
    'clearGoalCompanionTransientAnimations',
    'syncGoalCardMood',
    'resetGoalCompanionInteraction',
    'resetGoalCompanionState',
    'isGoalCompanionThreadWorking',
    'isGoalCompanionThreadMergeable',
    'isGoalCompanionThreadErrorOrStalled',
    'resolveGoalCompanionThreadLabel',
    'resolveGoalCompanionWorkingActivity',
    'extractGoalCompanionThreadSteps',
    'stripGoalCompanionInlineMd',
    'resolveGoalCompanionProgressJumpTarget',
    'resolveGoalCompanionProgressTip',
    'doesGoalCompanionDecisionBelongToTrack',
    'buildGoalCompanionContextPills',
    'parseGoalCompanionTrackSortSeq',
    'sortGoalCompanionParallelTracks',
    'buildGoalCompanionParallelTracks',
    'buildGoalCompanionCoordLiveSig',
    'resolveGoalCompanionCoordLiveActivity',
    'buildGoalCompanionRatioProgress',
    'computeGoalCompanionProgress',
    'computeGoalCompanionState',
    'renderGoalCompanionCuteFaceSvg',
    'getGoalCompanionOrbSymbolMarkup',
    'renderGoalCompanionOrbSvg',
    'renderGoalCompanionPixelSvg',
    'renderGoalCompanionGeoSvg',
    'renderGoalCompanionFluidSvg',
    'renderGoalCompanionPulseSvg',
    'renderGoalCompanionBotSvg',
    'resolveCompanionFxState',
    'resolveWhaleChanExpressionSprite',
    'pickWhaleChanReaction',
    'getWhaleChanReactionStickerMarkup',
    'getWhaleChanOverlayMarkup',
    'renderGoalCompanionWhaleChanSvg',
    'renderGoalCompanionAuroraSvg',
    'renderGoalCompanionWaveSvg',
    'renderGoalCompanionGyroSvg',
    'renderGoalCompanionNeuralSvg',
    'renderGoalCompanionMatrixSvg',
    'renderGoalCompanionRadarSvg',
    'renderGoalCompanionDnaSvg',
    'renderGoalCompanionSparkSvg',
    'renderGoalCompanionRingSvg',
    'renderGoalCompanionCyberpetSvg',
    'renderGoalCompanionSvg',
    'getValidGoalCompanionSnap',
    'isGoalCompanionScopeSwitching',
    'computeGoalCompanionLiveCounts',
    'formatCompanionDialogueLine',
    'pickGoalCompanionDialogue',
    'getGoalCompanionAvatarTip',
    'buildGoalCompanionBubbleAriaLabel',
    'syncGoalCompanionSpeechLiveRegion',
    'insertGoalCompanionBubbleInline',
    'removeGoalCompanionBubbleWithScrollComp',
    'renderGoalCompanionBubbleHtml',
    'applyWhaleChanReactionDom',
    'syncGoalCompanionBubbleDom',
    'dismissGoalCompanionBubble',
    'getGoalCompanionPokeText',
    'renderGoalCompanionPillsInnerHtml',
    'renderGoalCompanionTrackRowHtml',
    'renderGoalCompanionTracksMoreHtml',
    'renderGoalCompanionTracksInnerHtml',
    'renderGoalCompanionTracksHtml',
    'syncGoalCompanionTrackRowNode',
    'syncGoalCompanionTracksSlot',
    'renderGoalCompanionHtml',
    'scheduleGoalCompanionNextFramePair',
    'syncGoalCompanionOptionalAttr',
    'syncGoalCompanionDisabled',
    'extractGoalCompanionSvgInner',
    'patchGoalCompanionAvatarMoodContent',
    'syncGoalCompanionSegTrackNodes',
    'patchGoalCompanionInPlace',
    'hadDotChanged',
    'applyGoalCompanionOneShotFeedback',
    'renderGoalCompanion',
    'triggerGoalCompanionPoke',
    'setGoalCompanionSkin',
    'setLightPalette',
    'setMotionPreference',
    'cycleGoalCompanionSkin',
    'renderAppearanceSettingsCard',
    'bindAppearanceSettingsEvents',
    'getActiveGoalCompanionSkinPopoverEl',
    'getGoalCompanionSkinTriggerBtn',
    'syncGoalCompanionSkinButtonAria',
    'positionGoalCompanionSkinPopover',
    'renderGoalCompanionSkinPopover',
    'canRestoreGoalCompanionSkinFocus',
    'unbindGoalCompanionSkinPopoverGlobalEvents',
    'closeGoalCompanionSkinPopover',
    'bindGoalCompanionSkinPopoverGlobalEvents',
    'openGoalCompanionSkinPopover',
    'toggleGoalCompanionSkinPopover',
    'handleGoalCompanionAction',
    'bindGoalCompanionEvents',
    'switchBoardTab',
    'refreshBoard',
  ];

  const snippet = [
    extractI18nLiteral(appJs),
    'let curLocale = "zh-CN";',
    'const L = () => I18N[curLocale] || I18N.en;',
    'const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");',
    'const ICONS = { chevronRight: "<svg></svg>", check: "<svg></svg>", branch: "<svg></svg>" };',
    'const GOAL_COMPANION_SKIN_STORAGE_KEY = "apt.companionSkin";',
    'const GOAL_COMPANION_DEFAULT_SKIN = "whale-chan";',
    'const GOAL_COMPANION_PRIMARY_FX = ["whale-chan", "aurora", "wave", "gyro", "neural", "matrix", "radar", "dna", "spark", "ring", "cyberpet"];',
    'const GOAL_COMPANION_SKINS = [...GOAL_COMPANION_PRIMARY_FX, "orb", "pixel", "geo", "fluid", "pulse", "bot"];',
    'const GOAL_COMPANION_MOTION_PREFS = ["normal", "soft", "off"];',
    'const GOAL_COMPANION_MAX_EXACT_SEGS = 16;',
    'const GOAL_COMPANION_SEG_COUNT = 16;',
    'const GOAL_COMPANION_MAX_COLLAPSED_TRACKS = 3;',
    'let goalCompanionSkin = "whale-chan";',
    'let motionPreference = "normal";',
    'let workspace = "/demo";',
    'let activeScopeKey = "/demo";',
    'let scopeEpoch = 1;',
    'let lastSnapScopeEpoch = 1;',
    'let hostProjectId = "";',
    'let manualPopoutConvId = "";',
    'let lastCoordinatorTurnStamp = "";',
    'let lastBoardKey = "";',
    'let lastSnap = null;',
    'let boardRefreshInFlight = false;',
    'let boardRefreshQueued = false;',
    'let boardRefreshQueuedForce = false;',
    'let sortMode = "status";',
    'let decisionsPanelCollapsed = false;',
    'const getHostConvId = () => "";',
    'const supportsBatchArchiveWorktrees = () => false;',
    'const getArchivableWorktreeThreads = () => [];',
    'let lastBgPollBoardAt = 0;',
    'const BG_POLL_MIN_INTERVAL_MS = 0;',
    'let settingsScreenOpen = false;',
    'let openThreadId = "";',
    'let openThreadObj = null;',
    'let openDossierTaskKey = "";',
    'let openExternalCodexSessionId = "";',
    'let isLiveOk = true;',
    'let loadedSettingsData = { scopeKey: "/demo" };',
    'let settingsNeedsRefresh = false;',
    'let lastSettingsAutoLoadAt = 0;',
    'const SETTINGS_AUTO_REFRESH_MIN_MS = 60000;',
    'const API_READ_TIMEOUT_MS = 10000;',
    'const threadOpenState = new Map();',
    'const expandedCustomDecisionIds = new Set();',
    'const decisionCustomDrafts = new Map();',
    'const decisionImeComposingIds = new Set();',
    'let deferredDecisionsList = null;',
    'let lastDecisionsRenderKey = "";',
    'let lastHasGitRepo = true;',
    'const isPanelHidden = () => false;',
    'const syncHostConversationScope = async () => false;',
    'const buildScopePayload = (extra = {}) => ({ workspace, ...extra });',
    'const inspectServerInfo = () => {};',
    'const setLiveStatus = (v) => { isLiveOk = Boolean(v); };',
    'const clearExpiredToastOnRecovery = () => {};',
    'const clearToast = () => {};',
    'const loadSettingsData = () => {};',
    'const isSettingsDraftDirty = () => false;',
    'const applyLocale = (loc) => { if (I18N[loc]) curLocale = loc; };',
    'let __nextPollData = null;',
    'const fetchJsonWithTimeout = async () => ({ data: __nextPollData || lastSnap || { ok: true } });',
    'const setPollStateData = (d) => { __nextPollData = d; };',
    'let lastGoalCompanionKey = "";',
    'let goalCompanionLastState = null;',
    'let goalCompanionSelectedTrackKey = null;',
    'let goalCompanionTracksExpanded = false;',
    'let goalCompanionPokeCount = 0;',
    'let goalCompanionPokeActive = false;',
    'let goalCompanionPokeMood = "";',
    'let goalCompanionPokeComboCount = 0;',
    'let goalCompanionLastPokeAt = 0;',
    'let goalCompanionPokeIsCombo = false;',
    'let goalCompanionPokeComboOrder = 0;',
    'let goalCompanionPokeTimestamps = [];',
    'let goalCompanionPokeReaction = "";',
    'let goalCompanionPokeReactionOrder = 0;',
    'let goalCompanionPokeLockedSprite = null;',
    'let lightPalette = "slate";',
    'const LIGHT_PALETTE_STORAGE_KEY = "apt.lightPalette";',
    'const LIGHT_PALETTES = ["slate", "warm"];',
    'const MOTION_PREFERENCE_STORAGE_KEY = "apt.motionPreference";',
    'let goalCompanionPokeBubbleText = "";',
    'let goalCompanionPokeBubblePool = "";',
    'let goalCompanionPokeBubbleSkin = "";',
    'let goalCompanionPokeBubbleSeq = 0;',
    'let goalCompanionPokeBubbleClosing = false;',
    'let goalCompanionPokeBubbleFadeTimer = null;',
    'const goalCompanionLastLineByPool = Object.create(null);',
    'let goalCompanionPokeResetTimer = null;',
    'let goalCompanionPokeAnimTimer = null;',
    'let goalCompanionPokeBurstTimer = null;',
    'let goalCompanionPokeRafId = 0;',
    'let goalCompanionPokeRafToken = 0;',
    'let goalCompanionPokeAnimHandler = null;',
    'let goalCompanionPokeAnimTarget = null;',
    'let goalCompanionPokeBurstAnimHandler = null;',
    'let goalCompanionPokeBurstAnimTarget = null;',
    'let goalCompanionEnterTimer = null;',
    'let goalCompanionEnterRafId = 0;',
    'let goalCompanionEnterRafToken = 0;',
    'let goalCompanionEnterAnimHandler = null;',
    'let goalCompanionEnterAnimTarget = null;',
    'let goalCompanionEnterActiveCls = "";',
    'let goalCompanionProgBoostTimer = null;',
    'let goalCompanionSkinPopoverOpen = false;',
    'let goalCompanionSkinPopoverEl = null;',
    'let goalCompanionSkinDocClickBound = false;',
    'let goalCompanionSkinScrollBound = false;',
    'let goalCompanionSkinResizeBound = false;',
    'let goalCompanionSkinDocClickHandler = null;',
    'let goalCompanionSkinScrollHandler = null;',
    'let goalCompanionSkinResizeHandler = null;',
    'let currentTab = "threads";',
    'const markBoardDomMutated = () => {};',
    whaleConstsBlock,
    ...fnNames.map((fn) => extractBalancedFn(appJs, fn)),
    'const elDrawer = null; const elNewBtn = null; const elBoardBody = null; const elBoardScreen = { hidden: false }; const elThreadScreen = { hidden: true }; const loadProjectReports = () => {}; const loadMemory = () => {}; const renderBoard = (s) => renderGoalCompanion(s); const syncPanelMotionState = () => {}; const syncLiveDurationTimer = () => {}; const scheduleNextBoardPoll = () => {};',
    'globalThis.__API = { I18N, WHALE_CHAN_EXPRESSION_TABLE, WHALE_CHAN_OPTIONAL_ASSETS, resolveWhaleChanExpressionSprite, computeGoalCompanionState, renderGoalCompanion, triggerGoalCompanionPoke, dismissGoalCompanionBubble, resetGoalCompanionInteraction, resetGoalCompanionState, setGoalCompanionSkin, setMotionPreference, setLightPalette, openGoalCompanionSkinPopover, renderAppearanceSettingsCard, bindAppearanceSettingsEvents, handleGoalCompanionAction, switchBoardTab, refreshBoard, setPollStateData, setScopeEpochs: (cur, snapEp) => { scopeEpoch = cur; lastSnapScopeEpoch = snapEp; }, setSnap: (s) => { lastSnap = s; lastSnapScopeEpoch = scopeEpoch; }, setMotion: (m) => { motionPreference = m; }, getState: () => ({ skin: goalCompanionSkin, motion: motionPreference, palette: lightPalette, pokeActive: goalCompanionPokeActive, reaction: goalCompanionPokeReaction, reactionOrder: goalCompanionPokeReactionOrder, comboCount: goalCompanionPokeComboCount, bubbleText: goalCompanionPokeBubbleText, bubblePool: goalCompanionPokeBubblePool, popOpen: goalCompanionSkinPopoverOpen }) };',
  ].join('\n\n');

  const FakeDate = Object.assign(function FakeDate(...a) { return new Date(...a); }, {
    now: () => nowMs,
  });
  const mockWin = { innerWidth: 420, innerHeight: 720, addEventListener() {}, removeEventListener() {} };
  const ctx = vm.createContext({
    document: doc,
    window: mockWin,
    getSafeLocalStorage: () => mockStorage,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    requestAnimationFrame: (fn) => fakeSetTimeout(fn, 16),
    cancelAnimationFrame: fakeClearTimeout,
    Date: FakeDate,
    URLSearchParams,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    JSON,
  });
  vm.runInContext(snippet, ctx);
  const api = ctx.__API;

  const makeRunningSnap = (done = 3, subActivity = 'Editing app.js') => ({
    ok: true,
    scopeKey: '/demo',
    currentBranch: 'feat/whalechan-poke-dialogue',
    coordinator: { conversationId: 'conv-coord', title: '[Coordinator] Demo' },
    threads: [
      { threadId: 't1', localId: 'thr-001', title: 'Task A', bucket: 'working', archived: false, activity: subActivity, stepsProgress: { done, total: 10 } },
      { threadId: 't2', localId: 'thr-002', title: 'Task B', bucket: 'working', archived: false, stepsProgress: { done: 2, total: 10 } },
      { threadId: 't3', localId: 'thr-003', title: 'Task C', bucket: 'idle', archived: false, stepsProgress: { done: 5, total: 5 } },
    ],
    decisions: [],
    tasks: [],
  });
  const makeIdleSnap = () => ({
    ok: true,
    scopeKey: '/demo',
    currentBranch: 'feat/whalechan-poke-dialogue',
    coordinator: { conversationId: 'conv-coord', title: '[Coordinator] Demo' },
    threads: [
      { threadId: 't1', localId: 'thr-001', title: 'Task A', bucket: 'idle', archived: false },
      { threadId: 't2', localId: 'thr-002', title: 'Task B', bucket: 'idle', archived: false },
      { threadId: 't3', localId: 'thr-003', title: 'Task C', bucket: 'idle', archived: false },
    ],
    decisions: [],
    tasks: [],
  });
  const makeWarnSnap = () => ({
    ok: true,
    scopeKey: '/demo',
    currentBranch: 'feat/whalechan-poke-dialogue',
    coordinator: { conversationId: 'conv-coord', title: '[Coordinator] Demo' },
    threads: [
      { threadId: 't1', localId: 'thr-001', title: 'Broken', bucket: 'idle', waitingReason: 'error', archived: false },
      { threadId: 't2', localId: 'thr-002', title: 'Ready', bucket: 'idle', archived: false },
    ],
    decisions: [],
    tasks: [],
  });

  // 1. Expression extension slot: zero 404 fallback + seamless optional asset activation
  assert.equal(api.resolveWhaleChanExpressionSprite('happy', 'running').src, '/assets/whalechan/idle.jpg');
  assert.equal(api.resolveWhaleChanExpressionSprite('shy', 'running').src, '/assets/whalechan/running.jpg');
  assert.equal(api.resolveWhaleChanExpressionSprite('proud', 'idle').src, '/assets/whalechan/running.jpg');
  assert.equal(api.resolveWhaleChanExpressionSprite('puffed', 'running').src, '/assets/whalechan/warn.jpg');
  api.WHALE_CHAN_OPTIONAL_ASSETS.add('shy.jpg');
  const dedicatedShy = api.resolveWhaleChanExpressionSprite('shy', 'running');
  assert.equal(dedicatedShy.src, '/assets/whalechan/shy.jpg');
  assert.equal(dedicatedShy.isDedicated, true);
  api.WHALE_CHAN_OPTIONAL_ASSETS.delete('shy.jpg');

  // 2. Render running state on whale-chan; avatar click & Shift+click NEVER switch skin
  const runSnap1 = makeRunningSnap(3, 'Editing app.js');
  api.setSnap(runSnap1);
  api.renderGoalCompanion(runSnap1);
  const avatarBtn = () => goalCompanion.querySelector('.gc-avatar-btn');
  const skinBtn = () => goalCompanion.querySelector('.gc-skin-btn');
  assert.equal(avatarBtn().getAttribute('data-companion-action'), 'poke');
  assert.equal(avatarBtn().getAttribute('title'), api.I18N['zh-CN'].gcWhalePokeTip);

  avatarBtn().click();
  assert.equal(api.getState().skin, 'whale-chan', 'Click on Whale-chan avatar must NEVER switch skin');
  const runBubble1 = goalCompanion.querySelector('.gc-speech-bubble');
  assert.ok(runBubble1, 'Clicking Whale-chan must show speech bubble');
  assert.equal(runBubble1.getAttribute('data-pool'), 'running');
  assert.ok(runBubble1.textContent.includes('2'), `Running bubble must interpolate live running count (got: ${runBubble1.textContent})`);
  assert.equal(api.getState().reaction, 'proud');
  assert.equal(avatarBtn().classList.contains('whale-poke-proud'), true);
  assert.ok(goalCompanion.querySelector('.gc-whale-reaction-sticker.is-reaction-proud'));

  // Shift+click on avatar also NEVER switches skin, and triggers next distinct line + shy blush
  advanceTimers(3200); // expire combo window (>3s) before next click
  avatarBtn().click({ shiftKey: true });
  assert.equal(api.getState().skin, 'whale-chan', 'Shift+click on avatar must NEVER switch skin');
  const runBubble2 = goalCompanion.querySelector('.gc-speech-bubble');
  assert.ok(runBubble2);
  assert.notEqual(runBubble2.textContent, runBubble1.textContent, 'Adjacent clicks in same pool must never repeat identical line');
  assert.equal(api.getState().reaction, 'shy');
  assert.ok(goalCompanion.querySelector('.gc-whale-blush'), 'Shy reaction must show anime pink blush overlay');
  assert.ok(goalCompanion.querySelector('.gc-whale-reaction-sticker.is-reaction-shy'));

  // 3rd non-combo poke in running -> happy reaction briefly shows idle.jpg + hop + hearts/sparkle sticker
  advanceTimers(3200);
  avatarBtn().click();
  assert.equal(api.getState().reaction, 'happy');
  assert.equal(goalCompanion.querySelector('.gc-whale-img').getAttribute('src'), '/assets/whalechan/idle.jpg');
  assert.ok(goalCompanion.querySelector('.gc-whale-reaction-sticker.is-reaction-happy'));

  // Verify strict zero-adjacent-repeat across 12 consecutive pokes in running pool
  let prevRunLine = goalCompanion.querySelector('.gc-speech-bubble').textContent;
  for (let i = 0; i < 12; i += 1) {
    advanceTimers(3200);
    avatarBtn().click();
    const curLine = goalCompanion.querySelector('.gc-speech-bubble').textContent;
    assert.notEqual(curLine, prevRunLine, `Running pool repeated line on iteration ${i}: ${curLine}`);
    prevRunLine = curLine;
  }

  // 3. 3-second combo (>= 3 clicks) Easter egg -> warn.jpg + whale-poke-shake + steam/! sticker + combo pool
  advanceTimers(4000); // clean slate
  assert.equal(goalCompanion.querySelector('.gc-speech-bubble'), null);
  assert.equal(goalCompanion.querySelector('.gc-whale-img').getAttribute('src'), '/assets/whalechan/running.jpg');
  avatarBtn().click();
  advanceTimers(400);
  avatarBtn().click();
  advanceTimers(400);
  avatarBtn().click(); // 3rd click within 800ms <= 3000ms
  assert.equal(api.getState().comboCount, 3);
  assert.equal(api.getState().reaction, 'puffed');
  const whaleRoot = goalCompanion.querySelector('.gc-svg-whale-chan');
  assert.equal(whaleRoot.getAttribute('data-whale-reaction'), 'puffed');
  assert.equal(whaleRoot.getAttribute('data-whale-state'), 'warn');
  assert.equal(goalCompanion.querySelector('.gc-whale-img').getAttribute('src'), '/assets/whalechan/warn.jpg');
  assert.ok(goalCompanion.querySelector('.gc-whale-reaction-sticker.is-reaction-puffed'));
  assert.ok(goalCompanion.querySelector('.gc-poke-burst'));
  const comboBubble3 = goalCompanion.querySelector('.gc-speech-bubble');
  assert.equal(comboBubble3.getAttribute('data-pool'), 'combo');
  assert.ok(api.I18N['zh-CN'].gcWhaleDialogues.combo.includes(comboBubble3.textContent));

  // 4th click within 3s stays in combo Easter egg and picks a DIFFERENT combo line
  advanceTimers(300);
  avatarBtn().click();
  assert.equal(api.getState().comboCount, 4);
  assert.equal(api.getState().reaction, 'puffed');
  const comboBubble4 = goalCompanion.querySelector('.gc-speech-bubble');
  assert.equal(comboBubble4.getAttribute('data-pool'), 'combo');
  assert.notEqual(comboBubble4.textContent, comboBubble3.textContent, 'Adjacent combo pokes must not repeat');

  // 4. Real refreshBoard(false, { fromPoll: true }) 3.5s poll during active bubble must NOT wipe, recreate, or flicker the bubble!
  const bubbleNodeBeforePoll = goalCompanion.querySelector('.gc-speech-bubble');
  const updatedRunningSnap = makeRunningSnap(7, 'Running tests');
  api.setPollStateData(updatedRunningSnap);
  advanceTimers(3500);
  await api.refreshBoard(false, { fromPoll: true });
  assert.ok(goalCompanion.querySelector('.gc-speech-bubble') === bubbleNodeBeforePoll, 'Real refreshBoard(fromPoll:true) at 3500ms must preserve exact active bubble DOM node without flicker');
  assert.equal(goalCompanion.querySelector('.gc-whale-img').getAttribute('src'), '/assets/whalechan/warn.jpg', 'Active reaction sprite must survive poll');
  assert.equal(goalCompanion.querySelector('.gc-pct').textContent, '56%', 'Real progress telemetry still updates in place during poll (14/25 = 56%)');

  // Auto fade-out at 3580ms (.is-leaving) and full cleanup & smooth restore at 3800ms
  advanceTimers(100); // 3600ms since poke #4
  assert.equal(goalCompanion.querySelector('.gc-speech-bubble')?.classList.contains('is-leaving'), true);
  advanceTimers(260); // 3860ms > 3800ms
  assert.equal(goalCompanion.querySelector('.gc-speech-bubble'), null, 'Bubble must auto-dismiss after 3.8s');
  assert.equal(api.getState().pokeActive, false);
  assert.equal(goalCompanion.querySelector('.gc-whale-img').getAttribute('src'), '/assets/whalechan/running.jpg', 'Whale-chan must smoothly restore to live state sprite');
  assert.equal(goalCompanion.querySelector('.gc-whale-reaction-sticker'), null);
  assert.equal(goalCompanion.querySelector('.gc-whale-blush'), null);

  // 5. Click bubble itself dismisses immediately
  avatarBtn().click();
  const dismissableBubble = goalCompanion.querySelector('.gc-speech-bubble');
  assert.ok(dismissableBubble);
  dismissableBubble.click();
  assert.equal(goalCompanion.querySelector('.gc-speech-bubble'), null, 'Clicking bubble must dismiss immediately');
  assert.equal(api.getState().pokeActive, false);

  // 6. Idle & Warn states trigger respective pools with live {ready} and {total} interpolation
  const idleSnap = makeIdleSnap();
  api.setSnap(idleSnap);
  api.renderGoalCompanion(idleSnap);
  avatarBtn().click();
  const idleBubble = goalCompanion.querySelector('.gc-speech-bubble');
  assert.equal(idleBubble.getAttribute('data-pool'), 'idle');
  assert.ok(idleBubble.textContent.includes('3'), `Idle bubble must interpolate live ready count (got: ${idleBubble.textContent})`);
  idleBubble.click();

  const warnSnap = makeWarnSnap();
  api.setSnap(warnSnap);
  api.renderGoalCompanion(warnSnap);
  avatarBtn().click();
  const warnBubble = goalCompanion.querySelector('.gc-speech-bubble');
  assert.equal(warnBubble.getAttribute('data-pool'), 'warn');
  assert.ok(warnBubble.textContent.includes('2'), `Warn bubble must interpolate live total count (got: ${warnBubble.textContent})`);
  assert.equal(goalCompanion.querySelector('.gc-whale-img').getAttribute('src'), '/assets/whalechan/warn.jpg');

  // 7. Skin pill popover & Settings skin switch still work and clear previous bubble; other skins never switch on avatar click
  skinBtn().click();
  assert.equal(api.getState().popOpen, true, 'Skin pill must still open skin popover');
  const auroraOpt = doc.querySelector('#gc-skin-popover .gc-skin-opt[data-skin-opt="aurora"]');
  assert.ok(auroraOpt, 'Skin popover must render aurora option');
  auroraOpt.click();
  assert.equal(api.getState().skin, 'aurora');
  assert.equal(goalCompanion.querySelector('.gc-speech-bubble'), null, 'Switching skin clears prior Whale-chan bubble');
  assert.equal(avatarBtn().getAttribute('title'), api.I18N['zh-CN'].gcFxPokeTip);

  avatarBtn().click();
  assert.equal(api.getState().skin, 'aurora', 'Clicking aurora avatar must NEVER switch skin');
  assert.equal(avatarBtn().classList.contains('gc-poke-bounce'), true);
  const auroraBubble = goalCompanion.querySelector('.gc-speech-bubble');
  assert.ok(auroraBubble && auroraBubble.textContent.length > 0);

  // Cyberpet skin via Settings path (setGoalCompanionSkin) shows cat keyboard dialogue & never switches on avatar click
  api.setGoalCompanionSkin('cyberpet');
  api.setSnap(runSnap1);
  api.renderGoalCompanion(runSnap1);
  avatarBtn().click();
  assert.equal(api.getState().skin, 'cyberpet');
  const catBubble = goalCompanion.querySelector('.gc-speech-bubble');
  assert.ok(catBubble && catBubble.textContent.includes('2'), `Cyberpet bubble should reflect running count (got: ${catBubble?.textContent})`);

  // 8. P0-1: Real Settings panel clicks (skin, motion, palette) MUST NOT be hijacked by <html data-light-palette="slate">
  api.setGoalCompanionSkin('whale-chan');
  api.setSnap(runSnap1);
  api.renderGoalCompanion(runSnap1);
  api.renderAppearanceSettingsCard();
  api.bindAppearanceSettingsEvents();
  avatarBtn().click();
  assert.ok(goalCompanion.querySelector('.gc-speech-bubble'), 'Bubble active before Settings click');
  const cyberpetSettingBtn = settingsCard.querySelector('#set-appearance-skin-grid button[data-appearance-skin="cyberpet"]');
  assert.ok(cyberpetSettingBtn, 'Settings skin button must render');
  // Prove real DOM hierarchy bubbles to <html data-light-palette="slate">
  assert.equal(cyberpetSettingBtn.closest('[data-light-palette]'), doc.documentElement);
  const cyberpetNameSpan = cyberpetSettingBtn.querySelector('.appearance-skin-name');
  (cyberpetNameSpan || cyberpetSettingBtn).click();
  assert.equal(api.getState().skin, 'cyberpet', 'Clicking Settings skin button must actually switch skin despite html[data-light-palette]');
  assert.equal(storeMap.get('apt.companionSkin'), 'cyberpet');
  assert.equal(goalCompanion.querySelector('.gc-speech-bubble'), null, 'Settings skin switch must clear old bubble');

  const softMotionBtn = settingsCard.querySelector('#set-appearance-motion-seg button[data-motion-pref="soft"]');
  assert.ok(softMotionBtn);
  softMotionBtn.click();
  assert.equal(api.getState().motion, 'soft', 'Clicking Settings motion button must switch motion pref');
  assert.equal(storeMap.get('apt.motionPreference'), 'soft');

  const warmPalBtn = settingsCard.querySelector('#set-appearance-palette-seg button[data-light-palette="warm"]');
  assert.ok(warmPalBtn);
  warmPalBtn.click();
  assert.equal(api.getState().palette, 'warm', 'Clicking Settings Warm Paper palette button still works');

  // 9. P2-1: Soft mode fade-out timing sync (360ms leaving window: 3440ms -> 3800ms)
  api.setGoalCompanionSkin('whale-chan');
  avatarBtn().click();
  advanceTimers(3460);
  assert.equal(goalCompanion.querySelector('.gc-speech-bubble')?.classList.contains('is-leaving'), true, 'Soft mode enters .is-leaving at 3440ms (3800 - 360)');
  advanceTimers(240); // 3700ms < 3800ms -> still visible during 360ms fade
  assert.ok(goalCompanion.querySelector('.gc-speech-bubble'), 'Soft mode must not cut off 360ms fade prematurely at 220ms');
  advanceTimers(150); // 3850ms > 3800ms
  assert.equal(goalCompanion.querySelector('.gc-speech-bubble'), null);
  api.setMotionPreference('normal');

  // 10. P0-2: Inline flow speech bubble slot sits directly between .gc-top and .gc-prog-row (zero overlap with .gc-focus-btn / #goal-coord-usage / #goal-title, zero top-clip at 360/420/540px)
  api.setSnap(runSnap1);
  api.renderGoalCompanion(runSnap1);
  assert.equal(goalCompanion.querySelector('.gc-speech-bubble'), null, 'Closed inline bubble occupies zero DOM nodes');
  avatarBtn().click();
  const inlineBubble = goalCompanion.querySelector('.gc-speech-bubble');
  assert.ok(inlineBubble, 'Inline flow bubble must mount inside #goal-companion');
  assert.equal(inlineBubble.getAttribute('data-layout'), 'inline');
  assert.equal(inlineBubble.parentNode, goalCompanion, 'Bubble must be a direct flow child of #goal-companion (never floating inside .gc-top over .gc-focus-btn)');
  const topNode = goalCompanion.querySelector('.gc-top');
  const progNode = goalCompanion.querySelector('.gc-prog-row');
  const topIdx = goalCompanion.children.indexOf(topNode);
  const bubbleIdx = goalCompanion.children.indexOf(inlineBubble);
  const progIdx = goalCompanion.children.indexOf(progNode);
  assert.ok(topIdx >= 0 && bubbleIdx === topIdx + 1 && progIdx === bubbleIdx + 1, `Inline bubble must sit strictly between .gc-top and .gc-prog-row (got top=${topIdx}, bubble=${bubbleIdx}, prog=${progIdx})`);
  assert.equal(topNode.querySelector('.gc-speech-bubble'), null, 'Bubble must NOT live inside .gc-top overlay');
  inlineBubble.click();
  assert.equal(goalCompanion.querySelector('.gc-speech-bubble'), null);

  // 10b. Reaction order rotation MUST persist across BOTH 3.8s auto-dismiss AND manual click dismiss (proud -> shy -> happy)
  api.resetGoalCompanionInteraction({ restoreDom: true, resetOrder: true });
  api.renderGoalCompanion(runSnap1);
  const autoReactions = [];
  for (let i = 0; i < 3; i += 1) {
    avatarBtn().click();
    autoReactions.push(api.getState().reaction);
    advanceTimers(3900); // auto-expire!
    assert.equal(goalCompanion.querySelector('.gc-speech-bubble'), null);
  }
  assert.deepEqual(autoReactions, ['proud', 'shy', 'happy'], '3.8s auto-dismiss must preserve reaction rotation order (proud -> shy -> happy)');

  const manualReactions = [];
  for (let i = 0; i < 3; i += 1) {
    avatarBtn().click();
    manualReactions.push(api.getState().reaction);
    goalCompanion.querySelector('.gc-speech-bubble').click(); // manual close!
    assert.equal(goalCompanion.querySelector('.gc-speech-bubble'), null);
  }
  assert.deepEqual(manualReactions, ['proud', 'shy', 'happy'], 'Manual bubble dismiss must preserve reaction rotation order (proud -> shy -> happy)');

  // 11. P1-1: Lifecycle resets on Coordinator switch, Tab switch (Reports), and Cross-Project delayed-snapshot reset
  api.setSnap(runSnap1);
  api.renderGoalCompanion(runSnap1);
  avatarBtn().click();
  advanceTimers(200);
  avatarBtn().click();
  advanceTimers(200);
  avatarBtn().click(); // 3-combo puffed -> warn.jpg
  assert.equal(api.getState().reaction, 'puffed');
  assert.equal(goalCompanion.getAttribute('data-poked'), '1');
  // 11a. Switch coordinator A -> B in same project
  const coordBSnap = { ...runSnap1, coordinator: { conversationId: 'conv-coord-B', title: '[Coordinator] B' } };
  api.setSnap(coordBSnap);
  api.renderGoalCompanion(coordBSnap);
  assert.equal(goalCompanion.querySelector('.gc-speech-bubble'), null, 'Coordinator switch must clear bubble');
  assert.equal(api.getState().comboCount, 0, 'Coordinator switch must reset combo count');
  assert.equal(goalCompanion.getAttribute('data-poked'), '0');
  assert.equal(goalCompanion.querySelector('.gc-whale-img').getAttribute('src'), '/assets/whalechan/running.jpg');
  // 11b. Real switchBoardTab() to Reports and back to Threads
  avatarBtn().click();
  assert.ok(goalCompanion.querySelector('.gc-speech-bubble'));
  api.switchBoardTab('reports');
  assert.equal(goalCompanion.querySelector('.gc-speech-bubble'), null, 'Real switchBoardTab(reports) must clear bubble');
  assert.equal(api.getState().pokeActive, false);
  api.switchBoardTab('threads');
  assert.equal(goalCompanion.querySelector('.gc-speech-bubble'), null, 'Returning from reports must stay clean');
  // 11c. Cross-project 3-combo reset BEFORE new project snapshot arrives (delayed snapshot window!)
  avatarBtn().click();
  advanceTimers(200);
  avatarBtn().click();
  advanceTimers(200);
  avatarBtn().click();
  assert.equal(goalCompanion.querySelector('.gc-whale-img').getAttribute('src'), '/assets/whalechan/warn.jpg');
  assert.equal(goalCompanion.getAttribute('data-poked'), '1');
  api.resetGoalCompanionState();
  assert.equal(goalCompanion.querySelector('.gc-speech-bubble'), null, 'Project reset must immediately remove bubble');
  assert.equal(goalCompanion.getAttribute('data-poked'), '0', 'Project reset must immediately clear data-poked');
  assert.equal(goalCompanion.querySelector('.gc-svg-whale-chan').getAttribute('data-whale-reaction'), null, 'Project reset must clear puffed reaction');
  assert.equal(goalCompanion.querySelector('.gc-whale-img').getAttribute('src'), '/assets/whalechan/running.jpg', 'Project reset must immediately restore base sprite before delayed snapshot');
  // 11d. P1-1: Cross-project delayed /api/state (lastSnapScopeEpoch = -1 while lastSnap still holds old project's 3 running threads) MUST NOT leak old counts!
  const oldProject3RunSnap = {
    ...runSnap1,
    scopeKey: '/project-old',
    threads: [
      { threadId: 'o1', localId: 'thr-1', title: 'Old 1', bucket: 'working', archived: false },
      { threadId: 'o2', localId: 'thr-2', title: 'Old 2', bucket: 'working', archived: false },
      { threadId: 'o3', localId: 'thr-3', title: 'Old 3', bucket: 'working', archived: false },
    ],
  };
  api.setSnap(oldProject3RunSnap);
  api.renderGoalCompanion(oldProject3RunSnap);
  api.setScopeEpochs(2, -1); // workspace switched, new /api/state not yet arrived!
  api.resetGoalCompanionState();
  avatarBtn().click();
  const switchingBubble = goalCompanion.querySelector('.gc-speech-bubble');
  assert.ok(switchingBubble, 'Clicking during workspace switch shows neutral switching bubble');
  assert.equal(switchingBubble.getAttribute('data-pool'), 'switching', 'Stale scopeEpoch must route to neutral switching pool');
  assert.equal(switchingBubble.textContent.includes('3'), false, `Must NEVER leak old project 3 running threads (got: ${switchingBubble.textContent})`);
  advanceTimers(3900); // even if /api/state still hasn't returned, bubble auto-cleans at 3.8s!
  assert.equal(goalCompanion.querySelector('.gc-speech-bubble'), null);
  api.setScopeEpochs(2, 2);

  // 12. P1-2: shy reaction locks sprite across mid-bubble state change + full DOM rebuild at 200ms preserves bubble AND still-visible sticker/blush (incl. data-motion="off")
  api.resetGoalCompanionInteraction({ restoreDom: true, resetOrder: true });
  api.setSnap(runSnap1);
  api.renderGoalCompanion(runSnap1);
  avatarBtn().click(); // proud
  advanceTimers(3200);
  avatarBtn().click(); // shy (locked to running.jpg!)
  assert.equal(api.getState().reaction, 'shy');
  assert.equal(goalCompanion.querySelector('.gc-whale-img').getAttribute('src'), '/assets/whalechan/running.jpg');
  const bubbleBeforeIdleChange = goalCompanion.querySelector('.gc-speech-bubble');
  const stickerBeforeRebuild = goalCompanion.querySelector('.gc-whale-reaction-sticker');
  const blushBeforeRebuild = goalCompanion.querySelector('.gc-whale-blush');
  assert.ok(stickerBeforeRebuild && blushBeforeRebuild);
  advanceTimers(200); // 200ms into active shy reaction!
  // Snapshot transitions to idle mid-shy -> portrait MUST stay locked to running.jpg!
  api.setSnap(idleSnap);
  api.renderGoalCompanion(idleSnap);
  assert.equal(goalCompanion.querySelector('.gc-whale-img').getAttribute('src'), '/assets/whalechan/running.jpg', 'shy locked sprite must not switch mid-bubble on snapshot change');
  assert.equal(goalCompanion.querySelector('.gc-svg-whale-chan').getAttribute('data-whale-base-state'), 'idle');
  // Force full DOM rebuild at 200ms (remove .gc-prog-label so patchGoalCompanionInPlace returns null)
  goalCompanion.querySelector('.gc-prog-label').remove();
  const idleSnap2 = { ...idleSnap, currentBranch: 'main' };
  api.setSnap(idleSnap2);
  api.renderGoalCompanion(idleSnap2);
  const bubbleAfterRebuild = goalCompanion.querySelector('.gc-speech-bubble');
  assert.ok(bubbleAfterRebuild === bubbleBeforeIdleChange, 'Full rebuild must preserve existing bubble node');
  assert.equal(bubbleAfterRebuild.classList.contains('is-settled'), true, 'Rebuilt bubble must carry .is-settled to prevent entrance replay');
  const stickerAfterRebuild = goalCompanion.querySelector('.gc-whale-reaction-sticker');
  assert.ok(stickerAfterRebuild === stickerBeforeRebuild, 'Full rebuild at 200ms must preserve active sticker node without hiding it');
  assert.equal(stickerAfterRebuild.classList.contains('is-settled'), true, 'Re-attached sticker must carry .is-settled to prevent entrance animation replay');
  assert.ok(goalCompanion.querySelector('.gc-whale-blush') === blushBeforeRebuild, 'Full rebuild at 200ms must preserve blush node');
  assert.equal(goalCompanion.querySelector('.gc-whale-img').getAttribute('src'), '/assets/whalechan/running.jpg', 'Full rebuild preserves shy locked sprite');
  // After 3.8s expiry, restores smoothly to latest real idle.jpg!
  advanceTimers(3900);
  assert.equal(goalCompanion.querySelector('.gc-speech-bubble'), null);
  assert.equal(goalCompanion.querySelector('.gc-whale-img').getAttribute('src'), '/assets/whalechan/idle.jpg', 'Post-expiry restores to latest live idle.jpg');

  // 13. Mid-fade-out re-poke renewal & Escape keyboard dismissal & A11y native button + sr-only live region (P2-3)
  api.setSnap(runSnap1);
  api.renderGoalCompanion(runSnap1);
  avatarBtn().click();
  const a11yBubble = goalCompanion.querySelector('.gc-speech-bubble');
  assert.equal(a11yBubble.tagName, 'BUTTON');
  assert.equal(a11yBubble.getAttribute('role'), null, 'Bubble must keep native button role (no role=status override)');
  assert.ok(a11yBubble.getAttribute('aria-label').includes(a11yBubble.textContent), 'Bubble aria-label must include full spoken line');
  const liveRegion = goalCompanion.querySelector('.gc-speech-live.sr-only');
  assert.ok(liveRegion && liveRegion.getAttribute('role') === 'status' && liveRegion.getAttribute('aria-live') === 'polite');
  assert.equal(liveRegion.textContent, a11yBubble.textContent);
  // Mid-fade re-poke renewal at 3620ms
  advanceTimers(3620);
  assert.equal(goalCompanion.querySelector('.gc-speech-bubble').classList.contains('is-leaving'), true);
  avatarBtn().click(); // re-poke mid-fade!
  const renewedBubble = goalCompanion.querySelector('.gc-speech-bubble');
  assert.ok(renewedBubble && !renewedBubble.classList.contains('is-leaving'), 'Re-poke mid-fade clears .is-leaving');
  advanceTimers(400); // past original 3800ms expiry -> renewed bubble must remain open!
  assert.ok(goalCompanion.querySelector('.gc-speech-bubble'), 'Renewed bubble must survive past original expiry');
  // Escape key dismisses active bubble and clears live region
  goalCompanion.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true });
  assert.equal(goalCompanion.querySelector('.gc-speech-bubble'), null, 'Escape key must dismiss bubble');
  assert.equal(goalCompanion.querySelector('.gc-speech-live')?.textContent, '', 'Dismiss clears sr-only live region');
  // Keyboard Enter activates avatar poke (never switches skin) and Space dismisses native button bubble
  avatarBtn().dispatchEvent({ type: 'keydown', key: 'Enter', bubbles: true });
  assert.equal(api.getState().skin, 'whale-chan', 'Keyboard Enter on avatar must poke without switching skin');
  const kbBubble = goalCompanion.querySelector('.gc-speech-bubble');
  assert.ok(kbBubble, 'Keyboard Enter on avatar must open dialogue bubble');
  kbBubble.dispatchEvent({ type: 'keydown', key: ' ', bubbles: true });
  assert.equal(goalCompanion.querySelector('.gc-speech-bubble'), null, 'Keyboard Space on bubble button must dismiss it');

  // 14. P2-2: Waiting decision (no errors) uses gentle waiting pool (not error alert); Coordinator-only FX avoids 0 running
  const decisionOnlySnap = {
    ok: true,
    scopeKey: '/demo',
    currentBranch: 'feat/whalechan-poke-dialogue',
    coordinator: { conversationId: 'conv-coord-B', title: '[Coordinator] B' },
    threads: [{ threadId: 't1', localId: 'thr-001', title: 'Clean', bucket: 'idle', archived: false }],
    decisions: [{ id: 'dec-1', title: 'Approve ship?', status: 'pending', options: [{ id: 'a', label: 'Ship' }] }],
    tasks: [],
  };
  api.setSnap(decisionOnlySnap);
  api.renderGoalCompanion(decisionOnlySnap);
  avatarBtn().click();
  const waitBubble = goalCompanion.querySelector('.gc-speech-bubble');
  assert.equal(waitBubble.getAttribute('data-pool'), 'waiting', 'Decision-only state must route to waiting pool, not warn');
  assert.equal(waitBubble.textContent.includes('服务器繁忙'), false, 'Decision-only state must not claim thread error alert');
  waitBubble.click();

  // 14b. P2-2: 1 unread completed thread (bucket='waiting') + 0 pending decisions MUST NOT falsely claim pending decision!
  const unreadCompletedOnlySnap = {
    ok: true,
    scopeKey: '/demo',
    currentBranch: 'feat/whalechan-poke-dialogue',
    coordinator: { conversationId: 'conv-coord-B', title: '[Coordinator] B' },
    threads: [{ threadId: 't-done-unread', localId: 'thr-009', title: 'Finished report', bucket: 'waiting', archived: false }],
    decisions: [],
    tasks: [],
  };
  api.setSnap(unreadCompletedOnlySnap);
  api.renderGoalCompanion(unreadCompletedOnlySnap);
  avatarBtn().click();
  const unreadBubble = goalCompanion.querySelector('.gc-speech-bubble');
  assert.ok(unreadBubble);
  assert.notEqual(unreadBubble.getAttribute('data-pool'), 'waiting', 'Unread completed thread with 0 decisions must not use pending-decision waiting pool');
  assert.equal(unreadBubble.textContent.includes('待决策'), false, `Must not falsely claim pending decision (got: ${unreadBubble.textContent})`);
  assert.equal(unreadBubble.textContent.includes('pending decision'), false);
  unreadBubble.click();

  // 14b2. waitingReason === 'confirm' (0 pending decisions): excluded from ready, uses gentle waiting pool without false decision count
  const confirmWaitSnap = {
    ok: true,
    scopeKey: '/demo',
    currentBranch: 'feat/whalechan-poke-dialogue',
    coordinator: { conversationId: 'conv-coord-B', title: '[Coordinator] B' },
    threads: [{ threadId: 't-confirm', localId: 'thr-010', title: 'Need confirm', bucket: 'waiting', waitingReason: 'confirm', archived: false }],
    decisions: [],
    tasks: [],
  };
  api.setSnap(confirmWaitSnap);
  api.renderGoalCompanion(confirmWaitSnap);
  avatarBtn().click();
  const confirmBubble = goalCompanion.querySelector('.gc-speech-bubble');
  assert.ok(confirmBubble);
  assert.equal(confirmBubble.getAttribute('data-pool'), 'waiting', 'waitingReason=confirm must route to gentle waiting pool, not idle/ready');
  assert.equal(confirmBubble.textContent.includes('就绪'), false, `waitingReason=confirm must not claim all ready (got: ${confirmBubble.textContent})`);
  assert.equal(confirmBubble.textContent.includes('待决策'), false, `waitingReason=confirm with 0 decisions must not claim pending decision count (got: ${confirmBubble.textContent})`);
  confirmBubble.click();

  // 14b3. Scroll compensation when bubble auto-dismisses while scrolled above .board-body top edge (prevents list jump)
  api.setSnap(runSnap1);
  api.renderGoalCompanion(runSnap1);
  avatarBtn().click();
  const offscreenBubble = goalCompanion.querySelector('.gc-speech-bubble');
  assert.ok(offscreenBubble);
  boardBody.scrollTop = 240;
  boardBody._rect = { left: 0, top: 48, right: 420, bottom: 720, width: 420, height: 672 };
  offscreenBubble._rect = { left: 34, top: -60, right: 386, bottom: -14, width: 352, height: 46 }; // bottom <= boardTop(48)
  advanceTimers(3900); // auto-dismiss while scrolled below!
  assert.equal(goalCompanion.querySelector('.gc-speech-bubble'), null);
  assert.equal(boardBody.scrollTop, 240 - (46 + 9), 'Removing off-screen bubble above viewport must compensate boardBody.scrollTop to avoid list jump');
  boardBody.scrollTop = 0;
  delete boardBody._rect;

  // 14c. Coordinator-only running with REAL production field `coordinatorLive: { isRunning: true }` -> positively asserts data-pool="running" & no 0 counts
  const coordOnlyRunSnap = {
    ok: true,
    scopeKey: '/demo',
    currentBranch: 'feat/whalechan-poke-dialogue',
    coordinator: { conversationId: 'conv-coord-B', title: '[Coordinator] B' },
    coordinatorLive: { isRunning: true, activeTool: 'edit_file' },
    threads: [],
    decisions: [],
    tasks: [],
  };
  assert.equal(api.computeGoalCompanionState(coordOnlyRunSnap).mood, 'working', 'Production coordinatorLive.isRunning=true must resolve to mood=working');
  api.setGoalCompanionSkin('aurora');
  api.setSnap(coordOnlyRunSnap);
  api.renderGoalCompanion(coordOnlyRunSnap);
  avatarBtn().click();
  const coordFxBubble = goalCompanion.querySelector('.gc-speech-bubble');
  assert.ok(coordFxBubble && coordFxBubble.textContent.length > 0);
  assert.equal(coordFxBubble.getAttribute('data-pool'), 'running', 'Coordinator-only working must positively enter running pool');
  assert.equal(coordFxBubble.textContent.includes('0 条线程'), false, 'Coordinator-only FX must not output 0 threads');
  assert.equal(coordFxBubble.textContent.includes('0 running'), false, 'Coordinator-only FX must not output 0 running');
  coordFxBubble.click();

  // 15. data-motion="off" still shows bubble & static sticker cleanly (including across full rebuild at 200ms) without bounce classes or burst
  api.setGoalCompanionSkin('whale-chan');
  api.setSnap(runSnap1);
  api.renderGoalCompanion(runSnap1);
  api.setMotion('off');
  avatarBtn().click();
  const offBubble = goalCompanion.querySelector('.gc-speech-bubble');
  const offSticker = goalCompanion.querySelector('.gc-whale-reaction-sticker');
  assert.ok(offBubble, 'Reduced/off motion must still display dialogue bubble');
  assert.ok(offSticker, 'Reduced/off motion must still mount static reaction sticker');
  assert.equal(avatarBtn().classList.contains('is-poked'), false);
  assert.equal(avatarBtn().classList.contains('whale-poke-hop'), false);
  assert.equal(avatarBtn().querySelector('.gc-poke-burst'), null);
  advanceTimers(200);
  goalCompanion.querySelector('.gc-prog-label').remove();
  api.renderGoalCompanion({ ...runSnap1, currentBranch: 'dev-off' });
  assert.ok(goalCompanion.querySelector('.gc-whale-reaction-sticker') === offSticker, 'Full rebuild at 200ms under data-motion=off preserves sticker');
  advanceTimers(3900);
  assert.equal(goalCompanion.querySelector('.gc-speech-bubble'), null);
});
