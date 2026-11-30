// Records a short, clean, auto-scrolling video of each live site -> previews/<name>.webm
//
// Setup (once):   npm i playwright && npx playwright install chromium
// Run all:        node record-previews.js
// Run some:       node record-previews.js damas coffee
//
// Optional environment variables:
//   HEADED=1          show a real browser window (lets you tick a "verify you are human" box once by hand)
//   CHROME=1          use your installed Google Chrome instead of Playwright's Chromium
//   PREVIEW_TOKEN=xyz send the header "x-preview-token: xyz" with every request, so your site/CDN can
//                     let the recorder through its bot check (add that exception on the site side)
//
// Needs ffmpeg (with libvpx-vp9) for webm conversion, trimming and the blank-video check.
//
// What it does per site:
//  1. PREP visit (not recorded): waits out any human-verification page, accepts cookies, closes popups,
//     and saves the cookies (including a passed verification) for the recording.
//  2. RECORDED visit: waits for the page, force-loads lazy images, does a fast WARM-UP scroll so lazy
//     content and reveal-on-scroll sections are already loaded, jumps back to the top, then the video shows:
//       a) the WHOLE page scrolling top to bottom (max 20s, faster on long pages),
//       b) a smooth scroll back to the top,
//       c) SECTION BY SECTION: it stops on each section for ~1.4s (max 6 sections, evenly picked).
//     Everything before (a) is trimmed from the final video. Total is kept under 40s.
//  3. CHECK: the finished video is scanned for blank/white frames. A blank result is retried once and,
//     if it is still blank, is NOT saved as the preview (saved as previews/_check-<name>.webm instead).

const { chromium } = require('playwright');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const SITES = {
  damas:    'https://damas.peterkostandy.com',
  mhbouzo:  'https://mhbouzo-transport.de',
  alkhaled: 'https://alkhaledfurniture.com',
  coffee:   'https://coffeeshop.gt.tc',
  rawaa:    'https://rawaagebaeudereinigung.peterkostandy.com/',
};

const HEADED = process.env.HEADED === '1';
const USE_CHROME = process.env.CHROME === '1';
const TOKEN = process.env.PREVIEW_TOKEN || '';

// Command line:
//   node record-previews.js                      -> all sites
//   node record-previews.js damas coffee         -> only these
//   node record-previews.js damas=http://localhost/damas   -> record this URL instead (e.g. your local copy
//                                                   of the site, which has no human-verification page)
//   node record-previews.js --file damas=C:\\videos\\damas-screen.webm
//                                                -> no browser: turn your own screen recording into
//                                                   previews/damas.webm (trimmed + compressed)
//   TRIM_START=3 TRIM_END=20 (seconds) can be set to cut your screen recording.
const ONLY = [];
const URL_OVERRIDE = {};
const FILE_INPUT = {};
{
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--file' && a[i + 1]) {
      const [n, ...rest] = a[++i].split('=');
      FILE_INPUT[n] = rest.join('=');
      ONLY.push(n);
    } else if (a[i].includes('=')) {
      const [n, ...rest] = a[i].split('=');
      URL_OVERRIDE[n] = rest.join('=');
      ONLY.push(n);
    } else ONLY.push(a[i]);
  }
}

const OUT = path.join(__dirname, 'previews');
const TMP = path.join(__dirname, '.recording-tmp');
const SIZE = { width: 1440, height: 960 };   // 3:2, the same shape as the preview box in index.html
const OUT_W = 960, OUT_H = 640;              // final video size (3:2)
const MAX_SECONDS = 40;                      // hard limit for every video
// WebM (VP9), no audio, 24fps, cropped/scaled to exactly OUT_W x OUT_H, max MAX_SECONDS
const WEBM_ARGS = ['-an', '-t', String(MAX_SECONDS),
  '-vf', 'scale=' + OUT_W + ':' + OUT_H + ':force_original_aspect_ratio=increase,crop=' + OUT_W + ':' + OUT_H,
  '-r', '24', '-c:v', 'libvpx-vp9', '-crf', '36', '-b:v', '0', '-row-mt', '1',
  '-deadline', 'good', '-cpu-used', '4'];
const SPEED = 220;          // slowest speed (px/s) of the full-page pass; faster on long pages
const FULL_MAX_SEC = 20;    // the full-page pass never takes longer than this
const SECTION_MAX = 6;      // max number of section stops (evenly picked if the page has more)
const SECTION_HOLD_MS = 1400; // pause on each section
const MAX_SCROLL = 20000;   // px, how far the (unrecorded) warm-up scroll goes
const HOLD = 0.6;           // seconds shown before the scroll starts
const CHALLENGE_WAIT = HEADED ? 120000 : 45000;  // max wait for a human-verification page
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

// Buttons to click (selectors of popular cookie / popup plugins)
const CLICK_SELECTORS = [
  '#onetrust-accept-btn-handler',
  '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll',
  '#CybotCookiebotDialogBodyButtonAccept',
  '.cmplz-accept', '.cmplz-btn.cmplz-accept',
  '#cookie_action_close_header', '.cli_action_button', '#wt-cli-accept-all-btn',
  '#cookie-notice .cn-set-cookie', '#cn-accept-cookie',
  '.cc-allow', '.cc-dismiss', '.cc-btn.cc-allow',
  '.moove-gdpr-infobar-allow-all',
  '.borlabs-cookie-accept, ._brlbs-btn-accept-all',
  '.pum-close', '.popmake-close', '.mfp-close', '.modal-close', '.popup-close',
  '.elementor-popup-modal .dialog-close-button',
  '[data-dismiss="modal"]', 'button[aria-label="Close" i]', 'button[aria-label="Schließen" i]',
];

// Buttons recognised by their text (EN / DE / AR)
const ACCEPT_RE = /^\s*(accept( all)?( cookies)?|allow( all)?( cookies)?|i agree|agree( & close)?|ok(ay)?|got it|alle akzeptieren|alles akzeptieren|akzeptieren|zustimmen|einverstanden|verstanden|alle zulassen|موافق|أوافق|قبول|قبول الكل)\s*$/i;

// Titles / short texts of "are you human?" interstitial pages
const CHALLENGE_RE = /just a moment|checking your browser|attention required|verify(ing)? (that )?you are (a )?human|are you (a )?human|security check|ddos protection|bot verification|one more step/i;

// Runs INSIDE the page (serialized by Playwright, so it must not use outer variables)
function cleanerInPage() {
  const KEY = /cookie|consent|gdpr|cmplz|onetrust|cookiebot|cc-window|cc-banner|cc_banner|privacy-banner|popup|pop-up|pum-|modal|backdrop|lightbox|newsletter|subscribe|tidio|livechat|live-chat|chat-widget|whatsapp|intercom|crisp|tawk|notification-bar|announcement/i;
  const TEXT = /cookie|cookies|consent|datenschutz|privacy|akzeptieren|accept all|كوكيز|ملفات تعريف الارتباط/i;
  const CSS =
    '::-webkit-scrollbar{display:none!important}html{scrollbar-width:none!important}' +
    '*{scroll-behavior:auto!important;scroll-snap-type:none!important;scroll-snap-align:none!important;scroll-snap-stop:normal!important}' +
    '#onetrust-consent-sdk,#CybotCookiebotDialog,.cmplz-cookiebanner,#cookie-law-info-bar,#cookie-notice,' +
    '.cc-window,.cookie-notice,.cookie-banner,#tidio-chat,#tidio-chat-iframe,iframe[id*="tidio" i],' +
    '.pum-overlay,.pum-container,.mfp-bg,.mfp-wrap{display:none!important}';
  // Only a handful of candidates are inspected (cheap), never every node on the page.
  const SEL = '[id*="cookie" i],[class*="cookie" i],[id*="consent" i],[class*="consent" i],[id*="gdpr" i],[class*="gdpr" i],' +
    '[id*="popup" i],[class*="popup" i],[id*="modal" i],[class*="modal" i],[class*="overlay" i],[class*="newsletter" i],' +
    '[id*="chat" i],[class*="chat" i],[id*="whatsapp" i],[class*="whatsapp" i],[class*="announcement" i]';
  let hiddenAny = false;

  // The element that really scrolls: null = the normal window scroll, otherwise an inner container
  // (pages with body{overflow:hidden} + a 100vh scrolling wrapper).
  window.__getScroller = function () {
    const vh = window.innerHeight;
    const de = document.scrollingElement || document.documentElement;
    if (de.scrollHeight > vh + 100) return null;
    let best = null, bestH = vh + 100, n = 0;
    for (const el of document.querySelectorAll('*')) {
      if (++n > 4000) break;
      if (el.clientHeight < vh * 0.8 || el.scrollHeight <= bestH) continue;
      if (/(auto|scroll)/.test(getComputedStyle(el).overflowY)) { best = el; bestH = el.scrollHeight; }
    }
    return best;
  };

  function inject() {
    if (document.getElementById('__preview_clean_css')) return;
    const root = document.head || document.documentElement;
    if (!root) return;
    const st = document.createElement('style');
    st.id = '__preview_clean_css';
    st.textContent = CSS;
    root.appendChild(st);
  }

  function check(el) {
    if (!el || el.nodeType !== 1 || el.dataset.__cleaned) return;
    if (el.matches('html,body,header,nav') || el.closest('header,nav')) return;
    const cs = getComputedStyle(el);
    if (cs.display === 'none') return;
    if (cs.position !== 'fixed' && cs.position !== 'sticky') return;
    const meta = (el.id || '') + ' ' + (typeof el.className === 'string' ? el.className : '') + ' ' +
                 (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '');
    const txt = (el.innerText || '').slice(0, 800);
    if (KEY.test(meta) || (txt.length > 0 && txt.length < 700 && TEXT.test(txt))) {
      el.dataset.__cleaned = '1';
      el.style.setProperty('display', 'none', 'important');
      hiddenAny = true;
    }
  }

  function eagerImages() {
    document.querySelectorAll('img').forEach(img => {
      try {
        if (img.loading === 'lazy') img.loading = 'eager';
        const ds = img.getAttribute('data-src') || img.getAttribute('data-lazy-src');
        if (ds && (!img.getAttribute('src') || img.getAttribute('src').startsWith('data:'))) img.src = ds;
        const dss = img.getAttribute('data-srcset') || img.getAttribute('data-lazy-srcset');
        if (dss && !img.getAttribute('srcset')) img.srcset = dss;
      } catch (e) {}
    });
  }

  function clean() {
    try {
      inject();
      if (!document.body) return;
      eagerImages();
      document.querySelectorAll(SEL).forEach(check);
      document.querySelectorAll('body > *, body > * > *').forEach(check);
      if (hiddenAny || document.readyState === 'complete') {
        // a popup / preloader may have frozen scrolling: unlock it
        const b = document.body, h = document.documentElement;
        [h, b].forEach(n => {
          if (getComputedStyle(n).overflowY === 'hidden' && (hiddenAny || h.scrollHeight > window.innerHeight * 1.2)) {
            n.style.setProperty('overflow-y', 'auto', 'important');
          }
        });
        if (hiddenAny && getComputedStyle(b).position === 'fixed') b.style.setProperty('position', 'static', 'important');
      }
    } catch (e) {}
  }

  document.addEventListener('DOMContentLoaded', clean);
  window.addEventListener('load', clean);
  setInterval(clean, 1000);
  try { clean(); } catch (e) {}
}

function contextOptions() {
  const o = { viewport: SIZE, userAgent: UA };
  if (TOKEN) o.extraHTTPHeaders = { 'x-preview-token': TOKEN };
  return o;
}

async function dismiss(page) {
  for (let round = 0; round < 2; round++) {
    for (const sel of CLICK_SELECTORS) {
      try {
        const el = page.locator(sel).first();
        if (await el.isVisible()) await el.click({ timeout: 1500 });
      } catch {}
    }
    try {
      const btn = page
        .locator('button, a, [role="button"], input[type="button"], input[type="submit"]')
        .filter({ hasText: ACCEPT_RE })
        .first();
      if (await btn.isVisible()) await btn.click({ timeout: 1500 });
    } catch {}
    await page.waitForTimeout(600);
  }
}

// ---- human-verification page ("Just a moment...", "Verify you are human", ...) ----
async function isChallenge(page) {
  try {
    if (CHALLENGE_RE.test(await page.title())) return true;
    return await page.evaluate(src => {
      const rx = new RegExp(src, 'i');
      const text = ((document.body && document.body.innerText) || '').trim();
      if (document.querySelector('#challenge-form, #challenge-running, #cf-challenge-running, .cf-browser-verification')) return true;
      return text.length < 1200 && rx.test(text);   // short page that talks about verification
    }, CHALLENGE_RE.source);
  } catch { return false; }
}

async function waitForChallenge(page, label) {
  if (!(await isChallenge(page))) return;
  console.log('  ' + label + ': human-verification page detected, waiting up to ' + CHALLENGE_WAIT / 1000 + 's' +
    (HEADED ? ' (tick the box in the browser window if it asks)' : '') + ' ...');
  const end = Date.now() + CHALLENGE_WAIT;
  while (Date.now() < end) {
    await page.waitForTimeout(1000);
    if (!(await isChallenge(page))) {
      await page.waitForLoadState('load').catch(() => {});
      return;
    }
  }
  throw new Error('human verification page did not clear');
}

async function load(page, url) {
  try { await page.goto(url, { waitUntil: 'load', timeout: 60000 }); }
  catch (e) { console.log('  slow page, continuing'); }
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
}

// Fast scroll through the part we will record so lazy images / reveal-on-scroll sections load first
async function warmUp(page) {
  await page.evaluate(async ({ max }) => {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const sc = window.__getScroller ? window.__getScroller() : null;
    const vh = sc ? sc.clientHeight : window.innerHeight;
    const total = () => sc ? sc.scrollHeight : Math.max(document.documentElement.scrollHeight, document.body.scrollHeight);
    const set = v => { if (sc) sc.scrollTop = v; else window.scrollTo(0, v); };
    let y = 0;
    for (let i = 0; i < 40; i++) {
      const limit = Math.min(Math.max(0, total() - vh), max);
      if (y >= limit) break;
      y = Math.min(limit, y + vh * 0.6);
      set(y);
      await sleep(400);
    }
    try { await document.fonts.ready; } catch (e) {}
  }, { max: MAX_SCROLL });
  // wait (up to 20s) until the images that are on the page have finished loading
  await page.waitForFunction(
    () => Array.from(document.images).every(i => i.complete),
    null, { timeout: 20000 }
  ).catch(() => {});
  await page.evaluate(() => {
    const sc = window.__getScroller ? window.__getScroller() : null;
    if (sc) sc.scrollTop = 0; else window.scrollTo(0, 0);
  });
}

// Uses ffmpeg from your PATH, or the one installed by:  npm i ffmpeg-static
let FFMPEG = 'ffmpeg';
function hasFfmpeg() {
  try { execFileSync(FFMPEG, ['-version'], { stdio: 'ignore' }); return true; } catch {}
  try {
    const bundled = require('ffmpeg-static');
    if (bundled) {
      execFileSync(bundled, ['-version'], { stdio: 'ignore' });
      FFMPEG = bundled;
      return true;
    }
  } catch {}
  return false;
}

// Share of sampled frames that are (almost) blank white + longest blank run, in samples (2 per second)
function blankStats(file) {
  try {
    const out = execFileSync(FFMPEG, [
      '-v', 'error', '-i', file,
      '-vf', 'fps=2,signalstats,metadata=print:key=lavfi.signalstats.YMIN:file=-',
      '-f', 'null', '-',
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 26 });
    const vals = [...out.matchAll(/lavfi\.signalstats\.YMIN=(\d+(?:\.\d+)?)/g)].map(m => +m[1]);
    if (!vals.length) return null;
    let run = 0, longest = 0, blank = 0;
    for (const v of vals) {
      if (v >= 225) { blank++; run++; longest = Math.max(longest, run); } else run = 0;
    }
    return { ratio: blank / vals.length, longest };
  } catch { return null; }
}

async function prepVisit(browser, url) {
  const ctx = await browser.newContext(contextOptions());
  try {
    await ctx.addInitScript(cleanerInPage);
    const page = await ctx.newPage();
    await load(page, url);
    await waitForChallenge(page, 'prep');
    await page.waitForTimeout(2500);
    await dismiss(page);
    return await ctx.storageState();
  } finally {
    await ctx.close();
  }
}

async function recordOnce(browser, url, state, extra) {
  fs.rmSync(TMP, { recursive: true, force: true });
  const ctx = await browser.newContext({
    ...contextOptions(),
    storageState: state,
    recordVideo: { dir: TMP, size: SIZE },
  });
  let page, startAt = 0, error = null, scrollable = true, blocked = false, info = '';
  try {
    await ctx.addInitScript(cleanerInPage);
    page = await ctx.newPage();
    await page.exposeFunction('__wheel', dy => page.mouse.wheel(0, Math.round(dy)));   // used only if code-scrolling is blocked
    const t0 = Date.now();

    await load(page, url);
    await waitForChallenge(page, 'recording');
    await page.waitForTimeout(2500 + extra);       // delayed popups appear (and get cleaned)
    await dismiss(page);
    await warmUp(page);                            // lazy content + reveal animations
    await page.waitForTimeout(1200 + extra);

    startAt = Math.max(0, (Date.now() - t0) / 1000 - HOLD);   // everything before this gets trimmed

    // Recorded part:  1) whole page, top to bottom   2) back to the top   3) section by section
    await page.mouse.move(SIZE.width / 2, SIZE.height / 2);
    const res = await page.evaluate(async (o) => {
      const sleep = ms => new Promise(res => setTimeout(res, ms));
      const frame = () => new Promise(res => requestAnimationFrame(res));
      const scEl = window.__getScroller ? window.__getScroller() : null;   // null = normal window scrolling
      const vh = scEl ? scEl.clientHeight : window.innerHeight;
      const vw = window.innerWidth;
      const total = () => scEl ? scEl.scrollHeight : Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0);
      const origin = () => scEl ? scEl.getBoundingClientRect().top : 0;
      const getY = () => scEl ? scEl.scrollTop : window.scrollY;
      const nativeSet = v => { if (scEl) scEl.scrollTop = v; else window.scrollTo(0, v); };
      const limit = Math.max(0, total() - vh);
      const scName = scEl ? (scEl.tagName.toLowerCase() + (scEl.id ? '#' + scEl.id : '')) : 'window';
      if (limit < 100) {
        await sleep(3000);
        return { status: 'short', info: 'page is not scrollable (height ' + total() + 'px, view ' + vh + 'px)' };
      }

      // Can code scroll this page? Some pages block it (scroll-snap, locks, custom scrolling): then use the mouse wheel.
      nativeSet(300); await sleep(300);
      const useWheel = Math.abs(getY() - 300) > 60;
      nativeSet(0); await sleep(200);
      const setY = async v => {
        if (!useWheel) { nativeSet(v); return; }
        const d = v - getY();
        if (Math.abs(d) >= 1) await window.__wheel(d);
      };

      const ease = t => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
      const goTo = async (to, ms) => {                      // smooth ease-in-out move
        const from = getY(), t0 = performance.now();
        for (;;) {
          const t = Math.min(1, (performance.now() - t0) / ms);
          await setY(from + (to - from) * ease(t));
          if (t >= 1) break;
          await frame();
        }
      };
      const linear = async (to, speed) => {                 // constant-speed move
        const from = getY(), dist = Math.abs(to - from), dir = Math.sign(to - from), t0 = performance.now();
        for (;;) {
          const d = Math.min(dist, ((performance.now() - t0) / 1000) * speed);
          await setY(from + dir * d);
          if (d >= dist) break;
          await frame();
        }
      };

      // 1) the whole page, top to bottom (faster on long pages so it never exceeds FULL_MAX_SEC)
      await linear(limit, Math.max(o.speed, limit / o.fullMaxSec));
      await sleep(700);
      const reached = getY();
      if (reached < limit * 0.5) {
        return { status: 'blocked', info: 'scroll did not move (' + (useWheel ? 'mouse wheel' : 'code') + ', scroller=' + scName +
                 ', reached ' + Math.round(reached) + ' of ' + limit + 'px)' };
      }

      // 2) back to the top
      await goTo(0, 1100);
      await sleep(600);

      // 3) section by section
      let off = 0;   // height of a fixed/sticky top bar, so a section is not hidden under it
      document.querySelectorAll('header, nav, [class*="header" i], [class*="navbar" i], [id*="header" i], [id*="nav" i]').forEach(el => {
        const cs = getComputedStyle(el), r = el.getBoundingClientRect();
        if ((cs.position === 'fixed' || cs.position === 'sticky') && r.top <= 2 && r.width >= vw * 0.6 && r.height < vh * 0.3) {
          off = Math.max(off, r.bottom);
        }
      });
      const vis = el => {
        const cs = getComputedStyle(el), r = el.getBoundingClientRect();
        return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.position !== 'fixed' && r.height > 1 &&
               !/^(SCRIPT|STYLE|LINK|NOSCRIPT)$/.test(el.tagName);
      };
      // find the element whose children are the page sections (skip single full-page wrappers)
      let root = scEl || document.body;
      for (let i = 0; i < 6; i++) {
        const kids = [...root.children].filter(vis);
        if (kids.filter(k => k.getBoundingClientRect().height >= vh * 0.35).length >= 3) break;
        const big = kids.find(k => k.getBoundingClientRect().height > total() * 0.8);
        if (!big) break;
        root = big;
      }
      let ys = [...root.children].filter(vis)
        .filter(k => k.getBoundingClientRect().height >= vh * 0.35)
        .map(k => Math.round(k.getBoundingClientRect().top - origin() + getY() - off))
        .filter(y => y > 40 && y <= limit + 5);
      // fallback: no clear sections -> step down one screen at a time
      if (ys.length < 2) { ys = []; for (let y = vh * 0.9; y < limit; y += vh * 0.9) ys.push(Math.round(y)); }
      // drop stops that are too close to the previous one
      const stops = [0];
      ys.sort((a, b) => a - b).forEach(y => { if (y - stops[stops.length - 1] >= vh * 0.4) stops.push(y); });
      // too many sections -> pick evenly
      let pick = stops;
      if (stops.length > o.maxStops) {
        pick = [];
        for (let i = 0; i < o.maxStops; i++) pick.push(stops[Math.round(i * (stops.length - 1) / (o.maxStops - 1))]);
      }
      for (let i = 0; i < pick.length; i++) {
        if (i > 0) {
          const dist = Math.abs(pick[i] - getY());
          await goTo(Math.min(limit, Math.max(0, pick[i])), Math.min(1300, Math.max(700, (dist / 1100) * 1000)));
        }
        await sleep(o.holdMs);
      }
      await sleep(400);
      return { status: 'ok', info: (useWheel ? 'scrolled with mouse wheel' : 'scrolled with code') + ', scroller=' + scName +
               ', page ' + (limit + vh) + 'px, ' + pick.length + ' section stops' };
    }, { speed: SPEED, fullMaxSec: FULL_MAX_SEC, maxStops: SECTION_MAX, holdMs: SECTION_HOLD_MS });
    scrollable = res.status !== 'short';
    blocked = res.status === 'blocked';
    info = res.info;
  } catch (e) {
    error = e;
  }
  const video = page ? page.video() : null;
  await ctx.close();                               // finalizes the .webm
  if (error) throw error;
  return { webm: await video.path(), startAt, scrollable, blocked, info };
}

(async () => {
  const ffmpeg = hasFfmpeg();
  if (!ffmpeg) console.log('ffmpeg not found (install it, or run: npm i ffmpeg-static): no trimming / size limit / blank check. Videos will be saved as .webm.');
  fs.mkdirSync(OUT, { recursive: true });

  const launch = { headless: !HEADED, args: ['--disable-blink-features=AutomationControlled'] };
  if (USE_CHROME) launch.channel = 'chrome';
  const browser = await chromium.launch(launch);

  const names = [...new Set([...Object.keys(SITES), ...Object.keys(URL_OVERRIDE), ...Object.keys(FILE_INPUT)])].filter(n => !ONLY.length || ONLY.includes(n));
  const report = {};

  for (const name of names) {
    const url = URL_OVERRIDE[name] || SITES[name];
    console.log('\n' + name, FILE_INPUT[name] || url);

    if (FILE_INPUT[name]) {
      try {
        if (!ffmpeg) throw new Error('ffmpeg is required for --file');
        const out = path.join(OUT, name + '.webm');
        const args = ['-y'];
        if (process.env.TRIM_START) args.push('-ss', process.env.TRIM_START);
        args.push('-i', FILE_INPUT[name]);
        if (process.env.TRIM_END) args.push('-to', String(+process.env.TRIM_END - (+process.env.TRIM_START || 0)));
        args.push(...WEBM_ARGS, out);
        execFileSync(FFMPEG, args, { stdio: 'ignore' });
        report[name] = 'OK from your file -> ' + out;
      } catch (e) { report[name] = 'SKIPPED: ' + e.message; }
      console.log('  ->', report[name]);
      continue;
    }

    try {
      const state = await prepVisit(browser, url);

      let result = null, stats = null, tmpMp4 = path.join(OUT, '_tmp-' + name + '.webm');
      for (let attempt = 1; attempt <= 2; attempt++) {
        const extra = attempt === 1 ? 0 : 6000;
        if (attempt === 2) console.log('  video looks blank, retrying with longer waits ...');
        result = await recordOnce(browser, url, state, extra);
        console.log('  ' + result.info);
        if (result.blocked) break;

        if (!ffmpeg) break;
        const startAt = Math.min(result.startAt, 120);
        execFileSync(FFMPEG, ['-y', '-ss', startAt.toFixed(2), '-i', result.webm, ...WEBM_ARGS, tmpMp4], { stdio: 'ignore' });
        stats = blankStats(tmpMp4);
        const bad = stats && (stats.ratio >= 0.25 || stats.longest >= 6);
        if (!bad) break;
      }

      if (!ffmpeg) {
        const dest = path.join(OUT, name + '.webm');
        fs.copyFileSync(result.webm, dest);
        report[name] = 'saved ' + dest + ' (raw recording: not trimmed, not size-limited, not checked)';
        continue;
      }

      const bad = result.blocked || (stats && (stats.ratio >= 0.25 || stats.longest >= 6));
      if (bad) {
        const check = path.join(OUT, '_check-' + name + '.webm');
        fs.renameSync(tmpMp4, check);
        report[name] = result.blocked
          ? 'DID NOT SCROLL - NOT used (' + result.info + '). Look at ' + check
          : 'BLANK (' + Math.round(stats.ratio * 100) + '% white frames) - NOT used. Look at ' + check;
      } else {
        fs.renameSync(tmpMp4, path.join(OUT, name + '.webm'));
        report[name] = 'OK' + (result.scrollable ? '' : ' (warning: page was not scrollable, video is static)');
      }
    } catch (e) {
      report[name] = 'SKIPPED: ' + e.message;
      try { fs.rmSync(path.join(OUT, '_tmp-' + name + '.webm'), { force: true }); } catch {}
    }
    console.log('  ->', report[name]);
  }

  await browser.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log('\n=== Summary ===');
  for (const [n, r] of Object.entries(report)) console.log(n.padEnd(10), r);
})();
