/**
 * Site health check: uptime, SSL, security headers, structured data, broken
 * pages, on-page SEO (title length, H1, meta description, noindex, canonical),
 * legacy redirects, exposed paths and Core Web Vitals / PageSpeed.
 *
 * No dependencies. Node 18+ from the repo root:
 *
 *   npm run health                         all checks except PageSpeed
 *   npm run health -- --psi                also pull PageSpeed + Core Web Vitals
 *   npm run health -- --psi-only           PageSpeed + Core Web Vitals only
 *   npm run health -- --psi-only --runs 3  median of 3 lab runs per page (steadier scores)
 *   npm run health -- --lighthouse         lab scores from a local Lighthouse instead of
 *                                          Google's API (no key needed, no real-user data)
 *   npm run health -- --only schema,psi    just those sections, no crawl. Sections:
 *                                          uptime, ssl, headers, schema, pages,
 *                                          redirects, probes, psi
 *   npm run health -- --out docs/health/2026-11-health.md
 *   npm run health -- --base https://my-preview.vercel.app
 *   npm run health -- --min-score 90       lab performance score every page must reach
 *
 * PageSpeed needs a free Google API key: $env:PSI_API_KEY = "your-key"
 *
 * Do not run the crawl several times in a row: Vercel's firewall challenges
 * an IP that sends too many requests, and the report then says "Crawl
 * incomplete". Wait an hour or switch networks.
 */
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import tls from 'node:tls';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  if (i === -1) return fallback;
  const value = args[i + 1];
  if (value === undefined || value.startsWith('--')) {
    console.error(`${name} needs a value`);
    process.exit(2);
  }
  return value;
};

/* ---- Settings: the only part that normally changes between sites ---- */

const BASE = opt('--base', 'https://www.regainhopedetox.com').replace(/\/$/, '');
const HOST = new URL(BASE).host;
const OUT = opt('--out', null);
const PSI_ONLY = flag('--psi-only');
const LOCAL_LH = flag('--lighthouse');
/* --only schema,psi runs just those sections. The names are in SECTIONS. */
const SECTIONS = ['uptime', 'ssl', 'headers', 'schema', 'pages', 'redirects', 'probes', 'psi'];
const ONLY = opt('--only', null)?.split(',').map((s) => s.trim().toLowerCase()) ?? null;
const unknown = ONLY?.filter((s) => !SECTIONS.includes(s)) ?? [];
if (unknown.length) {
  console.error(`--only does not know: ${unknown.join(', ')}. Choose from: ${SECTIONS.join(', ')}`);
  process.exit(2);
}
const want = (section) => (ONLY ? ONLY.includes(section) : !PSI_ONLY);
const RUN_PSI = ONLY ? ONLY.includes('psi') : flag('--psi') || PSI_ONLY || LOCAL_LH;
const RUNS = Math.max(1, Number(opt('--runs', '1')) || 1);
const MIN_SCORE = Number(opt('--min-score', '90')) || 90;
const CONCURRENCY = 1;
const DELAY_MS = 700;
const TIMEOUT_MS = 20000;
const UA = 'RegainHopeSiteHealth/1.0 (+monthly review)';

/* One page per template. */
const KEY_PAGES = [
  '/',
  '/programs/medical-detox/',
  '/what-we-treat/alcohol/',
  '/locations/detox-pasadena/',
  '/insurance/aetna/',
  '/blog/',
  '/blog/how-long-does-alcohol-detox-take/',
  '/admissions/verify-insurance/',
];

const EXPECTED_HEADERS = {
  'strict-transport-security': (v) => /max-age=(\d+)/.test(v) && Number(v.match(/max-age=(\d+)/)[1]) >= 31536000,
  'x-content-type-options': (v) => v.toLowerCase() === 'nosniff',
  'x-frame-options': (v) => /deny|sameorigin/i.test(v),
  'referrer-policy': (v) => v.length > 0,
  'permissions-policy': (v) => v.length > 0,
};
const RECOMMENDED_HEADERS = ['content-security-policy'];

/* Paths that must never return content. The site is static, so there are no
   /api/ endpoints to list. */
const PROBES = [
  { path: '/.env', expect: [404, 403] },
  { path: '/.env.local', expect: [404, 403] },
  { path: '/.git/config', expect: [404, 403] },
  { path: '/.vercel/project.json', expect: [404, 403] },
  { path: '/package.json', expect: [404, 403] },
  { path: '/vercel.json', expect: [404, 403] },
  { path: '/wp-admin/', expect: [404, 403, 410] },
  { path: '/wp-login.php', expect: [404, 403, 410] },
  { path: '/xmlrpc.php', expect: [404, 403, 405, 410] },
  { path: '/wp-json/wp/v2/users', expect: [404, 403, 410] },
  { path: '/wp-config.php', expect: [404, 403, 410] },
  { path: '/wp-content/debug.log', expect: [404, 403, 410] },
];

/* Properties each schema.org type needs before Google will read it. This is
   a floor, not the Rich Results Test: it catches a node that lost a field,
   not every eligibility rule. */
const SCHEMA_REQUIRED = {
  Organization: ['name', 'url'],
  MedicalOrganization: ['name', 'url'],
  MedicalClinic: ['name', 'address'],
  LocalBusiness: ['name', 'address'],
  WebSite: ['name', 'url'],
  WebPage: ['name', 'url'],
  MedicalWebPage: ['name', 'url'],
  CollectionPage: ['name', 'url'],
  BreadcrumbList: ['itemListElement'],
  FAQPage: ['mainEntity'],
  Question: ['name', 'acceptedAnswer'],
  Article: ['headline', 'datePublished', 'author'],
  BlogPosting: ['headline', 'datePublished', 'author'],
  VideoObject: ['name', 'thumbnailUrl', 'uploadDate'],
  Person: ['name'],
  Service: ['name', 'provider'],
  MedicalCondition: ['name'],
};

/* Where the legacy redirects live, and how to read them as [source, destination]. */
const REDIRECTS_FILE = 'vercel.json';
const readRedirects = (json) => json.redirects.map((r) => [r.source, r.destination]);
const REDIRECT_SAMPLE = 40;

/* Google's Core Web Vitals thresholds, at the 75th percentile of real visits.
   CrUX reports CLS multiplied by 100. */
const CWV = {
  LARGEST_CONTENTFUL_PAINT_MS: { label: 'LCP', good: 2500, poor: 4000, fmt: (v) => `${(v / 1000).toFixed(1)}s` },
  INTERACTION_TO_NEXT_PAINT: { label: 'INP', good: 200, poor: 500, fmt: (v) => `${v}ms` },
  CUMULATIVE_LAYOUT_SHIFT_SCORE: { label: 'CLS', good: 10, poor: 25, fmt: (v) => (v / 100).toFixed(2) },
};

/* ---- Helpers ---- */

const results = [];
const record = (section, status, check, detail = '') => results.push({ section, status, check, detail });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Challenged extends Error {}
let challenged = false;

/* Never follows redirects, so the redirect itself can be checked. */
async function get(url, init = {}) {
  const started = performance.now();
  const res = await fetch(url, {
    redirect: 'manual',
    headers: { 'user-agent': UA },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    ...init,
  });
  const ms = Math.round(performance.now() - started);
  if (res.headers.get('x-vercel-mitigated') === 'challenge') {
    challenged = true;
    throw new Challenged('Vercel firewall challenged this IP');
  }
  return { res, ms };
}

/* A few at a time with a pause between, so the site is not flooded. */
async function pool(items, worker) {
  const out = [];
  let i = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (i < items.length && !challenged) {
      const idx = i++;
      out[idx] = await worker(items[idx]);
      await sleep(DELAY_MS);
    }
  }));
  return out;
}

/* ---- Checks ---- */

async function checkUptime() {
  try {
    const { res, ms } = await get(`${BASE}/`);
    record('Uptime', res.status === 200 ? 'PASS' : 'FAIL', 'Homepage responds 200', `${res.status} in ${ms} ms`);
    record('Uptime', ms < 800 ? 'PASS' : 'WARN', 'Homepage server response under 800 ms', `${ms} ms (${res.headers.get('x-vercel-cache') ?? 'no cache header'})`);
    return res;
  } catch (e) {
    record('Uptime', 'FAIL', 'Homepage responds 200', e.message);
    return null;
  }
}

async function checkApexRedirect() {
  if (!HOST.startsWith('www.')) return;
  const apex = `https://${HOST.slice(4)}/`;
  try {
    const { res } = await get(apex);
    const loc = res.headers.get('location') ?? '';
    const ok = [301, 308].includes(res.status) && loc.startsWith(`https://${HOST}`);
    record('Uptime', ok ? 'PASS' : 'FAIL', 'Apex domain redirects to www', `${res.status} -> ${loc || '(none)'}`);
  } catch (e) {
    record('Uptime', 'FAIL', 'Apex domain redirects to www', e.message);
  }
}

function checkHeaders(res) {
  if (!res) return;
  for (const [name, valid] of Object.entries(EXPECTED_HEADERS)) {
    const v = res.headers.get(name);
    record('Headers', v && valid(v) ? 'PASS' : 'FAIL', name, v ?? 'missing');
  }
  for (const name of RECOMMENDED_HEADERS) {
    const v = res.headers.get(name);
    record('Headers', v ? 'PASS' : 'WARN', `${name} (recommended)`, v ?? 'missing');
  }
  const hsts = res.headers.get('strict-transport-security') ?? '';
  record('Headers', /includesubdomains/i.test(hsts) ? 'PASS' : 'WARN', 'HSTS includeSubDomains (recommended)', hsts || 'missing');
  const powered = res.headers.get('x-powered-by');
  record('Headers', powered ? 'WARN' : 'PASS', 'No x-powered-by banner', powered ?? 'absent');
}

function certFor(host) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port: 443, servername: host, timeout: 10000 }, () => {
      const cert = socket.getPeerCertificate();
      const authorized = socket.authorized;
      const protocol = socket.getProtocol();
      socket.end();
      resolve({ cert, authorized, protocol });
    });
    socket.on('error', reject);
    socket.on('timeout', () => { socket.destroy(); reject(new Error('TLS timeout')); });
  });
}

async function checkTls() {
  const hosts = HOST.startsWith('www.') ? [HOST, HOST.slice(4)] : [HOST];
  for (const host of hosts) {
    try {
      const { cert, authorized, protocol } = await certFor(host);
      const days = Math.floor((new Date(cert.valid_to) - Date.now()) / 86400000);
      record('SSL', authorized ? 'PASS' : 'FAIL', `${host} certificate trusted`, `issuer ${cert.issuer?.O ?? cert.issuer?.CN ?? '?'}, ${protocol}`);
      record('SSL', days >= 30 ? 'PASS' : days >= 7 ? 'WARN' : 'FAIL', `${host} certificate valid 30+ days`, `${days} days left (expires ${cert.valid_to})`);
    } catch (e) {
      record('SSL', 'FAIL', `${host} TLS handshake`, e.message);
    }
  }
  try {
    const { res } = await get(`http://${HOST}/`);
    const loc = res.headers.get('location') ?? '';
    record('SSL', [301, 308].includes(res.status) && loc.startsWith('https://') ? 'PASS' : 'FAIL', 'HTTP redirects to HTTPS', `${res.status} -> ${loc || '(none)'}`);
  } catch (e) {
    record('SSL', 'FAIL', 'HTTP redirects to HTTPS', e.message);
  }
}

async function checkProbes() {
  await pool(PROBES, async ({ path, expect, note }) => {
    try {
      let { res } = await get(`${BASE}${path}`);
      let loc = res.headers.get('location');
      /* A host that adds trailing slashes answers a slashless path with a 308
         to path/; judge the path/ response. */
      let hop = '';
      if (res.status === 308 && loc === `${path}/`) {
        hop = `308 -> ${loc} -> `;
        ({ res } = await get(`${BASE}${loc}`));
        loc = res.headers.get('location');
      }
      const ok = expect.includes(res.status);
      record('Exposure', ok ? 'PASS' : 'FAIL', path, `${hop}${res.status}${loc ? ` -> ${loc}` : ''}${note ? ` (${note})` : ''}`);
    } catch (e) {
      if (!(e instanceof Challenged)) record('Exposure', 'FAIL', path, e.message);
    }
  });
}

async function sitemapUrls() {
  const locs = (xml) => [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1]);
  const read = async (url) => {
    const { res } = await get(url);
    if (res.status !== 200) throw new Error(`${new URL(url).pathname} returned ${res.status}`);
    return res.text();
  };
  const children = locs(await read(`${BASE}/sitemap-index.xml`));
  const urls = [];
  for (const child of children) {
    urls.push(...locs(await read(child.replace(/^https:\/\/[^/]+/, BASE))));
  }
  return { children, urls: [...new Set(urls)] };
}

async function checkSitemaps() {
  let children, urls;
  try {
    ({ children, urls } = await sitemapUrls());
  } catch (e) {
    if (!(e instanceof Challenged)) record('Broken pages', 'FAIL', 'Sitemaps readable', e.message);
    return;
  }
  record('Broken pages', urls.length > 0 ? 'PASS' : 'FAIL', 'Sitemaps readable', `${children.length} sitemaps, ${urls.length} URLs`);
  const missing = KEY_PAGES.filter((p) => !urls.some((u) => new URL(u).pathname === p));
  record('Broken pages', missing.length === 0 ? 'PASS' : 'WARN', 'Key pages are in the sitemap', missing.length ? `missing: ${missing.join(', ')}` : `${KEY_PAGES.length}/${KEY_PAGES.length}`);
  const statuses = await pool(urls, async (u) => {
    const target = u.replace(/^https:\/\/[^/]+/, BASE);
    try {
      const { res, ms } = await get(target);
      const out = { u, status: res.status, ms, location: res.headers.get('location') };
      if (res.status === 200) out.seo = onPage(await res.text(), res.headers.get('x-robots-tag'));
      return out;
    } catch (e) {
      return { u, status: 0, ms: 0, error: e.message };
    }
  });
  if (challenged) return;
  const bad = statuses.filter((s) => s.status !== 200);
  record('Broken pages', bad.length === 0 ? 'PASS' : 'FAIL', 'Every sitemap URL returns 200', `${urls.length - bad.length}/${urls.length} OK`);
  for (const b of bad) record('Broken pages', 'FAIL', b.u, `${b.status}${b.location ? ` -> ${b.location}` : ''}${b.error ? ` ${b.error}` : ''}`);
  const slow = statuses.filter((s) => s.status === 200 && s.ms > 1500);
  if (slow.length) record('Broken pages', 'WARN', 'Sitemap URLs slower than 1.5 s', slow.map((s) => `${new URL(s.u).pathname} ${s.ms}ms`).join(', '));
  checkOnPage(statuses.filter((s) => s.seo));
}

/* On-page SEO, from the same GET that checks the status, so the crawl does
   not send extra requests. Limits match what Semrush flags. */
const TITLE_MAX = 70;
const decode = (t) => t.replace(/&amp;/g, '&').replace(/&#39;|&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();
function onPage(html, robotsHeader) {
  const title = decode(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
  const h1s = [...html.matchAll(/<h1[^>]*>([\s\S]*?)<\/h1>/gi)].map((m) => decode(m[1].replace(/<[^>]+>/g, '')));
  const meta = (name) => html.match(new RegExp(`<meta[^>]+name=["']${name}["'][^>]*>`, 'i'))?.[0].match(/content=["']([^"']*)["']/i)?.[1] ?? '';
  const canonical = html.match(/<link[^>]+rel=["']canonical["'][^>]*>/i)?.[0].match(/href=["']([^"']+)["']/i)?.[1] ?? '';
  return { title, h1s, description: meta('description').trim(), noindex: /noindex/i.test(`${meta('robots')} ${robotsHeader ?? ''}`), canonical };
}

function checkOnPage(pages) {
  if (!pages.length) return;
  const path = (u) => new URL(u).pathname;
  const list = (rows, fmt = (r) => path(r.u)) => rows.slice(0, 15).map(fmt).join(', ') + (rows.length > 15 ? ` and ${rows.length - 15} more` : '');
  const rule = (bad, check, fmt, level = 'WARN') =>
    record('On-page SEO', bad.length ? level : 'PASS', check, bad.length ? `${bad.length}: ${list(bad, fmt)}` : `${pages.length}/${pages.length}`);
  rule(pages.filter((p) => !p.seo.title), 'Every page has a title', undefined, 'FAIL');
  rule(pages.filter((p) => p.seo.title.length > TITLE_MAX), `Titles are ${TITLE_MAX} characters or less`, (r) => `${path(r.u)} (${r.seo.title.length})`);
  rule(pages.filter((p) => p.seo.h1s.length !== 1), 'Exactly one H1 per page', (r) => `${path(r.u)} (${r.seo.h1s.length})`);
  rule(pages.filter((p) => p.seo.h1s[0] && p.seo.title === p.seo.h1s[0]), 'Title differs from the H1');
  rule(pages.filter((p) => !p.seo.description), 'Every page has a meta description');
  rule(pages.filter((p) => p.seo.noindex), 'No noindex pages in the sitemap', undefined, 'FAIL');
  rule(pages.filter((p) => p.seo.canonical && p.seo.canonical.replace(/^https:\/\/[^/]+/, '') !== path(p.u)), 'Each page is its own canonical', (r) => `${path(r.u)} -> ${r.seo.canonical}`);
}

async function checkRedirectSample() {
  let rows;
  try {
    rows = readRedirects(JSON.parse(readFileSync(REDIRECTS_FILE, 'utf8')));
  } catch {
    record('Broken pages', 'WARN', 'Legacy redirect sample', `${REDIRECTS_FILE} not found or unreadable; run from the repo root`);
    return;
  }
  /* Patterns (/:path*, regex groups) cannot be requested as written. */
  rows = rows.filter(([source]) => !/[:*(\\]/.test(source));
  const sample = [];
  const step = Math.max(1, Math.floor(rows.length / REDIRECT_SAMPLE));
  for (let i = 0; i < rows.length && sample.length < REDIRECT_SAMPLE; i += step) sample.push(rows[i]);
  const outcomes = await pool(sample, async ([source, destination]) => {
    try {
      const { res } = await get(`${BASE}${source}`);
      const loc = res.headers.get('location') ?? '';
      const got = new URL(loc || '/', BASE);
      const want = new URL(destination, `${BASE}/`);
      const ok = [301, 308].includes(res.status) && got.host === want.host && got.pathname === want.pathname;
      return { source, destination, ok, got: `${res.status} -> ${loc || '(none)'}` };
    } catch (e) {
      return { source, destination, ok: false, got: e.message };
    }
  });
  if (challenged) return;
  const bad = outcomes.filter((o) => !o.ok);
  record('Broken pages', bad.length === 0 ? 'PASS' : 'FAIL', `Legacy redirects (sample of ${outcomes.length} from ${rows.length})`, `${outcomes.length - bad.length}/${outcomes.length} OK`);
  for (const b of bad) record('Broken pages', 'FAIL', `redirect ${b.source}`, `expected ${b.destination}, got ${b.got}`);
}

/* ---- Structured data ---- */

const typesOf = (node) => [].concat(node['@type'] ?? []);

function schemaProblems(blocks) {
  const problems = [];
  const nodes = [];
  for (const raw of blocks) {
    try {
      const data = JSON.parse(raw);
      for (const item of [].concat(data)) nodes.push(...[].concat(item['@graph'] ?? item));
    } catch (e) {
      problems.push({ level: 'FAIL', text: `JSON-LD does not parse: ${e.message}` });
    }
  }
  for (const node of nodes) {
    for (const type of typesOf(node)) {
      const missing = (SCHEMA_REQUIRED[type] ?? []).filter((k) => node[k] === undefined || node[k] === '' || (Array.isArray(node[k]) && !node[k].length));
      if (missing.length) problems.push({ level: 'FAIL', text: `${type} is missing ${missing.join(', ')}` });
    }
  }
  /* A { "@id": ... } pointer to a node this page does not define is read by
     Google as an empty object. */
  const ids = new Set(nodes.map((n) => n['@id']).filter(Boolean));
  const dangling = new Set();
  (function walk(v) {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== 'object') return;
    const keys = Object.keys(v);
    if (keys.length === 1 && keys[0] === '@id' && !ids.has(v['@id'])) dangling.add(v['@id']);
    keys.forEach((k) => walk(v[k]));
  })(nodes);
  if (dangling.size) problems.push({ level: 'WARN', text: `references to nodes not on the page: ${[...dangling].join(', ')}` });
  return { nodes, problems };
}

async function checkSchema() {
  await pool(KEY_PAGES, async (path) => {
    try {
      const { res } = await get(`${BASE}${path}`);
      if (res.status !== 200) return record('Structured data', 'FAIL', path, `page returned ${res.status}`);
      const html = await res.text();
      const blocks = [...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
      if (!blocks.length) return record('Structured data', 'WARN', path, 'no JSON-LD on the page');
      const { nodes, problems } = schemaProblems(blocks);
      const types = [...new Set(nodes.flatMap(typesOf))].sort().join(', ');
      const status = problems.some((p) => p.level === 'FAIL') ? 'FAIL' : problems.length ? 'WARN' : 'PASS';
      record('Structured data', status, path, `${problems.map((p) => p.text).join('; ')}${problems.length ? '. ' : ''}${nodes.length} nodes: ${types}`);
    } catch (e) {
      if (!(e instanceof Challenged)) record('Structured data', 'FAIL', path, e.message);
    }
  });
}

/* ---- Core Web Vitals and PageSpeed ---- */

class NoQuota extends Error {
  constructor() { super('PageSpeed API has no anonymous quota from this network. Set PSI_API_KEY, or use --lighthouse for lab scores without a key.'); }
}

async function psi(path, strategy) {
  const q = new URLSearchParams({ url: `${BASE}${path}`, strategy });
  for (const c of ['performance', 'accessibility', 'best-practices', 'seo']) q.append('category', c);
  if (process.env.PSI_API_KEY) q.set('key', process.env.PSI_API_KEY);
  for (let attempt = 0; attempt < 3; attempt++) {
    let res;
    try {
      res = await fetch(`https://www.googleapis.com/pagespeedonline/v5/runPagespeed?${q}`, { signal: AbortSignal.timeout(120000) });
    } catch (e) {
      if (attempt === 2) throw new Error(`PSI request failed: ${e.message}`);
      await sleep(5000 * (attempt + 1));
      continue;
    }
    if (res.ok) return res.json();
    const body = await res.text();
    if (res.status === 429 && (!process.env.PSI_API_KEY || /"quota_limit_value":\s*"0"/.test(body))) throw new NoQuota();
    if (res.status !== 429 && res.status < 500) throw new Error(`PSI ${res.status}: ${body.slice(0, 200)}`);
    await sleep(5000 * (attempt + 1));
  }
  throw new Error('PSI kept failing (rate limited?)');
}

/* Lab scores from a Lighthouse run on this machine. Same audits as
   PageSpeed, but the numbers depend on this computer and network, and there
   is no real-user data. */
function localLighthouse(path, strategy) {
  const dir = mkdtempSync(join(tmpdir(), 'site-health-'));
  const file = join(dir, 'lhr.json');
  const cli = [
    '--yes', 'lighthouse@12', `"${BASE}${path}"`,
    '--output=json', `--output-path="${file}"`, '--quiet',
    '--only-categories=performance,accessibility,best-practices,seo',
    '--chrome-flags="--headless=new --no-first-run"',
    ...(strategy === 'desktop' ? ['--preset=desktop'] : []),
  ];
  return new Promise((resolve, reject) => {
    const child = spawn('npx', cli, { shell: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', () => {
      try {
        resolve({ lighthouseResult: JSON.parse(readFileSync(file, 'utf8')) });
      } catch {
        reject(new Error(`Local Lighthouse failed (is Chrome installed?): ${err.trim().split('\n').pop() ?? ''}`));
      } finally {
        /* Chrome can still hold the folder for a moment on Windows. */
        try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch {}
      }
    });
  });
}

const fieldParts = (metrics) => Object.entries(CWV).map(([k, m]) => {
  const p75 = metrics?.[k]?.percentile;
  return { label: m.label, text: p75 === undefined ? 'n/a' : m.fmt(p75), rating: p75 === undefined ? 'n/a' : p75 <= m.good ? 'good' : p75 <= m.poor ? 'needs improvement' : 'poor' };
});

/* PASS only when all three vitals are good, which is Google's own rule. */
function recordField(check, experience) {
  const parts = fieldParts(experience?.metrics);
  const detail = parts.map((p) => `${p.label} ${p.text}${p.rating === 'good' || p.rating === 'n/a' ? '' : ` (${p.rating})`}`).join(', ');
  const measured = parts.filter((p) => p.rating !== 'n/a');
  if (!measured.length) return record('Core Web Vitals', 'WARN', check, 'No real-user data (not enough Chrome traffic in the last 28 days)');
  const status = measured.some((p) => p.rating === 'poor') ? 'FAIL' : measured.some((p) => p.rating !== 'good') ? 'WARN' : 'PASS';
  record('Core Web Vitals', status, check, detail);
}

/* What Lighthouse says would move the score, largest first. Newer versions
   report savings per metric; older ones as one "opportunity" figure. */
function topFixes(audits) {
  return Object.values(audits)
    .map((a) => {
      const s = a.metricSavings ?? {};
      const ms = Math.max(a.details?.overallSavingsMs ?? 0, s.LCP ?? 0, s.FCP ?? 0, s.TBT ?? 0);
      return { title: a.title, ms, failing: a.score !== null && a.score < 0.9 };
    })
    .filter((a) => a.failing && a.ms >= 100)
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 4)
    .map((a) => `${a.title} (~${Math.round(a.ms)}ms)`);
}

const psiRows = [];
const fieldRows = [];

async function checkPageSpeed() {
  const jobs = KEY_PAGES.flatMap((p) => ['mobile', 'desktop'].map((s) => [p, s]));
  const origins = {};
  let i = 0;
  let noQuota = false;
  /* Local Lighthouse runs one at a time: two Chromes on one machine slow
     each other down and lower both scores. */
  await Promise.all(Array.from({ length: LOCAL_LH ? 1 : 2 }, async () => {
    while (i < jobs.length && !noQuota) {
      const [path, strategy] = jobs[i++];
      try {
        const runs = [];
        for (let n = 0; n < RUNS; n++) runs.push(await (LOCAL_LH ? localLighthouse(path, strategy) : psi(path, strategy)));
        const perfOf = (d) => d.lighthouseResult.categories.performance?.score ?? 0;
        runs.sort((a, b) => perfOf(a) - perfOf(b));
        const data = runs[Math.floor((runs.length - 1) / 2)];
        const cats = data.lighthouseResult.categories;
        const score = (k) => Math.round((cats[k]?.score ?? 0) * 100);
        const audits = data.lighthouseResult.audits;
        const perf = score('performance');
        const spread = RUNS > 1 ? ` (median of ${RUNS}: ${runs.map((r) => Math.round(perfOf(r) * 100)).join(', ')})` : '';
        psiRows.push({
          path, strategy, perf,
          a11y: score('accessibility'), bp: score('best-practices'), seo: score('seo'),
          fcp: audits['first-contentful-paint']?.displayValue ?? '?',
          lcp: audits['largest-contentful-paint']?.displayValue ?? '?',
          tbt: audits['total-blocking-time']?.displayValue ?? '?',
          cls: audits['cumulative-layout-shift']?.displayValue ?? '?',
          si: audits['speed-index']?.displayValue ?? '?',
          fixes: topFixes(audits),
        });
        record('PageSpeed (lab)', perf >= MIN_SCORE ? 'PASS' : perf >= MIN_SCORE - 20 ? 'WARN' : 'FAIL', `${path} (${strategy}) performance >= ${MIN_SCORE}`, `${perf}${spread}`);
        if (!LOCAL_LH) {
          fieldRows.push({ path, strategy, experience: data.loadingExperience });
          origins[strategy] ??= data.originLoadingExperience;
        }
      } catch (e) {
        if (e instanceof NoQuota) {
          if (!noQuota) record('PageSpeed (lab)', 'WARN', 'PageSpeed API unavailable', e.message);
          noQuota = true;
        } else {
          record('PageSpeed (lab)', 'WARN', `${path} (${strategy})`, e.message);
        }
      }
    }
  }));
  if (LOCAL_LH) {
    record('Core Web Vitals', 'WARN', 'Real-user Core Web Vitals', 'Not available from a local Lighthouse run. Set PSI_API_KEY and use --psi, or read them at pagespeed.web.dev.');
    return;
  }
  if (noQuota) return;
  /* The whole-site figure is what Search Console and Google's ranking use. */
  for (const strategy of ['mobile', 'desktop']) {
    recordField(`Whole site, ${strategy} (real users, 28 days)`, origins[strategy]);
  }
  const order = (r) => KEY_PAGES.indexOf(r.path) * 2 + (r.strategy === 'desktop' ? 1 : 0);
  fieldRows.sort((a, b) => order(a) - order(b));
  for (const { path, strategy, experience } of fieldRows) {
    /* PSI falls back to origin data when a page has too little traffic of
       its own; that would just repeat the whole-site row. */
    if (!experience?.metrics || experience.origin_fallback) continue;
    recordField(`${path} (${strategy})`, experience);
  }
}

/* ---- Report ---- */

function report() {
  const icon = { PASS: 'PASS', WARN: 'WARN', FAIL: '**FAIL**' };
  /* Lighthouse writes "1.4 s" with a non-breaking space, which turns into
     stray characters in some terminals and editors. */
  const cell = (v) => String(v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').replace(/\u00a0/g, ' ');
  const counts = results.reduce((c, r) => ({ ...c, [r.status]: (c[r.status] ?? 0) + 1 }), {});
  const lines = [
    `# Site health: ${HOST}`,
    '',
    `Run ${new Date().toISOString()} | ${counts.PASS ?? 0} pass, ${counts.WARN ?? 0} warn, ${counts.FAIL ?? 0} fail`,
    '',
  ];
  /* Core Web Vitals and schema first: the monthly tasks ask for those. */
  const first = ['Run', 'Core Web Vitals', 'PageSpeed (lab)', 'Structured data'];
  const sections = [...new Set(results.map((r) => r.section))];
  sections.sort((a, b) => (first.indexOf(a) + 1 || 99) - (first.indexOf(b) + 1 || 99));
  for (const section of sections) {
    lines.push(`## ${section}`, '');
    if (section === 'Core Web Vitals') lines.push('Good at the 75th percentile of real visits: LCP 2.5s or less, INP 200ms or less, CLS 0.10 or less.', '');
    lines.push('| Result | Check | Detail |', '| --- | --- | --- |');
    for (const r of results.filter((x) => x.section === section)) {
      lines.push(`| ${icon[r.status]} | ${cell(r.check)} | ${cell(r.detail)} |`);
    }
    lines.push('');
  }
  if (psiRows.length) {
    const source = LOCAL_LH ? 'local Lighthouse on this machine, not directly comparable to pagespeed.web.dev' : 'Google PageSpeed Insights';
    lines.push(`## PageSpeed detail (lab, ${source})`, '', '| Page | Device | Perf | A11y | Best pr. | SEO | FCP | LCP | TBT | CLS | Speed Index |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    psiRows.sort((a, b) => KEY_PAGES.indexOf(a.path) - KEY_PAGES.indexOf(b.path) || b.strategy.localeCompare(a.strategy));
    for (const r of psiRows) lines.push(`| ${r.path} | ${r.strategy} | ${r.perf} | ${r.a11y} | ${r.bp} | ${r.seo} | ${cell(r.fcp)} | ${cell(r.lcp)} | ${cell(r.tbt)} | ${cell(r.cls)} | ${cell(r.si)} |`);
    const withFixes = psiRows.filter((x) => x.fixes.length);
    if (withFixes.length) {
      lines.push('', '### What would move the score', '');
      for (const r of withFixes) lines.push(`- ${r.path} (${r.strategy}): ${r.fixes.join('; ')}`);
    }
    lines.push('');
  }
  return { text: lines.join('\n'), failed: (counts.FAIL ?? 0) > 0 };
}

/* ---- Run ---- */

if (want('uptime') || want('headers')) {
  const home = await checkUptime();
  if (want('uptime')) await checkApexRedirect();
  if (want('headers')) checkHeaders(home);
}
if (want('ssl')) await checkTls();
if (want('schema')) await checkSchema();
if (want('pages')) await checkSitemaps();
if (want('redirects')) await checkRedirectSample();
/* Last: the firewall challenges an IP soon after it requests WordPress
   paths, which would cut the crawl short. */
if (want('probes')) await checkProbes();
if (challenged) {
  for (let i = results.length - 1; i >= 0; i--) {
    if (String(results[i].detail).includes('Vercel firewall challenged')) results.splice(i, 1);
  }
  results.unshift({
    section: 'Run', status: 'WARN', check: 'Crawl incomplete: Vercel firewall challenged this IP',
    detail: 'Results below are partial. Wait about an hour or run from another network.',
  });
}
if (RUN_PSI) await checkPageSpeed();

const { text, failed } = report();
console.log(text);
if (OUT) {
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, `${text}\n`);
  console.error(`\nWrote ${OUT}`);
}
/* exitCode rather than exit(): exit() can cut off a long report when the
   output is piped to a file or to CI. */
process.exitCode = failed ? 1 : 0;
