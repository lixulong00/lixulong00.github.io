#!/usr/bin/env node
/* ==========================================================================
   从本人浏览器保存的 Google Scholar 个人主页 HTML 导入官方引用数据，
   生成 assets/js/citations.json（source: 'Google Scholar'）。
   用法：node scripts/import-scholar-html.cjs /path/to/scholar-profile.html
   --------------------------------------------------------------------------
   - 浏览器打开 https://scholar.google.com/citations?user=JxoxK20AAAAJ&hl=zh-CN&pagesize=100
   - Cmd+S / Ctrl+S 保存为「网页，全部」或「仅 HTML」（不要存 mhtml）
   - 自动按标题匹配本站 30 篇论文，提取每篇 Cited by / 被引用次数
   - 解析档案自身的总被引、h-index、i10-index 和逐年引用柱状图
   ========================================================================== */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'assets/js/data.js');
const OUT = path.join(ROOT, 'assets/js/citations.json');

global.window = {};
require(DATA);
const pubs = window.SITE_DATA.publications;
let prevData = {};
try { prevData = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch (e) {}
const prevPapers = prevData.papers || {};

function decodeEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
}
function stripTags(html) {
  return decodeEntities(String(html || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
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
function simScore(a, b) {
  const x = norm(a), y = norm(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.includes(y) || y.includes(x)) return Math.min(x.length, y.length) / Math.max(x.length, y.length) * 0.98 + 0.01;
  return 1 - lev(x, y) / Math.max(x.length, y.length);
}
function hIndex(counts) {
  const s = counts.slice().sort((a, b) => b - a);
  let h = 0;
  for (let i = 0; i < s.length; i++) { if (s[i] >= i + 1) h = i + 1; else break; }
  return h;
}

function parseScholarHtml(html) {
  if (/unusual traffic|Sorry\.\.\.|captcha/i.test(html) && !/gsc_a_tr/.test(html)) {
    throw new Error('该 HTML 是 Google 的验证码页面，不是论文档案页。请在浏览器中通过验证、正常看到论文列表后再保存。');
  }
  // 1) 论文条目行
  const rows = [];
  const trRe = /<tr[^>]*class="[^"]*gsc_a_tr[^"]*"[^>]*>([\s\S]*?)<\/tr>/gi;
  let m;
  while ((m = trRe.exec(html))) {
    const block = m[1];
    const titleM = block.match(/class="[^"]*gsc_a_at[^"]*"[^>]*>([\s\S]*?)<\/a>/i) ||
                   block.match(/<a[^>]*>([\s\S]*?)<\/a>/i);
    const hrefM = block.match(/href="([^"]*citation_for_view=[^"]*)"/i);
    const cTd = block.match(/<td[^>]*class="[^"]*gsc_a_c[^"]*"[^>]*>([\s\S]*?)<\/td>/i);
    const yTd = block.match(/<td[^>]*class="[^"]*gsc_a_y[^"]*"[^>]*>([\s\S]*?)<\/td>/i);
    const title = titleM ? stripTags(titleM[1]) : '';
    const countText = cTd ? stripTags(cTd[1]).replace(/[^\d]/g, '') : '';
    let link = hrefM ? decodeEntities(hrefM[1]) : '';
    if (link.startsWith('/')) link = 'https://scholar.google.com' + link;
    rows.push({
      title,
      count: countText ? parseInt(countText, 10) : 0,
      year: yTd ? (stripTags(yTd[1]).match(/\d{4}/) || [null])[0] : null,
      link: link || null
    });
  }

  // 2) 档案统计表（6 个数字依次为 Citations All/Since、h-index All/Since、i10-index All/Since）
  let profileStats = null;
  const stM = html.match(/<table[^>]*id="gsc_rsb_st"[^>]*>([\s\S]*?)<\/table>/i);
  if (stM) {
    const nums = [];
    const nRe = /class="[^"]*gsc_rsb_std[^"]*"[^>]*>([\s\S]*?)<\/td>/gi;
    let nm;
    while ((nm = nRe.exec(stM[1]))) nums.push(parseInt(stripTags(nm[1]).replace(/[^\d]/g, '') || '0', 10));
    if (nums.length >= 6) {
      profileStats = {
        citations: nums[0], citationsSince: nums[1],
        hIndex: nums[2], hIndexSince: nums[3],
        i10Index: nums[4], i10IndexSince: nums[5]
      };
    }
  }

  // 3) 逐年引用柱状图：横轴年份在 span.gsc_g_t，柱顶数值在 span.gsc_g_al，按顺序一一对应
  const byYear = {};
  const yrRe = /class="[^"]*gsc_g_t[^"]*"[^>]*>\s*(\d{4})\s*<\/span>/g;
  const alRe = /class="[^"]*gsc_g_al[^"]*"[^>]*>\s*(\d{1,6})\s*<\/span>/g;
  const yrs = [], als = [];
  let m2;
  while ((m2 = yrRe.exec(html))) yrs.push(parseInt(m2[1], 10));
  while ((m2 = alRe.exec(html))) als.push(parseInt(m2[1], 10));
  yrs.forEach((y, i) => { if (als[i] !== undefined) byYear[y] = als[i]; });
  return { rows, profileStats, byYear };
}

// 个别论文在 Scholar 档案中登记的题名与本站译名差异较大，按 rank 配置别名确保稳定匹配
const SCHOLAR_ALIASES = {
  19: ['UAV spatiotemporal crowdsourcing resource allocation based on deep reinforcement learning']
};

function main() {
  const file = process.argv[2];
  if (!file || !fs.existsSync(file)) {
    console.error('Usage: node scripts/import-scholar-html.cjs <scholar-profile.html>');
    process.exit(1);
  }
  const html = fs.readFileSync(file, 'utf8');
  const parsed = parseScholarHtml(html);
  if (!parsed.profileStats || parsed.rows.length === 0) {
    console.error('Invalid Scholar profile HTML (missing profile stats or article rows); keeping previous citations.json.');
    process.exit(1);
  }
  console.log(`Parsed ${parsed.rows.length} rows from Scholar HTML. Profile stats:`, JSON.stringify(parsed.profileStats), 'byYear:', JSON.stringify(parsed.byYear));

  const byRank = {};
  let matched = 0;
  const unmatchedRanks = [];
  const usedRowIdx = new Set();
  const matchedRowTitles = new Set();
  pubs.forEach(p => {
    const prev = prevPapers[p.rank] || {};
    let best = null, bestScore = 0, bestIdx = -1, secondScore = 0;
    for (let i = 0; i < parsed.rows.length; i++) {
      if (usedRowIdx.has(i)) continue;
      const r = parsed.rows[i];
      const aliases = SCHOLAR_ALIASES[p.rank] || [];
      const s = Math.max(
        simScore(p.title.en, r.title),
        simScore(p.title.zh, r.title),
        ...aliases.map(a => simScore(a, r.title))
      );
      if (s > bestScore) { secondScore = bestScore; bestScore = s; best = r; bestIdx = i; }
      else if (s > secondScore) { secondScore = s; }
    }
    let count = null, link = null, fromProfile = false, rowTitle = null;
    if (best && bestScore >= 0.86) {
      usedRowIdx.add(bestIdx);
      matchedRowTitles.add(best.title);
      count = best.count;
      link = best.link;
      fromProfile = true;
      rowTitle = best.title;
      matched++;
    } else {
      unmatchedRanks.push(`${p.rank}(best=${bestScore.toFixed(2)}:${best ? best.title.slice(0, 40) : '-'})`);
      // 未认领进档案的论文：保留此前已核实的 Google Scholar 逐篇检索引用数
      if (prevData.source === 'Google Scholar' && prev.count !== null && prev.count !== undefined) {
        count = prev.count;
        link = prev.link || null;
      }
    }
    byRank[p.rank] = {
      doi: prev.doi || null,
      title: p.title.en,
      count: count,
      link: link,
      fromProfile: fromProfile,
      openalexCount: prev.openalexCount !== undefined ? prev.openalexCount : (prevData.source !== 'Google Scholar' ? prev.count : null),
      yearly: prev.yearly || []
    };
    if (count !== null) {
      byRank[p.rank]._rowTitle = rowTitle || p.title.en; // 临时输出核对用，写文件前删除
    }
  });

  const counts = Object.values(byRank).filter(v => v.count !== null).map(v => v.count);
  const totalCitations = counts.reduce((s, n) => s + n, 0);
  const nowYear = new Date().getFullYear();
  const sinceYear = nowYear - 5;
  const ps = parsed.profileStats;
  const st = {
    sinceYear: sinceYear,
    citations: ps ? ps.citations : totalCitations,
    citationsSince: ps ? ps.citationsSince : totalCitations,
    hIndex: ps ? ps.hIndex : hIndex(counts),
    hIndexSince: ps ? ps.hIndexSince : hIndex(counts),
    i10Index: ps ? ps.i10Index : counts.filter(n => n >= 10).length,
    i10IndexSince: ps ? ps.i10IndexSince : counts.filter(n => n >= 10).length,
    byYear: Object.keys(parsed.byYear).length
      ? parsed.byYear
      : (prevData.stats && prevData.stats.byYear) || {}
  };

  Object.values(byRank).forEach(v => { delete v._rowTitle; });
  const localDate = new Date().toLocaleDateString('sv-SE');
  const out = {
    updated: localDate,
    source: 'Google Scholar',
    sourceUrl: 'https://scholar.google.com/citations?user=JxoxK20AAAAJ',
    partial: false,
    profilePaperCount: parsed.rows.length,
    total: pubs.length,
    matched: matched,
    totalCitations: st.citations,
    stats: st,
    profileStats: parsed.profileStats,
    papers: byRank
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
  console.log(`Matched ${matched}/${pubs.length} papers. Sum of matched citations=${totalCitations}, h=${st.hIndex}, i10=${st.i10Index}`);
  if (unmatchedRanks.length) console.log('Unmatched homepage ranks:\n  ' + unmatchedRanks.join('\n  '));
}

if (require.main === module) main();
module.exports = { parseScholarHtml };
