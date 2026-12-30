#!/usr/bin/env node
// can-they-pay: looks for signs that a site or a project is still wired to test payments.
// No dependencies, Node 18 or newer. It never opens .env files and never prints a key.

import { realpathSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PROVIDERS = [['stripe.com', 'Stripe'], ['polar.sh', 'Polar'], ['whop.com', 'Whop'], ['paddle.com', 'Paddle'], ['paddle.io', 'Paddle'], ['paypal.com', 'PayPal'], ['paypal.me', 'PayPal']];
const UA = 'can-they-pay/0.1';
const BUY = /\b(buy|checkout|check out|subscribe|upgrade|purchase|pre-?order|pay now|order now)\b|\$\s?\d/i;
const BUY_PATH = /\b(buy|checkout|subscribe|upgrade|purchase|pay)\b/i;
const MORE_PAGES = /\b(pric|plans?\b|buy|checkout|upgrade|subscribe|order|shop|store|pay\b)/i;
const NEVER_VISIT = /unsubscribe|log-?out|sign-?out|delete|remove|cancel/i;
const WORDS = /\b(?:test mode|sandbox mode|no real money|payments? (?:are|is) (?:still )?(?:in )?(?:sandbox|test|pretend))\b|4242[ -]?4242[ -]?4242[ -]?4242/gi;

// Where does this address lead, and is it a test address? Null when it is not a payment provider's.
export function classifyLink(raw, base) {
  let u;
  try { u = new URL(raw, base); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  const host = u.hostname.toLowerCase();
  const found = PROVIDERS.find(([d]) => host === d || host.endsWith('.' + d));
  const session = u.pathname.match(/\/cs_(test|live)_/); // Stripe checkout, also on your own domain
  if (!found && !session) return null;
  const provider = found ? found[1] : 'Stripe';
  const sandboxHost = Boolean(found) && host.split('.').some(l => l === 'sandbox' || l.startsWith('sandbox-'));
  const test = sandboxHost || (provider === 'Stripe' && ((/^(buy|checkout|donate|billing)\./.test(host) && /\/test_/.test(u.pathname)) || session?.[1] === 'test'));
  const isApi = /(^|\.)(sandbox-)?api(-m)?\./.test(host);
  const checkout = Boolean(session) || (u.pathname.length > 1 && (isApi
    ? /polar_cl_|polar_c_|\/redirect$/.test(u.pathname)
    : /^(buy|checkout|donate)\./.test(host) || /checkout|\/c\/pay\/|\/hsc_/i.test(u.pathname)
      || (provider === 'PayPal' && (host.endsWith('paypal.me') || /\/ncp\/|webscr|paypalme/i.test(u.pathname)))));
  const short = u.pathname.length > 18 ? u.pathname.slice(0, 18) + '…' : u.pathname;
  return { provider, mode: test ? 'test' : 'live', checkout, shown: u.host + short };
}

// Keys written into text. `shown` is only ever the prefix.
export function findKeys(text, { paddle = false } = {}) {
  const out = [];
  const each = (re, make) => { for (const m of text.matchAll(re)) out.push(make(m)); };
  each(/(?<![A-Za-z0-9_])(pk|sk|rk)_(test|live)_[A-Za-z0-9]{16,}/g,
    m => ({ provider: 'Stripe', name: 'Stripe or Paystack', mode: m[2], secret: m[1] !== 'pk', shown: `${m[1]}_${m[2]}_…` }));
  each(/(?<![A-Za-z0-9_])whsec_[A-Za-z0-9]{24,}/g, () => ({ provider: 'Stripe', name: 'Stripe webhook', secret: true, shown: 'whsec_…' }));
  each(/(?<![A-Za-z0-9_])pdl_(sdbx|live)_[A-Za-z0-9_]{16,}/g,
    m => ({ provider: 'Paddle', name: 'Paddle API', mode: m[1] === 'sdbx' ? 'test' : 'live', secret: true, shown: `pdl_${m[1]}_…` }));
  each(/(?<![A-Za-z0-9_])polar_oat_[A-Za-z0-9]{16,}/g, () => ({ provider: 'Polar', name: 'Polar access', secret: true, shown: 'polar_oat_…' }));
  // "test_..." is an ordinary word in code, so it only counts as a Paddle token on a site that loads Paddle.
  if (paddle) each(/(?<![A-Za-z0-9_])(test|live)_[A-Za-z0-9]{20,}/g,
    m => ({ provider: 'Paddle', name: 'Paddle client', mode: m[1], secret: false, shown: `${m[1]}_…` }));
  return out;
}

const urlsIn = text => text.replace(/\\\//g, '/').match(/https?:\/\/[^\s"'`<>\\)]+/g) || [];

function collector() {
  const items = [];
  const seen = new Set();
  return {
    items,
    add(level, title, where, shown = '') {
      const key = [level, title, where, shown].join('|');
      if (!seen.has(key)) { seen.add(key); items.push({ level, title, where, shown }); }
    },
  };
}

// ---------- live site ----------

const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? (m[1] ?? m[2] ?? m[3]).replace(/&amp;/g, '&') : null;
};

const visibleText = html => html
  .replace(/<!--[\s\S]*?-->/g, ' ')
  .replace(/<(script|style|template|noscript)\b[\s\S]*?<\/\1>/gi, ' ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ')
  .replace(/\s+/g, ' ');

async function hop(url, origin, depth = 0) {
  const res = await fetch(url, { redirect: 'manual', headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) });
  const to = res.status >= 300 && res.status < 400 && res.headers.get('location');
  if (to) {
    const next = new URL(to, url);
    if (depth >= 5 || (origin && next.origin !== origin)) return { url, external: next.href };
    return hop(next.href, origin, depth + 1);
  }
  if (!res.ok) return { url, status: res.status };
  return { url, text: (await res.text()).slice(0, 4_000_000) };
}

export async function checkSite(start, { render } = {}) {
  const report = collector();
  const notSeen = [];
  const address = /^https?:\/\//i.test(start) ? start : 'https://' + start;
  if (classifyLink(address)?.checkout) return { error: `${address} is a checkout address. Use "link" for it, or give your own site` };
  let first;
  try { first = await hop(address); } catch (e) { return { error: `Could not open ${address}: ${e.cause?.code || e.cause?.message || e.name}` }; }
  if (!first.text) return { error: `Could not read ${address}: ${first.status ? 'HTTP ' + first.status : 'it redirects elsewhere'}. If the site blocks automated visits, check it in your own browser.` };
  const origin = new URL(first.url).origin;

  const pages = [first];
  const queue = [];
  const redirects = [];
  const links = []; // every link, form and frame address, with the page it was on
  const scripts = new Map(); // same-site script address -> page it was on
  const code = []; // { text, where }
  const words = []; // { text, where }
  const visited = new Set([first.url]);
  const otherScripts = new Set();
  let paddle = false;

  const readHtml = (html, where) => {
    words.push({ text: visibleText(html), where });
    const markup = html.replace(/<!--[\s\S]*?-->/g, ' ');
    for (const m of markup.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
      if (m[1].trim()) code.push({ text: m[1], where, script: true });
    }
    for (const m of markup.matchAll(/<script\b[^>]*>/gi)) {
      const src = attr(m[0], 'src');
      if (!src) continue;
      const u = new URL(src, where);
      if (/(^|\.)paddle\.com$/.test(u.hostname)) paddle = true;
      if (u.origin === origin) scripts.set(u.href, where);
      else otherScripts.add(u.href);
    }
    const tags = markup.replace(/<script\b[\s\S]*?<\/script>/gi, ' ');
    for (const m of tags.matchAll(/<(a|form|iframe)\b[^>]*>/gi)) {
      const href = attr(m[0], m[1].toLowerCase() === 'a' ? 'href' : m[1].toLowerCase() === 'form' ? 'action' : 'src');
      const after = m[1].toLowerCase() === 'a' ? tags.slice(m.index + m[0].length, m.index + m[0].length + 300).split(/<\/a>/i)[0] : '';
      const label = visibleText(after).trim().slice(0, 60);
      if (BUY.test(label) && (href === null || href === '' || href === '#' || /^javascript:/i.test(href))) {
        report.add('check', `"${label}" has no address. A script may open it, so click it yourself`, where);
      }
      if (!href || href.startsWith('#') || /^(javascript|mailto|tel|data):/i.test(href)) continue;
      let url;
      try { url = new URL(href, where); } catch { continue; }
      links.push({ url: url.href, where });
      if (url.origin !== origin || NEVER_VISIT.test(url.pathname + url.search)) continue;
      url.hash = '';
      if (MORE_PAGES.test(url.pathname) || BUY.test(label)) queue.push(url.href);
      if (BUY_PATH.test(url.pathname) || BUY.test(label)) redirects.push(url.href);
    }
    code.push({ text: (tags.match(/<[^>]*>/g) || []).join('\n'), where });
    for (const m of tags.matchAll(/environment\s*=\s*["']sandbox["']/gi)) report.add('check', 'Page markup asks for the sandbox', where, m[0]);
  };

  readHtml(first.text, first.url);
  for (let i = 0; i < queue.length && pages.length < 5; i += 1) {
    if (visited.has(queue[i])) continue;
    visited.add(queue[i]);
    try {
      const page = await hop(queue[i], origin);
      if (page.external) links.push({ url: page.external, where: page.url });
      else if (page.text) { pages.push(page); readHtml(page.text, page.url); }
    } catch { notSeen.push(`Could not open ${queue[i]}`); }
  }

  let followed = 0;
  for (const url of new Set(redirects)) {
    if (visited.has(url) || followed >= 4) continue;
    visited.add(url);
    followed += 1;
    try {
      const r = await hop(url, origin);
      if (r.external) links.push({ url: r.external, where: url });
    } catch { notSeen.push(`Could not open ${url}`); }
  }

  if (render) {
    for (const page of pages) {
      try { readHtml(await render(page.url), page.url); } catch (e) { notSeen.push(`Could not render ${page.url}: ${e.message}`); }
    }
  }

  let readScripts = 0;
  for (const [url, where] of [...scripts].slice(0, 30)) {
    try {
      const r = await hop(url, origin);
      if (r.text) { code.push({ text: r.text, where: url, script: true }); readScripts += 1; }
      else notSeen.push(`Could not read a script used on ${where}`);
    } catch { notSeen.push(`Could not read a script used on ${where}`); }
  }
  if (scripts.size > 30) notSeen.push(`${scripts.size - 30} of this site's scripts were over the limit of 30 and were not read`);
  if (otherScripts.size) notSeen.push(`${otherScripts.size} script(s) from other sites were not read`);
  notSeen.push('Code that only loads after a click');

  // A test link or key is certain, unless the very same script also holds a live one and picks between them.
  const signals = [];
  if (code.some(c => /Paddle\.(Initialize|Setup|Environment)/.test(c.text))) paddle = true;
  const linkSignal = (url, where) => {
    const c = classifyLink(url);
    if (c) signals.push({ kind: 'link', ...c, where });
  };
  for (const l of links) {
    linkSignal(l.url, l.where);
    for (const k of findKeys(l.url)) signals.push({ kind: 'key', ...k, where: l.where });
  }
  for (const c of code) {
    const from = signals.length;
    for (const url of urlsIn(c.text)) linkSignal(url, c.where);
    for (const k of findKeys(c.text, { paddle })) signals.push({ kind: 'key', ...k, where: c.where });
    if (!c.script) continue;
    const mine = signals.slice(from);
    const live = new Set(mine.filter(s => s.mode === 'live' && (s.kind === 'key' ? !s.secret : s.checkout)).map(s => s.provider));
    for (const s of mine) s.paired = live.has(s.provider);
  }
  for (const w of words) {
    // A key in the text people read is usually a documentation example.
    for (const k of findKeys(w.text, { paddle })) signals.push({ kind: 'key', ...k, where: w.where, prose: !k.secret });
    for (const m of w.text.matchAll(WORDS)) report.add('check', 'The page text mentions test payments', w.where, m[0]);
  }

  const level = s => (s.paired ? 'check' : 'fix');
  const both = s => (s.paired ? ' (the same script holds a live one, so confirm which one buyers get)' : '');
  for (const s of signals) {
    if (s.kind === 'key') {
      if (s.secret) report.add('fix', `Secret ${s.name} key is public. Replace it now in your dashboard`, s.where, s.shown);
      else if (s.mode === 'test') report.add(s.prose ? 'check' : level(s), s.prose ? `A ${s.name} test key is written in the page text` : `${s.name} test key in the live site${both(s)}`, s.where, s.shown);
      else report.add('live', `${s.name} live key`, s.where, s.shown);
    } else if (s.mode === 'test') {
      if (s.checkout) report.add(level(s), `${s.provider} test checkout address${both(s)}`, s.where, s.shown);
      else report.add('check', `${s.provider} sandbox address in the live site`, s.where, s.shown);
    } else if (s.checkout) {
      report.add('live', `${s.provider} live checkout address`, s.where, s.shown);
    }
  }

  const saw = signals.some(s => (s.kind === 'key' ? !s.prose : s.checkout || s.mode === 'test'));
  if (!signals.some(s => s.kind === 'link' && s.checkout)) {
    notSeen.push('No checkout address is written in these pages or scripts. If you take payments, a button or a server probably opens it: click Buy, then run "link" on the address you land on');
  }
  if (!render) notSeen.push('Text and buttons added by scripts after the page loads');
  notSeen.push('Your hosting settings, webhooks and payouts. Only a real payment proves money arrives');
  return { target: origin, read: `${pages.length} page(s) and ${readScripts} script(s)`, items: report.items, notSeen, saw };
}

// ---------- project folder ----------

const SKIP_DIRS = new Set(['node_modules', '.git', '.next', '.nuxt', '.svelte-kit', '.vercel', '.netlify', '.turbo', '.cache', 'dist', 'build', 'out', 'coverage', 'vendor', 'venv', '.venv', '__pycache__', '.claude', '.agents', '.cursor', '.codex', 'test', 'tests', '__tests__', '__mocks__', 'mocks', 'fixtures', 'examples', 'e2e', 'spec', 'cypress']);
const CODE = /\.(m?[jt]s|c[jt]s|[jt]sx|vue|svelte|astro|py|rb|php|go|java|kt|swift|dart|html|liquid|erb|json|ya?ml|toml)$/i;
const SKIP_FILES = /^\.env|\.(test|spec)\.|(^|-)lock\.(json|ya?ml)$|\.min\.js$/i;
const COMMENT = /^\s*(\/\/|#|\*|\/\*|<!--)/;
const SWITCH = /(?:environment|env|server|mode)["'`]?\s*[:=]\s*["'`]sandbox["'`]|\b[A-Z0-9_]*(?:SERVER|ENVIRONMENT|ENV|MODE)\s*[:=]\s*sandbox\b|Environment\.set\(\s*["'`]sandbox["'`]|\b\w*Environment\.(?:Sandbox|SANDBOX|sandbox)\b/;
const COMPARE = /[!=]==?\s*["'`]sandbox["'`]|["'`]sandbox["'`]\s*[!=]==?/;
const CONDITION = /\?|[!=]==?|\bif\b|\|\||&&|process\.env|import\.meta\.env|os\.environ|getenv|ENV\[/;
const FALLBACK = /(?:\|\||\?\?)\s*["'`]sandbox["'`]|\?\s*["'`]sandbox["'`]|\?[^?]*:\s*["'`]sandbox["'`]|(?:getenv|environ\.get)\([^)]*,\s*["'`]sandbox["'`]/;
const FLAG = /\b(?:sandbox|testMode|test_mode|isTest|isSandbox)\b["']?\s*[:=]\s*(?:true|True)\b/;
const PAYMENT_FILE = /stripe|polar|paddle|whop|paypal|paystack|checkout|payment/i;
const ENV_NAME = /(?:process\.env\.|import\.meta\.env\.|process\.env\[["']|os\.environ(?:\.get)?[[(]\s*["']|getenv\(\s*["']|ENV\[["'])([A-Z][A-Z0-9_]+)/g;
const PAYMENT_NAME = /STRIPE|POLAR|PADDLE|WHOP|PAYPAL|PAYSTACK|PAYMENT|CHECKOUT/;

export async function checkCode(root) {
  const report = collector();
  const envNames = new Set();
  let files = 0;
  let capped = false;
  let sawPayment = false;

  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) await walk(full); continue; }
      if (!entry.isFile() || SKIP_FILES.test(entry.name) || !CODE.test(entry.name)) continue;
      if (files >= 4000) { capped = true; return; }
      if ((await stat(full)).size > 600_000) continue;
      files += 1;
      scan(await readFile(full, 'utf8'), path.relative(root, full).replaceAll('\\', '/'));
    }
  }

  function scan(text, file) {
    const paymentFile = PAYMENT_FILE.test(file + text);
    if (urlsIn(text).some(u => classifyLink(u))) sawPayment = true;
    const liveHere = new Set(urlsIn(text).map(u => classifyLink(u)).filter(c => c?.mode === 'live').map(c => c.provider));
    text.split(/\r?\n/).forEach((line, i) => {
      const where = `${file}:${i + 1}`;
      for (const k of findKeys(line)) {
        sawPayment = true;
        if (k.secret) report.add('fix', `Secret ${k.name} key written into the code. Move it to your host's settings and replace it`, where, k.shown);
        else if (k.mode === 'test') report.add('fix', `${k.name} test key written into the code`, where, k.shown);
      }
      for (const m of line.matchAll(ENV_NAME)) if (PAYMENT_NAME.test(m[1])) envNames.add(m[1]);
      if (COMMENT.test(line)) return;
      const bare = line.replace(/\s\/\/.*$/, ''); // without a trailing comment
      const conditional = CONDITION.test(bare.replace(/https?:\/\/[^\s"'`]+/g, 'URL')); // a ? inside an address is not a condition
      for (const url of urlsIn(bare)) {
        const c = classifyLink(url);
        if (c?.mode !== 'test') continue;
        const sure = !conditional && (c.checkout || !liveHere.has(c.provider));
        report.add(sure ? 'fix' : 'check', sure ? `${c.provider} ${c.checkout ? 'test checkout address' : 'sandbox address with no live alternative'}` : `${c.provider} sandbox address, used when something asks for it`, where, c.shown);
      }
      const names = [...bare.matchAll(ENV_NAME)].map(m => m[1]).join(', ');
      if (COMPARE.test(bare)) {
        report.add('check', names ? `${names} decides test or live. Make sure your host does not set it to sandbox` : 'This line decides test or live. Make sure production takes the live path', where);
      } else if (SWITCH.test(bare) && !/["']\s*\|\s*["']/.test(bare)) {
        report.add(conditional ? 'check' : 'fix', conditional ? 'Sandbox is chosen under a condition. Make sure production does not meet it' : 'Sandbox is switched on in the code', where);
      } else if (FALLBACK.test(bare) && !/["']\s*\|\s*["']/.test(bare)) {
        report.add('check', 'Sandbox is a fallback here. Make sure production never falls back to it', where);
      } else if (paymentFile && FLAG.test(bare)) {
        report.add('check', 'A test or sandbox flag is switched on. Make sure it is off in production', where);
      }
    });
  }

  try { await walk(root); } catch (e) { return { error: `Could not read ${root}: ${e.code || e.message}` }; }
  if (!files) return { error: `No code files found in ${root}` };
  const notSeen = ['.env files and test folders are never opened. Local keys should be test keys', 'The values in your hosting settings'];
  if (capped) notSeen.push('Stopped after 4000 files, so part of the project was not read');
  if (envNames.size) notSeen.push(`Check that your host holds live values for: ${[...envNames].sort().join(', ')}`);
  return { target: root, read: `${files} file(s)`, items: report.items, notSeen, saw: sawPayment || envNames.size > 0 || report.items.length > 0 };
}

// ---------- output ----------

export function format(result) {
  if (result.error) return `NOT CHECKED: ${result.error}`;
  const lines = [`can-they-pay: ${result.target}`, `Read ${result.read}.`];
  const section = (level, heading, mark) => {
    const found = result.items.filter(i => i.level === level);
    if (!found.length) return;
    lines.push('', `${heading} (${found.length})`);
    for (const i of found.slice(0, 20)) lines.push(`  ${mark} ${i.title}`, `    ${i.where}${i.shown ? '  ' + i.shown : ''}`);
    if (found.length > 20) lines.push(`  and ${found.length - 20} more`);
  };
  section('fix', 'FIX BEFORE YOU TAKE MONEY', 'x');
  section('check', 'CHECK BY HAND', '?');
  section('live', 'LIVE PAYMENT DETAILS SEEN', '+');
  lines.push('', 'NOT CHECKED', ...result.notSeen.map(n => `  - ${n}`));
  const fixes = result.items.filter(i => i.level === 'fix').length;
  lines.push('', fixes ? `Result: ${fixes} thing(s) to fix.`
    : result.saw ? 'Result: no test-mode mistakes found in what was read. This is not proof that a payment works.'
      : 'Result: NOTHING CONFIRMED. No payment setup could be seen here, so this is not a pass.');
  return lines.join('\n');
}

const exitFor = result => (result.error ? 2 : result.items.some(i => i.level === 'fix') ? 1 : result.saw ? 0 : 2);

async function contextRender(url) {
  const res = await fetch('https://api.context.dev/v1/web/scrape', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + process.env.CONTEXT_DEV_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, formats: { html: true }, maxAgeMs: 0, sharedParams: { waitFor: 4000 } }),
    signal: AbortSignal.timeout(60000),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.html?.success) throw new Error(`Context answered HTTP ${res.status}`);
  return data.html.data;
}

const USAGE = `Usage:
  node check.mjs site <address> [--render]   read your live site
  node check.mjs code <folder>               read your project (never .env files)
  node check.mjs link <checkout address>     is this a test or a live checkout?

--render also loads pages in a real browser through Context (needs CONTEXT_DEV_API_KEY, about 1 credit a page).
Exit code: 0 nothing to fix, 1 something to fix, 2 nothing could be confirmed.`;

export async function main(args) {
  const [command, target] = args.filter(a => a !== '--render');
  if (command === 'link' && target) {
    const c = classifyLink(target);
    if (!c) { console.log('UNKNOWN: I cannot tell test from live by this address.'); return 2; }
    const kind = c.checkout ? 'checkout' : 'page (not a checkout)';
    console.log(c.mode === 'test' ? `TEST: this is a ${c.provider} test ${kind}. No real money moves.` : `LIVE: this is a ${c.provider} ${kind} address, not a test one.`);
    return c.mode === 'test' ? 1 : c.checkout ? 0 : 2;
  }
  if (!target || !['site', 'code'].includes(command)) { console.log(USAGE); return 2; }
  const wantRender = args.includes('--render');
  if (wantRender && !process.env.CONTEXT_DEV_API_KEY) { console.log('NOT CHECKED: --render needs CONTEXT_DEV_API_KEY set in this shell.'); return 2; }
  const result = command === 'site'
    ? await checkSite(target, { render: wantRender ? contextRender : undefined })
    : await checkCode(path.resolve(target));
  console.log(format(result));
  return exitFor(result);
}

// realpath, so it still runs when an installer links the skill folder into place.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
