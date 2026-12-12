#!/usr/bin/env node
// Compare every public article URL on the live site with the same path on the staging copy.
// Read-only: only GET requests, low concurrency, so the live server is not stressed.
//
// Usage:
//   node scripts/check-urls.mjs [--live https://www.malaysianmotoring.com/web]
//                               [--staging https://d22i9tzvz41sp3.cloudfront.net/web]
//                               [--out reports/url-check.html] [--concurrency 3] [--media]
//
// URL list = live REST API (posts, pages, categories, tags, users) + live sitemaps + a few fixed URLs.
// For each URL it fetches live and staging, follows redirects (up to 5), and compares the
// final status and the <title>. The HTML report lists problems first.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
    return acc;
  }, []),
);
const LIVE = (args.live || 'https://www.malaysianmotoring.com/web').replace(/\/$/, '');
const STAGING = (args.staging || 'https://d22i9tzvz41sp3.cloudfront.net/web').replace(/\/$/, '');
const OUT = args.out || 'reports/url-check.html';
const CONCURRENCY = Number(args.concurrency || 3);
const INCLUDE_MEDIA = Boolean(args.media);
const UA = 'mm-migration-url-check/1.0';
const liveOrigin = new URL(LIVE).origin;
const basePath = new URL(LIVE).pathname; // "/web"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, { json = false } = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'user-agent': UA }, redirect: 'manual', signal: AbortSignal.timeout(30000) });
      const body = json || res.status < 300 ? await res.text() : '';
      return { status: res.status, headers: res.headers, body };
    } catch (e) {
      if (attempt === 2) return { status: 0, headers: new Headers(), body: '', error: String(e.cause?.code || e.message) };
      await sleep(1000 * (attempt + 1));
    }
  }
}

async function follow(url) {
  const chain = [];
  let current = url;
  for (let hop = 0; hop < 6; hop++) {
    const r = await get(current);
    chain.push({ url: current, status: r.status, error: r.error });
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
      current = new URL(r.headers.get('location'), current).href;
      continue;
    }
    return { finalUrl: current, status: r.status, error: r.error, title: extractTitle(r.body), chain };
  }
  return { finalUrl: current, status: -1, error: 'too many redirects', title: '', chain };
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', '#038': '&', '#8211': '–', '#8212': '—', '#8217': '’', '#8216': '‘', '#8220': '“', '#8221': '”', '#8230': '…', '#039': "'" };
function decode(s) {
  return s
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      if (ENTITIES[e.toLowerCase()]) return ENTITIES[e.toLowerCase()];
      if (e[0] === '#') return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
      return m;
    })
    .replace(/\s+/g, ' ')
    .trim();
}
function extractTitle(html) {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html || '');
  return m ? decode(m[1]) : '';
}
const norm = (t) => decode(t).toLowerCase().replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();

// The live site prints PHP notices before the JSON on some REST responses; skip them.
function parseRestJson(body, label) {
  try { return JSON.parse(body); } catch {}
  const i = body.search(/\[\s*\{|\{\s*"/);
  if (i < 0) return null;
  try {
    const data = JSON.parse(body.slice(i));
    console.warn(`  warning: ${label}: skipped ${i} bytes of non-JSON output before the data`);
    return data;
  } catch { return null; }
}

// ---------------------------------------------------------------- Collect URLs
async function restAll(type, fields = 'link,title,name') {
  const items = [];
  for (let page = 1; page < 200; page++) {
    const r = await get(`${LIVE}/wp-json/wp/v2/${type}?per_page=100&page=${page}&_fields=${fields}`, { json: true });
    if (r.status !== 200) break;
    let data;
    data = parseRestJson(r.body, `${type} page ${page}`);
    if (data === null) break;
    if (!Array.isArray(data) || data.length === 0) break;
    items.push(...data);
    const totalPages = Number(r.headers.get('x-wp-totalpages') || 1);
    if (page >= totalPages) break;
  }
  return items;
}

async function sitemapUrls(url, seen = new Set()) {
  if (seen.has(url)) return [];
  seen.add(url);
  const r = await get(url, { json: true });
  if (r.status !== 200) return [];
  const locs = [...r.body.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => decode(m[1]));
  if (/<sitemapindex/i.test(r.body)) {
    const out = [];
    for (const l of locs) if (!/image-sitemap/.test(l)) out.push(...(await sitemapUrls(l, seen)));
    return out;
  }
  return locs;
}

function toPath(link) {
  const u = new URL(link, liveOrigin);
  return u.pathname + u.search;
}

console.log(`Collecting URLs from ${LIVE} …`);
const entries = new Map(); // path -> { kind, expectedTitle }
const add = (link, kind, expectedTitle = '') => {
  if (!link) return;
  const u = new URL(link, liveOrigin);
  if (!u.pathname.startsWith(basePath)) return;
  const p = toPath(link);
  if (!entries.has(p)) entries.set(p, { kind, expectedTitle: expectedTitle ? decode(expectedTitle) : '' });
};

const [posts, pages, categories, tags, users] = await Promise.all([
  restAll('posts', 'link,title'),
  restAll('pages', 'link,title'),
  restAll('categories', 'link,name,count'),
  restAll('tags', 'link,name,count'),
  restAll('users', 'link,name'),
]);
posts.forEach((p) => add(p.link, 'post', p.title?.rendered));
pages.forEach((p) => add(p.link, 'page', p.title?.rendered));
categories.forEach((c) => add(c.link, 'category', c.name));
tags.forEach((t) => add(t.link, 'tag', t.name));
users.forEach((u) => add(u.link, 'author', u.name));
if (INCLUDE_MEDIA) {
  const media = await restAll('media', 'link,title,source_url');
  media.forEach((m) => { add(m.link, 'attachment page', m.title?.rendered); add(m.source_url, 'media file'); });
}
for (const l of await sitemapUrls(`${LIVE}/sitemap.xml`)) add(l, 'sitemap');
add(`${LIVE}/`, 'home');
add(`${LIVE}/feed/`, 'feed');

console.log(`Checking ${entries.size} URLs (posts ${posts.length}, pages ${pages.length}, categories ${categories.length}, tags ${tags.length}, authors ${users.length}) with concurrency ${CONCURRENCY} …`);

// ---------------------------------------------------------------- Check
const stagingOrigin = new URL(STAGING).origin;
const results = [];
const queue = [...entries.entries()];
let done = 0;
async function worker() {
  while (queue.length) {
    const [path, meta] = queue.shift();
    const liveUrl = liveOrigin + path;
    const stagingUrl = stagingOrigin + path;
    const [live, staging] = await Promise.all([follow(liveUrl), follow(stagingUrl)]);
    const finalPathLive = new URL(live.finalUrl).pathname;
    const finalPathStaging = new URL(staging.finalUrl).pathname;
    const isFeedOrFile = meta.kind === 'feed' || meta.kind === 'media file';
    const issues = [];
    if (live.status !== 200) issues.push(`live ${live.status || live.error}`);
    if (staging.status !== 200) issues.push(`staging ${staging.status || staging.error}`);
    if (live.status === 200 && staging.status === 200) {
      if (finalPathLive !== finalPathStaging) issues.push('ends at a different path');
      if (!isFeedOrFile && norm(live.title) !== norm(staging.title)) {
        const exp = meta.expectedTitle && norm(meta.expectedTitle);
        if (exp && norm(staging.title).includes(exp)) issues.push('title format differs (article title matches)');
        else issues.push('title differs');
      }
    }
    let severity = 'ok';
    if (issues.some((i) => i.startsWith('staging') || i === 'title differs' || i === 'ends at a different path')) severity = 'fail';
    else if (issues.length) severity = 'warn';
    if (live.status !== 200 && staging.status === live.status) severity = 'warn'; // same status on both (e.g. both 404)
    results.push({ path, ...meta, live, staging, issues, severity });
    done++;
    if (done % 25 === 0) console.log(`  ${done}/${entries.size}`);
    await sleep(150);
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, worker));

// ---------------------------------------------------------------- Content and images
// Compares each post/page body (REST content.rendered) between live and staging by post ID,
// and checks that every same-site image in the live content (plus featured images, and with
// --media every media-library file) exists on staging at the same path.
const stagingBase = STAGING;
async function restAllFrom(base, type, fields) {
  const items = [];
  for (let page = 1; page < 200; page++) {
    const r = await get(`${base}/wp-json/wp/v2/${type}?per_page=100&page=${page}&_fields=${fields}&status=publish`, { json: true });
    if (r.status !== 200) break;
    let data;
    data = parseRestJson(r.body, `${type} page ${page}`);
    if (data === null) break;
    if (!Array.isArray(data) || !data.length) break;
    items.push(...data);
    if (page >= Number(r.headers.get('x-wp-totalpages') || 1)) break;
  }
  return items;
}
function bodyText(html) {
  return decode(
    String(html || '')
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/\[\/?[a-z_][^\]]*\]/gi, ' ') // leftover shortcodes
      .replace(/<[^>]+>/g, ' '),
  );
}
function tokens(text) {
  const m = new Map();
  for (const w of norm(text).match(/[\p{L}\p{N}]{2,}/gu) || []) m.set(w, (m.get(w) || 0) + 1);
  return m;
}
function recall(a, b) {
  let total = 0, hit = 0;
  for (const [w, n] of a) { total += n; hit += Math.min(n, b.get(w) || 0); }
  return total ? hit / total : 1;
}
const siteHosts = new Set([new URL(LIVE).host, new URL(LIVE).host.replace(/^www\./, ''), 'www.' + new URL(LIVE).host.replace(/^www\./, '')]);
function imageUrls(html) {
  const out = new Set();
  for (const m of String(html || '').matchAll(/\b(?:src|data-src|href)\s*=\s*["']([^"']+\.(?:jpe?g|png|gif|webp|svg|avif)(?:\?[^"']*)?)["']/gi)) out.add(decode(m[1]));
  for (const m of String(html || '').matchAll(/\bsrcset\s*=\s*["']([^"']+)["']/gi))
    for (const part of decode(m[1]).split(',')) { const u = part.trim().split(/\s+/)[0]; if (u) out.add(u); }
  return [...out];
}

console.log('Comparing post/page content …');
const contentFields = 'id,link,title,content,featured_media';
const [livePosts, livePages, stPosts, stPages] = await Promise.all([
  restAllFrom(LIVE, 'posts', contentFields), restAllFrom(LIVE, 'pages', contentFields),
  restAllFrom(STAGING, 'posts', contentFields), restAllFrom(STAGING, 'pages', contentFields),
]);
const stagingById = new Map([...stPosts, ...stPages].map((p) => [p.id, p]));
const contentResults = [];
const imageRefs = new Map(); // path -> { kinds:Set, usedBy:Set }
const addImage = (u, usedBy, kind) => {
  let url;
  try { url = new URL(u, LIVE + '/'); } catch { return; }
  if (!siteHosts.has(url.host)) return;
  if (!url.pathname.startsWith(basePath + '/wp-content/')) return;
  const p = url.pathname;
  if (!imageRefs.has(p)) imageRefs.set(p, { kinds: new Set(), usedBy: new Set() });
  imageRefs.get(p).kinds.add(kind);
  if (usedBy) imageRefs.get(p).usedBy.add(usedBy);
};
const liveMediaIds = new Set();
for (const item of [...livePosts.map((p) => ({ ...p, kind: 'post' })), ...livePages.map((p) => ({ ...p, kind: 'page' }))]) {
  const st = stagingById.get(item.id);
  const lt = bodyText(item.content?.rendered);
  const stt = st ? bodyText(st.content?.rendered) : '';
  const lTok = tokens(lt), sTok = tokens(stt);
  const r = recall(lTok, sTok);
  const liveImgs = imageUrls(item.content?.rendered);
  const stImgs = st ? imageUrls(st.content?.rendered) : [];
  const path = new URL(item.link).pathname;
  liveImgs.forEach((u) => addImage(u, path, 'in content'));
  stImgs.forEach((u) => addImage(u, path, 'in staging content'));
  if (item.featured_media) liveMediaIds.add(item.featured_media);
  const issues = [];
  if (!st) issues.push('missing on staging');
  if (st && lt.length > 0 && stt.length < lt.length * 0.9) issues.push(`text shorter (${stt.length} vs ${lt.length} chars)`);
  if (r < 0.98) issues.push(`only ${(r * 100).toFixed(1)}% of live words present`);
  const liveImgPaths = new Set(liveImgs.map((u) => { try { return new URL(u, LIVE + '/').pathname; } catch { return u; } }).filter((p) => /\/uploads\//.test(p)));
  const stImgPaths = new Set(stImgs.map((u) => { try { return new URL(u, LIVE + '/').pathname; } catch { return u; } }));
  const missingRefs = [...liveImgPaths].filter((p) => !stImgPaths.has(p) && !/-\d+x\d+\.\w+$/.test(p));
  if (missingRefs.length) issues.push(`${missingRefs.length} live image(s) not referenced on staging`);
  let severity = 'ok';
  if (!st || r < 0.9 || (lt.length > 0 && stt.length < lt.length * 0.9)) severity = 'fail';
  else if (issues.length) severity = 'warn';
  contentResults.push({ id: item.id, kind: item.kind, path, title: decode(item.title?.rendered || ''), liveChars: lt.length, stagingChars: stt.length, recall: r, liveImages: liveImgPaths.size, stagingImages: stImgPaths.size, missingRefs, issues, severity });
}
for (const p of [...stPosts, ...stPages]) if (!livePosts.some((x) => x.id === p.id) && !livePages.some((x) => x.id === p.id)) contentResults.push({ id: p.id, kind: 'extra on staging', path: new URL(p.link).pathname, title: decode(p.title?.rendered || ''), liveChars: 0, stagingChars: bodyText(p.content?.rendered).length, recall: 1, liveImages: 0, stagingImages: 0, missingRefs: [], issues: ['published on staging only'], severity: 'warn' });

console.log('Collecting featured images' + (INCLUDE_MEDIA ? ' and the full media library' : '') + ' …');
const media = INCLUDE_MEDIA ? await restAllFrom(LIVE, 'media', 'id,source_url') : [];
const mediaById = new Map(media.map((m) => [m.id, m]));
for (const id of liveMediaIds) {
  let m = mediaById.get(id);
  if (!m) {
    const r = await get(`${LIVE}/wp-json/wp/v2/media/${id}?_fields=id,source_url`, { json: true });
    m = parseRestJson(r.body, `media ${id}`);
  }
  if (m?.source_url) addImage(m.source_url, null, 'featured image');
}
for (const m of media) if (m.source_url) addImage(m.source_url, null, 'media library');

console.log(`Checking ${imageRefs.size} image/file paths on staging …`);
const imageResults = [];
const imgQueue = [...imageRefs.entries()];
async function head(url) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { method: 'HEAD', headers: { 'user-agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(30000) });
      return { status: res.status, type: res.headers.get('content-type') || '', size: Number(res.headers.get('content-length') || 0) };
    } catch (e) { if (attempt === 2) return { status: 0, error: String(e.cause?.code || e.message) }; await sleep(1000); }
  }
}
let imgDone = 0;
async function imgWorker() {
  while (imgQueue.length) {
    const [path, info] = imgQueue.shift();
    const st = await head(stagingOrigin + path);
    let lv = null;
    if (st.status !== 200) lv = await head(liveOrigin + path); // only ask live when staging fails
    let severity = 'ok';
    const issues = [];
    if (st.status !== 200) {
      if (lv && lv.status === 200) { severity = 'fail'; issues.push('on live but missing on staging'); }
      else { severity = 'warn'; issues.push('missing on both (broken on live too)'); }
    }
    imageResults.push({ path, kinds: [...info.kinds], usedBy: [...info.usedBy], staging: st, live: lv, issues, severity });
    if (++imgDone % 200 === 0) console.log(`  ${imgDone}/${imageRefs.size}`);
    await sleep(50);
  }
}
await Promise.all(Array.from({ length: Math.max(CONCURRENCY, 4) }, imgWorker));

// ---------------------------------------------------------------- Report
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const order = { fail: 0, warn: 1, ok: 2 };
results.sort((a, b) => order[a.severity] - order[b.severity] || a.kind.localeCompare(b.kind) || a.path.localeCompare(b.path));
const count = (s) => results.filter((r) => r.severity === s).length;
const byKind = {};
for (const r of results) {
  byKind[r.kind] ??= { ok: 0, warn: 0, fail: 0 };
  byKind[r.kind][r.severity]++;
}
const chain = (c) => c.chain.map((h) => `${h.status || h.error} ${esc(new URL(h.url).pathname)}`).join(' → ');
const now = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

const rows = results
  .map(
    (r) => `<tr class="${r.severity}">
  <td><span class="badge ${r.severity}">${r.severity.toUpperCase()}</span></td>
  <td>${esc(r.kind)}</td>
  <td class="path"><a href="${esc(liveOrigin + r.path)}">${esc(r.path)}</a><br><a class="sub" href="${esc(stagingOrigin + r.path)}">staging</a></td>
  <td>${esc(r.live.status || r.live.error)}${r.live.chain.length > 1 ? `<div class="sub">${chain(r.live)}</div>` : ''}</td>
  <td>${esc(r.staging.status || r.staging.error)}${r.staging.chain.length > 1 ? `<div class="sub">${chain(r.staging)}</div>` : ''}</td>
  <td>${esc(r.live.title)}${norm(r.live.title) !== norm(r.staging.title) ? `<div class="sub diff">staging: ${esc(r.staging.title)}</div>` : ''}</td>
  <td>${esc(r.issues.join('; '))}</td>
</tr>`,
  )
  .join('\n');

contentResults.sort((a, b) => order[a.severity] - order[b.severity] || a.recall - b.recall);
imageResults.sort((a, b) => order[a.severity] - order[b.severity] || a.path.localeCompare(b.path));
const contentRows = contentResults.map((r) => `<tr class="${r.severity}"><td><span class="badge ${r.severity}">${r.severity.toUpperCase()}</span></td><td>${esc(r.kind)}</td>
  <td class="path"><a href="${esc(liveOrigin + r.path)}">${esc(r.title || r.path)}</a><br><span class="sub">#${r.id} ${esc(r.path)}</span> <a class="sub" href="${esc(stagingOrigin + r.path)}">staging</a></td>
  <td>${r.liveChars}</td><td>${r.stagingChars}</td><td>${(r.recall * 100).toFixed(1)}%</td><td>${r.liveImages} / ${r.stagingImages}</td>
  <td>${esc(r.issues.join('; '))}${r.missingRefs.length ? `<div class="sub">${r.missingRefs.slice(0, 10).map(esc).join('<br>')}</div>` : ''}</td></tr>`).join('\n');
const imageRows = imageResults.filter((r) => r.severity !== 'ok').map((r) => `<tr class="${r.severity}"><td><span class="badge ${r.severity}">${r.severity.toUpperCase()}</span></td>
  <td class="path"><a href="${esc(stagingOrigin + r.path)}">${esc(r.path)}</a></td><td>${esc(r.kinds.join(', '))}</td><td class="path">${r.usedBy.slice(0, 5).map(esc).join('<br>')}${r.usedBy.length > 5 ? ` +${r.usedBy.length - 5} more` : ''}</td>
  <td>${esc(r.staging.status || r.staging.error)}</td><td>${esc(r.live ? r.live.status || r.live.error : '')}</td><td>${esc(r.issues.join('; '))}</td></tr>`).join('\n');
const kindRows = Object.entries(byKind)
  .sort()
  .map(([k, v]) => `<tr><td>${esc(k)}</td><td>${v.ok + v.warn + v.fail}</td><td>${v.ok}</td><td>${v.warn}</td><td>${v.fail}</td></tr>`)
  .join('');

const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>MalaysianMotoring URL check – ${esc(now)}</title>
<style>
  :root { color-scheme: light dark; --ok:#1a7f37; --warn:#9a6700; --fail:#cf222e; --line:#d0d7de; }
  body { font: 14px/1.45 system-ui, -apple-system, Segoe UI, sans-serif; margin: 24px; max-width: 1400px; }
  h1 { font-size: 22px; margin: 0 0 4px; } h2 { font-size: 17px; margin: 28px 0 10px; } .meta { color: #6e7781; margin-bottom: 20px; }
  .cards { display: flex; gap: 12px; flex-wrap: wrap; margin-bottom: 20px; }
  .card { border: 1px solid var(--line); border-radius: 8px; padding: 12px 16px; min-width: 140px; }
  .card b { display: block; font-size: 26px; } .card.ok b { color: var(--ok); } .card.warn b { color: var(--warn); } .card.fail b { color: var(--fail); }
  table { border-collapse: collapse; width: 100%; } th, td { border-bottom: 1px solid var(--line); padding: 6px 8px; text-align: left; vertical-align: top; }
  th { position: sticky; top: 0; background: Canvas; } .path { word-break: break-all; max-width: 380px; }
  .sub { color: #6e7781; font-size: 12px; } .diff { color: var(--fail); }
  .badge { font-size: 11px; font-weight: 600; padding: 2px 6px; border-radius: 10px; color: #fff; } .badge.ok { background: var(--ok); } .badge.warn { background: var(--warn); } .badge.fail { background: var(--fail); }
  .filters { margin: 12px 0; } .filters label { margin-right: 12px; }
  table.kinds { width: auto; margin-bottom: 20px; }
</style></head><body>
<h1>MalaysianMotoring URL check</h1>
<div class="meta">Live <code>${esc(LIVE)}</code> vs staging <code>${esc(STAGING)}</code> · ${esc(now)} · ${results.length} URLs</div>
<h2>Summary</h2>
<div class="cards">
  <div class="card ok"><b>${count('ok')}</b>URLs match</div>
  <div class="card warn"><b>${count('warn')}</b>warnings</div>
  <div class="card fail"><b>${count('fail')}</b>mismatches</div>
</div>
<table class="kinds"><tr><th>Type</th><th>Total</th><th>OK</th><th>Warn</th><th>Fail</th></tr>${kindRows}</table>
<p class="sub"><b>Fail</b>: staging doesn't return 200, ends at a different path, or the article title differs. <b>Warn</b>: same result on both sides but not 200 (e.g. both 404), or only the title format differs. Titles of feeds and media files aren't compared.</p>
<div class="filters">Show:
  <label><input type="checkbox" data-s="fail" checked> mismatches</label>
  <label><input type="checkbox" data-s="warn" checked> warnings</label>
  <label><input type="checkbox" data-s="ok" checked> matches</label>
</div>
<h2>Content (${contentResults.length} posts and pages)</h2>
<div class="cards">
  <div class="card ok"><b>${contentResults.filter((r) => r.severity === 'ok').length}</b>same text</div>
  <div class="card warn"><b>${contentResults.filter((r) => r.severity === 'warn').length}</b>warnings</div>
  <div class="card fail"><b>${contentResults.filter((r) => r.severity === 'fail').length}</b>mismatches</div>
</div>
<p class="sub">Body text from each side's REST API, compared by post ID. <b>Fail</b>: staging text under 90% of live length or under 90% of live words present. <b>Warn</b>: 90–98% of words present, or live images not referenced on staging (resized variants ignored).</p>
<table><thead><tr><th>Result</th><th>Type</th><th>Item</th><th>Live chars</th><th>Staging chars</th><th>Words kept</th><th>Images live / staging</th><th>Issues</th></tr></thead><tbody>
${contentRows}
</tbody></table>
<h2>Images and files (${imageResults.length})</h2>
<div class="cards">
  <div class="card ok"><b>${imageResults.filter((r) => r.severity === 'ok').length}</b>present on staging</div>
  <div class="card warn"><b>${imageResults.filter((r) => r.severity === 'warn').length}</b>broken on live too</div>
  <div class="card fail"><b>${imageResults.filter((r) => r.severity === 'fail').length}</b>missing on staging</div>
</div>
<p class="sub">Every same-site image in live post/page content and srcset, every featured image${INCLUDE_MEDIA ? ', and every file in the media library' : ''}, requested from staging at the same path. Only problems are listed${imageResults.length ? '' : ''}.</p>
<table><thead><tr><th>Result</th><th>Path</th><th>Found as</th><th>Used by</th><th>Staging</th><th>Live</th><th>Issues</th></tr></thead><tbody>
${imageRows || '<tr><td colspan="7">No problems.</td></tr>'}
</tbody></table>
<h2>URLs (${results.length})</h2>
<table><thead><tr><th>Result</th><th>Type</th><th>Path</th><th>Live</th><th>Staging</th><th>Title</th><th>Issues</th></tr></thead>
<tbody>
${rows}
</tbody></table>
<script>
  document.querySelectorAll('.filters input').forEach((cb) => cb.addEventListener('change', () => {
    document.querySelectorAll('tbody tr.' + cb.dataset.s).forEach((tr) => { tr.style.display = cb.checked ? '' : 'none'; });
  }));
</script>
</body></html>`;

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, html);
writeFileSync(OUT.replace(/\.html$/, '.json'), JSON.stringify({ content: contentResults, images: imageResults, urls: results.map(({ live, staging, ...r }) => ({ ...r, live: { status: live.status, title: live.title, chain: live.chain }, staging: { status: staging.status, title: staging.title, chain: staging.chain } })) }, null, 1));
console.log(`\nURLs: ${count('ok')} match, ${count('warn')} warnings, ${count('fail')} mismatches.`);
console.log(`Content: ${contentResults.filter((r) => r.severity === 'ok').length} same, ${contentResults.filter((r) => r.severity === 'warn').length} warnings, ${contentResults.filter((r) => r.severity === 'fail').length} mismatches.`);
console.log(`Images: ${imageResults.filter((r) => r.severity === 'ok').length} present, ${imageResults.filter((r) => r.severity === 'warn').length} broken on live too, ${imageResults.filter((r) => r.severity === 'fail').length} missing on staging.`);
console.log(`Report: ${OUT}`);
process.exitCode = count('fail') || contentResults.some((r) => r.severity === 'fail') || imageResults.some((r) => r.severity === 'fail') ? 1 : 0;
