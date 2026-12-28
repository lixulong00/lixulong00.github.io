#!/usr/bin/env node
/* ==========================================================================
   从 OpenAlex 官方 API 抓取本站论文的被引次数与逐年引用分布，
   生成 assets/js/citations.json（供逐篇「被引 X 次」标签与 Scholar 风格统计图使用）
   --------------------------------------------------------------------------
   - 无第三方依赖，Node 18+ 内置 fetch（含限流重试与单篇降级重查）
   - 有 DOI 的走批量 filter=doi:...；未命中的用标题检索 + 标题校验
   - 只统计本站 data.js 中已确认的论文，绝不使用作者档案聚合（同名消歧不可靠）
   - 防倒退保护：任何一篇本次抓取失败时，保留上一份 citations.json 中该篇旧数据
     （count 与 yearly 一并保留），绝不把部分失败的结果覆盖成 null
   - 由 .github/workflows/deploy.yml 在每次部署 / 每天定时调用并自动提交
   - h-index / i10-index / Since YYYY（近五年滚动窗口）由 counts_by_year 精确计算
   ========================================================================== */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'assets/js/data.js');
const OUT = path.join(ROOT, 'assets/js/citations.json');
const MAILTO = 'lixulong@tyut.edu.cn';           // OpenAlex polite pool
const API = 'https://api.openalex.org/works';
const SELECT = 'id,doi,title,cited_by_count,counts_by_year,publication_year';
const CHART_YEARS = 5;                            // 柱状图展示最近 5 个自然年

global.window = {};
require(DATA);
const pubs = window.SITE_DATA.publications;

let prevData = null;
try {
  if (fs.existsSync(OUT)) prevData = JSON.parse(fs.readFileSync(OUT, 'utf8'));
} catch (e) {
  console.warn('Could not parse existing citations.json for fallback:', e.message);
}
const prevPapers = (prevData && prevData.papers) || {};

function detailText(p) {
  const d = p.detail;
  if (!d) return '';
  if (typeof d === 'string') return d;
  return [d.en, d.zh].filter(Boolean).join(' ');
}
function extractDoi(p) {
  const m = detailText(p).match(/DOI\s*(10\.\d{4,9}\/[^\s,·'"）)]+)/i);
  return m ? m[1].replace(/[.)]+$/, '') : null;
}
function cleanDoi(d) {
  return String(d || '').replace(/^https?:\/\/doi\.org\//i, '').toLowerCase();
}
function norm(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9一-龥]+/g, '');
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
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function get(url, maxAttempts) {
  maxAttempts = maxAttempts || 5;
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': 'academic-homepage/1.0 (mailto:' + MAILTO + ')' }
      });
      if (r.ok) return await r.json();
      lastErr = new Error('HTTP ' + r.status);
      if (r.status !== 429 && r.status < 500) throw lastErr; // 非限流 4xx 不重试
    } catch (e) {
      lastErr = e;
    }
    if (attempt < maxAttempts) {
      const waitMs = Math.min(45000, 4000 * Math.pow(2, attempt - 1));
      console.warn(`  retry ${attempt}/${maxAttempts - 1} after ${lastErr.message}, wait ${waitMs}ms`);
      await sleep(waitMs);
    }
  }
  throw lastErr || new Error('fetch failed');
}

function applyWork(v, w) {
  v.count = w.cited_by_count ?? null;
  v.openalex = w.id;
  v.doi = v.doi || cleanDoi(w.doi) || null;
  v.yearly = w.counts_by_year || [];
}

function restorePrev(rank, v) {
  const pv = prevPapers[rank];
  if (!pv || typeof pv.count !== 'number') return false;
  // 仅在标题一致时复用旧值，避免 data.js 重排 rank 后串数据
  if (pv.title && !titleMatch(pv.title, v.title)) return false;
  v.count = pv.count;
  v.openalex = pv.openalex || null;
  v.doi = v.doi || pv.doi || null;
  v.yearly = pv.yearly || [];
  v.retained = true;
  return true;
}

function hIndex(counts) {
  const s = counts.slice().sort((a, b) => b - a);
  let h = 0;
  for (let i = 0; i < s.length; i++) { if (s[i] >= i + 1) h = i + 1; else break; }
  return h;
}

async function main() {
  // 若当前 citations.json 已切换为 Google Scholar 口径，不自动用 OpenAlex 覆盖
  if (prevData && prevData.source === 'Google Scholar') {
    console.log('citations.json is sourced from Google Scholar (imported from saved profile HTML). Skipping OpenAlex auto-refresh.');
    return;
  }

  const byRank = {};
  pubs.forEach(p => {
    const isCn = (p.tags || []).some(t => t.kind === 'cn');
    byRank[p.rank] = {
      doi: extractDoi(p),
      title: p.title.en,
      altTitle: isCn ? p.title.zh : null,
      count: null,
      openalex: null,
      yearly: null
    };
  });

  // 1) 批量 DOI 查询（每批 15 个，降低单批失败波及面）
  const doiEntries = Object.entries(byRank).filter(([, v]) => v.doi);
  console.log('DOI lookups:', doiEntries.length, '| title lookups:', pubs.length - doiEntries.length);
  for (let i = 0; i < doiEntries.length; i += 15) {
    const chunk = doiEntries.slice(i, i + 15);
    const filter = 'doi:' + chunk.map(([, v]) => cleanDoi(v.doi)).join('|');
    try {
      const d = await get(`${API}?filter=${encodeURIComponent(filter)}&per-page=50&select=${SELECT}&mailto=${MAILTO}`);
      const map = new Map((d.results || []).map(w => [cleanDoi(w.doi), w]));
      chunk.forEach(([rank, v]) => {
        const w = map.get(cleanDoi(v.doi));
        if (w) applyWork(v, w);
      });
    } catch (e) { console.warn('  DOI batch failed (will fallback):', e.message); }
    await sleep(400);
  }

  // 1b) 批量未命中的 DOI 逐篇降级查询（避免整批限流失败导致大量 null）
  for (const [rank, v] of doiEntries) {
    if (v.count !== null) continue;
    try {
      const filter = 'doi:' + cleanDoi(v.doi);
      const d = await get(`${API}?filter=${encodeURIComponent(filter)}&per-page=5&select=${SELECT}&mailto=${MAILTO}`, 3);
      if (d.results && d.results.length) applyWork(v, d.results[0]);
    } catch (e) { console.warn('  single DOI lookup failed rank ' + rank + ':', e.message); }
    await sleep(350);
  }

  // 2) 无 DOI / 未命中者用标题检索，并做严格标题校验避免误匹配
  for (const [rank, v] of Object.entries(byRank)) {
    if (v.count !== null) continue;
    try {
      let hit = null;
      for (const t of [v.title, v.altTitle].filter(Boolean)) {
        let d = await get(`${API}?filter=title.search:${encodeURIComponent(t)}&per-page=5&select=${SELECT}&mailto=${MAILTO}`, 3);
        hit = (d.results || []).find(w => titleMatch(t, w.title));
        if (!hit) {
          d = await get(`${API}?search=${encodeURIComponent(t)}&per-page=5&select=${SELECT}&mailto=${MAILTO}`, 3);
          hit = (d.results || []).find(w => titleMatch(t, w.title));
        }
        if (hit) break;
        await sleep(300);
      }
      if (hit) applyWork(v, hit);
    } catch (e) { console.warn('  title lookup failed rank ' + rank + ':', e.message); }
    await sleep(350);
  }

  // 2b) 防倒退保护：仍无数据的论文回退到上一份 citations.json 的旧值（含 yearly）
  let retainedCount = 0;
  for (const [rank, v] of Object.entries(byRank)) {
    if (v.count === null && restorePrev(rank, v)) retainedCount++;
    delete v.altTitle;
  }

  const vals = Object.values(byRank);
  const matched = vals.filter(v => v.count !== null).length;
  if (matched === 0) {
    console.warn('No matches at all; keeping existing citations.json untouched.');
    if (prevData) fs.writeFileSync(OUT, JSON.stringify(prevData, null, 2) + '\n');
    return;
  }

  // 3) 计算 Scholar 风格统计：Citations / h-index / i10-index（All 与近五年 Since YYYY）
  const nowYear = new Date().getUTCFullYear();
  const sinceYear = nowYear - 5;   // 与 Google Scholar 的 5 年滚动口径一致（2026 年对应 Since 2021）
  const totals = [];
  const sinceCounts = [];
  const allYearly = {};
  for (const v of vals) {
    if (v.count === null) continue;
    totals.push(v.count);
    let sc = 0;
    const ymap = {};
    (v.yearly || []).forEach(c => {
      if (typeof c.year === 'number') {
        ymap[c.year] = (ymap[c.year] || 0) + (c.cited_by_count || 0);
        allYearly[c.year] = (allYearly[c.year] || 0) + (c.cited_by_count || 0);
      }
    });
    for (let y = sinceYear; y <= nowYear; y++) sc += (ymap[y] || 0);
    sinceCounts.push(sc);
  }
  const byYear = {};
  for (let y = nowYear - CHART_YEARS + 1; y <= nowYear; y++) byYear[y] = allYearly[y] || 0;

  const totalCitations = totals.reduce((s, n) => s + n, 0);
  const stats = {
    sinceYear: sinceYear,
    citations: totalCitations,
    citationsSince: sinceCounts.reduce((s, n) => s + n, 0),
    hIndex: hIndex(totals),
    hIndexSince: hIndex(sinceCounts),
    i10Index: totals.filter(n => n >= 10).length,
    i10IndexSince: sinceCounts.filter(n => n >= 10).length,
    byYear: byYear
  };

  const out = {
    updated: new Date().toISOString().slice(0, 10),
    source: 'OpenAlex',
    sourceUrl: 'https://openalex.org/',
    total: pubs.length,
    matched: matched,
    totalCitations: totalCitations,
    stats: stats,
    papers: byRank
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
  console.log(`matched ${matched}/${pubs.length} (retained from previous: ${retainedCount}), citations=${stats.citations} (Since ${sinceYear}: ${stats.citationsSince}), h=${stats.hIndex} (Since: ${stats.hIndexSince}), i10=${stats.i10Index} (Since: ${stats.i10IndexSince})`);
  console.log('byYear:', JSON.stringify(byYear));
  const miss = Object.entries(byRank).filter(([, v]) => v.count === null).map(([r]) => r);
  if (miss.length) console.log('unmatched ranks:', miss.join(', '));
}

main().catch(e => { console.error('Fatal:', e); process.exitCode = 1; });
