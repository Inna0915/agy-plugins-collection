(() => {
  const POLL_INTERVAL_MS = 5000;
  const TICK_INTERVAL_MS = 1000;

  const RESULT_META = {
    BUILDING: { label: '构建中', tone: 'building' },
    SUCCESS: { label: '成功', tone: 'success' },
    FAILURE: { label: '失败', tone: 'failure' },
    UNSTABLE: { label: '不稳定', tone: 'unstable' },
    ABORTED: { label: '已终止', tone: 'muted' },
    NOT_BUILT: { label: '未构建', tone: 'muted' },
    DISABLED: { label: '已禁用', tone: 'muted' },
    UNKNOWN: { label: '未知', tone: 'muted' },
  };

  let snapshot = null;
  let knownAssetVersion = '';
  let activeFilter = 'all';
  let searchQuery = '';
  let searchOpen = false;
  let settingsOpen = false;
  let isSyncing = false;
  let isSavingSettings = false;
  let lastSyncAt = 0;
  let toastTimer = null;

  const els = {
    syncIndicator: document.getElementById('sync-indicator'),
    syncLabel: document.getElementById('sync-label'),
    btnOpenHome: document.getElementById('btn-open-home'),
    btnSearchToggle: document.getElementById('btn-search-toggle'),
    btnRefresh: document.getElementById('btn-refresh'),
    btnSettingsToggle: document.getElementById('btn-settings-toggle'),
    summaryText: document.getElementById('summary-text'),
    hostChip: document.getElementById('host-chip'),
    searchRow: document.getElementById('search-row'),
    searchInput: document.getElementById('search-input'),
    btnSearchClear: document.getElementById('btn-search-clear'),
    filterTabs: document.getElementById('filter-tabs'),
    tabDotBuilding: document.getElementById('tab-dot-building'),
    cntAll: document.getElementById('cnt-all'),
    cntBuilding: document.getElementById('cnt-building'),
    cntFailed: document.getElementById('cnt-failed'),
    cntPinned: document.getElementById('cnt-pinned'),
    settingsDrawer: document.getElementById('settings-drawer'),
    configSourceBadge: document.getElementById('config-source-badge'),
    btnSettingsClose: document.getElementById('btn-settings-close'),
    settingsForm: document.getElementById('settings-form'),
    inputUrl: document.getElementById('input-jenkins-url'),
    inputUser: document.getElementById('input-jenkins-user'),
    inputSecret: document.getElementById('input-jenkins-secret'),
    secretRow: document.getElementById('secret-row'),
    inputClearSecret: document.getElementById('input-clear-secret'),
    settingsError: document.getElementById('settings-error'),
    btnSettingsSave: document.getElementById('btn-settings-save'),
    btnSettingsReset: document.getElementById('btn-settings-reset'),
    errorBanner: document.getElementById('error-banner'),
    errorText: document.getElementById('error-text'),
    btnErrorSettings: document.getElementById('btn-error-settings'),
    btnRetry: document.getElementById('btn-retry'),
    listRoot: document.getElementById('list-root'),
    footerMeta: document.getElementById('footer-meta'),
    btnFooterOpen: document.getElementById('btn-footer-open'),
    toast: document.getElementById('toast'),
  };

  // ============================================================
  // Host Theme Sync (matches Antigravity light / dark theme)
  // ============================================================
  function parseColorLuminance(colorStr) {
    const s = String(colorStr || '').trim();
    if (!s) return null;
    const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
    if (hex) {
      let h = hex[1];
      if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
      return (
        0.2126 * parseInt(h.slice(0, 2), 16) +
        0.7152 * parseInt(h.slice(2, 4), 16) +
        0.0722 * parseInt(h.slice(4, 6), 16)
      );
    }
    const rgb = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i.exec(s);
    if (rgb) {
      return 0.2126 * Number(rgb[1]) + 0.7152 * Number(rgb[2]) + 0.0722 * Number(rgb[3]);
    }
    return null;
  }

  function syncThemeMode() {
    try {
      const cs = window.getComputedStyle(document.documentElement);
      const rawBg = cs.getPropertyValue('--background') || cs.getPropertyValue('--card') || '';
      const lum = parseColorLuminance(rawBg);
      if (lum !== null) {
        document.documentElement.setAttribute('data-theme', lum < 128 ? 'dark' : 'light');
      }
    } catch {
      // ignore theme detection failure
    }
  }

  window.addEventListener('message', (event) => {
    if (event && event.data && event.data.type === 'theme-change') {
      setTimeout(syncThemeMode, 0);
    }
  });
  syncThemeMode();

  // ============================================================
  // Utilities & Formatting
  // ============================================================
  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatDuration(ms) {
    const seconds = Math.max(0, Math.floor(Number(ms || 0) / 1000));
    if (seconds < 60) return `${seconds} 秒`;
    if (seconds < 3600) {
      const m = Math.floor(seconds / 60);
      const s = seconds % 60;
      return s ? `${m} 分 ${s} 秒` : `${m} 分`;
    }
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    return `${h} 小时 ${m} 分`;
  }

  function formatAge(timestamp, now) {
    if (!timestamp) return '从未构建';
    const diffMs = Math.max(0, now - timestamp);
    const minutes = Math.floor(diffMs / 60000);
    if (minutes < 1) return '刚刚';
    if (minutes < 60) return `${minutes} 分钟前`;
    if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`;
    return `${Math.floor(minutes / 1440)} 天前`;
  }

  function formatClock(timestamp) {
    if (!timestamp) return '';
    try {
      return new Date(timestamp).toLocaleTimeString('zh-CN', { hour12: false });
    } catch {
      return '';
    }
  }

  function formatFullTime(timestamp) {
    if (!timestamp) return '';
    try {
      return new Date(timestamp).toLocaleString('zh-CN', { hour12: false });
    } catch {
      return '';
    }
  }

  function formatHostLabel(urlStr) {
    if (!urlStr) return '';
    try {
      const u = new URL(urlStr);
      const path = u.pathname.replace(/\/+$/, '');
      return path && path !== '/' ? `${u.host}${path}` : u.host;
    } catch {
      return urlStr;
    }
  }

  function showToast(message) {
    els.toast.textContent = message;
    els.toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      els.toast.classList.add('hidden');
    }, 2200);
  }

  // ============================================================
  // Sidecar API Helper
  // ============================================================
  async function apiPost(url, bodyObj) {
    const body = JSON.stringify(bodyObj || {});
    const resp =
      window.sidecar && typeof window.sidecar.fetch === 'function'
        ? await window.sidecar.fetch(url, { method: 'POST', body })
        : await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
          });
    if (!resp.ok) {
      throw new Error(`接口请求失败（HTTP ${resp.status}）`);
    }
    return resp.json();
  }

  function maybeReloadOnAssetChange(data) {
    const nextVer = String(data?.assetVersion || '');
    if (!nextVer) return;
    if (!knownAssetVersion) {
      knownAssetVersion = nextVer;
    } else if (knownAssetVersion !== nextVer) {
      window.location.reload();
    }
  }

  // ============================================================
  // Rendering
  // ============================================================
  function getPinnedSet() {
    return new Set(Array.isArray(snapshot?.pinnedJobs) ? snapshot.pinnedJobs : []);
  }

  function isFailedJob(job) {
    return !job.building && (job.result === 'FAILURE' || job.result === 'UNSTABLE');
  }

  function matchesSearch(job, q) {
    if (!q) return true;
    const numStr = job.number != null ? `#${job.number}` : '';
    return (
      job.jobName.toLowerCase().includes(q) ||
      numStr.includes(q) ||
      String(job.branch || '').toLowerCase().includes(q) ||
      String(job.causeSummary || '').toLowerCase().includes(q) ||
      String(job.causeText || '').toLowerCase().includes(q)
    );
  }

  function renderHeaderState() {
    const jobs = Array.isArray(snapshot?.jobs) ? snapshot.jobs : [];
    const pinnedSet = getPinnedSet();
    const runningCount = Number(snapshot?.runningCount || 0);
    const queuedCount = Number(snapshot?.queuedCount || 0);
    const failedCount = Number(snapshot?.failedCount || 0);
    const pinnedCount = jobs.filter((j) => pinnedSet.has(j.jobName)).length;
    const activeBuildingCount = runningCount + queuedCount;

    // Sync pill
    els.syncIndicator.classList.remove('state-fresh', 'state-building', 'state-syncing', 'state-error');
    els.btnRefresh.classList.toggle('is-spinning', isSyncing);

    if (snapshot?.error) {
      els.syncIndicator.classList.add('state-error');
      els.syncLabel.textContent = snapshot.authError ? '需认证' : '连接异常';
      els.syncIndicator.title = snapshot.error;
    } else if (!snapshot?.fetchedAt && isSyncing) {
      els.syncIndicator.classList.add('state-syncing');
      els.syncLabel.textContent = '连接中';
      els.syncIndicator.title = '正在连接 Jenkins';
    } else if (runningCount > 0) {
      els.syncIndicator.classList.add('state-building');
      els.syncLabel.textContent = `${runningCount} 构建中`;
      els.syncIndicator.title = `${runningCount} 个任务正在构建`;
    } else if (queuedCount > 0) {
      els.syncIndicator.classList.add('state-building');
      els.syncLabel.textContent = `${queuedCount} 排队中`;
      els.syncIndicator.title = `${queuedCount} 个任务正在排队`;
    } else if (snapshot?.fetchedAt) {
      els.syncIndicator.classList.add('state-fresh');
      els.syncLabel.textContent = isSyncing ? '同步中' : '正常';
      els.syncIndicator.title = `上次同步 ${formatClock(snapshot.fetchedAt)}`;
    } else {
      els.syncLabel.textContent = '待连接';
    }

    // Summary text
    els.summaryText.classList.toggle('has-building', activeBuildingCount > 0);
    const clock = formatClock(snapshot?.fetchedAt);
    if (!snapshot) {
      els.summaryText.textContent = '正在读取 Jenkins 构建状态…';
    } else if (snapshot.error && !snapshot.fetchedAt) {
      els.summaryText.textContent = '未能连接 Jenkins，请检查地址或网络';
    } else {
      const parts = [];
      if (runningCount > 0) parts.push(`${runningCount} 个构建中`);
      if (queuedCount > 0) parts.push(`${queuedCount} 个排队`);
      if (runningCount === 0 && queuedCount === 0) parts.push('全部空闲');
      if (failedCount > 0) parts.push(`${failedCount} 个异常`);
      if (clock) parts.push(`${clock} 更新`);
      els.summaryText.textContent = parts.join(' · ');
    }

    // Host chip
    const cfgUrl = snapshot?.config?.jenkinsUrl || '';
    els.hostChip.textContent = formatHostLabel(cfgUrl);
    els.hostChip.title = cfgUrl;
    els.hostChip.classList.toggle('hidden', !cfgUrl);

    // Tab counts
    els.cntAll.textContent = String(jobs.length);
    els.cntBuilding.textContent = String(activeBuildingCount);
    els.cntFailed.textContent = String(failedCount);
    els.cntPinned.textContent = String(pinnedCount);
    els.tabDotBuilding.classList.toggle('is-live', activeBuildingCount > 0);

    const failedTab = els.filterTabs.querySelector('[data-filter="failed"]');
    if (failedTab) {
      failedTab.classList.toggle('has-alert', failedCount > 0);
    }

    // Error banner
    if (snapshot?.error) {
      els.errorText.textContent = snapshot.fetchedAt
        ? `${snapshot.error}（下方为上次快照）`
        : snapshot.error;
      els.btnErrorSettings.classList.toggle('hidden', !snapshot.authError && snapshot.fetchedAt > 0);
      els.errorBanner.classList.remove('hidden');
    } else {
      els.errorBanner.classList.add('hidden');
    }
  }

  function renderCauseIcon(triggerKind) {
    if (triggerKind === 'git') {
      return '<svg class="cause-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="5" cy="3.5" r="1.6" stroke="currentColor" stroke-width="1.4"/><circle cx="5" cy="12.5" r="1.6" stroke="currentColor" stroke-width="1.4"/><circle cx="11.5" cy="6.5" r="1.6" stroke="currentColor" stroke-width="1.4"/><path d="M5 5.1V10.9M11.5 8.1C11.5 10.2 9.4 11 5 11" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/></svg>';
    }
    if (triggerKind === 'user') {
      return '<svg class="cause-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="5.2" r="2.4" stroke="currentColor" stroke-width="1.35"/><path d="M3.5 13C4.1 10.7 5.8 9.6 8 9.6C10.2 9.6 11.9 10.7 12.5 13" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/></svg>';
    }
    return '<svg class="cause-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="5.2" stroke="currentColor" stroke-width="1.35"/><path d="M8 5.2V8.2L10.2 9.5" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/></svg>';
  }

  function renderJobCard(job, pinnedSet, now) {
    const isPinned = pinnedSet.has(job.jobName);
    const meta = job.building
      ? RESULT_META.BUILDING
      : job.inQueue && !job.hasBuild
        ? { label: '排队中', tone: 'queued' }
        : RESULT_META[job.result] || RESULT_META.UNKNOWN;

    const elapsed = job.building ? Math.max(0, now - job.timestamp) : job.duration;
    const progress =
      job.building && job.estimatedDuration > 0
        ? Math.min(95, Math.max(2, Math.round((elapsed / job.estimatedDuration) * 100)))
        : null;

    const timingText = job.hasBuild
      ? `${formatAge(job.timestamp, now)} · ${job.building ? '已运行 ' : '用时 '}${formatDuration(elapsed)}`
      : '暂无构建记录';

    const causeHtml = job.causeSummary
      ? `<div class="card-row-cause">
          <span class="cause-pill ${job.triggerKind === 'git' ? 'kind-git' : ''}" title="${esc(job.causeText || job.causeSummary)}">
            ${renderCauseIcon(job.triggerKind)}
            <span class="cause-text">${esc(job.causeSummary)}</span>
          </span>
        </div>`
      : '';

    const progressHtml =
      progress !== null
        ? `<div class="progress-wrap" aria-label="预计构建进度 ${progress}%">
            <span class="progress-track"><i class="progress-fill" style="width:${progress}%"></i></span>
            <span class="progress-pct">${progress}%</span>
          </div>`
        : '';

    const queueTag = job.inQueue ? '<span class="meta-queue">排队中</span>' : '';
    const numTag = job.number != null ? `<span class="build-num">#${esc(job.number)}</span>` : '';

    return `<article class="job-card tone-${esc(meta.tone)}" data-url="${esc(job.buildUrl || job.jobUrl)}" data-job="${esc(job.jobName)}" role="button" tabindex="0" title="点击在浏览器中打开 ${esc(job.jobName)} 构建页面">
      <div class="card-row-top">
        <div class="card-ident">
          <span class="status-dot" aria-hidden="true"></span>
          <span class="job-name" title="${esc(job.jobName)}">${esc(job.jobName)}</span>
          ${numTag}
        </div>
        <div class="card-right">
          <span class="result-pill tone-${esc(meta.tone)}">${esc(meta.label)}</span>
          <button type="button" class="pin-btn ${isPinned ? 'is-pinned' : ''}" data-pin-job="${esc(job.jobName)}" aria-label="${isPinned ? '取消收藏' : '收藏置顶'}" title="${isPinned ? '取消收藏置顶' : '收藏并置顶该任务'}">${isPinned ? '★' : '☆'}</button>
        </div>
      </div>
      <div class="card-row-meta">
        <span class="meta-timing" title="${esc(formatFullTime(job.timestamp))}">${esc(timingText)}</span>
        ${queueTag}
      </div>
      ${causeHtml}
      ${progressHtml}
    </article>`;
  }

  function renderSection(title, jobs, pinnedSet, now) {
    if (!jobs.length) return '';
    return `<section class="section">
      <div class="section-head">
        <span class="section-title">${esc(title)}</span>
        <span class="section-count">${jobs.length}</span>
      </div>
      <div class="card-list">
        ${jobs.map((job) => renderJobCard(job, pinnedSet, now)).join('')}
      </div>
    </section>`;
  }

  function renderList() {
    if (!snapshot) {
      els.listRoot.innerHTML = '<div class="card-list"><div class="skeleton-card"></div><div class="skeleton-card"></div><div class="skeleton-card"></div></div>';
      return;
    }

    const allJobs = Array.isArray(snapshot.jobs) ? snapshot.jobs : [];
    const pinnedSet = getPinnedSet();
    const q = searchQuery.trim().toLowerCase();

    const filtered = allJobs.filter((job) => {
      if (activeFilter === 'building' && !job.building && !job.inQueue) return false;
      if (activeFilter === 'failed' && !isFailedJob(job)) return false;
      if (activeFilter === 'pinned' && !pinnedSet.has(job.jobName)) return false;
      return matchesSearch(job, q);
    });

    els.footerMeta.textContent = `每 5 秒刷新 · 显示 ${filtered.length} / ${allJobs.length} 项`;

    if (!filtered.length) {
      let title = '暂无构建任务';
      let desc = '当前 Jenkins 视图下未返回任何任务。';
      if (q) {
        title = '未找到匹配的任务';
        desc = `没有包含「${searchQuery.trim()}」的任务名、分支或构建号。`;
      } else if (activeFilter === 'building') {
        title = '当前没有正在构建的任务';
        desc = '所有发布流水线均处于空闲状态。';
      } else if (activeFilter === 'failed') {
        title = '没有异常构建';
        desc = '所有任务的最近一次构建均未出现失败或不稳定。';
      } else if (activeFilter === 'pinned') {
        title = '还没有收藏的任务';
        desc = '点击任意任务卡片右上角的 ☆ 即可将其置顶到常用区。';
      }
      els.listRoot.innerHTML = `<div class="empty-state"><strong>${esc(title)}</strong><p>${esc(desc)}</p></div>`;
      return;
    }

    const now = Date.now();
    if (activeFilter === 'all' && !q) {
      const activeJobs = filtered.filter((j) => j.building || j.inQueue);
      const pinnedJobs = filtered.filter((j) => !j.building && !j.inQueue && pinnedSet.has(j.jobName));
      const restJobs = filtered.filter((j) => !j.building && !j.inQueue && !pinnedSet.has(j.jobName));

      const html = [
        renderSection('正在构建 / 排队', activeJobs, pinnedSet, now),
        renderSection('常用收藏', pinnedJobs, pinnedSet, now),
        renderSection(activeJobs.length || pinnedJobs.length ? '其他最近构建' : '全部任务', restJobs, pinnedSet, now),
      ].join('');
      els.listRoot.innerHTML = html;
    } else {
      // In filtered/search mode, still sort building -> pinned -> recent
      const sorted = [...filtered].sort((a, b) => {
        if (a.building !== b.building) return a.building ? -1 : 1;
        if (a.inQueue !== b.inQueue) return a.inQueue ? -1 : 1;
        const aPin = pinnedSet.has(a.jobName);
        const bPin = pinnedSet.has(b.jobName);
        if (aPin !== bPin) return aPin ? -1 : 1;
        return (b.timestamp || 0) - (a.timestamp || 0);
      });
      els.listRoot.innerHTML = `<div class="card-list">${sorted.map((j) => renderJobCard(j, pinnedSet, now)).join('')}</div>`;
    }
  }

  function renderAll() {
    renderHeaderState();
    renderList();
  }

  // ============================================================
  // Settings Drawer
  // ============================================================
  function populateSettingsForm() {
    const cfg = snapshot?.config || {};
    els.inputUrl.value = cfg.jenkinsUrl || '';
    els.inputUser.value = cfg.jenkinsUser || '';
    els.inputSecret.value = '';
    els.inputClearSecret.checked = false;
    els.secretRow.classList.toggle('hidden', !cfg.hasSecret);
    els.settingsError.classList.add('hidden');

    const isCustom = cfg.source === 'custom';
    els.configSourceBadge.textContent =
      cfg.source === 'custom'
        ? '自定义配置'
        : cfg.source === 'package-tool'
          ? '复用 PackageTool'
          : '默认地址';
    els.configSourceBadge.classList.toggle('is-custom', isCustom);
    els.btnSettingsReset.classList.toggle('hidden', !isCustom);
  }

  function setSettingsOpen(open) {
    settingsOpen = Boolean(open);
    els.settingsDrawer.classList.toggle('hidden', !settingsOpen);
    els.btnSettingsToggle.classList.toggle('is-active', settingsOpen);
    els.btnSettingsToggle.setAttribute('aria-expanded', String(settingsOpen));
    if (settingsOpen) {
      populateSettingsForm();
      els.inputUrl.focus();
    }
  }

  function setSearchOpen(open) {
    searchOpen = Boolean(open);
    els.searchRow.classList.toggle('hidden', !searchOpen);
    els.btnSearchToggle.classList.toggle('is-active', searchOpen || Boolean(searchQuery));
    els.btnSearchToggle.setAttribute('aria-expanded', String(searchOpen));
    if (searchOpen) {
      els.searchInput.focus();
      els.searchInput.select();
    } else if (searchQuery) {
      searchQuery = '';
      els.searchInput.value = '';
      els.btnSearchClear.classList.add('hidden');
      renderList();
    }
  }

  // ============================================================
  // Actions & Polling
  // ============================================================
  async function syncSnapshot({ force = false } = {}) {
    if (isSyncing) return;
    isSyncing = true;
    lastSyncAt = Date.now();
    renderHeaderState();
    try {
      const data = await apiPost(force ? '/api/refresh' : '/api/snapshot', { force });
      maybeReloadOnAssetChange(data);
      snapshot = data;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      snapshot = {
        ...(snapshot || { jobs: [], pinnedJobs: [], config: {} }),
        error: msg,
        loading: false,
      };
    } finally {
      isSyncing = false;
      renderAll();
    }
  }

  async function handlePinToggle(jobName) {
    try {
      const res = await apiPost('/api/pin', { jobName });
      if (!res?.ok) {
        showToast(res?.error || '操作失败');
        return;
      }
      if (res.snapshot) {
        snapshot = res.snapshot;
      }
      renderAll();
      showToast(res.pinned ? `已置顶收藏 ${jobName}` : `已取消收藏 ${jobName}`);
    } catch (error) {
      showToast(error instanceof Error ? error.message : '收藏更新失败');
    }
  }

  async function handleOpenUrl(url) {
    try {
      const res = await apiPost('/api/open-url', { url });
      if (!res?.ok) {
        showToast(res?.error || '打开浏览器失败');
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : '打开浏览器失败');
    }
  }

  // ============================================================
  // Event Bindings
  // ============================================================
  els.btnRefresh.addEventListener('click', () => {
    void syncSnapshot({ force: true });
  });

  els.btnRetry.addEventListener('click', () => {
    void syncSnapshot({ force: true });
  });

  els.btnErrorSettings.addEventListener('click', () => {
    setSettingsOpen(true);
  });

  els.btnOpenHome.addEventListener('click', () => {
    void handleOpenUrl(snapshot?.jenkinsUrl || '');
  });

  els.btnFooterOpen.addEventListener('click', () => {
    void handleOpenUrl(snapshot?.jenkinsUrl || '');
  });

  els.btnSearchToggle.addEventListener('click', () => {
    setSearchOpen(!searchOpen);
  });

  els.searchInput.addEventListener('input', () => {
    searchQuery = els.searchInput.value;
    els.btnSearchClear.classList.toggle('hidden', !searchQuery);
    els.btnSearchToggle.classList.toggle('is-active', searchOpen || Boolean(searchQuery));
    renderList();
  });

  els.btnSearchClear.addEventListener('click', () => {
    searchQuery = '';
    els.searchInput.value = '';
    els.btnSearchClear.classList.add('hidden');
    els.searchInput.focus();
    renderList();
  });

  els.filterTabs.addEventListener('click', (event) => {
    const btn = event.target.closest('.filter-tab');
    if (!btn) return;
    const next = btn.getAttribute('data-filter');
    if (!next || next === activeFilter) return;
    activeFilter = next;
    for (const tab of els.filterTabs.querySelectorAll('.filter-tab')) {
      tab.classList.toggle('is-active', tab === btn);
    }
    renderList();
  });

  els.btnSettingsToggle.addEventListener('click', () => {
    setSettingsOpen(!settingsOpen);
  });

  els.btnSettingsClose.addEventListener('click', () => {
    setSettingsOpen(false);
  });

  els.settingsForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (isSavingSettings) return;
    isSavingSettings = true;
    els.btnSettingsSave.disabled = true;
    els.settingsError.classList.add('hidden');
    try {
      const res = await apiPost('/api/settings/save', {
        jenkinsUrl: els.inputUrl.value.trim(),
        jenkinsUser: els.inputUser.value.trim(),
        jenkinsSecret: els.inputSecret.value,
        clearSecret: els.inputClearSecret.checked,
      });
      if (!res?.ok) {
        els.settingsError.textContent = res?.error || '保存配置失败';
        els.settingsError.classList.remove('hidden');
        return;
      }
      snapshot = res.snapshot;
      renderAll();
      populateSettingsForm();
      if (!snapshot?.error) {
        setSettingsOpen(false);
        showToast('连接配置已保存');
      } else {
        els.settingsError.textContent = snapshot.error;
        els.settingsError.classList.remove('hidden');
      }
    } catch (error) {
      els.settingsError.textContent = error instanceof Error ? error.message : '保存配置失败';
      els.settingsError.classList.remove('hidden');
    } finally {
      isSavingSettings = false;
      els.btnSettingsSave.disabled = false;
    }
  });

  els.btnSettingsReset.addEventListener('click', async () => {
    if (isSavingSettings) return;
    isSavingSettings = true;
    els.btnSettingsReset.disabled = true;
    els.settingsError.classList.add('hidden');
    try {
      const res = await apiPost('/api/settings/reset', {});
      if (!res?.ok) {
        els.settingsError.textContent = res?.error || '恢复配置失败';
        els.settingsError.classList.remove('hidden');
        return;
      }
      snapshot = res.snapshot;
      renderAll();
      populateSettingsForm();
      if (!snapshot?.error) {
        setSettingsOpen(false);
        showToast('已恢复复用 PackageTool 配置');
      }
    } catch (error) {
      els.settingsError.textContent = error instanceof Error ? error.message : '恢复配置失败';
      els.settingsError.classList.remove('hidden');
    } finally {
      isSavingSettings = false;
      els.btnSettingsReset.disabled = false;
    }
  });

  // Delegated click / keyboard on build cards
  els.listRoot.addEventListener('click', (event) => {
    const pinBtn = event.target.closest('[data-pin-job]');
    if (pinBtn) {
      event.stopPropagation();
      const jobName = pinBtn.getAttribute('data-pin-job');
      if (jobName) void handlePinToggle(jobName);
      return;
    }
    const card = event.target.closest('.job-card');
    if (card) {
      const url = card.getAttribute('data-url');
      if (url) void handleOpenUrl(url);
    }
  });

  els.listRoot.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const card = event.target.closest('.job-card');
    if (!card || event.target.closest('[data-pin-job]')) return;
    event.preventDefault();
    const url = card.getAttribute('data-url');
    if (url) void handleOpenUrl(url);
  });

  // Global keyboard shortcuts
  document.addEventListener('keydown', (event) => {
    const tag = (event.target?.tagName || '').toLowerCase();
    const inInput = tag === 'input' || tag === 'textarea' || tag === 'select';

    if (event.key === 'Escape') {
      if (settingsOpen) {
        setSettingsOpen(false);
      } else if (searchOpen) {
        setSearchOpen(false);
      }
      return;
    }
    if (inInput) return;
    if (event.key === '/') {
      event.preventDefault();
      setSearchOpen(true);
    } else if (event.key === 'r' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      void syncSnapshot({ force: true });
    }
  });

  // Visibility-aware polling
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && Date.now() - lastSyncAt >= 4000) {
      void syncSnapshot({ force: false });
    }
  });

  window.addEventListener('focus', () => {
    if (!document.hidden && Date.now() - lastSyncAt >= 4000) {
      void syncSnapshot({ force: false });
    }
  });

  setInterval(() => {
    if (!document.hidden) {
      void syncSnapshot({ force: false });
    }
  }, POLL_INTERVAL_MS);

  // Local 1-second progress & elapsed ticker ONLY while builds are running
  setInterval(() => {
    if (!document.hidden && snapshot && snapshot.runningCount > 0) {
      renderList();
    }
  }, TICK_INTERVAL_MS);

  // Initial render & fetch
  renderList();
  void syncSnapshot({ force: false });
})();
