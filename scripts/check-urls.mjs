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

// ---------------------------------------------------------------- Collect URLs
async function restAll(type, fields = 'link,title,name') {
  const items = [];
  for (let page = 1; page < 200; page++) {
    const r = await get(`${LIVE}/wp-json/wp/v2/${type}?per_page=100&page=${page}&_fields=${fields}`, { json: true });
    if (r.status !== 200) break;
    let data;
    try { data = JSON.parse(r.body); } catch { break; }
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
  h1 { font-size: 22px; margin: 0 0 4px; } .meta { color: #6e7781; margin-bottom: 20px; }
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
<div class="cards">
  <div class="card ok"><b>${count('ok')}</b>match</div>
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
writeFileSync(OUT.replace(/\.html$/, '.json'), JSON.stringify(results.map(({ live, staging, ...r }) => ({ ...r, live: { status: live.status, title: live.title, chain: live.chain }, staging: { status: staging.status, title: staging.title, chain: staging.chain } })), null, 1));
console.log(`\nDone: ${count('ok')} match, ${count('warn')} warnings, ${count('fail')} mismatches.`);
console.log(`Report: ${OUT}`);
process.exitCode = count('fail') ? 1 : 0;
