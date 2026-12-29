#!/usr/bin/env node
/* ==========================================================================
   GitHub Actions 每日自动同步 Google Scholar 个人主页官方引用数据。
   - 直接请求 Scholar 档案页（主域名 + 区域域名回退），浏览器风格请求头。
   - 仅在确认页面含官方统计表 (gsc_rsb_st) 与论文列表 (gsc_a_tr)、且无验证码时，
     调用 import-scholar-html.cjs 更新 assets/js/citations.json。
   - 若被 Google 验证码拦截，退出码为 0、保留现有 citations.json 不动，不影响部署。
   ========================================================================== */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const USER_ID = 'JxoxK20AAAAJ';
const DOMAINS = [
  'scholar.google.com',
  'scholar.google.com.hk',
  'scholar.google.co.jp',
  'scholar.google.ca',
  'scholar.google.de',
  'scholar.google.co.uk'
];

async function fetchWithTimeout(url, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.8',
        'Cache-Control': 'no-cache'
      }
    });
    return { status: res.status, url: res.url, html: await res.text() };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  for (const d of DOMAINS) {
    const url = `https://${d}/citations?user=${USER_ID}&hl=en&pagesize=100`;
    try {
      const r = await fetchWithTimeout(url, 25000);
      const isProfile = r.html.includes('id="gsc_rsb_st"') && r.html.includes('class="gsc_a_tr"');
      const isBlocked = /sorry\.index|unusual traffic|recaptcha|Our systems have detected/i.test(r.html) || r.url.includes('/sorry/');
      console.log(`${d}: HTTP ${r.status}, profile=${isProfile}, blocked=${isBlocked}, bytes=${r.html.length}`);
      if (r.status === 200 && isProfile && !isBlocked) {
        const tmp = path.join(os.tmpdir(), `scholar-profile-${Date.now()}.html`);
        fs.writeFileSync(tmp, r.html, 'utf8');
        execFileSync('node', [path.join(__dirname, 'import-scholar-html.cjs'), tmp], { stdio: 'inherit' });
        fs.unlinkSync(tmp);
        return;
      }
    } catch (e) {
      console.log(`${d}: error ${e.message}`);
    }
    await new Promise(resolve => setTimeout(resolve, 4000));
  }
  console.log('All Scholar endpoints blocked or unavailable this run; keeping previous citations.json unchanged.');
}

main();
