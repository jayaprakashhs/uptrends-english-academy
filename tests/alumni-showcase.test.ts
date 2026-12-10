import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { handleApiRequest } from '../worker-api';
import {
  ALUMNI_LOGO_PREFIX,
  alumniCompanies,
  PUBLIC_R2_ASSET_BASE_URL,
} from '../src/data/alumniCompanies';
import type { R2BucketBinding } from '../worker-r2';

const readBucket = (
  get: NonNullable<R2BucketBinding['get']>,
): R2BucketBinding => ({
  put: async () => undefined,
  delete: async () => undefined,
  list: async () => ({ objects: [] }),
  get,
});

test('registers exactly 18 verified alumni companies under the R2 prefix', async () => {
  const expectedIds = [
    'enerpac',
    'ey',
    'quest-global',
    'kotak-mahindra-bank',
    'n26',
    'shriram-finance',
    'deutsche-bank',
    'krones',
    'bank-of-baroda',
    'hdfc-bank',
    'blackstone',
    'xencia',
    'prasar-bharati',
    'jio',
    'tata-advanced-systems',
    'winwire-technologies',
    'ntt-data',
    'strides',
  ];
  assert.equal(alumniCompanies.length, 18);
  assert.deepEqual(alumniCompanies.map((company) => company.id), expectedIds);
  assert.equal(new Set(alumniCompanies.map((company) => company.id)).size, 18);
  assert.equal(new Set(alumniCompanies.map((company) => company.name)).size, 18);
  assert.equal(new Set(alumniCompanies.map((company) => company.objectKey)).size, 18);
  for (const company of alumniCompanies) {
    assert.ok(company.objectKey.startsWith(ALUMNI_LOGO_PREFIX));
    assert.equal(company.imageUrl, `${PUBLIC_R2_ASSET_BASE_URL}/${company.objectKey}`);
  }
  assert.doesNotMatch(
    await readFile(new URL('../src/data/alumniCompanies.ts', import.meta.url), 'utf8'),
    /verificationStatus:\s*'pending'/,
  );
  const blackstone = alumniCompanies.find((company) => company.id === 'blackstone');
  assert.equal(blackstone?.objectKey, 'alumni-workplaces/blackstone.svg');
  assert.equal(blackstone?.sourceUrl, 'https://ir.blackstone.com/overview/default.aspx');
});

test('alumni logo URLs never point to unintended third-party image hosts', () => {
  assert.equal(PUBLIC_R2_ASSET_BASE_URL, 'https://pub-6d2c83b05d87448ea7a86eb3f863e6b5.r2.dev');
  for (const company of alumniCompanies) {
    const url = new URL(company.imageUrl);
    assert.equal(url.origin, PUBLIC_R2_ASSET_BASE_URL);
    assert.equal(url.pathname, `/${company.objectKey}`);
  }
});

test('homepage uses two marquee rows and the requested directions', async () => {
  const component = await readFile(
    new URL('../src/components/AlumniCompaniesShowcase.tsx', import.meta.url),
    'utf8',
  );
  assert.match(component, /data-direction="right"/);
  assert.match(component, /data-direction="left"/);
  assert.match(component, /alumni-marquee-right/);
  assert.match(component, /alumni-marquee-left/);
  assert.match(component, /renderCycle\(firstRow, 1\)/);
  assert.match(component, /renderCycle\(firstRow, 21, true\)/);
  assert.match(component, /renderCycle\(secondRow, 2\)/);
  assert.match(component, /renderCycle\(secondRow, 22, true\)/);
  assert.match(component, /className="alumni-marquee-cycle"/);
  assert.match(component, /renderSequence\(companies, row\)/);
  assert.match(component, /renderSequence\(companies, row \+ 10\)/);
  assert.match(component, /aria-hidden="true"/);
  assert.doesNotMatch(component, /Previous|Next|pagination|carousel-control/i);
});

test('marquee respects reduced motion and pause behavior', async () => {
  const css = await readFile(new URL('../src/index.css', import.meta.url), 'utf8');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /alumni-marquee-track \{\s*animation: none !important;/);
  assert.match(css, /\.alumni-marquee-row:hover \.alumni-marquee-track\s*\{\s*animation-play-state: paused;/);
});

test('missing logo handling and accessible alt text are implemented', async () => {
  const component = await readFile(
    new URL('../src/components/AlumniCompaniesShowcase.tsx', import.meta.url),
    'utf8',
  );
  assert.match(component, /onError=\{\(\) => setFailed\(true\)\}/);
  assert.match(component, /const showFallback = failed;/);
  assert.match(component, /alt=\{company\.name\}/);
  assert.match(component, /aria-label=\{company\.name\}/);
});

test('R2 delivery route is allowlisted and public delivery does not expose uploads', async () => {
  const worker = await readFile(new URL('../worker-api.ts', import.meta.url), 'utf8');
  assert.match(worker, /ALUMNI_LOGO_OBJECT_KEY_PATTERN/);
  assert.match(worker, /alumni-workplaces/);
  assert.match(worker, /pathname === '\/api\/alumni-workplaces\/assets'/);
  assert.match(worker, /env\.PUBLIC_MEDIA\?/);
  assert.doesNotMatch(worker, /pathname === '\/api\/admin\/alumni-workplaces/);
  assert.doesNotMatch(worker, /method === 'POST'\).*alumni-workplaces/s);
});

test('Worker returns stored image bytes with the matching content type for a valid key', async () => {
  const imageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const requestedKeys: string[] = [];
  const response = await handleApiRequest(
    new Request('https://academy.example/api/alumni-workplaces/assets?key=alumni-workplaces%2Fenerpac.png'),
    {
      PUBLIC_MEDIA: readBucket(async (key) => {
      requestedKeys.push(key);
      return {
        body: new Blob([imageBytes]).stream(),
        httpMetadata: { contentType: 'image/png' },
      };
    }),
    },
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Content-Type'), 'image/png');
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), imageBytes);
  assert.deepEqual(requestedKeys, ['alumni-workplaces/enerpac.png']);
});

test('Worker rejects invalid keys and does not expose alumni upload or delete methods', async () => {
  const bucketCalls: string[] = [];
  const env = {
    PUBLIC_MEDIA: readBucket(async (key) => {
      bucketCalls.push(key);
      return null;
    }),
  };
  const invalidResponse = await handleApiRequest(
    new Request('https://academy.example/api/alumni-workplaces/assets?key=alumni-workplaces%2F..%2Fprivate.png'),
    env,
  );
  assert.equal(invalidResponse.status, 400);
  assert.deepEqual(bucketCalls, []);

  for (const method of ['POST', 'DELETE']) {
    const response = await handleApiRequest(
      new Request(
        'https://academy.example/api/alumni-workplaces/assets?key=alumni-workplaces%2Fenerpac.png',
        { method },
      ),
      env,
    );
    assert.equal(response.status, 405);
  }
  assert.deepEqual(bucketCalls, []);
});

test('mobile showcase CSS prevents page-level horizontal overflow', async () => {
  const css = await readFile(new URL('../src/index.css', import.meta.url), 'utf8');
  assert.match(css, /\.alumni-showcase\s*\{[\s\S]*overflow:\s*hidden/);
  assert.match(css, /body\s*\{[\s\S]*overflow-x:\s*clip/);
  assert.match(css, /@keyframes alumni-marquee-right\s*\{\s*from\s*\{\s*transform:\s*translateX\(-50%\)/);
  assert.match(css, /@keyframes alumni-marquee-left\s*\{\s*from\s*\{\s*transform:\s*translateX\(0\)/);
  assert.match(css, /alumni-marquee-right 58s linear infinite/);
  assert.match(css, /alumni-marquee-left 66s linear infinite/);
  assert.match(css, /@keyframes alumni-marquee-right\s*\{[\s\S]*to\s*\{\s*transform:\s*translateX\(0\)/);
  assert.match(css, /@keyframes alumni-marquee-left\s*\{[\s\S]*to\s*\{\s*transform:\s*translateX\(-50%\)/);
});
