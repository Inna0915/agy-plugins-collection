import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const DEFAULT_JENKINS_URL = 'http://172.18.10.25:9005';
export const MIN_POLL_INTERVAL_MS = 4000;
export const FETCH_TIMEOUT_MS = 10000;

export const JENKINS_API_TREE =
  'jobs[name,url,color,inQueue,lastBuild[number,url,building,result,timestamp,duration,estimatedDuration,actions[causes[shortDescription,userName]]],lastSuccessfulBuild[number,timestamp]]';

const COLOR_RESULTS = {
  blue: 'SUCCESS',
  red: 'FAILURE',
  yellow: 'UNSTABLE',
  grey: 'NOT_BUILT',
  disabled: 'DISABLED',
  aborted: 'ABORTED',
};

export class JenkinsAuthError extends Error {
  constructor(message) {
    super(message);
    this.name = 'JenkinsAuthError';
  }
}

export function getPackageToolHome() {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    return join(localAppData, 'PackageTool');
  }
  return join(homedir(), '.config', 'PackageTool');
}

export function getDefaultPaths() {
  const base = getPackageToolHome();
  const dataDir = join(base, 'agy-jenkins-monitor');
  return {
    packageToolMonitorConfigPath: join(base, 'monitor', 'config.json'),
    prefsPath: join(dataDir, 'prefs.json'),
    cachePath: join(dataDir, 'cache.json'),
  };
}

function readJsonSafe(filePath) {
  try {
    if (!filePath || !existsSync(filePath)) return null;
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

function runPowerShellStdin(script, stdinText) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 8000, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const detail = String(stderr || error.message || '').trim();
          reject(new Error(detail || 'Windows DPAPI 调用失败'));
          return;
        }
        resolve(String(stdout || '').trim());
      },
    );
    child.stdin.end(String(stdinText || ''), 'utf8');
  });
}

const revealedSecretCache = new Map();

export async function protectSecret(plainText) {
  const text = String(plainText || '');
  if (!text) return '';
  if (process.platform !== 'win32') {
    throw new Error('凭据加密保存需要 Windows 环境');
  }
  const script = [
    'Add-Type -AssemblyName System.Security;',
    '[Console]::InputEncoding = [Text.Encoding]::UTF8;',
    '$raw = [Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd());',
    '$enc = [Security.Cryptography.ProtectedData]::Protect($raw, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser);',
    '[Convert]::ToBase64String($enc)',
  ].join(' ');
  const encrypted = await runPowerShellStdin(script, text);
  revealedSecretCache.set(encrypted, text);
  return encrypted;
}

export async function revealSecret(cipherBase64) {
  const encoded = String(cipherBase64 || '').trim();
  if (!encoded) return '';
  if (revealedSecretCache.has(encoded)) {
    return revealedSecretCache.get(encoded);
  }
  if (process.platform !== 'win32') {
    throw new Error('读取已加密凭据需要 Windows 环境');
  }
  const script = [
    'Add-Type -AssemblyName System.Security;',
    '[Console]::InputEncoding = [Text.Encoding]::UTF8;',
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8;',
    '$raw = [Convert]::FromBase64String(([Console]::In.ReadToEnd()).Trim());',
    '$dec = [Security.Cryptography.ProtectedData]::Unprotect($raw, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser);',
    '[Text.Encoding]::UTF8.GetString($dec)',
  ].join(' ');
  const decrypted = await runPowerShellStdin(script, encoded);
  revealedSecretCache.set(encoded, decrypted);
  return decrypted;
}

export function clearRevealedSecretCache() {
  revealedSecretCache.clear();
}

export function validateJenkinsUrl(address) {
  const text = String(address || '').trim();
  if (!text) {
    throw new Error('请填写 Jenkins 地址');
  }
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw new Error('Jenkins 地址格式无效，需为 HTTP/HTTPS 地址');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Jenkins 地址必须为 HTTP/HTTPS');
  }
  if (!parsed.host) {
    throw new Error('Jenkins 地址缺少主机名');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Jenkins 地址不能包含账号密码，请在下方表单填写凭据');
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

export function normalizeViewUrl(address) {
  const validated = validateJenkinsUrl(address);
  const parsed = new URL(validated);
  let path = parsed.pathname.replace(/\/+$/, '');
  if (path.endsWith('/builds')) {
    path = path.slice(0, -'/builds'.length);
  }
  if (!path.includes('/view/')) {
    path += '/view/all';
  }
  return `${parsed.origin}${path}`;
}

function sanitizeHttpUrl(rawUrl) {
  const text = String(rawUrl || '').trim();
  if (!text) return '';
  try {
    const parsed = new URL(text);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    // ignore invalid URLs
  }
  return '';
}

function buildFallbackJobUrl(baseAddress, jobName) {
  try {
    const parsed = new URL(validateJenkinsUrl(baseAddress));
    let rootPath = parsed.pathname.replace(/\/+$/, '');
    const viewIdx = rootPath.indexOf('/view/');
    if (viewIdx >= 0) {
      rootPath = rootPath.slice(0, viewIdx);
    }
    const encodedParts = String(jobName || '')
      .split('/')
      .filter(Boolean)
      .map((segment) => `job/${encodeURIComponent(segment)}`);
    return `${parsed.origin}${rootPath}/${encodedParts.join('/')}/`;
  } catch {
    return '';
  }
}

export function parseBuildCause(lastBuild) {
  const actions = Array.isArray(lastBuild?.actions) ? lastBuild.actions : [];
  const causes = [];
  for (const action of actions) {
    if (action && Array.isArray(action.causes)) {
      for (const cause of action.causes) {
        if (cause && typeof cause === 'object') {
          causes.push(cause);
        }
      }
    }
  }
  if (!causes.length) {
    return { branch: '', triggerKind: '', causeSummary: '', causeText: '' };
  }

  const first = causes[0];
  const shortDesc = String(first.shortDescription || '').trim();
  const userName = String(first.userName || '').trim();

  const branchMatch = /\bbranch\s+([^\s,;"']+)/i.exec(shortDesc);
  if (branchMatch) {
    return {
      branch: branchMatch[1],
      triggerKind: 'git',
      causeSummary: branchMatch[1],
      causeText: shortDesc,
    };
  }

  if (userName) {
    return {
      branch: '',
      triggerKind: 'user',
      causeSummary: `手动 · ${userName}`,
      causeText: shortDesc || `Started by user ${userName}`,
    };
  }

  const userMatch = /Started by user\s+(.+)/i.exec(shortDesc);
  if (userMatch) {
    const user = userMatch[1].trim();
    return {
      branch: '',
      triggerKind: 'user',
      causeSummary: `手动 · ${user}`,
      causeText: shortDesc,
    };
  }

  if (/Started by timer/i.test(shortDesc)) {
    return {
      branch: '',
      triggerKind: 'timer',
      causeSummary: '定时触发',
      causeText: shortDesc,
    };
  }

  const upstreamMatch = /Started by upstream project\s+"?([^"\s]+)"?/i.exec(shortDesc);
  if (upstreamMatch) {
    return {
      branch: '',
      triggerKind: 'upstream',
      causeSummary: `上游 · ${upstreamMatch[1]}`,
      causeText: shortDesc,
    };
  }

  if (/SCM change/i.test(shortDesc)) {
    return {
      branch: '',
      triggerKind: 'git',
      causeSummary: 'SCM 变更触发',
      causeText: shortDesc,
    };
  }

  return {
    branch: '',
    triggerKind: 'other',
    causeSummary: shortDesc.length > 36 ? `${shortDesc.slice(0, 35)}…` : shortDesc,
    causeText: shortDesc,
  };
}

function colorToResult(color) {
  const normalized = String(color || '').replace(/_anime$/i, '').toLowerCase();
  return COLOR_RESULTS[normalized] || 'UNKNOWN';
}

function safeNonNegativeNumber(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

export function normalizeJobs(rawJobs, baseAddress) {
  const normalized = [];
  for (const job of Array.isArray(rawJobs) ? rawJobs : []) {
    if (!job || typeof job !== 'object') continue;
    const jobName = String(job.name || '').trim();
    if (!jobName) continue;

    const lastBuild = job.lastBuild && typeof job.lastBuild === 'object' ? job.lastBuild : null;
    const lastSuccess =
      job.lastSuccessfulBuild && typeof job.lastSuccessfulBuild === 'object'
        ? job.lastSuccessfulBuild
        : null;
    const hasBuild = Boolean(lastBuild && lastBuild.number != null);
    const building = Boolean(lastBuild?.building);
    const inQueue = Boolean(job.inQueue);
    const result = building
      ? 'BUILDING'
      : hasBuild
        ? String(lastBuild.result || colorToResult(job.color)).toUpperCase()
        : colorToResult(job.color);

    const jobUrl = sanitizeHttpUrl(job.url) || buildFallbackJobUrl(baseAddress, jobName);
    const buildUrl = sanitizeHttpUrl(lastBuild?.url) || jobUrl;
    const cause = hasBuild
      ? parseBuildCause(lastBuild)
      : { branch: '', triggerKind: '', causeSummary: '', causeText: '' };

    normalized.push({
      jobName,
      jobUrl,
      buildUrl,
      number: hasBuild ? Number(lastBuild.number) : null,
      hasBuild,
      building,
      inQueue,
      result,
      timestamp: hasBuild ? safeNonNegativeNumber(lastBuild.timestamp) : 0,
      duration: hasBuild ? safeNonNegativeNumber(lastBuild.duration) : 0,
      estimatedDuration: hasBuild ? safeNonNegativeNumber(lastBuild.estimatedDuration) : 0,
      lastSuccessNumber: lastSuccess?.number != null ? Number(lastSuccess.number) : null,
      lastSuccessTimestamp: lastSuccess ? safeNonNegativeNumber(lastSuccess.timestamp) : 0,
      ...cause,
    });
  }

  normalized.sort((a, b) => {
    if (a.building !== b.building) return a.building ? -1 : 1;
    if (a.inQueue !== b.inQueue) return a.inQueue ? -1 : 1;
    if (a.hasBuild !== b.hasBuild) return a.hasBuild ? -1 : 1;
    if (b.timestamp !== a.timestamp) return b.timestamp - a.timestamp;
    return a.jobName.localeCompare(b.jobName);
  });

  return normalized;
}

export function summarizeJobs(jobs) {
  const list = Array.isArray(jobs) ? jobs : [];
  let runningCount = 0;
  let queuedCount = 0;
  let failedCount = 0;
  let successCount = 0;
  for (const job of list) {
    if (job.building) {
      runningCount += 1;
    } else if (job.inQueue) {
      queuedCount += 1;
    }
    if (!job.building && (job.result === 'FAILURE' || job.result === 'UNSTABLE')) {
      failedCount += 1;
    } else if (!job.building && job.result === 'SUCCESS') {
      successCount += 1;
    }
  }
  return {
    runningCount,
    queuedCount,
    failedCount,
    successCount,
    totalCount: list.length,
  };
}

export function loadPrefs(prefsPath) {
  const raw = readJsonSafe(prefsPath);
  const pinnedJobs = Array.isArray(raw?.pinnedJobs)
    ? [...new Set(raw.pinnedJobs.map((x) => String(x || '').trim()).filter(Boolean))]
    : [];
  return {
    useCustomConnection: Boolean(raw?.useCustomConnection),
    jenkins_url: typeof raw?.jenkins_url === 'string' ? raw.jenkins_url.trim() : '',
    jenkins_user: typeof raw?.jenkins_user === 'string' ? raw.jenkins_user.trim() : '',
    jenkins_secret: typeof raw?.jenkins_secret === 'string' ? raw.jenkins_secret.trim() : '',
    pinnedJobs,
  };
}

export function resolveEffectiveConfig(paths = getDefaultPaths()) {
  const prefs = loadPrefs(paths.prefsPath);
  const pkgCfg = readJsonSafe(paths.packageToolMonitorConfigPath);
  const pkgUrl = typeof pkgCfg?.jenkins_url === 'string' ? pkgCfg.jenkins_url.trim() : '';
  const pkgUser = typeof pkgCfg?.jenkins_user === 'string' ? pkgCfg.jenkins_user.trim() : '';
  const pkgSecret = typeof pkgCfg?.jenkins_secret === 'string' ? pkgCfg.jenkins_secret.trim() : '';
  const hasPackageToolConfig = Boolean(pkgCfg && pkgUrl);

  if (prefs.useCustomConnection && prefs.jenkins_url) {
    return {
      source: 'custom',
      jenkinsUrl: prefs.jenkins_url,
      jenkinsUser: prefs.jenkins_user,
      jenkinsSecret: prefs.jenkins_secret,
      hasSecret: Boolean(prefs.jenkins_secret),
      hasPackageToolConfig,
      packageToolUrl: pkgUrl || DEFAULT_JENKINS_URL,
      pinnedJobs: prefs.pinnedJobs,
    };
  }

  return {
    source: hasPackageToolConfig ? 'package-tool' : 'default',
    jenkinsUrl: pkgUrl || DEFAULT_JENKINS_URL,
    jenkinsUser: pkgUser,
    jenkinsSecret: pkgSecret,
    hasSecret: Boolean(pkgSecret),
    hasPackageToolConfig,
    packageToolUrl: pkgUrl || DEFAULT_JENKINS_URL,
    pinnedJobs: prefs.pinnedJobs,
  };
}

export function toPublicConfig(effectiveConfig) {
  return {
    source: effectiveConfig.source,
    jenkinsUrl: effectiveConfig.jenkinsUrl,
    jenkinsUser: effectiveConfig.jenkinsUser,
    hasSecret: Boolean(effectiveConfig.hasSecret),
    hasPackageToolConfig: Boolean(effectiveConfig.hasPackageToolConfig),
    packageToolUrl: effectiveConfig.packageToolUrl,
  };
}

export async function fetchJenkinsBuilds(
  effectiveConfig,
  { fetchImpl = globalThis.fetch, revealSecretFn = revealSecret, timeoutMs = FETCH_TIMEOUT_MS } = {},
) {
  const viewUrl = normalizeViewUrl(effectiveConfig.jenkinsUrl);
  const headers = { Accept: 'application/json' };
  if (effectiveConfig.jenkinsUser && effectiveConfig.jenkinsSecret) {
    const secret = await revealSecretFn(effectiveConfig.jenkinsSecret);
    if (secret) {
      const token = Buffer.from(`${effectiveConfig.jenkinsUser}:${secret}`, 'utf8').toString('base64');
      headers.Authorization = `Basic ${token}`;
    }
  }

  const apiUrl = `${viewUrl}/api/json?tree=${encodeURIComponent(JENKINS_API_TREE)}`;
  let response;
  try {
    response = await fetchImpl(apiUrl, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new Error('无法连接 Jenkins，请检查地址和网络');
  }

  if (response.status === 401 || response.status === 403) {
    throw new JenkinsAuthError('Jenkins 需要认证，请在连接配置中填写用户名和 API Token');
  }
  if (response.status >= 300 && response.status < 400) {
    throw new Error(`Jenkins 返回重定向（HTTP ${response.status}），请检查连接地址或认证配置`);
  }
  if (response.status !== 200) {
    throw new Error(`Jenkins 请求失败（HTTP ${response.status}）`);
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error('Jenkins 返回了非 JSON 数据，请检查连接地址');
  }

  if (!payload || !Array.isArray(payload.jobs)) {
    throw new Error('Jenkins 返回的数据不是任务列表，请检查连接地址');
  }

  const jobs = normalizeJobs(payload.jobs, effectiveConfig.jenkinsUrl);
  const summary = summarizeJobs(jobs);

  return {
    jobs,
    ...summary,
    fetchedAt: Date.now(),
    viewUrl,
    jenkinsUrl: `${viewUrl}/builds`,
  };
}

export function openUrlInBrowser(rawUrl, configuredJenkinsUrl, { spawnImpl = spawn } = {}) {
  const candidate = sanitizeHttpUrl(rawUrl);
  if (!candidate) {
    throw new Error('仅支持有效的 http/https 链接');
  }
  const allowedOrigin = new URL(validateJenkinsUrl(configuredJenkinsUrl)).origin;
  const targetParsed = new URL(candidate);
  if (targetParsed.origin !== allowedOrigin) {
    throw new Error('仅允许打开当前配置的 Jenkins 站点链接');
  }

  const safeUrl = targetParsed.toString();
  if (process.platform === 'win32') {
    const child = spawnImpl('rundll32.exe', ['url.dll,FileProtocolHandler', safeUrl], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref?.();
  } else if (process.platform === 'darwin') {
    const child = spawnImpl('open', [safeUrl], { detached: true, stdio: 'ignore' });
    child.unref?.();
  } else {
    const child = spawnImpl('xdg-open', [safeUrl], { detached: true, stdio: 'ignore' });
    child.unref?.();
  }

  return { ok: true, url: safeUrl };
}

export function createJenkinsStore({
  paths = getDefaultPaths(),
  fetchImpl = globalThis.fetch,
  protectSecretFn = protectSecret,
  revealSecretFn = revealSecret,
  minPollIntervalMs = MIN_POLL_INTERVAL_MS,
  nowFn = () => Date.now(),
  spawnImpl = spawn,
} = {}) {
  let generation = 0;
  let cacheHydrated = false;
  let inflightPromise = null;
  let lastPollAttemptMs = 0;
  let state = {
    jobs: [],
    runningCount: 0,
    queuedCount: 0,
    failedCount: 0,
    successCount: 0,
    totalCount: 0,
    fetchedAt: 0,
    viewUrl: '',
    jenkinsUrl: '',
    loading: false,
    error: '',
    authError: false,
  };

  function hydrateCache(effectiveConfig) {
    if (cacheHydrated) return;
    cacheHydrated = true;
    const cached = readJsonSafe(paths.cachePath);
    if (!cached || !Array.isArray(cached.jobs)) return;
    try {
      const expectedView = normalizeViewUrl(effectiveConfig.jenkinsUrl);
      if (cached.viewUrl && cached.viewUrl !== expectedView) return;
    } catch {
      return;
    }
    const summary = summarizeJobs(cached.jobs);
    state = {
      ...state,
      jobs: cached.jobs,
      ...summary,
      fetchedAt: safeNonNegativeNumber(cached.fetchedAt),
      viewUrl: String(cached.viewUrl || ''),
      jenkinsUrl: String(cached.jenkinsUrl || ''),
    };
  }

  function persistCache(nextState) {
    try {
      writeJsonAtomic(paths.cachePath, {
        viewUrl: nextState.viewUrl,
        jenkinsUrl: nextState.jenkinsUrl,
        fetchedAt: nextState.fetchedAt,
        jobs: nextState.jobs,
      });
    } catch {
      // Cache write errors are non-fatal
    }
  }

  function buildSnapshot(effectiveConfig) {
    return {
      ...state,
      pinnedJobs: effectiveConfig.pinnedJobs,
      config: toPublicConfig(effectiveConfig),
    };
  }

  async function poll({ force = false } = {}) {
    const effectiveConfig = resolveEffectiveConfig(paths);
    hydrateCache(effectiveConfig);

    try {
      const expectedView = normalizeViewUrl(effectiveConfig.jenkinsUrl);
      if (state.viewUrl && state.viewUrl !== expectedView) {
        state = {
          ...state,
          jobs: [],
          runningCount: 0,
          queuedCount: 0,
          failedCount: 0,
          successCount: 0,
          totalCount: 0,
          fetchedAt: 0,
          viewUrl: '',
          jenkinsUrl: '',
          error: '',
          authError: false,
        };
        lastPollAttemptMs = 0;
      }
    } catch {
      // Let fetchJenkinsBuilds emit validation error cleanly
    }

    const now = nowFn();
    const throttled = !force && lastPollAttemptMs > 0 && now - lastPollAttemptMs < minPollIntervalMs;
    if (throttled && (state.fetchedAt > 0 || state.error)) {
      return buildSnapshot(effectiveConfig);
    }

    if (inflightPromise) {
      await inflightPromise;
      return buildSnapshot(resolveEffectiveConfig(paths));
    }

    const myGen = generation;
    lastPollAttemptMs = now;
    state = { ...state, loading: true };

    const task = (async () => {
      try {
        const result = await fetchJenkinsBuilds(effectiveConfig, {
          fetchImpl,
          revealSecretFn,
        });
        if (myGen !== generation) return;
        state = {
          ...state,
          ...result,
          loading: false,
          error: '',
          authError: false,
        };
        persistCache(state);
      } catch (error) {
        if (myGen !== generation) return;
        state = {
          ...state,
          loading: false,
          error: error instanceof Error ? error.message : String(error),
          authError: error instanceof JenkinsAuthError,
        };
      } finally {
        if (inflightPromise === task) {
          inflightPromise = null;
        }
      }
    })();

    inflightPromise = task;
    await task;
    return buildSnapshot(resolveEffectiveConfig(paths));
  }

  function getCachedSnapshot() {
    const effectiveConfig = resolveEffectiveConfig(paths);
    hydrateCache(effectiveConfig);
    return buildSnapshot(effectiveConfig);
  }

  function togglePin(rawJobName) {
    const jobName = String(rawJobName || '').trim();
    if (!jobName) {
      throw new Error('缺少任务名');
    }
    const prefs = loadPrefs(paths.prefsPath);
    const idx = prefs.pinnedJobs.indexOf(jobName);
    let pinned;
    if (idx >= 0) {
      prefs.pinnedJobs.splice(idx, 1);
      pinned = false;
    } else {
      prefs.pinnedJobs.push(jobName);
      pinned = true;
    }
    writeJsonAtomic(paths.prefsPath, prefs);
    return {
      ok: true,
      jobName,
      pinned,
      snapshot: getCachedSnapshot(),
    };
  }

  async function saveSettings({ jenkinsUrl, jenkinsUser = '', jenkinsSecret = '', clearSecret = false } = {}) {
    const normalizedUrl = validateJenkinsUrl(jenkinsUrl);
    const prefs = loadPrefs(paths.prefsPath);
    const currentEffective = resolveEffectiveConfig(paths);

    let nextSecret = '';
    const trimmedSecret = String(jenkinsSecret || '').trim();
    if (clearSecret) {
      nextSecret = '';
    } else if (trimmedSecret) {
      nextSecret = await protectSecretFn(trimmedSecret);
    } else {
      // Keep existing custom secret, or carry forward PackageTool secret if switching from it
      nextSecret = prefs.useCustomConnection ? prefs.jenkins_secret : currentEffective.jenkinsSecret;
    }

    const nextPrefs = {
      ...prefs,
      useCustomConnection: true,
      jenkins_url: normalizedUrl,
      jenkins_user: String(jenkinsUser || '').trim(),
      jenkins_secret: nextSecret,
    };
    writeJsonAtomic(paths.prefsPath, nextPrefs);
    clearRevealedSecretCache();

    generation += 1;
    lastPollAttemptMs = 0;
    inflightPromise = null;
    state = {
      jobs: [],
      runningCount: 0,
      queuedCount: 0,
      failedCount: 0,
      successCount: 0,
      totalCount: 0,
      fetchedAt: 0,
      viewUrl: '',
      jenkinsUrl: '',
      loading: false,
      error: '',
      authError: false,
    };

    const snapshot = await poll({ force: true });
    return { ok: true, snapshot };
  }

  async function resetToPackageTool() {
    const prefs = loadPrefs(paths.prefsPath);
    const nextPrefs = {
      ...prefs,
      useCustomConnection: false,
      jenkins_url: '',
      jenkins_user: '',
      jenkins_secret: '',
    };
    writeJsonAtomic(paths.prefsPath, nextPrefs);
    clearRevealedSecretCache();

    generation += 1;
    lastPollAttemptMs = 0;
    inflightPromise = null;
    state = {
      jobs: [],
      runningCount: 0,
      queuedCount: 0,
      failedCount: 0,
      successCount: 0,
      totalCount: 0,
      fetchedAt: 0,
      viewUrl: '',
      jenkinsUrl: '',
      loading: false,
      error: '',
      authError: false,
    };

    const snapshot = await poll({ force: true });
    return { ok: true, snapshot };
  }

  function openUrl(rawUrl) {
    const effectiveConfig = resolveEffectiveConfig(paths);
    const target = rawUrl || `${normalizeViewUrl(effectiveConfig.jenkinsUrl)}/builds`;
    return openUrlInBrowser(target, effectiveConfig.jenkinsUrl, { spawnImpl });
  }

  return {
    poll,
    getCachedSnapshot,
    togglePin,
    saveSettings,
    resetToPackageTool,
    openUrl,
  };
}
