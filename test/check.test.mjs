// Fake keys are put together at run time so that no key-shaped text sits in this file.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { checkCode, checkSite, classifyLink, findKeys, format } from '../skills/can-they-pay/scripts/check.mjs';

const BODY = 'Zq9'.repeat(12);
const key = prefix => prefix + '_' + BODY;
const SCRIPT = fileURLToPath(new URL('../skills/can-they-pay/scripts/check.mjs', import.meta.url));

async function site(routes, run) {
  const server = createServer((req, res) => {
    const route = routes[req.url];
    if (route === undefined) { res.writeHead(404); return res.end('no'); }
    if (typeof route === 'number') { res.writeHead(route); return res.end('blocked'); }
    if (route.to) { res.writeHead(302, { location: route.to }); return res.end(); }
    res.writeHead(200, { 'content-type': req.url.endsWith('.js') ? 'text/javascript' : 'text/html' });
    res.end(route);
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  try { return await run(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
}

async function project(files, run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'ctp-'));
  try {
    for (const [name, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await writeFile(path.join(dir, name), text);
    }
    return await run(dir);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

const of = (result, level) => result.items.filter(i => i.level === level).map(i => i.title).join(' | ');

test('tells test addresses from live ones', () => {
  const table = {
    'https://buy.stripe.com/test_abc123': ['Stripe', 'test', true],
    'https://buy.stripe.com/abc123': ['Stripe', 'live', true],
    'https://checkout.stripe.com/c/pay/cs_test_a1b2': ['Stripe', 'test', true],
    'https://pay.myshop.com/c/pay/cs_live_a1b2': ['Stripe', 'live', true],
    'https://sandbox.whop.com/checkout/plan_abc': ['Whop', 'test', true],
    'https://whop.com/checkout/plan_abc': ['Whop', 'live', true],
    'https://sandbox-api.polar.sh/v1/checkout-links/polar_cl_abc/redirect': ['Polar', 'test', true],
    'https://buy.polar.sh/polar_cl_abc': ['Polar', 'live', true],
    'https://sandbox-api.polar.sh/v1/checkouts/': ['Polar', 'test', false],
    'https://api.whop.com/api/v1/checkout_configurations': ['Whop', 'live', false],
    'https://www.sandbox.paypal.com/checkoutnow?token=1': ['PayPal', 'test', true],
    'https://docs.stripe.com/test-mode': ['Stripe', 'live', false],
    'https://pay.paddle.io/checkout/hsc_01abc': ['Paddle', 'live', true],
    'https://sandbox-pay.paddle.io/hsc_01abc': ['Paddle', 'test', true],
    'https://sandbox.pay.paddle.io/checkout/hsc_01abc': ['Paddle', 'test', true],
    'https://shop.sandbox.paddle.io/pay/hsc_01abc': ['Paddle', 'test', true],
  };
  for (const [url, [provider, mode, checkout]] of Object.entries(table)) {
    const c = classifyLink(url);
    assert.deepEqual([c.provider, c.mode, c.checkout], [provider, mode, checkout], url);
  }
  for (const url of ['https://sandbox.example.com/checkout', 'https://notstripe.com/test_1', 'https://stripe.com.evil.io/test_1', 'mailto:a@b.co']) {
    assert.equal(classifyLink(url), null, url);
  }
});

test('ignores placeholders and ordinary words that look a bit like keys', () => {
  assert.deepEqual(findKeys('use pk_test_... or sk_test_YOUR_KEY, then run test_checkout_flow_returns_the_right_total'), []);
  assert.equal(findKeys(`x="${key('pk_test')}"`)[0].shown, 'pk_test_…');
});

test('a test payment link on the live page must be fixed', () => site({
  '/': '<h1>Kit</h1><a href="/pricing">Pricing</a>',
  '/pricing': '<a href="https://buy.stripe.com/test_9AQ">Buy for $9</a>',
}, async url => {
  const r = await checkSite(url);
  assert.match(of(r, 'fix'), /Stripe test checkout address/);
}));

test('finds a test key in the site script and a buy link that redirects to a sandbox', () => site({
  '/': '<script src="/app.js"></script><a href="/go/buy">Buy now</a>',
  '/app.js': `Stripe("${key('pk_test')}")`,
  '/go/buy': { to: 'https://sandbox.whop.com/checkout/plan_abc' },
}, async url => {
  const r = await checkSite(url);
  assert.match(of(r, 'fix'), /test key in the live site/);
  assert.match(of(r, 'fix'), /Whop test checkout address/);
}));

test('a public secret key is reported and never printed', () => site({
  '/': `<script>const k = "${key('sk_live')}"</script>`,
}, async url => {
  const text = format(await checkSite(url));
  assert.match(text, /Secret .* key is public/);
  assert.ok(!text.includes(BODY));
}));

test('a clean live site passes, without claiming that payment works', () => site({
  '/': `<p>Price $9</p><a href="https://buy.stripe.com/abc123">Buy</a><script>Stripe("${key('pk_live')}")</script>`,
}, async url => {
  const r = await checkSite(url);
  assert.equal(of(r, 'fix'), '');
  assert.match(of(r, 'live'), /live checkout address/);
  assert.match(format(r), /not proof/);
}));

test('a server-made checkout is reported as not seen, and test wording inside scripts is left alone', () => site({
  '/': '<button id="buy">Get it for $9</button><script src="/app.js"></script>',
  '/app.js': 'if (health.sandbox) show("Test mode: no real money moves."); fetch("/api/checkout")',
}, async url => {
  const r = await checkSite(url);
  assert.equal(r.items.length, 0);
  assert.equal(r.saw, false);
  assert.match(r.notSeen.join(' '), /No checkout address/);
  assert.match(format(r), /NOTHING CONFIRMED/);
}));

test('an example key in the page text is a question, not a failure', () => site({
  '/': `<p>Paste a key like <code>${key('pk_test')}</code> while you are in test mode.</p>`,
}, async url => {
  const r = await checkSite(url);
  assert.equal(of(r, 'fix'), '');
  assert.match(of(r, 'check'), /written in the page text/);
  assert.match(of(r, 'check'), /mentions test payments/);
}));

test('test and live together means check, not fail', () => site({
  '/': '<script>go(prod ? "https://buy.stripe.com/abc123" : "https://buy.stripe.com/test_abc123")</script>',
}, async url => {
  const r = await checkSite(url);
  assert.equal(of(r, 'fix'), '');
  assert.match(of(r, 'check'), /the same script holds a live one/);
}));

test('Paddle test tokens count only on a site that loads Paddle', () => site({
  '/': `<script src="https://cdn.paddle.com/paddle/v2/paddle.js"></script><script>Paddle.Initialize({ token: "test_${'a1'.repeat(14)}" })</script>`,
}, async url => {
  assert.match(of(await checkSite(url), 'fix'), /Paddle client test key/);
  assert.deepEqual(findKeys(`id="test_${'a1'.repeat(14)}"`), []);
}));

test('text added by a script is caught when the page is rendered', () => site({
  '/': '<div id="app"></div>',
}, async url => {
  assert.equal(of(await checkSite(url), 'check'), '');
  const r = await checkSite(url, { render: async () => '<div>Payments are in sandbox</div>' });
  assert.match(of(r, 'check'), /mentions test payments/);
}));

test('a site that refuses the visit is "not checked", never a pass', () => site({ '/': 403 }, async url => {
  assert.match((await checkSite(url)).error, /HTTP 403/);
}));

test('a sandbox switch that depends on a setting is a check, a fixed one is a fail', () => project({
  'lib/pay.js': [
    "const sandbox = () => process.env.WHOP_SERVER === 'sandbox';",
    "const base = sandbox() ? 'https://sandbox-api.whop.com/api/v1' : 'https://api.whop.com/api/v1';",
    'const key = process.env.WHOP_API_KEY;',
    "// old: const x = 'https://sandbox-api.polar.sh'",
    "type Mode = { server: 'sandbox' | 'production' };",
  ].join('\n'),
}, async dir => {
  const r = await checkCode(dir);
  assert.equal(of(r, 'fix'), '');
  assert.match(of(r, 'check'), /WHOP_SERVER decides/);
  assert.match(r.notSeen.join(' '), /WHOP_API_KEY, WHOP_SERVER/);
  assert.equal(r.items.length, 2);
}));

test('sandbox written straight into the code is a fail', () => project({
  'src/polar.ts': "new Polar({ accessToken: t, server: 'sandbox' })",
  'src/paddle.js': "Paddle.Environment.set('sandbox')",
  'app.py': 'client = Client(environment="sandbox")',
  'src/shop.js': `const k = "${key('sk_test')}"; const url = "https://buy.stripe.com/test_1";`,
}, async dir => {
  const r = await checkCode(dir);
  const fixed = r.items.filter(i => i.level === 'fix').map(i => i.where);
  for (const file of ['src/polar.ts:1', 'src/paddle.js:1', 'app.py:1', 'src/shop.js:1']) assert.ok(fixed.includes(file), file);
  assert.ok(!format(r).includes(BODY));
}));

test('.env files, tests and installed skills are never read', () => project({
  'index.js': 'export default 1',
  '.env': `STRIPE_SECRET_KEY=${key('sk_live')}`,
  '.env.production.json': `{"k":"${key('sk_live')}"}`,
  'test/pay.js': `const k = "${key('sk_test')}"`,
  'pay.test.js': `const k = "${key('sk_test')}"`,
  '.claude/skills/x/a.js': `const k = "${key('sk_test')}"`,
}, async dir => {
  const r = await checkCode(dir);
  assert.equal(r.read, '1 file(s)');
  assert.equal(r.items.length, 0);
}));

test('the command runs, also through a linked folder, with the right exit codes', async () => {
  const run = (script, ...args) => promisify(execFile)(process.execPath, [script, ...args])
    .then(r => [0, r.stdout], e => [e.code, e.stdout]);
  assert.deepEqual((await run(SCRIPT, 'link', 'https://buy.stripe.com/test_1'))[0], 1);
  assert.deepEqual((await run(SCRIPT, 'link', 'https://buy.stripe.com/abc'))[0], 0);
  assert.deepEqual((await run(SCRIPT, 'link', 'https://example.com/pay'))[0], 2);
  assert.deepEqual((await run(SCRIPT))[0], 2);
  await project({ 'keep.txt': '' }, async dir => {
    const link = path.join(dir, 'linked');
    await symlink(path.dirname(SCRIPT), link, 'junction');
    try {
      const [code, out] = await run(path.join(link, 'check.mjs'), 'link', 'https://buy.stripe.com/test_1');
      assert.equal(code, 1);
      assert.match(out, /^TEST:/);
    } finally { await unlink(link); } // remove the link itself before the folder is cleared
  });
});

test("a test key in a tag, such as Stripe's buy button, is found", () => site({
  '/': `<stripe-buy-button buy-button-id="buy_btn_1" publishable-key="${key('pk_test')}"></stripe-buy-button>`,
}, async url => {
  assert.match(of(await checkSite(url), 'fix'), /test key in the live site/);
}));

test('links that do something are never visited', async () => {
  const hits = [];
  await site(new Proxy({ '/': '<a href="/unsubscribe?u=1">Unsubscribe</a><a href="/logout">Buy log out</a>' }, {
    get: (routes, url) => { hits.push(url); return routes[url]; },
  }), checkSite);
  assert.deepEqual(hits, ['/']);
});

test('falling back to sandbox and test flags are questions', () => project({
  'a.js': "const env = process.env.PAY_ENV || 'sandbox';",
  'b.js': "new Polar({ server: live ? 'production' : 'sandbox' })",
  'c.py': 'env = os.getenv("PADDLE_ENV", "sandbox")',
  'checkout.js': 'const testMode = true;',
  'electron.js': 'new BrowserWindow({ webPreferences: { sandbox: true } })',
}, async dir => {
  const r = await checkCode(dir);
  const asked = r.items.filter(i => i.level === 'check').map(i => i.where);
  assert.deepEqual(asked.sort(), ['a.js:1', 'b.js:1', 'c.py:1', 'checkout.js:1']);
  assert.equal(of(r, 'fix'), '');
}));

test('a project with no payment code confirms nothing', () => project({ 'index.js': 'export default 1' }, async dir => {
  assert.match(format(await checkCode(dir)), /NOTHING CONFIRMED/);
}));

test('a live secret key in code is a fail even with nothing else wrong', () => project({
  'server.js': `const stripe = require('stripe')("${key('sk_live')}");`,
}, async dir => {
  const r = await checkCode(dir);
  assert.match(of(r, 'fix'), /Secret .* key written into the code/);
  assert.ok(!format(r).includes(BODY));
}));

test('a forgotten test link is a fail even when live keys and live links are present', () => site({
  '/': `<script>Stripe("${key('pk_live')}")</script><a href="https://buy.stripe.com/live123">Buy basic</a><a href="https://buy.stripe.com/test_pro1">Buy pro</a>`,
}, async url => {
  const r = await checkSite(url);
  assert.match(of(r, 'fix'), /Stripe test checkout address/);
  assert.equal(r.items.filter(i => i.level === 'check').length, 0);
}));

test('in code, a test link stays a fail next to a live one or with a ? in it', () => project({
  'links.js': ['const basic = "https://buy.stripe.com/live123";', 'const pro = "https://buy.stripe.com/test_pro1?ref=a"; // if asked'].join('\n'),
}, async dir => {
  assert.deepEqual((await checkCode(dir)).items.map(i => [i.level, i.where]), [['fix', 'links.js:2']]);
}));

test('giving a checkout address as the site is explained, not crawled', async () => {
  assert.match((await checkSite('https://buy.stripe.com/test_abc')).error, /Use "link"/);
});

test('Windows line endings give the same answer', () => project({
  'pay.js': 'const url = "https://buy.stripe.com/test_abc"; // show this if asked\r\nconst a = 1;\r\n',
}, async dir => {
  assert.deepEqual((await checkCode(dir)).items.map(i => [i.level, i.where]), [['fix', 'pay.js:1']]);
}));
