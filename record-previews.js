// Records a short, clean, auto-scrolling video of each live site -> previews/<name>.mp4
//
// Setup (once):   npm i playwright && npx playwright install chromium
// Run:            node record-previews.js
// mp4 conversion + trimming needs ffmpeg installed.
//
// How cookie banners / popups are handled (3 layers):
//  1. A first "prep" visit (not recorded) clicks the accept / close buttons, and the saved
//     cookies/localStorage are reused for the recording, so most banners never appear.
//  2. Inside the recorded page, CSS hides known banner / chat-widget selectors and a small script
//     keeps removing fixed popups (cookie text, modals, overlays, chat bubbles) and unlocks scrolling.
//  3. The loading part of the recording is trimmed off, so the video starts on a clean page.

const { chromium } = require('playwright');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const SITES = {
  damas:    'https://damas.peterkostandy.com',
  mhbouzo:  'https://mhbouzo-transport.de',
  alkhaled: 'https://alkhaledfurniture.com',
  coffee:   'https://coffeeshop.gt.tc',
};

const OUT = path.join(__dirname, 'previews');
const TMP = path.join(__dirname, '.recording-tmp');
const SIZE = { width: 1280, height: 800 };
const SPEED = 220;        // px per second
const MAX_SCROLL = 3500;  // px
const HOLD = 0.6;         // seconds shown before the scroll starts

// Buttons to click (exact selectors of popular cookie / popup plugins)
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
  '#usercentrics-root >>> button[data-testid="uc-accept-all-button"]',
  '#complianz .cmplz-accept',
  '.pum-close', '.popmake-close', '.mfp-close', '.modal-close', '.popup-close',
  '.elementor-popup-modal .dialog-close-button',
  '[data-dismiss="modal"]', 'button[aria-label="Close" i]', 'button[aria-label="Schließen" i]',
];

// Buttons recognised by their text (EN / DE / AR)
const ACCEPT_RE = /^\s*(accept( all)?( cookies)?|allow( all)?( cookies)?|i agree|agree( & close)?|ok(ay)?|got it|alle akzeptieren|alles akzeptieren|akzeptieren|zustimmen|einverstanden|verstanden|alle zulassen|موافق|أوافق|قبول|قبول الكل)\s*$/i;

// Runs INSIDE the page (serialized by Playwright, so it must not use outer variables)
function cleanerInPage() {
  const KEY = /cookie|consent|gdpr|cmplz|onetrust|cookiebot|cc-window|cc-banner|cc_banner|privacy-banner|popup|pop-up|pum-|modal|backdrop|lightbox|newsletter|subscribe|tidio|livechat|live-chat|chat-widget|whatsapp|intercom|crisp|tawk|notification-bar|announcement/i;
  const TEXT = /cookie|cookies|consent|datenschutz|privacy|akzeptieren|accept all|كوكيز|ملفات تعريف الارتباط/i;
  const CSS =
    '::-webkit-scrollbar{display:none!important}html{scrollbar-width:none!important}' +
    '#onetrust-consent-sdk,#CybotCookiebotDialog,.cmplz-cookiebanner,#cookie-law-info-bar,#cookie-notice,' +
    '.cc-window,.cookie-notice,.cookie-banner,#tidio-chat,#tidio-chat-iframe,iframe[id*="tidio" i],' +
    '.pum-overlay,.pum-container,.mfp-bg,.mfp-wrap{display:none!important}';

  function inject() {
    if (document.getElementById('__preview_clean_css')) return;
    const root = document.head || document.documentElement;
    if (!root) return;
    const st = document.createElement('style');
    st.id = '__preview_clean_css';
    st.textContent = CSS;
    root.appendChild(st);
  }

  function hide(el) { el.style.setProperty('display', 'none', 'important'); }

  function clean() {
    try {
      inject();
      if (!document.body) return;
      const vh = window.innerHeight;
      document.querySelectorAll('div,section,aside,iframe,dialog,form,ul').forEach(el => {
        if (el.dataset.__cleaned) return;
        const cs = getComputedStyle(el);
        if (cs.display === 'none') return;
        if (cs.position !== 'fixed' && cs.position !== 'sticky') return;
        if (el.matches('header,nav') || el.closest('header,nav')) return;
        const meta = (el.id || '') + ' ' + (typeof el.className === 'string' ? el.className : '') + ' ' +
                     (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '');
        const txt = (el.innerText || '').slice(0, 800);
        const byName = KEY.test(meta);
        const byText = txt.length > 0 && txt.length < 700 && TEXT.test(txt);
        if (byName || byText) { el.dataset.__cleaned = '1'; hide(el); }
      });
      // unlock scroll if a popup froze the page
      const b = document.body, h = document.documentElement;
      if (h.scrollHeight > vh * 1.2) {
        [h, b].forEach(n => {
          if (getComputedStyle(n).overflowY === 'hidden') n.style.setProperty('overflow-y', 'auto', 'important');
        });
        if (getComputedStyle(b).position === 'fixed') b.style.setProperty('position', 'static', 'important');
      }
    } catch (e) {}
  }

  document.addEventListener('DOMContentLoaded', clean);
  window.addEventListener('load', clean);
  setInterval(clean, 300);
  try { clean(); } catch (e) {}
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

function hasFfmpeg() {
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; }
  catch { return false; }
}

(async () => {
  const ffmpeg = hasFfmpeg();
  if (!ffmpeg) console.log('ffmpeg not found: videos will be saved as .webm without trimming.');
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();

  for (const [name, url] of Object.entries(SITES)) {
    console.log('\n' + name, url);
    fs.rmSync(TMP, { recursive: true, force: true });

    // 1) Prep visit (not recorded): accept cookies / close popups, keep the session state
    const prep = await browser.newContext({ viewport: SIZE });
    const prepPage = await prep.newPage();
    await prep.addInitScript(cleanerInPage);
    try { await prepPage.goto(url, { waitUntil: 'networkidle', timeout: 45000 }); }
    catch (e) { console.log('  prep: slow page, continuing'); }
    await prepPage.waitForTimeout(2500);
    await dismiss(prepPage);
    const state = await prep.storageState();
    await prep.close();

    // 2) Recorded visit with the saved state + the in-page cleaner
    const ctx = await browser.newContext({
      viewport: SIZE,
      storageState: state,
      recordVideo: { dir: TMP, size: SIZE },
    });
    await ctx.addInitScript(cleanerInPage);
    const page = await ctx.newPage();
    const t0 = Date.now();

    try { await page.goto(url, { waitUntil: 'networkidle', timeout: 45000 }); }
    catch (e) { console.log('  slow page, continuing'); }
    await page.waitForTimeout(2500);   // give delayed popups time to appear and get cleaned
    await dismiss(page);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(800);

    const startAt = Math.max(0, (Date.now() - t0) / 1000 - HOLD);  // trim the loading part

    await page.evaluate(({ speed, max, vh }) => new Promise(resolve => {
      const limit = Math.max(0, Math.min(document.documentElement.scrollHeight - vh, max));
      const start = performance.now();
      (function step(now) {
        const y = Math.min(limit, ((now - start) / 1000) * speed);
        window.scrollTo(0, y);
        if (y < limit) requestAnimationFrame(step); else setTimeout(resolve, 900);
      })(start);
    }), { speed: SPEED, max: MAX_SCROLL, vh: SIZE.height });

    const video = page.video();
    await ctx.close();                 // finalizes the .webm
    const webm = await video.path();

    if (ffmpeg) {
      const mp4 = path.join(OUT, name + '.mp4');
      execFileSync('ffmpeg', [
        '-y', '-ss', startAt.toFixed(2), '-i', webm, '-an',
        '-vf', 'scale=960:-2', '-r', '24',
        '-c:v', 'libx264', '-crf', '30', '-preset', 'veryfast',
        '-pix_fmt', 'yuv420p', '-movflags', '+faststart', mp4,
      ], { stdio: 'ignore' });
      console.log('  saved', mp4);
    } else {
      const dest = path.join(OUT, name + '.webm');
      fs.copyFileSync(webm, dest);
      console.log('  saved', dest, '(rename data-video paths in index.html to .webm)');
    }
  }

  await browser.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log('\nDone.');
})();
