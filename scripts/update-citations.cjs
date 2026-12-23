#!/usr/bin/env node
/* ==========================================================================
   从 OpenAlex 官方 API 抓取本站论文的被引次数，生成 assets/js/citations.json
   --------------------------------------------------------------------------
   - 无第三方依赖，Node 18+ 内置 fetch
   - 有 DOI 的走批量 filter=doi:...；没有 DOI 的用标题检索 + 标题校验
   - 只统计本站 data.js 中已确认的论文，绝不使用作者档案聚合（消歧不可靠）
   - 由 .github/workflows/deploy.yml 在每次部署/每周定时调用
   ========================================================================== */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'assets/js/data.js');
const OUT = path.join(ROOT, 'assets/js/citations.json');
const MAILTO = 'lixulong@tyut.edu.cn';           // OpenAlex polite pool
const API = 'https://api.openalex.org/works';
const SELECT = 'id,doi,title,cited_by_count,publication_year';

global.window = {};
require(DATA);
const pubs = window.SITE_DATA.publications;

function detailText(p) {
  const d = p.detail;
  if (!d) return '';
  if (typeof d === 'string') return d;
  return [d.en, d.zh].filter(Boolean).join(' ');
}
function extractDoi(p) {
  const m = detailText(p).match(/DOI\s+([^\s,·'"]+)/i);
  return m ? m[1].replace(/[.)]+$/, '') : null;
}
function cleanDoi(d) {
  return String(d || '').replace(/^https?:\/\/doi\.org\//i, '').toLowerCase();
}
function norm(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
}
function lev(a, b) {
  const m = a.length, n = b.length;
  if (!m || !n) return Math.max(m, n);
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  let cur = new Array(n + 1);
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    const t = prev; prev = cur; cur = t;
  }
  return prev[n];
}
function titleMatch(a, b) {
  const x = norm(a), y = norm(b);
  if (!x || !y) return false;
  if (x === y || x.includes(y) || y.includes(x)) return true;
  return 1 - lev(x, y) / Math.max(x.length, y.length) > 0.88;
}
async function get(url) {
  const r = await fetch(url, {
    headers: { 'User-Agent': 'academic-homepage/1.0 (mailto:' + MAILTO + ')' }
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  const byRank = {};
  pubs.forEach(p => {
    byRank[p.rank] = { doi: extractDoi(p), title: p.title.en, count: null, openalex: null };
  });

  // 1) 批量 DOI 查询（每批 25 个）
  const doiEntries = Object.entries(byRank).filter(([, v]) => v.doi);
  console.log('DOI lookups:', doiEntries.length, '| title lookups:', pubs.length - doiEntries.length);
  for (let i = 0; i < doiEntries.length; i += 25) {
    const chunk = doiEntries.slice(i, i + 25);
    const filter = 'doi:' + chunk.map(([, v]) => cleanDoi(v.doi)).join('|');
    try {
      const d = await get(`${API}?filter=${filter}&per-page=50&select=${SELECT}&mailto=${MAILTO}`);
      const map = new Map((d.results || []).map(w => [cleanDoi(w.doi), w]));
      chunk.forEach(([rank, v]) => {
        const w = map.get(cleanDoi(v.doi));
        if (w) { v.count = w.cited_by_count ?? null; v.openalex = w.id; }
      });
    } catch (e) { console.warn('  DOI batch failed:', e.message); }
    await sleep(200);
  }

  // 2) 无 DOI / 未命中者用标题检索，并做严格标题校验避免误匹配
  for (const [rank, v] of Object.entries(byRank)) {
    if (v.count !== null) continue;
    try {
      let d = await get(`${API}?filter=title.search:${encodeURIComponent(v.title)}&per-page=5&select=${SELECT}&mailto=${MAILTO}`);
      let hit = (d.results || []).find(w => titleMatch(v.title, w.title));
      if (!hit) {
        d = await get(`${API}?search=${encodeURIComponent(v.title)}&per-page=5&select=${SELECT}&mailto=${MAILTO}`);
        hit = (d.results || []).find(w => titleMatch(v.title, w.title));
      }
      if (hit) {
        v.count = hit.cited_by_count ?? null;
        v.openalex = hit.id;
        v.doi = v.doi || cleanDoi(hit.doi) || null;
      }
    } catch (e) { console.warn('  title lookup failed rank ' + rank + ':', e.message); }
    await sleep(200);
  }

  const matched = Object.values(byRank).filter(v => v.count !== null).length;
  if (matched === 0 && fs.existsSync(OUT)) {
    console.warn('No matches at all; keeping existing citations.json untouched.');
    return;
  }
  const totalCitations = Object.values(byRank).reduce((s, v) => s + (v.count || 0), 0);
  const out = {
    updated: new Date().toISOString().slice(0, 10),
    source: 'OpenAlex',
    sourceUrl: 'https://openalex.org/',
    total: pubs.length,
    matched: matched,
    totalCitations: totalCitations,
    papers: byRank
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
  console.log(`matched ${matched}/${pubs.length}, cumulative citations ${totalCitations} -> ${OUT}`);
  const miss = Object.entries(byRank).filter(([, v]) => v.count === null).map(([r]) => r);
  if (miss.length) console.log('unmatched ranks:', miss.join(', '));
}

main().catch(e => { console.error('Fatal:', e); process.exitCode = 1; });
