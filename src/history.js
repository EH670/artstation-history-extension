(function () {
  'use strict';

  const S = globalThis.ASHistoryShared;

  const els = {
    statsLine: document.getElementById('statsLine'),
    searchInput: document.getElementById('searchInput'),
    clearSearchBtn: document.getElementById('clearSearchBtn'),
    dateFilter: document.getElementById('dateFilter'),
    dedupeFilterBtn: document.getElementById('dedupeFilterBtn'),
    pinFilterBtn: document.getElementById('pinFilterBtn'),
    sizeSegmented: document.getElementById('sizeSegmented'),
    importBrowserBtn: document.getElementById('importBrowserBtn'),
    settingsBtn: document.getElementById('settingsBtn'),
    statusBar: document.getElementById('statusBar'),
    statusText: document.getElementById('statusText'),
    statusActions: document.getElementById('statusActions'),
    galleryRoot: document.getElementById('galleryRoot'),
    loadMoreWrap: document.getElementById('loadMoreWrap'),
    loadMoreBtn: document.getElementById('loadMoreBtn'),
    settingsModal: document.getElementById('settingsModal'),
    closeSettingsBtn: document.getElementById('closeSettingsBtn'),
    optEnabled: document.getElementById('optEnabled'),
    optFloating: document.getElementById('optFloating'),
    optDedupe: document.getElementById('optDedupe'),
    optBlurAdult: document.getElementById('optBlurAdult'),
    optMaxItems: document.getElementById('optMaxItems'),
    dedupeNowBtn: document.getElementById('dedupeNowBtn'),
    exportJsonBtn: document.getElementById('exportJsonBtn'),
    importJsonBtn: document.getElementById('importJsonBtn'),
    importFileInput: document.getElementById('importFileInput'),
    clearNormalBtn: document.getElementById('clearNormalBtn'),
    clearAllBtn: document.getElementById('clearAllBtn'),
    toast: document.getElementById('toast')
  };

  let allItems = [];
  let settings = { ...S.DEFAULT_SETTINGS };
  let enrichState = { running: false, done: 0, total: 0, succeeded: 0, needArtStationTab: false };
  let query = '';
  let dateRange = 'all';
  let pinnedOnly = false;
  let visibleLimit = 120;
  let toastTimer = null;

  function showToast(msg) {
    els.toast.textContent = msg;
    els.toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.add('hidden'), 2800);
  }

  function applyCardSizeClass() {
    document.body.classList.remove('size-small', 'size-medium', 'size-large');
    const size = ['small', 'medium', 'large'].includes(settings.cardSize) ? settings.cardSize : 'medium';
    document.body.classList.add(`size-${size}`);
    els.sizeSegmented.querySelectorAll('button').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.size === size);
    });
  }

  function getDisplayResult() {
    if (settings.deduplicateWorks !== false) {
      return S.deduplicateItems(allItems, { includeRuntimeMeta: true });
    }
    return { items: allItems, removedCount: 0 };
  }

  function syncSettingsModalInputs() {
    const dedupeOn = settings.deduplicateWorks !== false;
    els.optEnabled.checked = Boolean(settings.enabled);
    els.optFloating.checked = Boolean(settings.showFloatingBtn);
    els.optDedupe.checked = dedupeOn;
    els.optBlurAdult.checked = Boolean(settings.blurAdult);
    els.optMaxItems.value = String(settings.maxItems ?? 2000);
    els.dedupeFilterBtn.classList.toggle('dedupe-active', dedupeOn);
    els.dedupeFilterBtn.textContent = dedupeOn ? '去重：开' : '去重：关';
    els.dedupeFilterBtn.title = dedupeOn
      ? '排除重复作品：已开启（看过很多遍只显示最后一遍，点击关闭）'
      : '排除重复作品：已关闭（显示每次浏览记录，点击开启）';
  }

  function filterItems(displayItems) {
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    let minTime = 0;
    if (dateRange === 'today') minTime = startOfToday;
    else if (dateRange === '7d') minTime = Date.now() - 7 * 86400000;
    else if (dateRange === '30d') minTime = Date.now() - 30 * 86400000;

    return displayItems.filter((item) => {
      if (pinnedOnly && !item.pinned) return false;
      if (minTime > 0 && (item.visitedAt || 0) < minTime) return false;
      return S.matchesQuery(item, query);
    });
  }

  function renderStats(displayItems, filteredCount, removedCount) {
    const pinnedCount = displayItems.filter((it) => it.pinned).length;
    const artists = new Set(displayItems.map((it) => (it.artistName || '').trim().toLowerCase()).filter(Boolean));
    const prefix = filteredCount !== displayItems.length ? `当前筛选 ${filteredCount} / ` : '';
    const dedupeTag = removedCount > 0 ? ` · 已排除 ${removedCount} 条重复` : '';
    const recordTag = settings.enabled ? '' : ' · 已暂停记录';
    els.statsLine.textContent = `${prefix}共 ${displayItems.length} 件作品 · ${pinnedCount} 个星标 · ${artists.size} 位画师${dedupeTag}${recordTag}`;
  }

  function renderStatusBar() {
    const missingCount = allItems.filter((it) => !it.thumbnail && !it.metaUnavailable).length;
    els.statusActions.textContent = '';

    if (enrichState && enrichState.running) {
      els.statusBar.classList.remove('hidden');
      els.statusText.textContent = `正在后台拉取缩略图与画师信息：${enrichState.done} / ${enrichState.total}（成功 ${enrichState.succeeded || 0}）...`;
      const stopBtn = document.createElement('button');
      stopBtn.className = 'btn';
      stopBtn.textContent = '停止';
      stopBtn.addEventListener('click', () => {
        chrome.runtime.sendMessage({ type: 'CANCEL_ENRICH' }).catch(() => {});
      });
      els.statusActions.appendChild(stopBtn);
      return;
    }

    if (enrichState && enrichState.needArtStationTab && missingCount > 0) {
      els.statusBar.classList.remove('hidden');
      const reason = enrichState.lastError ? `（${enrichState.lastError}）` : '';
      els.statusText.textContent = `还有 ${missingCount} 条作品缺少缩略图${reason}：请确保浏览器中已打开一个能正常浏览的 artstation.com 页面，再点击补全。`;
      const openBtn = document.createElement('button');
      openBtn.className = 'btn';
      openBtn.textContent = '打开 ArtStation';
      openBtn.addEventListener('click', () => {
        chrome.tabs.create({ url: 'https://www.artstation.com/' });
      });
      const retryBtn = document.createElement('button');
      retryBtn.className = 'btn accent';
      retryBtn.textContent = '立即补全缩略图';
      retryBtn.addEventListener('click', () => triggerEnrich());
      els.statusActions.append(openBtn, retryBtn);
      return;
    }

    if (missingCount > 0) {
      els.statusBar.classList.remove('hidden');
      els.statusText.textContent = `有 ${missingCount} 条历史记录尚未获取缩略图（如浏览器历史导入的旧记录）。`;
      const btn = document.createElement('button');
      btn.className = 'btn accent';
      btn.textContent = '批量补全缩略图';
      btn.addEventListener('click', () => triggerEnrich());
      els.statusActions.appendChild(btn);
      return;
    }

    els.statusBar.classList.add('hidden');
  }

  function buildCard(item) {
    const card = document.createElement('article');
    card.className = `card${item.pinned ? ' is-pinned' : ''}`;

    const artworkUrl = S.sanitizeHttpUrl(item.url) || S.buildCanonicalUrl(item.hashId);

    // 缩略图区域
    const thumbLink = document.createElement('a');
    thumbLink.className = 'card-thumb-link';
    thumbLink.href = artworkUrl;
    thumbLink.target = '_blank';
    thumbLink.rel = 'noopener noreferrer';
    thumbLink.title = `${item.title}\n最近浏览：${S.formatFullTime(item.visitedAt)}`;

    const img = document.createElement('img');
    S.attachThumbWithFallback(img, item);
    if (settings.blurAdult && item.adultContent) {
      img.classList.add('blur-adult');
    }
    thumbLink.appendChild(img);

    if (item.assetsCount > 1) {
      const multi = document.createElement('span');
      multi.className = 'badge badge-multi';
      multi.textContent = `${item.assetsCount}P`;
      thumbLink.appendChild(multi);
    }

    if (item.adultContent) {
      const mature = document.createElement('span');
      mature.className = 'badge badge-mature';
      mature.textContent = 'Mature';
      thumbLink.appendChild(mature);
    }

    if (item.visitCount > 1) {
      const visits = document.createElement('span');
      visits.className = 'badge badge-visits';
      visits.textContent = `看过 ${item.visitCount} 次`;
      thumbLink.appendChild(visits);
    }

    // 悬停快捷操作
    const actions = document.createElement('div');
    actions.className = 'card-actions';

    const copyBtn = document.createElement('button');
    copyBtn.className = 'card-act-btn';
    copyBtn.title = '复制作品链接';
    copyBtn.textContent = '🔗';
    copyBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      try {
        await navigator.clipboard.writeText(artworkUrl);
        showToast('已复制作品链接');
      } catch {
        showToast('复制失败');
      }
    });

    const pinBtn = document.createElement('button');
    pinBtn.className = `card-act-btn${item.pinned ? ' pinned' : ''}`;
    pinBtn.title = item.pinned ? '取消星标' : '星标收藏';
    pinBtn.textContent = item.pinned ? '★' : '☆';
    pinBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const keys = item._mergedKeys || [S.getItemRecordKey(item)];
      chrome.runtime.sendMessage({ type: 'TOGGLE_PIN', hashId: item.hashId, keys });
    });

    const delBtn = document.createElement('button');
    delBtn.className = 'card-act-btn del';
    delBtn.title = '删除此记录';
    delBtn.textContent = '×';
    delBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const keys = item._mergedKeys || [S.getItemRecordKey(item)];
      chrome.runtime.sendMessage({ type: 'DELETE_ITEMS', keys });
    });

    actions.append(copyBtn, pinBtn, delBtn);

    // 底部信息区
    const body = document.createElement('div');
    body.className = 'card-body';

    const titleLink = document.createElement('a');
    titleLink.className = 'card-title-link';
    titleLink.href = artworkUrl;
    titleLink.target = '_blank';
    titleLink.rel = 'noopener noreferrer';
    titleLink.textContent = item.title || `ArtStation 作品 (${item.hashId})`;
    titleLink.title = titleLink.textContent;

    const footerRow = document.createElement('div');
    footerRow.className = 'card-footer-row';

    const artistWrap = document.createElement('div');
    artistWrap.className = 'artist-wrap';

    if (item.artistAvatar) {
      const av = document.createElement('img');
      av.className = 'artist-avatar';
      av.src = item.artistAvatar;
      av.referrerPolicy = 'no-referrer';
      av.alt = '';
      av.onerror = () => av.remove();
      artistWrap.appendChild(av);
    }

    const artistLabel = item.artistName || '未知画师';
    if (item.artistUsername) {
      const aLink = document.createElement('a');
      aLink.className = 'artist-link';
      aLink.href = S.buildArtistUrl(item.artistUsername);
      aLink.target = '_blank';
      aLink.rel = 'noopener noreferrer';
      aLink.textContent = artistLabel;
      aLink.title = `访问 ${artistLabel} 的 ArtStation 主页`;
      artistWrap.appendChild(aLink);
    } else {
      const aSpan = document.createElement('span');
      aSpan.className = 'artist-link';
      aSpan.textContent = artistLabel;
      artistWrap.appendChild(aSpan);
    }

    if (item.artistName) {
      const filterArtistBtn = document.createElement('button');
      filterArtistBtn.className = 'artist-filter-btn';
      filterArtistBtn.title = `筛选「${item.artistName}」的所有历史作品`;
      filterArtistBtn.textContent = '⌕';
      filterArtistBtn.addEventListener('click', () => {
        query = item.artistName;
        els.searchInput.value = query;
        els.clearSearchBtn.classList.toggle('hidden', !query);
        visibleLimit = 120;
        renderGallery();
      });
      artistWrap.appendChild(filterArtistBtn);
    }

    const timeEl = document.createElement('span');
    timeEl.className = 'visit-time';
    timeEl.textContent = S.formatRelativeTime(item.visitedAt);
    timeEl.title = `最近浏览：${S.formatFullTime(item.visitedAt)}`;

    footerRow.append(artistWrap, timeEl);
    body.append(titleLink, footerRow);

    card.append(thumbLink, actions, body);
    return card;
  }

  function renderGallery() {
    const { items: displayItems, removedCount } = getDisplayResult();
    const filtered = filterItems(displayItems);
    renderStats(displayItems, filtered.length, removedCount);
    els.galleryRoot.textContent = '';

    if (filtered.length === 0) {
      els.loadMoreWrap.classList.add('hidden');
      const box = document.createElement('div');
      box.className = 'empty-box';
      const h3 = document.createElement('h3');
      const p = document.createElement('p');

      if (allItems.length === 0) {
        h3.textContent = '还没有 ArtStation 浏览记录';
        p.textContent = '正常刷 ArtStation 点开作品后，这里会自动展示高清缩略图墙。也可以先一键导入浏览器最近 90 天的历史记录！';
        const btn = document.createElement('button');
        btn.className = 'btn accent';
        btn.textContent = '立即导入浏览器历史';
        btn.addEventListener('click', () => handleImportBrowserHistory());
        box.append(h3, p, btn);
      } else {
        h3.textContent = '没有符合筛选条件的作品';
        p.textContent = '试试清空搜索词或放宽时间范围。';
        const btn = document.createElement('button');
        btn.className = 'btn';
        btn.textContent = '重置筛选';
        btn.addEventListener('click', () => {
          query = '';
          dateRange = 'all';
          pinnedOnly = false;
          els.searchInput.value = '';
          els.clearSearchBtn.classList.add('hidden');
          els.dateFilter.value = 'all';
          els.pinFilterBtn.classList.remove('active');
          renderGallery();
        });
        box.append(h3, p, btn);
      }

      els.galleryRoot.appendChild(box);
      return;
    }

    const slice = filtered.slice(0, visibleLimit);
    const groups = new Map();
    for (const item of slice) {
      const label = S.getDateGroupLabel(item.visitedAt);
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push(item);
    }

    const frag = document.createDocumentFragment();
    for (const [label, groupItems] of groups.entries()) {
      const sec = document.createElement('section');
      sec.className = 'group-section';

      const heading = document.createElement('div');
      heading.className = 'group-title';
      const h2 = document.createElement('h2');
      h2.textContent = label;
      const count = document.createElement('span');
      count.textContent = `${groupItems.length} 件作品`;
      heading.append(h2, count);

      const grid = document.createElement('div');
      grid.className = 'gallery-grid';
      for (const item of groupItems) {
        grid.appendChild(buildCard(item));
      }

      sec.append(heading, grid);
      frag.appendChild(sec);
    }

    els.galleryRoot.appendChild(frag);

    if (filtered.length > visibleLimit) {
      els.loadMoreWrap.classList.remove('hidden');
      els.loadMoreBtn.textContent = `加载更多（剩余 ${filtered.length - visibleLimit} 条）`;
    } else {
      els.loadMoreWrap.classList.add('hidden');
    }
  }

  async function triggerEnrich() {
    const res = await chrome.runtime.sendMessage({ type: 'ENRICH_MISSING_THUMBNAILS', limit: 120 });
    if (res && res.state) {
      enrichState = res.state;
      renderStatusBar();
    }
  }

  async function handleImportBrowserHistory() {
    showToast('正在扫描浏览器过去 90 天的 ArtStation 历史...');
    const res = await chrome.runtime.sendMessage({ type: 'IMPORT_BROWSER_HISTORY', days: 90 });
    if (!res || !res.ok) {
      showToast('导入失败，请检查历史记录权限');
      return;
    }
    await loadAll();
    if (res.scanned === 0) {
      showToast('浏览器最近 90 天内没有找到 ArtStation 作品页');
      return;
    }
    showToast(`找到 ${res.scanned} 条作品记录（新增 ${res.imported} 条）`);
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
      applyCardSizeClass();
      syncSettingsModalInputs();
      renderStatusBar();
      renderGallery();
    }
  }

  // 搜索与筛选事件
  els.searchInput.addEventListener('input', () => {
    query = els.searchInput.value;
    els.clearSearchBtn.classList.toggle('hidden', !query);
    visibleLimit = 120;
    renderGallery();
  });

  els.clearSearchBtn.addEventListener('click', () => {
    query = '';
    els.searchInput.value = '';
    els.clearSearchBtn.classList.add('hidden');
    renderGallery();
    els.searchInput.focus();
  });

  els.dateFilter.addEventListener('change', () => {
    dateRange = els.dateFilter.value;
    visibleLimit = 120;
    renderGallery();
  });

  els.dedupeFilterBtn.addEventListener('click', () => {
    const next = !(settings.deduplicateWorks !== false);
    patchSetting(
      { deduplicateWorks: next },
      next ? '已开启去重：看过多次的作品只显示最后一遍' : '已关闭去重：显示每次浏览记录'
    );
  });

  els.pinFilterBtn.addEventListener('click', () => {
    pinnedOnly = !pinnedOnly;
    els.pinFilterBtn.classList.toggle('active', pinnedOnly);
    visibleLimit = 120;
    renderGallery();
  });

  els.sizeSegmented.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-size]');
    if (!btn) return;
    const size = btn.dataset.size;
    const res = await chrome.runtime.sendMessage({
      type: 'UPDATE_SETTINGS',
      patch: { cardSize: size }
    });
    if (res && res.ok) {
      settings = res.settings;
      applyCardSizeClass();
    }
  });

  els.importBrowserBtn.addEventListener('click', () => handleImportBrowserHistory());

  els.loadMoreBtn.addEventListener('click', () => {
    visibleLimit += 120;
    renderGallery();
  });

  // 设置弹窗
  els.settingsBtn.addEventListener('click', () => {
    syncSettingsModalInputs();
    els.settingsModal.classList.remove('hidden');
  });

  els.closeSettingsBtn.addEventListener('click', () => {
    els.settingsModal.classList.add('hidden');
  });

  els.settingsModal.addEventListener('click', (e) => {
    if (e.target === els.settingsModal) {
      els.settingsModal.classList.add('hidden');
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      els.settingsModal.classList.add('hidden');
    }
  });

  async function patchSetting(patch, tip) {
    const res = await chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', patch });
    if (res && res.ok) {
      settings = res.settings;
      syncSettingsModalInputs();
      renderGallery();
      if (tip) showToast(tip);
    }
  }

  els.optEnabled.addEventListener('change', () => {
    patchSetting({ enabled: els.optEnabled.checked }, els.optEnabled.checked ? '已开启自动记录' : '已暂停自动记录');
  });

  els.optFloating.addEventListener('change', () => {
    patchSetting({ showFloatingBtn: els.optFloating.checked }, els.optFloating.checked ? '已开启站内悬浮抽屉' : '已隐藏站内悬浮抽屉');
  });

  els.optDedupe.addEventListener('change', () => {
    patchSetting(
      { deduplicateWorks: els.optDedupe.checked },
      els.optDedupe.checked ? '已开启去重：看过多次的作品只显示最后一遍' : '已关闭去重：将保留每次重看记录'
    );
  });

  els.optBlurAdult.addEventListener('change', () => {
    patchSetting({ blurAdult: els.optBlurAdult.checked });
  });

  els.optMaxItems.addEventListener('change', () => {
    patchSetting({ maxItems: Number(els.optMaxItems.value) }, '已保存上限设置');
  });

  els.dedupeNowBtn.addEventListener('click', async () => {
    const res = await chrome.runtime.sendMessage({ type: 'DEDUPLICATE_STORAGE' });
    if (res && res.ok) {
      await loadAll();
      showToast(res.removed > 0 ? `已合并清理 ${res.removed} 条重复记录` : '当前没有需要清理的重复记录');
    }
  });

  // JSON 导出与导入
  els.exportJsonBtn.addEventListener('click', () => {
    const payload = {
      exportedAt: new Date().toISOString(),
      version: 1,
      count: allItems.length,
      items: allItems
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const dateStr = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `artstation-history-${dateStr}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`已导出 ${allItems.length} 条记录`);
  });

  els.importJsonBtn.addEventListener('click', () => {
    els.importFileInput.value = '';
    els.importFileInput.click();
  });

  els.importFileInput.addEventListener('change', async () => {
    const file = els.importFileInput.files && els.importFileInput.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.items) ? parsed.items : null);
      if (!list) {
        showToast('JSON 文件格式不正确');
        return;
      }
      const res = await chrome.runtime.sendMessage({ type: 'IMPORT_JSON_ITEMS', items: list });
      if (res && res.ok) {
        showToast(`导入成功：新增 ${res.added} 条，合并 ${res.updated} 条`);
        await loadAll();
      } else {
        showToast(res && res.error ? res.error : '导入失败');
      }
    } catch {
      showToast('无法解析该 JSON 文件');
    }
  });

  els.clearNormalBtn.addEventListener('click', async () => {
    if (!window.confirm('确定清空所有未星标的普通历史记录吗？（星标作品会被保留）')) return;
    await chrome.runtime.sendMessage({ type: 'CLEAR_HISTORY', keepPinned: true });
    showToast('已清空普通历史记录');
    els.settingsModal.classList.add('hidden');
  });

  els.clearAllBtn.addEventListener('click', async () => {
    if (!window.confirm('确定彻底清空全部历史记录（包含星标作品）吗？此操作无法撤销。')) return;
    await chrome.runtime.sendMessage({ type: 'CLEAR_HISTORY', keepPinned: false });
    showToast('已彻底清空全部历史记录');
    els.settingsModal.classList.add('hidden');
  });

  // 实时同步
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes[S.STORAGE_KEYS.ITEMS] || changes[S.STORAGE_KEYS.SETTINGS]) {
      loadAll();
    }
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'ENRICH_PROGRESS' && msg.state) {
      enrichState = msg.state;
      renderStatusBar();
    }
  });

  loadAll();
})();
