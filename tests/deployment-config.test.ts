import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const viteConfig = await readFile(new URL('../vite.config.ts', import.meta.url), 'utf8');
const workerSource = await readFile(new URL('../worker.ts', import.meta.url), 'utf8');
const workerApiSource = await readFile(new URL('../worker-api.ts', import.meta.url), 'utf8');
const serverSource = await readFile(new URL('../server.ts', import.meta.url), 'utf8');
const indexHtml = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const sitemap = await readFile(new URL('../public/sitemap.xml', import.meta.url), 'utf8');
const robots = await readFile(new URL('../public/robots.txt', import.meta.url), 'utf8');
const packageJson = JSON.parse(
  await readFile(new URL('../package.json', import.meta.url), 'utf8'),
) as { scripts: { deploy: string } };

test('Wrangler deploy config targets the production Worker and preserves dashboard variables', async () => {
  const config = JSON.parse(await readFile(new URL('../wrangler.json', import.meta.url), 'utf8')) as {
    name?: string;
    keep_vars?: boolean;
    limits?: { cpu_ms?: number };
    triggers?: unknown;
    r2_buckets?: Array<{ binding: string; bucket_name: string }>;
  };
  assert.equal(config.name, 'uptrends-english-academy');
  assert.equal(config.keep_vars, true);
  assert.equal(config.limits?.cpu_ms, undefined);
  assert.equal(config.triggers, undefined);
  assert.deepEqual(config.r2_buckets, [
    { binding: 'APPLICATION_MEDIA', bucket_name: 'uptrends-academy-media' },
    { binding: 'PUBLIC_MEDIA', bucket_name: 'uptrends-academy-public' },
  ]);
});

test('deploy script uses the Wrangler config actually emitted by Vite', () => {
  assert.match(packageJson.scripts.deploy, /dist\/uptrends_english_academy\/wrangler\.json/);
  assert.match(viteConfig, /dist\/uptrends_english_academy\/\.dev\.vars/);
  assert.doesNotMatch(workerSource, /scheduled\(/);
  assert.doesNotMatch(workerApiSource, /runPaymentDocumentRecovery|reconcile_payment_document_versions/);
  assert.doesNotMatch(workerApiSource, /\/api\/admin\/payments|\/payments|application_payments/);
  assert.doesNotMatch(serverSource, /\/api\/admin\/payments|\/payments/);
  assert.match(serverSource, /app\.all\('\/api\/\*'/);
});

test('local Express server forwards all email settings and photo API routes to Worker dispatch', () => {
  const routeBlock = serverSource.match(
    /app\.all\(\s*\[([\s\S]*?)\],\s*dispatchWorkerApi,\s*\);/,
  )?.[1];
  assert.ok(routeBlock, 'Expected the Express Worker API route block.');
  for (const route of [
    '/api/admin/email-settings',
    '/api/admin/email-settings/reset',
    '/api/admin/email-settings/header-photo',
  ]) {
    assert.ok(routeBlock.includes(`'${route}'`), `Local Express does not forward ${route}`);
  }
  assert.match(workerApiSource, /pathname === '\/api\/admin\/email-settings' && method === 'GET'/);
  assert.match(workerApiSource, /pathname === '\/api\/admin\/email-settings' && method === 'PUT'/);
  assert.match(workerApiSource, /pathname === '\/api\/admin\/email-settings\/header-photo'/);
  assert.match(workerApiSource, /if \(method === 'POST'\) return uploadEmailHeaderPhoto\(request, env\)/);
  assert.match(workerApiSource, /if \(method === 'DELETE'\) return deleteEmailHeaderPhoto\(request, env\)/);
});

test('public SEO files list only the canonical public homepage and identify the sitemap', () => {
  assert.match(sitemap, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(sitemap, /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
  assert.deepEqual([...sitemap.matchAll(/<loc>(.*?)<\/loc>/g)].map(([, url]) => url), [
    'https://uptrendsenglishacademy.in/',
  ]);
  assert.match(robots, /^User-agent: \*\r?\nAllow: \/\r?\n\r?\nSitemap: https:\/\/uptrendsenglishacademy\.in\/sitemap\.xml\s*$/);
});

test('Worker serves successful static asset responses instead of the SPA fallback', () => {
  assert.match(workerSource, /const assetResponse = await env\.ASSETS\.fetch\(request\);/);
  assert.match(workerSource, /if \(assetResponse\.status !== 404\) \{\s*return assetResponse;\s*\}/);
});

test('initial homepage HTML contains canonical and social preview metadata', () => {
  const title = "Uptrend's English Academy | Speak English Fluently and Confidently in Davangere";
  const description =
    "Uptrend's English Academy offers simple, level-based Spoken English, Grammar, and Kids English classes. Small batches. More speaking practice. Faster results.";
  const image =
    'https://pub-6d2c83b05d87448ea7a86eb3f863e6b5.r2.dev/branding/social-preview/whatsapp-main-logo.png';

  assert.match(indexHtml, /<link rel="canonical" href="https:\/\/uptrendsenglishacademy\.in\/" \/>/);
  assert.match(indexHtml, /<meta property="og:type" content="website" \/>/);
  assert.match(indexHtml, /<meta property="og:site_name" content="Uptrend&#39;s English Academy" \/>|<meta property="og:site_name" content="Uptrend's English Academy" \/>/);
  assert.match(indexHtml, new RegExp(`<meta property="og:title" content="${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}" />`));
  assert.ok(indexHtml.includes(`<meta property="og:description" content="${description}" />`));
  assert.match(indexHtml, /<meta property="og:url" content="https:\/\/uptrendsenglishacademy\.in\/" \/>/);
  assert.ok(indexHtml.includes(`<meta property="og:image" content="${image}" />`));
  assert.match(indexHtml, /<meta property="og:image:alt" content="Complete Uptrend&#39;s English Academy logo on a clean white background" \/>|<meta property="og:image:alt" content="Complete Uptrend's English Academy logo on a clean white background" \/>/);
  assert.match(indexHtml, /<meta property="og:image:width" content="1200" \/>/);
  assert.match(indexHtml, /<meta property="og:image:height" content="1200" \/>/);
  assert.match(indexHtml, /<meta name="twitter:card" content="summary_large_image" \/>/);
  assert.ok(indexHtml.includes(`<meta name="twitter:title" content="${title}" />`));
  assert.ok(indexHtml.includes(`<meta name="twitter:description" content="${description}" />`));
  assert.ok(indexHtml.includes(`<meta name="twitter:image" content="${image}" />`));
});
