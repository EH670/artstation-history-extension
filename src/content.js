(function () {
  'use strict';

  const S = globalThis.ASHistoryShared;
  if (!S) return;

  // 防止重复注入
  if (globalThis.__AS_HISTORY_CONTENT_LOADED__) return;
  globalThis.__AS_HISTORY_CONTENT_LOADED__ = true;

  const isTopWindow = window.top === window;
  let initialPageUrl = location.href;
  let hasSpaNavigated = false;
  let lastRecordedHash = '';
  let lastRecordedAt = 0;
  let currentUrl = location.href;

  // 本地预捕获缓存（同一标签页 SPA 跳转零延迟命中）
  const localPrecapture = new Map();

  // ==========================================
  // 1. 点击/中键预捕获卡片缩略图
  // ==========================================
  function extractCardInfoFromAnchor(anchor) {
    if (!anchor || !anchor.href) return null;
    const hashId = S.extractArtworkHashId(anchor.href);
    if (!hashId) return null;

    // 优先找链接内部或外层卡片中的作品缩略图
    const container =
      anchor.closest('projects-list-item, .gallery-grid-item, article, [class*="project"], [class*="artwork"]') ||
      anchor.parentElement ||
      anchor;

    const imgs = [
      ...Array.from(anchor.querySelectorAll('img')),
      ...Array.from(container.querySelectorAll('img'))
    ];

    let thumbnail = '';
    let altTitle = '';
    for (const img of imgs) {
      const src = img.currentSrc || img.src || img.getAttribute('data-src') || '';
      if (!src) continue;
      if (src.startsWith('data:')) continue;
      if (/\/avatars\//i.test(src) || /avatar/i.test(img.className || '')) continue;
      if (/artstation\.com\/p\/(assets|projects)\//i.test(src) || (img.naturalWidth || img.width || 0) >= 80) {
        thumbnail = S.sanitizeHttpUrl(src);
        altTitle = img.alt || '';
        break;
      }
    }

    const titleEl = container.querySelector('.gallery-grid-title, [class*="title"], h2, h3');
    const artistEl = container.querySelector('.gallery-grid-name, [class*="artist"], [class*="author"], [class*="user-name"]');
    const title = S.cleanArtworkTitle(
      (titleEl && titleEl.textContent) ||
      anchor.getAttribute('title') ||
      altTitle ||
      ''
    );
    const artistName = ((artistEl && artistEl.textContent) || '').trim();

    return { hashId, thumbnail, title, artistName };
  }

  function handlePointerOrClick(event) {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const anchor = target.closest('a[href]');
    if (!anchor) return;

    const info = extractCardInfoFromAnchor(anchor);
    if (!info) return;

    if (info.thumbnail || info.title) {
      localPrecapture.set(info.hashId, { ...info, capturedAt: Date.now() });
      chrome.runtime.sendMessage({
        type: 'PRECAPTURE_CARD',
        payload: info
      }).catch(() => {});
    }
  }

  document.addEventListener('mousedown', handlePointerOrClick, true);
  document.addEventListener('click', handlePointerOrClick, true);

  // ==========================================
  // 2. 同源请求 ArtStation Project JSON 元数据
  // ==========================================
  function parseProjectApiJson(hashId, data) {
    const { thumbnail, coverFallback } = S.pickBestThumbnail(data);
    const assets = Array.isArray(data.assets) ? data.assets : [];
    const tags = Array.isArray(data.tags) ? data.tags.map(String).slice(0, 12) : [];
    const user = data.user || {};
    const permalink = S.sanitizeHttpUrl(data.permalink);
    const canonicalHashId =
      (typeof data.hash_id === 'string' && data.hash_id.trim()) ||
      S.extractArtworkHashId(permalink) ||
      hashId;

    return {
      hashId: canonicalHashId,
      aliasHashId: canonicalHashId !== hashId ? hashId : undefined,
      url: permalink || S.buildCanonicalUrl(canonicalHashId),
      title: S.cleanArtworkTitle(data.title || ''),
      artistName: (user.full_name || user.username || '').trim(),
      artistUsername: (user.username || '').trim(),
      artistAvatar: S.sanitizeHttpUrl(user.medium_avatar_url || user.large_avatar_url || ''),
      thumbnail,
      coverFallback,
      assetsCount: assets.length || 1,
      adultContent: Boolean(data.adult_content),
      tags
    };
  }

  async function fetchProjectMetaSameOrigin(hashId) {
    const endpoints = [`/projects/${encodeURIComponent(hashId)}.json`];
    if (location.hostname !== 'www.artstation.com') {
      endpoints.push(`https://www.artstation.com/projects/${encodeURIComponent(hashId)}.json`);
    }

    for (const endpoint of endpoints) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        const resp = await fetch(endpoint, {
          credentials: 'include',
          headers: { Accept: 'application/json' },
          signal: controller.signal
        });
        clearTimeout(timer);

        if (resp.status === 404 || resp.status === 410) {
          if (endpoint === endpoints[endpoints.length - 1]) {
            return { notFound: true };
          }
          continue;
        }
        if (resp.status === 403 || resp.status === 429) {
          return { blocked: true, status: resp.status };
        }
        if (!resp.ok) continue;

        const ct = resp.headers.get('content-type') || '';
        if (!ct.includes('application/json')) {
          return { blocked: true, status: resp.status };
        }
        const json = await resp.json();
        return { ok: true, meta: parseProjectApiJson(hashId, json) };
      } catch (err) {
        clearTimeout(timer);
        if (endpoint === endpoints[endpoints.length - 1]) {
          return { error: String(err) };
        }
      }
    }
    return { error: 'fetch_failed' };
  }

  // ==========================================
  // 3. DOM 智能提取兜底（当接口失败或延迟时）
  // ==========================================
  function extractMetaFromDom(hashId) {
    const pre = localPrecapture.get(hashId) || {};

    // 标题
    const h1 = document.querySelector('h1');
    const h1Text = h1 ? S.cleanArtworkTitle(h1.textContent || '') : '';
    const parsedDocTitle = S.parseBrowserTitle(document.title || '');
    const title = h1Text || parsedDocTitle.title || pre.title || '';

    // 作者
    let artistName = parsedDocTitle.artistName || pre.artistName || '';
    let artistUsername = '';
    const authorSelectors = [
      'aside a[href*="/"]',
      '[class*="artist"] a[href]',
      '[class*="project-author"] a[href]',
      '[class*="user-name"] a[href]'
    ];
    for (const sel of authorSelectors) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const text = (el.textContent || '').trim();
      if (text && text.length <= 60 && !/follow|like|share|message|artstation/i.test(text)) {
        if (!artistName) artistName = text;
        try {
          const u = new URL(el.href, location.origin);
          const m = u.pathname.match(/^\/([A-Za-z0-9_-]{2,40})\/?$/);
          if (m) artistUsername = m[1];
        } catch {
          // ignore
        }
        break;
      }
    }

    // 缩略图 / 主图
    let thumbnail = pre.thumbnail || '';
    let coverFallback = '';

    const candidateImgs = Array.from(document.querySelectorAll('img')).filter((img) => {
      const src = img.currentSrc || img.src || '';
      if (!src || src.startsWith('data:')) return false;
      if (/\/avatars\//i.test(src) || /avatar/i.test(img.className || '')) return false;
      return /artstation\.com\/p\/(assets|projects)\//i.test(src) ||
        /cdn[ab]\.artstation\.com\//i.test(src);
    });

    if (candidateImgs.length > 0) {
      // 按渲染尺寸排序取最主要的一张
      candidateImgs.sort((a, b) => {
        const areaA = (a.naturalWidth || a.clientWidth || 0) * (a.naturalHeight || a.clientHeight || 0);
        const areaB = (b.naturalWidth || b.clientWidth || 0) * (b.naturalHeight || b.clientHeight || 0);
        return areaB - areaA;
      });
      const mainSrc = S.sanitizeHttpUrl(candidateImgs[0].currentSrc || candidateImgs[0].src);
      if (!thumbnail) thumbnail = mainSrc;
      coverFallback = mainSrc;
    }

    // 若不是 SPA 跳转，且未找到主图，可读取 og:image
    if (!thumbnail && !hasSpaNavigated) {
      const ogImg = document.querySelector('meta[property="og:image"]');
      const ogContent = ogImg ? S.sanitizeHttpUrl(ogImg.getAttribute('content') || '') : '';
      if (ogContent && !/artstation_logo|default_avatar/i.test(ogContent)) {
        thumbnail = ogContent;
      }
    }

    return {
      hashId,
      url: S.buildCanonicalUrl(hashId),
      title,
      artistName,
      artistUsername,
      thumbnail,
      coverFallback
    };
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function captureCurrentArtwork(triggerUrl) {
    const targetUrl = triggerUrl || location.href;
    const hashId = S.extractArtworkHashId(targetUrl);
    if (!hashId) return;

    const now = Date.now();
    if (hashId === lastRecordedHash && now - lastRecordedAt < 3000) {
      return;
    }
    lastRecordedHash = hashId;
    lastRecordedAt = now;

    const pre = localPrecapture.get(hashId);
    // 如果手头已经有点击预捕获的缩略图，立刻先记一笔确保极速响应，随后再用 API 补全详情
    if (pre && (pre.thumbnail || pre.title)) {
      chrome.runtime.sendMessage({
        type: 'RECORD_VISIT',
        payload: {
          hashId,
          url: S.buildCanonicalUrl(hashId),
          title: pre.title,
          artistName: pre.artistName,
          thumbnail: pre.thumbnail,
          visitedAt: now
        }
      }).catch(() => {});
    }

    // 优先通过 background 在页面 MAIN world 发起原生同源请求（完整复用浏览器会话与 Cloudflare Cookie）
    let apiRes = null;
    try {
      apiRes = await chrome.runtime.sendMessage({
        type: 'FETCH_PROJECT_META_MAIN',
        hashId
      });
    } catch {
      apiRes = null;
    }

    if (!apiRes || !apiRes.ok || !apiRes.meta) {
      apiRes = await fetchProjectMetaSameOrigin(hashId);
    }

    if (apiRes && apiRes.ok && apiRes.meta) {
      chrome.runtime.sendMessage({
        type: 'RECORD_VISIT',
        payload: {
          ...apiRes.meta,
          visitedAt: now
        }
      }).catch(() => {});
      return;
    }

    // 接口失败时，等待 DOM 渲染完毕后兜底提取
    let domMeta = extractMetaFromDom(hashId);
    for (let i = 0; i < 5 && (!domMeta.thumbnail || !domMeta.title); i += 1) {
      await sleep(600);
      if (S.extractArtworkHashId(location.href) !== hashId) return;
      domMeta = extractMetaFromDom(hashId);
    }

    chrome.runtime.sendMessage({
      type: 'RECORD_VISIT',
      payload: {
        ...domMeta,
        visitedAt: now
      }
    }).catch(() => {});
  }

  function checkUrlChange(forceUrl) {
    const nextUrl = forceUrl || location.href;
    if (nextUrl !== currentUrl) {
      currentUrl = nextUrl;
      if (nextUrl !== initialPageUrl) {
        hasSpaNavigated = true;
      }
      captureCurrentArtwork(nextUrl);
    }
  }

  // 首次加载即检测一次
  captureCurrentArtwork(location.href);

  // SPA 路由监听（popstate + hashchange + 轻量轮询 + background webNavigation 消息）
  window.addEventListener('popstate', () => checkUrlChange());
  window.addEventListener('hashchange', () => checkUrlChange());
  setInterval(() => checkUrlChange(), 700);

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message.type !== 'string') return;

    if (message.type === 'SPA_URL_CHANGED') {
      checkUrlChange(message.url || location.href);
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'FETCH_PROJECT_META' && message.hashId) {
      fetchProjectMetaSameOrigin(message.hashId)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ error: String(err) }));
      return true;
    }
  });

  // ==========================================
  // 4. 站内悬浮历史按钮 + Shadow DOM 侧边抽屉
  // ==========================================
  if (!isTopWindow) return;

  let shadowHost = null;
  let shadowRoot = null;
  let drawerOpen = false;
  let drawerItems = [];
  let drawerSettings = { ...S.DEFAULT_SETTINGS };
  let drawerQuery = '';
  let drawerPinnedOnly = false;

  const DRAWER_CSS = `
    :host {
      all: initial;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    * {
      box-sizing: border-box;
    }
    .fab-wrap {
      position: fixed;
      right: 22px;
      bottom: 24px;
      z-index: 2147483000;
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .fab-wrap.hidden {
      display: none;
    }
    .fab-btn {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      height: 40px;
      padding: 0 14px;
      border-radius: 999px;
      border: 1px solid rgba(19, 175, 240, 0.38);
      background: rgba(18, 20, 28, 0.88);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      color: #f1f5f9;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
      transition: transform 0.16s ease, border-color 0.16s ease, background 0.16s ease;
    }
    .fab-btn:hover {
      transform: translateY(-2px);
      border-color: #13aff0;
      background: rgba(22, 27, 38, 0.96);
    }
    .fab-btn svg {
      width: 16px;
      height: 16px;
      color: #13aff0;
      flex-shrink: 0;
    }
    .fab-count {
      font-size: 11px;
      font-weight: 600;
      color: #7dd3fc;
      background: rgba(19, 175, 240, 0.14);
      padding: 1px 6px;
      border-radius: 999px;
    }
    .backdrop {
      position: fixed;
      inset: 0;
      z-index: 2147483001;
      background: rgba(6, 8, 12, 0.56);
      backdrop-filter: blur(2px);
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.2s ease;
    }
    .backdrop.open {
      opacity: 1;
      pointer-events: auto;
    }
    .drawer {
      position: fixed;
      top: 0;
      right: 0;
      bottom: 0;
      width: 400px;
      max-width: 92vw;
      z-index: 2147483002;
      background: #13151b;
      border-left: 1px solid rgba(255, 255, 255, 0.08);
      box-shadow: -12px 0 40px rgba(0, 0, 0, 0.65);
      display: flex;
      flex-direction: column;
      transform: translateX(100%);
      transition: transform 0.22s cubic-bezier(0.22, 1, 0.36, 1);
      color: #f1f3f5;
    }
    .drawer.open {
      transform: translateX(0);
    }
    .drawer-header {
      padding: 14px 16px 12px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.08);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .drawer-title {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 15px;
      font-weight: 700;
      color: #fff;
    }
    .drawer-title svg {
      width: 18px;
      height: 18px;
      color: #13aff0;
    }
    .drawer-sub {
      font-size: 11px;
      color: #8b94a5;
      font-weight: 500;
    }
    .header-actions {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .icon-btn {
      height: 30px;
      padding: 0 9px;
      border-radius: 7px;
      border: 1px solid rgba(255, 255, 255, 0.1);
      background: rgba(255, 255, 255, 0.04);
      color: #cbd5e1;
      font-size: 12px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      transition: background 0.15s, color 0.15s, border-color 0.15s;
    }
    .icon-btn:hover {
      background: rgba(19, 175, 240, 0.16);
      border-color: rgba(19, 175, 240, 0.4);
      color: #fff;
    }
    .drawer-toolbar {
      padding: 10px 14px;
      display: flex;
      align-items: center;
      gap: 8px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.06);
      background: #171a21;
    }
    .search-input {
      flex: 1;
      height: 34px;
      padding: 0 11px;
      border-radius: 8px;
      border: 1px solid rgba(255, 255, 255, 0.1);
      background: #0f1116;
      color: #f1f5f9;
      font-size: 13px;
      outline: none;
    }
    .search-input:focus {
      border-color: #13aff0;
    }
    .filter-btn {
      height: 34px;
      padding: 0 10px;
      border-radius: 8px;
      border: 1px solid rgba(255, 255, 255, 0.1);
      background: rgba(255, 255, 255, 0.04);
      color: #cbd5e1;
      font-size: 12px;
      cursor: pointer;
      white-space: nowrap;
    }
    .filter-btn.active {
      background: rgba(245, 158, 11, 0.18);
      border-color: rgba(245, 158, 11, 0.55);
      color: #fbbf24;
    }
    .filter-btn.dedupe-active {
      background: rgba(19, 175, 240, 0.16);
      border-color: rgba(19, 175, 240, 0.52);
      color: #7dd3fc;
    }
    .drawer-body {
      flex: 1;
      overflow-y: auto;
      padding: 12px 14px 20px;
    }
    .drawer-body::-webkit-scrollbar {
      width: 6px;
    }
    .drawer-body::-webkit-scrollbar-thumb {
      background: rgba(255, 255, 255, 0.16);
      border-radius: 999px;
    }
    .group-label {
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.04em;
      color: #8b94a5;
      margin: 12px 0 8px;
    }
    .group-label:first-child {
      margin-top: 2px;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
    }
    .card {
      position: relative;
      border-radius: 10px;
      overflow: hidden;
      background: #1c1f28;
      border: 1px solid rgba(255, 255, 255, 0.07);
      transition: transform 0.15s ease, border-color 0.15s ease;
    }
    .card:hover {
      transform: translateY(-2px);
      border-color: rgba(19, 175, 240, 0.5);
    }
    .card-link {
      display: block;
      text-decoration: none;
      color: inherit;
    }
    .thumb-box {
      position: relative;
      width: 100%;
      aspect-ratio: 1 / 1;
      background: #0f1116;
      overflow: hidden;
    }
    .thumb-box img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
      transition: transform 0.22s ease, filter 0.2s ease;
    }
    .card:hover .thumb-box img {
      transform: scale(1.04);
    }
    .thumb-box img.blur-adult {
      filter: blur(14px);
    }
    .card:hover .thumb-box img.blur-adult {
      filter: blur(0);
    }
    .badge-multi {
      position: absolute;
      left: 6px;
      top: 6px;
      padding: 2px 6px;
      border-radius: 5px;
      background: rgba(10, 12, 18, 0.78);
      color: #e2e8f0;
      font-size: 10px;
      font-weight: 700;
      backdrop-filter: blur(4px);
    }
    .card-actions {
      position: absolute;
      top: 6px;
      right: 6px;
      display: flex;
      gap: 4px;
      opacity: 0;
      transition: opacity 0.15s ease;
    }
    .card:hover .card-actions,
    .card.is-pinned .card-actions {
      opacity: 1;
    }
    .card-action-btn {
      width: 26px;
      height: 26px;
      border-radius: 6px;
      border: none;
      background: rgba(10, 12, 18, 0.82);
      color: #cbd5e1;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 13px;
      padding: 0;
    }
    .card-action-btn:hover {
      background: #13aff0;
      color: #fff;
    }
    .card-action-btn.pinned {
      color: #fbbf24;
    }
    .card-action-btn.del:hover {
      background: #ef4444;
    }
    .card-meta {
      padding: 8px 9px;
    }
    .card-title {
      font-size: 12px;
      font-weight: 600;
      color: #f1f5f9;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      margin-bottom: 3px;
    }
    .card-sub {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      font-size: 11px;
      color: #8b94a5;
    }
    .card-artist {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .card-time {
      flex-shrink: 0;
      font-size: 10px;
      color: #64748b;
    }
    .empty {
      text-align: center;
      padding: 48px 20px;
      color: #8b94a5;
      font-size: 13px;
      line-height: 1.6;
    }
    .drawer-footer {
      padding: 10px 14px;
      border-top: 1px solid rgba(255, 255, 255, 0.08);
      font-size: 11px;
      color: #64748b;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
  `;

  function ensureDrawerDom() {
    if (shadowHost) return;
    shadowHost = document.createElement('div');
    shadowHost.id = 'artstation-history-ext-root';
    shadowRoot = shadowHost.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = DRAWER_CSS;
    shadowRoot.appendChild(style);

    const container = document.createElement('div');
    container.innerHTML = `
      <div class="fab-wrap" id="fabWrap">
        <button class="fab-btn" id="fabBtn" title="打开 ArtStation 浏览历史 (快捷键 Alt+H)">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M3 12a9 9 0 1 0 3-6.7L3 8"/>
            <path d="M3 3v5h5"/>
            <path d="M12 7v5l3.5 2"/>
          </svg>
          <span>浏览历史</span>
          <span class="fab-count" id="fabCount">0</span>
        </button>
      </div>
      <div class="backdrop" id="backdrop"></div>
      <aside class="drawer" id="drawer" aria-label="ArtStation 浏览历史">
        <div class="drawer-header">
          <div class="drawer-title">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M3 12a9 9 0 1 0 3-6.7L3 8"/>
              <path d="M3 3v5h5"/>
              <path d="M12 7v5l3.5 2"/>
            </svg>
            <span>浏览历史</span>
            <span class="drawer-sub" id="drawerTotal"></span>
          </div>
          <div class="header-actions">
            <button class="icon-btn" id="openFullBtn" title="在新标签页打开完整大屏历史墙">大屏</button>
            <button class="icon-btn" id="closeBtn" title="关闭 (Esc)">✕</button>
          </div>
        </div>
        <div class="drawer-toolbar">
          <input class="search-input" id="searchInput" type="search" placeholder="搜索作品名、画师、标签..." />
          <button class="filter-btn" id="dedupeFilterBtn" title="排除重复作品：看过很多遍只显示最后一遍">去重</button>
          <button class="filter-btn" id="pinFilterBtn" title="仅看星标作品">★ 星标</button>
        </div>
        <div class="drawer-body" id="drawerBody"></div>
        <div class="drawer-footer">
          <span>快捷键：Alt + H 随时开关</span>
          <span>点击缩略图直接回看</span>
        </div>
      </aside>
    `;
    shadowRoot.appendChild(container);
    (document.body || document.documentElement).appendChild(shadowHost);

    shadowRoot.getElementById('fabBtn').addEventListener('click', () => setDrawerOpen(true));
    shadowRoot.getElementById('backdrop').addEventListener('click', () => setDrawerOpen(false));
    shadowRoot.getElementById('closeBtn').addEventListener('click', () => setDrawerOpen(false));
    shadowRoot.getElementById('openFullBtn').addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'OPEN_FULL_HISTORY' }).catch(() => {});
    });

    const searchInput = shadowRoot.getElementById('searchInput');
    searchInput.addEventListener('input', () => {
      drawerQuery = searchInput.value;
      renderDrawerList();
    });

    const dedupeFilterBtn = shadowRoot.getElementById('dedupeFilterBtn');
    dedupeFilterBtn.addEventListener('click', () => {
      const next = !(drawerSettings.deduplicateWorks !== false);
      drawerSettings.deduplicateWorks = next;
      dedupeFilterBtn.classList.toggle('dedupe-active', next);
      chrome.runtime.sendMessage({
        type: 'UPDATE_SETTINGS',
        patch: { deduplicateWorks: next }
      }).catch(() => {});
      updateFabVisibility();
      renderDrawerList();
    });

    const pinFilterBtn = shadowRoot.getElementById('pinFilterBtn');
    pinFilterBtn.addEventListener('click', () => {
      drawerPinnedOnly = !drawerPinnedOnly;
      pinFilterBtn.classList.toggle('active', drawerPinnedOnly);
      renderDrawerList();
    });
  }

  function getDrawerDisplayResult() {
    if (drawerSettings.deduplicateWorks !== false) {
      return S.deduplicateItems(drawerItems, { includeRuntimeMeta: true });
    }
    return { items: drawerItems, removedCount: 0 };
  }

  function updateFabVisibility() {
    if (!shadowRoot) return;
    const fabWrap = shadowRoot.getElementById('fabWrap');
    const fabCount = shadowRoot.getElementById('fabCount');
    const dedupeFilterBtn = shadowRoot.getElementById('dedupeFilterBtn');
    const dedupeOn = drawerSettings.deduplicateWorks !== false;
    if (fabWrap) {
      fabWrap.classList.toggle('hidden', !drawerSettings.showFloatingBtn);
    }
    if (fabCount) {
      fabCount.textContent = String(getDrawerDisplayResult().items.length);
    }
    if (dedupeFilterBtn) {
      dedupeFilterBtn.classList.toggle('dedupe-active', dedupeOn);
      dedupeFilterBtn.title = dedupeOn
        ? '排除重复作品：已开启（看过很多遍只显示最后一遍，点击关闭）'
        : '排除重复作品：已关闭（显示每次浏览记录，点击开启）';
    }
  }

  function setDrawerOpen(open) {
    ensureDrawerDom();
    drawerOpen = open;
    shadowRoot.getElementById('backdrop').classList.toggle('open', open);
    shadowRoot.getElementById('drawer').classList.toggle('open', open);
    if (open) {
      refreshDrawerData();
    }
  }

  function renderDrawerList() {
    if (!shadowRoot) return;
    const body = shadowRoot.getElementById('drawerBody');
    const totalEl = shadowRoot.getElementById('drawerTotal');
    const { items: displayItems, removedCount } = getDrawerDisplayResult();

    const filtered = displayItems.filter((item) => {
      if (drawerPinnedOnly && !item.pinned) return false;
      return S.matchesQuery(item, drawerQuery);
    });

    totalEl.textContent = removedCount > 0
      ? `${filtered.length} 条（已去重 ${removedCount}）`
      : `${filtered.length} 条`;
    body.textContent = '';

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = displayItems.length === 0
        ? '还没有浏览记录。点开任意 ArtStation 作品后会自动带着缩略图记在这里。'
        : '没有匹配的历史记录，试试更换搜索词。';
      body.appendChild(empty);
      return;
    }

    // 抽屉内最多先渲染 120 条保持极致丝滑，更多引导大屏查看
    const visible = filtered.slice(0, 120);
    const groups = new Map();
    for (const item of visible) {
      const label = S.getDateGroupLabel(item.visitedAt);
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push(item);
    }

    const frag = document.createDocumentFragment();
    for (const [label, groupItems] of groups.entries()) {
      const heading = document.createElement('div');
      heading.className = 'group-label';
      heading.textContent = label;
      frag.appendChild(heading);

      const grid = document.createElement('div');
      grid.className = 'grid';

      for (const item of groupItems) {
        const card = document.createElement('div');
        card.className = `card${item.pinned ? ' is-pinned' : ''}`;

        const link = document.createElement('a');
        link.className = 'card-link';
        link.href = S.sanitizeHttpUrl(item.url) || S.buildCanonicalUrl(item.hashId);
        link.title = `${item.title}${item.artistName ? ' - ' + item.artistName : ''}\n${S.formatFullTime(item.visitedAt)}`;

        const thumbBox = document.createElement('div');
        thumbBox.className = 'thumb-box';
        const img = document.createElement('img');
        S.attachThumbWithFallback(img, item);
        if (drawerSettings.blurAdult && item.adultContent) {
          img.classList.add('blur-adult');
        }
        thumbBox.appendChild(img);

        if (item.assetsCount > 1) {
          const multi = document.createElement('span');
          multi.className = 'badge-multi';
          multi.textContent = `${item.assetsCount}P`;
          thumbBox.appendChild(multi);
        }

        const meta = document.createElement('div');
        meta.className = 'card-meta';
        const titleEl = document.createElement('div');
        titleEl.className = 'card-title';
        titleEl.textContent = item.title || `ArtStation 作品 (${item.hashId})`;

        const sub = document.createElement('div');
        sub.className = 'card-sub';
        const artist = document.createElement('span');
        artist.className = 'card-artist';
        artist.textContent = item.artistName || '未知画师';
        const time = document.createElement('span');
        time.className = 'card-time';
        time.textContent = S.formatRelativeTime(item.visitedAt);
        sub.append(artist, time);

        meta.append(titleEl, sub);
        link.append(thumbBox, meta);
        card.appendChild(link);

        const actions = document.createElement('div');
        actions.className = 'card-actions';

        const pinBtn = document.createElement('button');
        pinBtn.className = `card-action-btn${item.pinned ? ' pinned' : ''}`;
        pinBtn.title = item.pinned ? '取消星标' : '星标保留';
        pinBtn.textContent = item.pinned ? '★' : '☆';
        pinBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const keys = item._mergedKeys || [S.getItemRecordKey(item)];
          chrome.runtime.sendMessage({ type: 'TOGGLE_PIN', hashId: item.hashId, keys }).catch(() => {});
        });

        const delBtn = document.createElement('button');
        delBtn.className = 'card-action-btn del';
        delBtn.title = '删除记录';
        delBtn.textContent = '×';
        delBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const keys = item._mergedKeys || [S.getItemRecordKey(item)];
          chrome.runtime.sendMessage({ type: 'DELETE_ITEMS', keys }).catch(() => {});
        });

        actions.append(pinBtn, delBtn);
        card.appendChild(actions);
        grid.appendChild(card);
      }

      frag.appendChild(grid);
    }

    if (filtered.length > visible.length) {
      const more = document.createElement('div');
      more.className = 'empty';
      more.style.padding = '16px 8px';
      more.textContent = `还有 ${filtered.length - visible.length} 条记录，点击右上角「大屏」查看全部`;
      frag.appendChild(more);
    }

    body.appendChild(frag);
  }

  async function refreshDrawerData() {
    try {
      const [items, settings] = await Promise.all([S.getHistoryItems(), S.getSettings()]);
      drawerItems = items;
      drawerSettings = settings;
      ensureDrawerDom();
      updateFabVisibility();
      if (drawerOpen) {
        renderDrawerList();
      }
    } catch {
      // 扩展热重载后可能出现 context invalidated，静默忽略
    }
  }

  // 初始化悬浮入口
  refreshDrawerData();

  // 存储实时同步
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes[S.STORAGE_KEYS.ITEMS] || changes[S.STORAGE_KEYS.SETTINGS]) {
      refreshDrawerData();
    }
  });

  // 快捷键 Alt+H 开关抽屉，Esc 关闭抽屉
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && drawerOpen) {
      setDrawerOpen(false);
      return;
    }
    if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'h') {
      const tag = document.activeElement && document.activeElement.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || (document.activeElement && document.activeElement.isContentEditable)) {
        return;
      }
      e.preventDefault();
      setDrawerOpen(!drawerOpen);
    }
  });
})();
