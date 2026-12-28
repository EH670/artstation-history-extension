'use strict';

importScripts('shared.js');

const S = globalThis.ASHistoryShared;

// 串行写队列，避免并发标签页读写 chrome.storage.local 时丢数据
let storageQueue = Promise.resolve();
function enqueueStorageOp(fn) {
  const next = storageQueue.then(fn, fn);
  storageQueue = next.catch(() => {});
  return next;
}

// ==========================================
// 自动热注入已打开的 ArtStation 标签页（无需用户手动刷新）
// ==========================================
async function injectIntoTab(tabId) {
  if (!tabId || !chrome.scripting) return false;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['src/shared.js', 'src/content.js']
    });
    return true;
  } catch {
    return false;
  }
}

async function injectIntoExistingArtStationTabs() {
  try {
    const tabs = await chrome.tabs.query({
      url: ['https://*.artstation.com/*', 'https://artstation.com/*']
    });
    for (const tab of tabs) {
      if (tab.id) {
        await injectIntoTab(tab.id);
      }
    }
  } catch {
    // ignore
  }
}

chrome.runtime.onInstalled.addListener(() => {
  injectIntoExistingArtStationTabs();
});

// 预捕获缓存操作（存在 storage.session，跨标签页共享且重启自动清理）
async function savePrecapture(data) {
  if (!data || !data.hashId) return;
  try {
    const res = await chrome.storage.session.get(S.STORAGE_KEYS.PRECAPTURE);
    const map = res[S.STORAGE_KEYS.PRECAPTURE] || {};
    map[data.hashId] = {
      thumbnail: S.sanitizeHttpUrl(data.thumbnail),
      title: data.title || '',
      artistName: data.artistName || '',
      capturedAt: Date.now()
    };
    const entries = Object.entries(map);
    if (entries.length > 60) {
      entries.sort((a, b) => (b[1].capturedAt || 0) - (a[1].capturedAt || 0));
      const trimmed = Object.fromEntries(entries.slice(0, 60));
      await chrome.storage.session.set({ [S.STORAGE_KEYS.PRECAPTURE]: trimmed });
    } else {
      await chrome.storage.session.set({ [S.STORAGE_KEYS.PRECAPTURE]: map });
    }
  } catch {
    // 某些环境若不支持 session storage 则静默忽略
  }
}

async function getPrecapture(hashId) {
  if (!hashId) return null;
  try {
    const res = await chrome.storage.session.get(S.STORAGE_KEYS.PRECAPTURE);
    const map = res[S.STORAGE_KEYS.PRECAPTURE] || {};
    return map[hashId] || null;
  } catch {
    return null;
  }
}

/**
 * 淘汰超出上限的非星标条目
 */
function pruneItems(items, maxItems) {
  if (!maxItems || maxItems <= 0 || items.length <= maxItems) {
    return items;
  }
  const pinned = [];
  const normal = [];
  for (const item of items) {
    if (item.pinned) pinned.push(item);
    else normal.push(item);
  }
  const allowedNormal = Math.max(0, maxItems - pinned.length);
  const kept = [...pinned, ...normal.slice(0, allowedNormal)];
  kept.sort((a, b) => (b.visitedAt || 0) - (a.visitedAt || 0));
  return kept;
}

/**
 * 写入或更新单条作品浏览记录
 */
async function recordVisit(payload) {
  const settings = await S.getSettings();
  if (!settings.enabled && !payload.forceRecord) {
    return { skipped: true, reason: 'disabled' };
  }

  const rawHashId = payload.hashId || S.extractArtworkHashId(payload.url);
  if (!rawHashId) {
    return { skipped: true, reason: 'invalid_hash' };
  }
  const aliasHashId = payload.aliasHashId && payload.aliasHashId !== rawHashId
    ? String(payload.aliasHashId)
    : '';
  const matchHashSet = new Set([rawHashId]);
  if (aliasHashId) matchHashSet.add(aliasHashId);

  const precapture = (await getPrecapture(rawHashId)) || (aliasHashId ? await getPrecapture(aliasHashId) : null);
  const now = payload.visitedAt || Date.now();
  const dedupeOn = settings.deduplicateWorks !== false;

  return enqueueStorageOp(async () => {
    const items = await S.getHistoryItems();

    // 1. 仅补全缩略图/元数据时：同步更新所有匹配该作品的记录，不新增访问、不改访问时间
    if (payload.isEnrichOnly) {
      let updatedItem = null;
      for (const it of items) {
        if (!matchHashSet.has(it.hashId)) continue;
        it.hashId = rawHashId;
        if (S.sanitizeHttpUrl(payload.url)) it.url = S.sanitizeHttpUrl(payload.url);
        if (S.cleanArtworkTitle(payload.title)) it.title = S.cleanArtworkTitle(payload.title);
        if ((payload.artistName || '').trim()) it.artistName = payload.artistName.trim();
        if ((payload.artistUsername || '').trim()) it.artistUsername = payload.artistUsername.trim();
        if (S.sanitizeHttpUrl(payload.artistAvatar)) it.artistAvatar = S.sanitizeHttpUrl(payload.artistAvatar);
        if (S.sanitizeHttpUrl(payload.thumbnail)) it.thumbnail = S.sanitizeHttpUrl(payload.thumbnail);
        if (S.sanitizeHttpUrl(payload.coverFallback)) it.coverFallback = S.sanitizeHttpUrl(payload.coverFallback);
        if (typeof payload.assetsCount === 'number' && payload.assetsCount > 0) it.assetsCount = payload.assetsCount;
        if (typeof payload.adultContent === 'boolean') it.adultContent = payload.adultContent;
        if (Array.isArray(payload.tags) && payload.tags.length > 0) it.tags = payload.tags.slice(0, 12);
        it.metaUnavailable = Boolean(payload.metaUnavailable) && !it.thumbnail;
        if (!updatedItem || (it.visitedAt || 0) > (updatedItem.visitedAt || 0)) {
          updatedItem = it;
        }
      }

      let finalItems = items;
      if (dedupeOn) {
        finalItems = S.deduplicateItems(items, { includeRuntimeMeta: false }).items;
      } else {
        finalItems.sort((a, b) => (b.visitedAt || 0) - (a.visitedAt || 0));
      }
      const pruned = pruneItems(finalItems, settings.maxItems);
      await S.saveHistoryItems(pruned);
      return { ok: true, item: updatedItem, total: pruned.length };
    }

    // 2. 正常访问：查找最近一条同作品记录（用于合并突发重复上报，如预捕获 + API 返回）
    const latestIdx = items.findIndex((it) => matchHashSet.has(it.hashId));
    const latestExisting = latestIdx >= 0 ? items[latestIdx] : null;
    const isSameVisitBurst =
      latestExisting && Math.abs(now - (latestExisting.visitedAt || 0)) < 60000;

    const baseExisting = (dedupeOn || isSameVisitBurst) ? latestExisting : null;

    const thumb =
      S.sanitizeHttpUrl(payload.thumbnail) ||
      (precapture && precapture.thumbnail) ||
      (latestExisting && latestExisting.thumbnail) ||
      '';

    const fallback =
      S.sanitizeHttpUrl(payload.coverFallback) ||
      (latestExisting && latestExisting.coverFallback) ||
      '';

    const title =
      S.cleanArtworkTitle(payload.title) ||
      (precapture && S.cleanArtworkTitle(precapture.title)) ||
      (latestExisting && latestExisting.title) ||
      `ArtStation 作品 (${rawHashId})`;

    const artistName =
      (payload.artistName || '').trim() ||
      (precapture && (precapture.artistName || '').trim()) ||
      (latestExisting && latestExisting.artistName) ||
      '';

    const artistUsername =
      (payload.artistUsername || '').trim() ||
      (latestExisting && latestExisting.artistUsername) ||
      '';

    const artistAvatar =
      S.sanitizeHttpUrl(payload.artistAvatar) ||
      (latestExisting && latestExisting.artistAvatar) ||
      '';

    const url =
      S.sanitizeHttpUrl(payload.url) ||
      (latestExisting && latestExisting.url) ||
      S.buildCanonicalUrl(rawHashId);

    const tags = Array.isArray(payload.tags) && payload.tags.length > 0
      ? payload.tags.slice(0, 12)
      : (latestExisting && Array.isArray(latestExisting.tags) ? latestExisting.tags : []);

    const assetsCount =
      typeof payload.assetsCount === 'number' && payload.assetsCount > 0
        ? payload.assetsCount
        : (latestExisting && latestExisting.assetsCount) || 1;

    const adultContent =
      typeof payload.adultContent === 'boolean'
        ? payload.adultContent
        : Boolean(latestExisting && latestExisting.adultContent);

    const entry = {
      recordId: baseExisting
        ? baseExisting.recordId
        : (!dedupeOn ? S.createRecordId(rawHashId, now) : undefined),
      hashId: rawHashId,
      url,
      title,
      artistName,
      artistUsername,
      artistAvatar,
      thumbnail: thumb,
      coverFallback: fallback,
      assetsCount,
      adultContent,
      tags,
      visitedAt: baseExisting ? Math.max(now, baseExisting.visitedAt || 0) : now,
      firstVisitedAt: baseExisting ? Math.min(baseExisting.firstVisitedAt || now, now) : now,
      visitCount: baseExisting
        ? (isSameVisitBurst ? (baseExisting.visitCount || 1) : (baseExisting.visitCount || 1) + 1)
        : (payload.visitCount || 1),
      pinned: baseExisting
        ? Boolean(baseExisting.pinned)
        : Boolean(payload.pinned || (latestExisting && latestExisting.pinned)),
      source: baseExisting ? (baseExisting.source || 'live') : (payload.source || 'live'),
      metaUnavailable: Boolean(payload.metaUnavailable) && !thumb
    };

    if (!entry.recordId) {
      delete entry.recordId;
    }

    if (baseExisting && latestIdx >= 0) {
      items.splice(latestIdx, 1);
    }
    items.unshift(entry);

    let nextItems = items;
    if (dedupeOn) {
      // 将 aliasHashId 透传给本次合并，保证同一作品的不同入口立即合一，只保留最后一遍
      if (aliasHashId) entry.aliasHashId = aliasHashId;
      nextItems = S.deduplicateItems(items, { includeRuntimeMeta: false }).items;
    } else {
      nextItems.sort((a, b) => (b.visitedAt || 0) - (a.visitedAt || 0));
    }

    const pruned = pruneItems(nextItems, settings.maxItems);
    await S.saveHistoryItems(pruned);
    const saved = pruned.find((it) => it.hashId === rawHashId) || entry;
    return { ok: true, item: saved, total: pruned.length };
  });
}

async function deleteHistoryItems(keys) {
  const keySet = new Set(Array.isArray(keys) ? keys.map(String) : [String(keys)]);
  return enqueueStorageOp(async () => {
    const items = await S.getHistoryItems();
    const next = items.filter((it) => {
      const recKey = S.getItemRecordKey(it);
      return !keySet.has(recKey) && !keySet.has(it.hashId);
    });
    await S.saveHistoryItems(next);
    return { ok: true, removed: items.length - next.length, total: next.length };
  });
}

async function togglePinItem(hashId, keys) {
  const keySet = new Set();
  if (Array.isArray(keys)) {
    for (const k of keys) if (k) keySet.add(String(k));
  }
  if (hashId) keySet.add(String(hashId));

  return enqueueStorageOp(async () => {
    const items = await S.getHistoryItems();
    const matched = items.filter((it) => keySet.has(S.getItemRecordKey(it)) || keySet.has(it.hashId));
    if (matched.length === 0) return { ok: false };
    const nextPinned = !matched.some((it) => Boolean(it.pinned));
    for (const it of matched) {
      it.pinned = nextPinned;
    }
    await S.saveHistoryItems(items);
    return { ok: true, pinned: nextPinned };
  });
}

async function deduplicateStorage() {
  return enqueueStorageOp(async () => {
    const items = await S.getHistoryItems();
    const { items: deduped, removedCount } = S.deduplicateItems(items, { includeRuntimeMeta: false });
    if (removedCount > 0) {
      await S.saveHistoryItems(deduped);
    }
    return { ok: true, removed: removedCount, total: deduped.length };
  });
}

async function clearHistory(keepPinned = true) {
  return enqueueStorageOp(async () => {
    const items = await S.getHistoryItems();
    const next = keepPinned ? items.filter((it) => it.pinned) : [];
    await S.saveHistoryItems(next);
    return { ok: true, remaining: next.length };
  });
}

async function importJsonItems(rawList) {
  if (!Array.isArray(rawList)) {
    return { ok: false, error: '无效的 JSON 格式（需要数组）' };
  }
  const settings = await S.getSettings();
  return enqueueStorageOp(async () => {
    const existing = await S.getHistoryItems();
    const list = existing.slice();
    const byHash = new Map();
    for (const it of list) {
      if (it.hashId && !byHash.has(it.hashId)) byHash.set(it.hashId, it);
    }
    let added = 0;
    let updated = 0;

    for (const raw of rawList) {
      if (!raw || typeof raw !== 'object') continue;
      const hashId = raw.hashId || S.extractArtworkHashId(raw.url);
      if (!hashId) continue;

      const prev = byHash.get(hashId);
      const visitedAt = Number(raw.visitedAt) || Date.now();
      const firstVisitedAt = Number(raw.firstVisitedAt) || visitedAt;

      if (!prev) {
        const nextItem = {
          hashId,
          url: S.sanitizeHttpUrl(raw.url) || S.buildCanonicalUrl(hashId),
          title: S.cleanArtworkTitle(raw.title) || `ArtStation 作品 (${hashId})`,
          artistName: String(raw.artistName || '').trim(),
          artistUsername: String(raw.artistUsername || '').trim(),
          artistAvatar: S.sanitizeHttpUrl(raw.artistAvatar),
          thumbnail: S.sanitizeHttpUrl(raw.thumbnail),
          coverFallback: S.sanitizeHttpUrl(raw.coverFallback),
          assetsCount: Number(raw.assetsCount) > 0 ? Number(raw.assetsCount) : 1,
          adultContent: Boolean(raw.adultContent),
          tags: Array.isArray(raw.tags) ? raw.tags.map(String).slice(0, 12) : [],
          visitedAt,
          firstVisitedAt,
          visitCount: Number(raw.visitCount) > 0 ? Number(raw.visitCount) : 1,
          pinned: Boolean(raw.pinned),
          source: raw.source || 'json_import',
          metaUnavailable: false
        };
        list.push(nextItem);
        byHash.set(hashId, nextItem);
        added += 1;
      } else {
        prev.thumbnail = prev.thumbnail || S.sanitizeHttpUrl(raw.thumbnail);
        prev.coverFallback = prev.coverFallback || S.sanitizeHttpUrl(raw.coverFallback);
        prev.artistName = prev.artistName || String(raw.artistName || '').trim();
        prev.artistUsername = prev.artistUsername || String(raw.artistUsername || '').trim();
        prev.artistAvatar = prev.artistAvatar || S.sanitizeHttpUrl(raw.artistAvatar);
        prev.visitedAt = Math.max(prev.visitedAt || 0, visitedAt);
        prev.firstVisitedAt = Math.min(prev.firstVisitedAt || firstVisitedAt, firstVisitedAt);
        prev.pinned = Boolean(prev.pinned || raw.pinned);
        updated += 1;
      }
    }

    let merged = list.sort((a, b) => (b.visitedAt || 0) - (a.visitedAt || 0));
    if (settings.deduplicateWorks !== false) {
      merged = S.deduplicateItems(merged, { includeRuntimeMeta: false }).items;
    }
    const pruned = pruneItems(merged, settings.maxItems);
    await S.saveHistoryItems(pruned);
    return { ok: true, added, updated, total: pruned.length };
  });
}

/**
 * 扫描浏览器历史中过去 N 天的 ArtStation 作品页并导入
 */
async function importBrowserHistory(days = 90) {
  const startTime = Date.now() - days * 86400000;
  const rawHistory = await chrome.history.search({
    text: 'artstation.com',
    startTime,
    maxResults: 3000
  });

  const grouped = new Map();
  for (const entry of rawHistory) {
    const hashId = S.extractArtworkHashId(entry.url);
    if (!hashId) continue;

    const visitedAt = Math.round(entry.lastVisitTime || Date.now());
    const parsed = S.parseBrowserTitle(entry.title || '');
    const prev = grouped.get(hashId);
    if (!prev) {
      grouped.set(hashId, {
        hashId,
        url: S.buildCanonicalUrl(hashId),
        title: parsed.title || `ArtStation 作品 (${hashId})`,
        artistName: parsed.artistName || '',
        visitedAt,
        visitCount: entry.visitCount || 1
      });
    } else {
      prev.visitedAt = Math.max(prev.visitedAt, visitedAt);
      prev.visitCount += entry.visitCount || 1;
      if ((!prev.title || prev.title.startsWith('ArtStation 作品')) && parsed.title) {
        prev.title = parsed.title;
      }
      if (!prev.artistName && parsed.artistName) {
        prev.artistName = parsed.artistName;
      }
    }
  }

  const settings = await S.getSettings();
  const result = await enqueueStorageOp(async () => {
    const existing = await S.getHistoryItems();
    const list = existing.slice();
    const byHash = new Map();
    for (const it of list) {
      if (it.hashId && !byHash.has(it.hashId)) byHash.set(it.hashId, it);
    }
    let importedCount = 0;

    for (const [hashId, info] of grouped.entries()) {
      const prev = byHash.get(hashId);
      if (!prev) {
        const nextItem = {
          hashId,
          url: info.url,
          title: info.title,
          artistName: info.artistName,
          artistUsername: '',
          artistAvatar: '',
          thumbnail: '',
          coverFallback: '',
          assetsCount: 1,
          adultContent: false,
          tags: [],
          visitedAt: info.visitedAt,
          firstVisitedAt: info.visitedAt,
          visitCount: info.visitCount,
          pinned: false,
          source: 'browser_import',
          metaUnavailable: false
        };
        list.push(nextItem);
        byHash.set(hashId, nextItem);
        importedCount += 1;
      } else {
        prev.visitedAt = Math.max(prev.visitedAt || 0, info.visitedAt);
        prev.firstVisitedAt = Math.min(prev.firstVisitedAt || info.visitedAt, info.visitedAt);
        if (!prev.artistName && info.artistName) prev.artistName = info.artistName;
      }
    }

    let merged = list.sort((a, b) => (b.visitedAt || 0) - (a.visitedAt || 0));
    if (settings.deduplicateWorks !== false) {
      merged = S.deduplicateItems(merged, { includeRuntimeMeta: false }).items;
    }
    const pruned = pruneItems(merged, settings.maxItems);
    await S.saveHistoryItems(pruned);
    const missingThumbs = pruned.filter((it) => !it.thumbnail && !it.metaUnavailable).length;
    return {
      ok: true,
      scanned: grouped.size,
      imported: importedCount,
      missingThumbs,
      total: pruned.length
    };
  });

  return result;
}

// ==========================================
// 核心：在已打开的 ArtStation 标签页 MAIN world 内直接发起原生同源请求
// 既不需要旧标签页提前加载 content.js，又能 100% 复用页面原生 Cookie / Cloudflare 会话 / Referer
// ==========================================
async function mainWorldFetchArtwork(hashId) {
  const decodeHtml = (str) =>
    String(str || '')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>');

  const extractMetaTag = (html, key) => {
    const patterns = [
      new RegExp(`<meta[^>]+(?:property|name)=["']${key}["'][^>]+content=["']([^"']+)["']`, 'i'),
      new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${key}["']`, 'i')
    ];
    for (const re of patterns) {
      const m = html.match(re);
      if (m && m[1]) return decodeHtml(m[1]);
    }
    return '';
  };

  let lastStatus = 0;

  // 策略 1：优先同源请求官方项目 JSON
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);
    const resp = await window.fetch(`/projects/${encodeURIComponent(hashId)}.json`, {
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json, text/plain, */*',
        'X-Requested-With': 'XMLHttpRequest'
      },
      signal: controller.signal
    });
    clearTimeout(timer);
    lastStatus = resp.status;

    if (resp.status === 404 || resp.status === 410) {
      return { notFound: true, status: resp.status };
    }
    if (resp.ok) {
      const ct = resp.headers.get('content-type') || '';
      if (ct.includes('json')) {
        const json = await resp.json();
        if (json && typeof json === 'object') {
          return { ok: true, kind: 'json', json };
        }
      }
    }
  } catch (err) {
    lastStatus = lastStatus || 0;
  }

  // 策略 2：降级同源请求作品页 HTML，从 og:image / twitter:image 提取缩略图
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);
    const resp = await window.fetch(`/artwork/${encodeURIComponent(hashId)}`, {
      credentials: 'same-origin',
      headers: { Accept: 'text/html,application/xhtml+xml' },
      signal: controller.signal
    });
    clearTimeout(timer);
    lastStatus = resp.status;

    if (resp.status === 404 || resp.status === 410) {
      return { notFound: true, status: resp.status };
    }
    if (resp.ok) {
      const html = await resp.text();
      const ogImage = extractMetaTag(html, 'og:image') || extractMetaTag(html, 'twitter:image');
      const ogTitle = extractMetaTag(html, 'og:title') || extractMetaTag(html, 'twitter:title');
      if (ogImage && /^https?:\/\//i.test(ogImage) && !/artstation_logo|default_avatar/i.test(ogImage)) {
        return { ok: true, kind: 'og', ogImage, ogTitle };
      }
    }
    if (resp.status === 403 || resp.status === 429) {
      return { blocked: true, status: resp.status, error: `HTTP ${resp.status}` };
    }
    return { error: `HTTP ${lastStatus || 'unknown'}` };
  } catch (err) {
    return { error: String(err) };
  }
}

function parseProjectApiData(hashId, data) {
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

function parseMainWorldResult(hashId, raw) {
  if (!raw || typeof raw !== 'object') {
    return { error: '页面脚本未返回结果' };
  }
  if (raw.ok && raw.kind === 'json' && raw.json) {
    const meta = parseProjectApiData(hashId, raw.json);
    if (meta.thumbnail || meta.coverFallback) {
      return { ok: true, meta };
    }
    return { error: '作品 JSON 中未找到封面图' };
  }
  if (raw.ok && raw.kind === 'og' && raw.ogImage) {
    const parsedTitle = S.parseBrowserTitle(raw.ogTitle || '');
    return {
      ok: true,
      meta: {
        hashId,
        url: S.buildCanonicalUrl(hashId),
        title: parsedTitle.title,
        artistName: parsedTitle.artistName,
        thumbnail: S.sanitizeHttpUrl(raw.ogImage),
        coverFallback: S.sanitizeHttpUrl(raw.ogImage)
      }
    };
  }
  return raw;
}

async function fetchMetaInTabMainWorld(tabId, hashId) {
  if (!chrome.scripting) {
    return { error: '缺少 scripting 权限' };
  }
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: mainWorldFetchArtwork,
      args: [hashId]
    });
    const first = results && results[0] ? results[0].result : null;
    return parseMainWorldResult(hashId, first);
  } catch (err) {
    return { tabDead: true, error: String(err) };
  }
}

// ==========================================
// 批量补全缺失缩略图
// ==========================================
let enrichState = {
  running: false,
  cancelRequested: false,
  done: 0,
  total: 0,
  succeeded: 0,
  failed: 0,
  needArtStationTab: false,
  lastError: ''
};

function broadcastEnrichStatus() {
  chrome.runtime.sendMessage({
    type: 'ENRICH_PROGRESS',
    state: { ...enrichState }
  }).catch(() => {});
}

async function findArtStationTab(mainSiteOnly = false) {
  const tabs = await chrome.tabs.query({
    url: ['https://www.artstation.com/*', 'https://artstation.com/*', 'https://*.artstation.com/*']
  });
  const isMainSite = (t) => t.id && t.url && /^https:\/\/(www\.)?artstation\.com\//i.test(t.url);
  const mainComplete = tabs.find((t) => isMainSite(t) && t.status === 'complete');
  if (mainComplete) return mainComplete;
  const anyMain = tabs.find(isMainSite);
  if (anyMain) return anyMain;
  if (mainSiteOnly) return null;
  return tabs.find((t) => t.id && t.status === 'complete') || tabs[0] || null;
}

async function fetchMetaDirect(hashId) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetch(`https://www.artstation.com/projects/${encodeURIComponent(hashId)}.json`, {
      credentials: 'include',
      headers: {
        Accept: 'application/json, text/plain, */*',
        'X-Requested-With': 'XMLHttpRequest'
      },
      signal: controller.signal
    });
    if (resp.status === 404 || resp.status === 410) {
      return { notFound: true };
    }
    if (resp.status === 403 || resp.status === 429) {
      return { blocked: true, status: resp.status, error: `HTTP ${resp.status}` };
    }
    if (!resp.ok) {
      return { error: `HTTP ${resp.status}` };
    }
    const ct = resp.headers.get('content-type') || '';
    if (!ct.includes('application/json')) {
      return { blocked: true, status: resp.status, error: '返回非 JSON（站点校验拦截）' };
    }
    const json = await resp.json();
    return { ok: true, meta: parseProjectApiData(hashId, json) };
  } catch (err) {
    return { error: String(err) };
  } finally {
    clearTimeout(timer);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runEnrichMissingThumbnails(limit = 80) {
  if (enrichState.running) {
    return { ok: true, alreadyRunning: true, state: { ...enrichState } };
  }

  // 先把旧 ArtStation 标签页热注入好
  await injectIntoExistingArtStationTabs();

  const allItems = await S.getHistoryItems();
  const targets = allItems
    .filter((it) => !it.thumbnail && !it.metaUnavailable)
    .slice(0, limit);

  if (targets.length === 0) {
    enrichState = {
      running: false,
      cancelRequested: false,
      done: 0,
      total: 0,
      succeeded: 0,
      failed: 0,
      needArtStationTab: false,
      lastError: ''
    };
    broadcastEnrichStatus();
    return { ok: true, total: 0, state: { ...enrichState } };
  }

  enrichState = {
    running: true,
    cancelRequested: false,
    done: 0,
    total: targets.length,
    succeeded: 0,
    failed: 0,
    needArtStationTab: false,
    lastError: ''
  };
  broadcastEnrichStatus();

  (async () => {
    let consecutiveFailures = 0;
    let tab = await findArtStationTab(true);

    for (const item of targets) {
      if (enrichState.cancelRequested) break;

      let res = null;
      if (tab && tab.id) {
        res = await fetchMetaInTabMainWorld(tab.id, item.hashId);
        if (res && res.tabDead) {
          const deadId = tab.id;
          tab = await findArtStationTab(true);
          if (tab && tab.id && tab.id !== deadId) {
            res = await fetchMetaInTabMainWorld(tab.id, item.hashId);
          } else {
            tab = null;
            res = await fetchMetaDirect(item.hashId);
          }
        }
      } else {
        res = await fetchMetaDirect(item.hashId);
      }

      if (res && res.ok && res.meta) {
        consecutiveFailures = 0;
        enrichState.lastError = '';
        await recordVisit({
          ...res.meta,
          isEnrichOnly: true,
          forceRecord: true
        });
        enrichState.succeeded += 1;
      } else if (res && res.notFound) {
        consecutiveFailures = 0;
        await recordVisit({
          hashId: item.hashId,
          isEnrichOnly: true,
          forceRecord: true,
          metaUnavailable: true
        });
        enrichState.failed += 1;
      } else {
        consecutiveFailures += 1;
        enrichState.failed += 1;
        enrichState.lastError = (res && res.error) || '请求被拦截或失败';
        if (res && res.blocked) {
          enrichState.needArtStationTab = true;
        }
        // 连续 3 次非 404 失败立刻止损，不再盲跑完整个队列
        if (consecutiveFailures >= 3 || (!tab && res && res.blocked)) {
          enrichState.needArtStationTab = true;
          enrichState.done += 1;
          broadcastEnrichStatus();
          break;
        }
      }

      enrichState.done += 1;
      broadcastEnrichStatus();
      await sleep(360);
    }

    enrichState.running = false;
    broadcastEnrichStatus();
  })();

  return { ok: true, started: true, total: targets.length, state: { ...enrichState } };
}

// ==========================================
// 监听 SPA 路由变化，主动通知对应 ArtStation 标签页
// ==========================================
chrome.webNavigation.onHistoryStateUpdated.addListener(
  (details) => {
    if (details.frameId !== 0) return;
    const hashId = S.extractArtworkHashId(details.url);
    if (!hashId) return;
    chrome.tabs.sendMessage(details.tabId, {
      type: 'SPA_URL_CHANGED',
      url: details.url,
      hashId
    }).catch(() => {});
  },
  {
    url: [{ hostSuffix: 'artstation.com' }]
  }
);

// ==========================================
// 统一消息路由
// ==========================================
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return;

  (async () => {
    try {
      switch (message.type) {
        case 'PRECAPTURE_CARD': {
          await savePrecapture(message.payload);
          sendResponse({ ok: true });
          break;
        }
        case 'RECORD_VISIT': {
          const res = await recordVisit(message.payload || {});
          sendResponse(res);
          break;
        }
        case 'FETCH_PROJECT_META_MAIN': {
          const tabId = (sender && sender.tab && sender.tab.id) || (await findArtStationTab())?.id;
          if (!tabId || !message.hashId) {
            sendResponse({ error: 'no_tab' });
            break;
          }
          const res = await fetchMetaInTabMainWorld(tabId, message.hashId);
          sendResponse(res);
          break;
        }
        case 'GET_HISTORY': {
          const [items, settings] = await Promise.all([S.getHistoryItems(), S.getSettings()]);
          sendResponse({ ok: true, items, settings, enrichState: { ...enrichState } });
          break;
        }
        case 'DELETE_ITEMS': {
          const res = await deleteHistoryItems(message.keys || message.hashIds || []);
          sendResponse(res);
          break;
        }
        case 'TOGGLE_PIN': {
          const res = await togglePinItem(message.hashId, message.keys);
          sendResponse(res);
          break;
        }
        case 'DEDUPLICATE_STORAGE': {
          const res = await deduplicateStorage();
          sendResponse(res);
          break;
        }
        case 'CLEAR_HISTORY': {
          const res = await clearHistory(message.keepPinned !== false);
          sendResponse(res);
          break;
        }
        case 'UPDATE_SETTINGS': {
          const next = await S.saveSettings(message.patch || {});
          sendResponse({ ok: true, settings: next });
          break;
        }
        case 'IMPORT_BROWSER_HISTORY': {
          const res = await importBrowserHistory(message.days || 90);
          sendResponse(res);
          break;
        }
        case 'ENRICH_MISSING_THUMBNAILS': {
          const res = await runEnrichMissingThumbnails(message.limit || 80);
          sendResponse(res);
          break;
        }
        case 'CANCEL_ENRICH': {
          enrichState.cancelRequested = true;
          sendResponse({ ok: true });
          break;
        }
        case 'GET_ENRICH_STATUS': {
          sendResponse({ ok: true, state: { ...enrichState } });
          break;
        }
        case 'IMPORT_JSON_ITEMS': {
          const res = await importJsonItems(message.items);
          sendResponse(res);
          break;
        }
        case 'OPEN_FULL_HISTORY': {
          const url = chrome.runtime.getURL('src/history.html');
          const existingTabs = await chrome.tabs.query({ url });
          if (existingTabs.length > 0 && existingTabs[0].id) {
            await chrome.tabs.update(existingTabs[0].id, { active: true });
            if (existingTabs[0].windowId) {
              await chrome.windows.update(existingTabs[0].windowId, { focused: true });
            }
          } else {
            await chrome.tabs.create({ url });
          }
          sendResponse({ ok: true });
          break;
        }
        default:
          sendResponse({ ok: false, error: 'unknown_message' });
      }
    } catch (err) {
      sendResponse({ ok: false, error: String(err) });
    }
  })();

  return true;
});
