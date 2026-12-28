(function () {
  'use strict';

  const S = globalThis.ASHistoryShared;

  const els = {
    totalCount: document.getElementById('totalCount'),
    statusSub: document.getElementById('statusSub'),
    toggleRecordBtn: document.getElementById('toggleRecordBtn'),
    recordText: document.getElementById('recordText'),
    importHistoryBtn: document.getElementById('importHistoryBtn'),
    openFullBtn: document.getElementById('openFullBtn'),
    searchInput: document.getElementById('searchInput'),
    dedupeBtn: document.getElementById('dedupeBtn'),
    pinFilterBtn: document.getElementById('pinFilterBtn'),
    viewModeBtn: document.getElementById('viewModeBtn'),
    banner: document.getElementById('banner'),
    bannerText: document.getElementById('bannerText'),
    bannerActions: document.getElementById('bannerActions'),
    listContainer: document.getElementById('listContainer'),
    floatingToggle: document.getElementById('floatingToggle'),
    clearBtn: document.getElementById('clearBtn'),
    toast: document.getElementById('toast')
  };

  let allItems = [];
  let settings = { ...S.DEFAULT_SETTINGS };
  let enrichState = { running: false, done: 0, total: 0, needArtStationTab: false };
  let query = '';
  let pinnedOnly = false;
  let toastTimer = null;

  function showToast(msg) {
    els.toast.textContent = msg;
    els.toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.add('hidden'), 2600);
  }

  function getDisplayResult() {
    if (settings.deduplicateWorks !== false) {
      return S.deduplicateItems(allItems, { includeRuntimeMeta: true });
    }
    return { items: allItems, removedCount: 0 };
  }

  function renderHeaderState() {
    const { items: displayItems, removedCount } = getDisplayResult();
    const dedupeOn = settings.deduplicateWorks !== false;
    els.totalCount.textContent = String(displayItems.length);
    els.toggleRecordBtn.classList.toggle('paused', !settings.enabled);
    els.recordText.textContent = settings.enabled ? '记录中' : '已暂停';
    if (!settings.enabled) {
      els.statusSub.textContent = '已暂停自动记录（点击右侧恢复）';
    } else if (dedupeOn && removedCount > 0) {
      els.statusSub.textContent = `已排除 ${removedCount} 条重复作品，仅显示最后一遍`;
    } else if (dedupeOn) {
      els.statusSub.textContent = '已开启去重：看过多次的作品只显示最后一遍';
    } else {
      els.statusSub.textContent = '自动记录作品与高清缩略图（未去重）';
    }
    els.dedupeBtn.classList.toggle('dedupe-active', dedupeOn);
    els.dedupeBtn.title = dedupeOn
      ? `排除重复作品：已开启（只显示最后一遍${removedCount > 0 ? `，当前已合并 ${removedCount} 条重复` : ''}，点击关闭）`
      : '排除重复作品：已关闭（显示每次浏览记录，点击开启）';
    els.floatingToggle.checked = Boolean(settings.showFloatingBtn);
    els.viewModeBtn.textContent = settings.viewMode === 'list' ? '☰' : '⊞';
    els.viewModeBtn.title = settings.viewMode === 'list' ? '当前：列表视图（点击切网格）' : '当前：缩略图网格（点击切列表）';
  }

  function renderBanner() {
    const missingCount = allItems.filter((it) => !it.thumbnail && !it.metaUnavailable).length;
    els.bannerActions.textContent = '';

    if (enrichState && enrichState.running) {
      els.banner.classList.remove('hidden');
      els.bannerText.textContent = `正在补全缩略图 ${enrichState.done}/${enrichState.total}（成功 ${enrichState.succeeded || 0}）...`;
      const stopBtn = document.createElement('button');
      stopBtn.className = 'banner-btn secondary';
      stopBtn.textContent = '停止';
      stopBtn.addEventListener('click', () => {
        chrome.runtime.sendMessage({ type: 'CANCEL_ENRICH' }).catch(() => {});
      });
      els.bannerActions.appendChild(stopBtn);
      return;
    }

    if (enrichState && enrichState.needArtStationTab && missingCount > 0) {
      els.banner.classList.remove('hidden');
      const reason = enrichState.lastError ? `（原因：${enrichState.lastError}）` : '';
      els.bannerText.textContent = `还有 ${missingCount} 张缺缩略图${reason}。请先保持打开一个正常访问的 artstation.com 页面，再点重试`;
      const openAs = document.createElement('button');
      openAs.className = 'banner-btn secondary';
      openAs.textContent = '打开 A 站';
      openAs.addEventListener('click', () => {
        chrome.tabs.create({ url: 'https://www.artstation.com/' });
      });
      const retryBtn = document.createElement('button');
      retryBtn.className = 'banner-btn';
      retryBtn.textContent = '重试补全';
      retryBtn.addEventListener('click', () => triggerEnrich());
      els.bannerActions.append(openAs, retryBtn);
      return;
    }

    if (missingCount > 0) {
      els.banner.classList.remove('hidden');
      els.bannerText.textContent = `有 ${missingCount} 条历史记录尚未拉取缩略图`;
      const btn = document.createElement('button');
      btn.className = 'banner-btn';
      btn.textContent = '补全缩略图';
      btn.addEventListener('click', () => triggerEnrich());
      els.bannerActions.appendChild(btn);
      return;
    }

    els.banner.classList.add('hidden');
  }

  function createActionButtons(item, containerClass) {
    const actions = document.createElement('div');
    actions.className = containerClass;

    const pinBtn = document.createElement('button');
    pinBtn.className = `action-btn${item.pinned ? ' pinned' : ''}`;
    pinBtn.title = item.pinned ? '取消星标' : '星标固定（清空历史时保留）';
    pinBtn.textContent = item.pinned ? '★' : '☆';
    pinBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const keys = item._mergedKeys || [S.getItemRecordKey(item)];
      await chrome.runtime.sendMessage({ type: 'TOGGLE_PIN', hashId: item.hashId, keys });
    });

    const delBtn = document.createElement('button');
    delBtn.className = 'action-btn del';
    delBtn.title = '删除该条记录';
    delBtn.textContent = '×';
    delBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const keys = item._mergedKeys || [S.getItemRecordKey(item)];
      await chrome.runtime.sendMessage({ type: 'DELETE_ITEMS', keys });
    });

    actions.append(pinBtn, delBtn);
    return actions;
  }

  function buildGridCard(item) {
    const card = document.createElement('div');
    card.className = `card${item.pinned ? ' is-pinned' : ''}`;

    const link = document.createElement('a');
    link.className = 'card-link';
    link.href = S.sanitizeHttpUrl(item.url) || S.buildCanonicalUrl(item.hashId);
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.title = `${item.title}${item.artistName ? ' — ' + item.artistName : ''}\n最近浏览：${S.formatFullTime(item.visitedAt)}`;

    const thumbWrap = document.createElement('div');
    thumbWrap.className = 'thumb-wrap';
    const img = document.createElement('img');
    S.attachThumbWithFallback(img, item);
    if (settings.blurAdult && item.adultContent) {
      img.classList.add('blur-adult');
    }
    thumbWrap.appendChild(img);

    if (item.assetsCount > 1) {
      const multi = document.createElement('span');
      multi.className = 'badge badge-multi';
      multi.textContent = `${item.assetsCount}P`;
      thumbWrap.appendChild(multi);
    }

    if (item.visitCount > 1) {
      const visits = document.createElement('span');
      visits.className = 'badge badge-visits';
      visits.textContent = `看过 ${item.visitCount} 次`;
      thumbWrap.appendChild(visits);
    }

    const meta = document.createElement('div');
    meta.className = 'card-meta';

    const titleEl = document.createElement('div');
    titleEl.className = 'card-title';
    titleEl.textContent = item.title || `ArtStation 作品 (${item.hashId})`;

    const sub = document.createElement('div');
    sub.className = 'card-sub';

    const artistChip = document.createElement('span');
    artistChip.className = 'artist-chip';
    if (item.artistAvatar) {
      const av = document.createElement('img');
      av.className = 'artist-avatar';
      av.src = item.artistAvatar;
      av.referrerPolicy = 'no-referrer';
      av.alt = '';
      av.onerror = () => av.remove();
      artistChip.appendChild(av);
    }
    const artistName = document.createElement('span');
    artistName.className = 'artist-name';
    artistName.textContent = item.artistName || '未知画师';
    artistChip.appendChild(artistName);

    const time = document.createElement('span');
    time.className = 'card-time';
    time.textContent = S.formatRelativeTime(item.visitedAt);

    sub.append(artistChip, time);
    meta.append(titleEl, sub);
    link.append(thumbWrap, meta);

    card.append(link, createActionButtons(item, 'card-actions'));
    return card;
  }

  function buildListRow(item) {
    const row = document.createElement('a');
    row.className = 'list-item';
    row.href = S.sanitizeHttpUrl(item.url) || S.buildCanonicalUrl(item.hashId);
    row.target = '_blank';
    row.rel = 'noopener noreferrer';
    row.title = `${item.title}\n最近浏览：${S.formatFullTime(item.visitedAt)}`;

    const thumbWrap = document.createElement('div');
    thumbWrap.className = 'list-thumb';
    const img = document.createElement('img');
    S.attachThumbWithFallback(img, item);
    if (settings.blurAdult && item.adultContent) {
      img.classList.add('blur-adult');
    }
    thumbWrap.appendChild(img);

    const info = document.createElement('div');
    info.className = 'list-info';

    const title = document.createElement('div');
    title.className = 'list-title';
    title.textContent = item.title || `ArtStation 作品 (${item.hashId})`;

    const sub = document.createElement('div');
    sub.className = 'list-sub';
    const artist = document.createElement('span');
    artist.textContent = item.artistName || '未知画师';
    const time = document.createElement('span');
    time.textContent = `· ${S.formatRelativeTime(item.visitedAt)}`;
    sub.append(artist, time);

    if (item.assetsCount > 1) {
      const p = document.createElement('span');
      p.textContent = `· ${item.assetsCount}P`;
      sub.appendChild(p);
    }

    info.append(title, sub);
    row.append(thumbWrap, info, createActionButtons(item, 'list-actions'));
    return row;
  }

  function renderList() {
    els.listContainer.textContent = '';

    const { items: displayItems } = getDisplayResult();
    const filtered = displayItems.filter((item) => {
      if (pinnedOnly && !item.pinned) return false;
      return S.matchesQuery(item, query);
    });

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';

      const icon = document.createElement('div');
      icon.className = 'empty-icon';
      icon.textContent = allItems.length === 0 ? '🕒' : '🔍';

      const title = document.createElement('div');
      title.className = 'empty-title';
      title.textContent = allItems.length === 0 ? '还没有 ArtStation 浏览记录' : '没有找到匹配的作品';

      const desc = document.createElement('div');
      desc.className = 'empty-desc';
      desc.textContent = allItems.length === 0
        ? '以后只要在 ArtStation 点开作品，就会自动带着缩略图记在这里。也可以一键导入浏览器里之前看过的记录！'
        : '试试换个关键词，或者取消「仅看星标」筛选。';

      empty.append(icon, title, desc);

      if (allItems.length === 0) {
        const importBtn = document.createElement('button');
        importBtn.className = 'primary-btn';
        importBtn.textContent = '一键导入浏览器历史（最近 90 天）';
        importBtn.addEventListener('click', () => handleImportBrowserHistory());
        empty.appendChild(importBtn);
      }

      els.listContainer.appendChild(empty);
      return;
    }

    // 弹窗中最多渲染 80 条保证零卡顿，超出引导打开大屏页
    const limit = 80;
    const visible = filtered.slice(0, limit);

    const groups = new Map();
    for (const item of visible) {
      const label = S.getDateGroupLabel(item.visitedAt);
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push(item);
    }

    const frag = document.createDocumentFragment();
    for (const [label, groupItems] of groups.entries()) {
      const header = document.createElement('div');
      header.className = 'group-header';
      const titleSpan = document.createElement('span');
      titleSpan.textContent = label;
      const countSpan = document.createElement('span');
      countSpan.className = 'group-count';
      countSpan.textContent = `${groupItems.length} 项`;
      header.append(titleSpan, countSpan);
      frag.appendChild(header);

      const box = document.createElement('div');
      box.className = settings.viewMode === 'list' ? 'list' : 'grid';
      for (const item of groupItems) {
        box.appendChild(settings.viewMode === 'list' ? buildListRow(item) : buildGridCard(item));
      }
      frag.appendChild(box);
    }

    if (filtered.length > limit) {
      const more = document.createElement('div');
      more.className = 'more-hint';
      const btn = document.createElement('button');
      btn.className = 'primary-btn';
      btn.textContent = `在大屏查看全部 ${filtered.length} 条记录`;
      btn.addEventListener('click', () => {
        chrome.runtime.sendMessage({ type: 'OPEN_FULL_HISTORY' });
      });
      more.appendChild(btn);
      frag.appendChild(more);
    }

    els.listContainer.appendChild(frag);
  }

  async function triggerEnrich() {
    const res = await chrome.runtime.sendMessage({ type: 'ENRICH_MISSING_THUMBNAILS', limit: 80 });
    if (res && res.state) {
      enrichState = res.state;
      renderBanner();
    }
  }

  async function handleImportBrowserHistory() {
    showToast('正在扫描浏览器历史中的 ArtStation 作品...');
    const res = await chrome.runtime.sendMessage({ type: 'IMPORT_BROWSER_HISTORY', days: 90 });
    if (!res || !res.ok) {
      showToast('导入失败，请重试');
      return;
    }
    await loadAll();
    if (res.scanned === 0) {
      showToast('浏览器最近 90 天里未找到 ArtStation 作品页');
      return;
    }
    showToast(`扫描到 ${res.scanned} 条作品（新增 ${res.imported} 条）`);
    if (res.missingThumbs > 0) {
      await triggerEnrich();
    }
  }

  async function loadAll() {
    const res = await chrome.runtime.sendMessage({ type: 'GET_HISTORY' });
    if (res && res.ok) {
      allItems = res.items || [];
      settings = { ...S.DEFAULT_SETTINGS, ...(res.settings || {}) };
      enrichState = res.enrichState || enrichState;
      renderHeaderState();
      renderBanner();
      renderList();
    }
  }

  // 事件绑定
  els.toggleRecordBtn.addEventListener('click', async () => {
    const res = await chrome.runtime.sendMessage({
      type: 'UPDATE_SETTINGS',
      patch: { enabled: !settings.enabled }
    });
    if (res && res.ok) {
      settings = res.settings;
      renderHeaderState();
      showToast(settings.enabled ? '已恢复自动记录' : '已暂停自动记录');
    }
  });

  els.importHistoryBtn.addEventListener('click', () => handleImportBrowserHistory());

  els.openFullBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'OPEN_FULL_HISTORY' });
  });

  els.searchInput.addEventListener('input', () => {
    query = els.searchInput.value;
    renderList();
  });

  els.dedupeBtn.addEventListener('click', async () => {
    const next = !(settings.deduplicateWorks !== false);
    const res = await chrome.runtime.sendMessage({
      type: 'UPDATE_SETTINGS',
      patch: { deduplicateWorks: next }
    });
    if (res && res.ok) {
      settings = res.settings;
      renderHeaderState();
      renderList();
      showToast(next ? '已开启去重：看过多次的作品只显示最后一遍' : '已关闭去重：将保留每次重看记录');
    }
  });

  els.pinFilterBtn.addEventListener('click', () => {
    pinnedOnly = !pinnedOnly;
    els.pinFilterBtn.classList.toggle('active', pinnedOnly);
    renderList();
  });

  els.viewModeBtn.addEventListener('click', async () => {
    const nextMode = settings.viewMode === 'list' ? 'grid' : 'list';
    const res = await chrome.runtime.sendMessage({
      type: 'UPDATE_SETTINGS',
      patch: { viewMode: nextMode }
    });
    if (res && res.ok) {
      settings = res.settings;
      renderHeaderState();
      renderList();
    }
  });

  els.floatingToggle.addEventListener('change', async () => {
    const res = await chrome.runtime.sendMessage({
      type: 'UPDATE_SETTINGS',
      patch: { showFloatingBtn: els.floatingToggle.checked }
    });
    if (res && res.ok) {
      settings = res.settings;
      showToast(settings.showFloatingBtn ? '已开启站内悬浮历史按钮' : '已隐藏站内悬浮历史按钮');
    }
  });

  els.clearBtn.addEventListener('click', async () => {
    const normalCount = allItems.filter((it) => !it.pinned).length;
    if (allItems.length === 0) {
      showToast('历史记录已经是空的');
      return;
    }
    const pinnedCount = allItems.length - normalCount;
    const msg = pinnedCount > 0
      ? `确定清空 ${normalCount} 条普通历史记录吗？（已星标的 ${pinnedCount} 条将被保留）`
      : `确定清空全部 ${allItems.length} 条历史记录吗？`;
    if (!window.confirm(msg)) return;
    await chrome.runtime.sendMessage({ type: 'CLEAR_HISTORY', keepPinned: true });
    showToast(pinnedCount > 0 ? '已清空普通记录（已保留星标）' : '已清空历史记录');
  });

  // 实时监听数据变化 & 补全进度
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes[S.STORAGE_KEYS.ITEMS] || changes[S.STORAGE_KEYS.SETTINGS]) {
      loadAll();
    }
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'ENRICH_PROGRESS' && msg.state) {
      enrichState = msg.state;
      renderBanner();
    }
  });

  loadAll();
})();
