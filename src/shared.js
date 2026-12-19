(function (root) {
  'use strict';

  const STORAGE_KEYS = {
    ITEMS: 'as_history_items',
    SETTINGS: 'as_history_settings',
    PRECAPTURE: 'as_history_precapture'
  };

  const DEFAULT_SETTINGS = {
    enabled: true,
    showFloatingBtn: true,
    blurAdult: false,
    maxItems: 2000,
    viewMode: 'grid',
    cardSize: 'medium'
  };

  const RESERVED_SEGMENTS = new Set([
    'new',
    'edit',
    'create',
    'manage',
    'likes',
    'following',
    'trending',
    'latest',
    'picks',
    'community',
    'channels',
    'search',
    'settings',
    'portfolio',
    'explore',
    'marketplace',
    'prints',
    'jobs',
    'learning',
    'blogs',
    'about'
  ]);

  const NON_PORTFOLIO_SUBDOMAINS = new Set([
    'help',
    'support',
    'magazine',
    'api',
    'cdna',
    'cdnb',
    'cdn',
    'auth',
    'accounts',
    'status'
  ]);

  /**
   * 从 ArtStation 作品 URL 中提取唯一的 hashId
   * 支持：
   *   - https://www.artstation.com/artwork/<hashId>
   *   - https://artstation.com/artwork/<hashId>
   *   - https://www.artstation.com/projects/<hashId>
   *   - https://<username>.artstation.com/projects/<hashId>
   */
  function extractArtworkHashId(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    let url;
    try {
      url = new URL(rawUrl);
    } catch {
      return null;
    }

    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;

    const host = url.hostname.toLowerCase();
    if (host !== 'artstation.com' && !host.endsWith('.artstation.com')) {
      return null;
    }

    const subdomain = host === 'artstation.com' ? '' : host.slice(0, -'.artstation.com'.length);
    if (subdomain && NON_PORTFOLIO_SUBDOMAINS.has(subdomain)) {
      return null;
    }

    const match = url.pathname.match(/^\/(artwork|projects)\/([A-Za-z0-9_-]{4,32})(?:\/|$)/i);
    if (!match) return null;

    const segment = match[2];
    if (RESERVED_SEGMENTS.has(segment.toLowerCase())) return null;
    if (segment.toLowerCase().endsWith('.json')) {
      return segment.slice(0, -5);
    }
    return segment;
  }

  function buildCanonicalUrl(hashId) {
    return `https://www.artstation.com/artwork/${encodeURIComponent(hashId)}`;
  }

  function buildArtistUrl(username) {
    if (!username) return '';
    return `https://www.artstation.com/${encodeURIComponent(username)}`;
  }

  function sanitizeHttpUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    try {
      const u = new URL(rawUrl);
      if (u.protocol === 'https:' || u.protocol === 'http:') {
        return u.href;
      }
    } catch {
      return '';
    }
    return '';
  }

  function cleanArtworkTitle(rawTitle) {
    if (!rawTitle || typeof rawTitle !== 'string') return '';
    let title = rawTitle.trim();
    // 去掉 ArtStation 浏览器标题常见前后缀
    title = title.replace(/^ArtStation\s*[-–—|:]\s*/i, '');
    title = title.replace(/\s*[-–—|]\s*ArtStation$/i, '');
    return title.trim();
  }

  /**
   * 尝试从浏览器标题 "ArtStation - Title, Artist Name" 中拆出标题与作者
   */
  function parseBrowserTitle(rawTitle) {
    const cleaned = cleanArtworkTitle(rawTitle);
    if (!cleaned) return { title: '', artistName: '' };
    const commaIdx = cleaned.lastIndexOf(',');
    if (commaIdx > 0 && commaIdx < cleaned.length - 1) {
      const maybeTitle = cleaned.slice(0, commaIdx).trim();
      const maybeArtist = cleaned.slice(commaIdx + 1).trim();
      if (maybeTitle && maybeArtist && maybeArtist.length <= 60) {
        return { title: maybeTitle, artistName: maybeArtist };
      }
    }
    return { title: cleaned, artistName: '' };
  }

  /**
   * 将 ArtStation 图片链接转为适合缩略图显示的合理尺寸
   */
  function pickBestThumbnail(projectJson) {
    if (!projectJson || typeof projectJson !== 'object') {
      return { thumbnail: '', coverFallback: '' };
    }

    const candidates = [
      projectJson.smaller_square_cover_url,
      projectJson.cover && projectJson.cover.small_square_url,
      projectJson.cover && projectJson.cover.thumb_url,
      projectJson.cover && projectJson.cover.medium_image_url,
      projectJson.cover_url,
      projectJson.cover && projectJson.cover.micro_square_url,
      projectJson.cover && projectJson.cover.large_image_url
    ].map(sanitizeHttpUrl).filter(Boolean);

    const assets = Array.isArray(projectJson.assets) ? projectJson.assets : [];
    const firstImageAsset = assets.find((a) => a && a.has_image && a.image_url) ||
      assets.find((a) => a && (a.image_url || a.thumb_url));
    const assetImg = firstImageAsset
      ? sanitizeHttpUrl(firstImageAsset.image_url || firstImageAsset.thumb_url)
      : '';

    // 优先使用封面图（通常是方形或构图最合适的代表图）
    let thumbnail = candidates[0] || assetImg || '';
    let coverFallback = projectJson.cover_url
      ? sanitizeHttpUrl(projectJson.cover_url)
      : (assetImg || candidates[1] || '');

    // 如果拿到的是超大图 (4k / large)，把 fallback 留着，缩略图依然可直接用（或优先 smaller_square）
    if (thumbnail === coverFallback && assetImg && assetImg !== thumbnail) {
      coverFallback = assetImg;
    }

    return { thumbnail, coverFallback };
  }

  function formatRelativeTime(timestamp) {
    if (!timestamp) return '';
    const diffMs = Date.now() - timestamp;
    if (diffMs < 0) return '刚刚';
    const sec = Math.floor(diffMs / 1000);
    if (sec < 60) return '刚刚';
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min} 分钟前`;
    const hour = Math.floor(min / 60);
    if (hour < 24) return `${hour} 小时前`;
    const day = Math.floor(hour / 24);
    if (day < 7) return `${day} 天前`;

    const d = new Date(timestamp);
    const now = new Date();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    if (d.getFullYear() === now.getFullYear()) {
      return `${mm}-${dd}`;
    }
    return `${d.getFullYear()}-${mm}-${dd}`;
  }

  function formatFullTime(timestamp) {
    if (!timestamp) return '';
    const d = new Date(timestamp);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
  }

  function getDateGroupLabel(timestamp) {
    if (!timestamp) return '更早';
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const startOfYesterday = startOfToday - 86400000;
    const startOfWeek = startOfToday - 6 * 86400000;

    if (timestamp >= startOfToday) return '今天';
    if (timestamp >= startOfYesterday) return '昨天';
    if (timestamp >= startOfWeek) return '最近 7 天';

    const d = new Date(timestamp);
    if (d.getFullYear() === now.getFullYear()) {
      return `${d.getMonth() + 1} 月`;
    }
    return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月`;
  }

  async function getHistoryItems() {
    const res = await chrome.storage.local.get(STORAGE_KEYS.ITEMS);
    const items = res[STORAGE_KEYS.ITEMS];
    return Array.isArray(items) ? items : [];
  }

  async function saveHistoryItems(items) {
    await chrome.storage.local.set({ [STORAGE_KEYS.ITEMS]: items });
  }

  async function getSettings() {
    const res = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
    return { ...DEFAULT_SETTINGS, ...(res[STORAGE_KEYS.SETTINGS] || {}) };
  }

  async function saveSettings(patch) {
    const current = await getSettings();
    const next = { ...current, ...patch };
    await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: next });
    return next;
  }

  function matchesQuery(item, rawQuery) {
    const q = (rawQuery || '').trim().toLowerCase();
    if (!q) return true;
    const keywords = q.split(/\s+/).filter(Boolean);
    const haystack = [
      item.title || '',
      item.artistName || '',
      item.artistUsername || '',
      item.hashId || '',
      Array.isArray(item.tags) ? item.tags.join(' ') : ''
    ].join(' ').toLowerCase();

    return keywords.every((kw) => haystack.includes(kw));
  }

  /**
   * 占位 SVG data URI（当缩略图缺失或加载失败时优雅降级）
   */
  function createPlaceholderSvg(label) {
    const letter = (label || 'A').trim().slice(0, 1).toUpperCase();
    const safeChar = /[A-Za-z0-9\u4e00-\u9fa5]/.test(letter) ? letter : 'A';
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 320">` +
      `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
      `<stop offset="0%" stop-color="#1c2230"/><stop offset="100%" stop-color="#12141c"/>` +
      `</linearGradient></defs>` +
      `<rect width="320" height="320" fill="url(#g)"/>` +
      `<circle cx="160" cy="140" r="46" fill="none" stroke="#13aff0" stroke-opacity="0.35" stroke-width="3"/>` +
      `<text x="160" y="156" text-anchor="middle" fill="#7dd3fc" font-family="system-ui,sans-serif" font-size="44" font-weight="600">${safeChar}</text>` +
      `<text x="160" y="226" text-anchor="middle" fill="#64748b" font-family="system-ui,sans-serif" font-size="14">暂无缩略图</text>` +
      `</svg>`;
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  }

  /**
   * 为 <img> 绑定智能容错：主图（配合 DNR Referer 规则）-> fallback 图 -> 优雅 SVG 占位
   */
  function attachThumbWithFallback(imgEl, item) {
    const primary = sanitizeHttpUrl(item.thumbnail);
    const fallback = sanitizeHttpUrl(item.coverFallback);
    const placeholder = createPlaceholderSvg(item.title || item.artistName || 'A');

    imgEl.loading = 'lazy';
    imgEl.decoding = 'async';
    imgEl.alt = item.title || 'ArtStation Artwork';

    let step = 0;
    imgEl.onerror = () => {
      step += 1;
      if (step === 1 && fallback && fallback !== primary) {
        imgEl.src = fallback;
        return;
      }
      if (step === 2 && primary) {
        imgEl.referrerPolicy = 'no-referrer';
        imgEl.src = primary + (primary.includes('?') ? '&' : '?') + '_r=1';
        return;
      }
      imgEl.onerror = null;
      imgEl.src = placeholder;
      imgEl.classList.add('is-placeholder');
    };

    if (primary) {
      imgEl.src = primary;
    } else if (fallback) {
      step = 1;
      imgEl.src = fallback;
    } else {
      imgEl.onerror = null;
      imgEl.src = placeholder;
      imgEl.classList.add('is-placeholder');
    }
  }

  root.ASHistoryShared = {
    STORAGE_KEYS,
    DEFAULT_SETTINGS,
    extractArtworkHashId,
    buildCanonicalUrl,
    buildArtistUrl,
    sanitizeHttpUrl,
    cleanArtworkTitle,
    parseBrowserTitle,
    pickBestThumbnail,
    formatRelativeTime,
    formatFullTime,
    getDateGroupLabel,
    getHistoryItems,
    saveHistoryItems,
    getSettings,
    saveSettings,
    matchesQuery,
    createPlaceholderSvg,
    attachThumbWithFallback
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
