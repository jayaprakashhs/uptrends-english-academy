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

test('preserves the existing 18 alumni organizations and registers every added entry under the R2 prefix', async () => {
  const existingIds = [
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
  assert.equal(alumniCompanies.length, 68);
  for (const id of existingIds) {
    assert.ok(alumniCompanies.some((company) => company.id === id), `missing existing organization: ${id}`);
  }
  assert.equal(new Set(alumniCompanies.map((company) => company.id)).size, alumniCompanies.length);
  assert.equal(new Set(alumniCompanies.map((company) => company.name)).size, alumniCompanies.length);
  assert.equal(new Set(alumniCompanies.map((company) => company.objectKey)).size, alumniCompanies.length);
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

test('includes the remaining identifiable requested organizations and the two special illustrated categories', () => {
  const requiredNames = [
    'Smarsh Software Company',
    'Axiro Semiconductor Pvt. Ltd.',
    'CAE Flight Solutions',
    'Genpact India Pvt. Ltd.',
    'Deshpande Foundation',
    'State Bank of India',
    'Union Bank of India',
    'Axis Bank',
    'Ujjivan Small Finance Bank Ltd.',
    'Suez Projects Private Limited',
    'Airtel Xstream',
    'Cholamandalam Investment and Finance Company',
    'Utthunga Technologies Pvt. Ltd.',
    'Macleods Pharmaceuticals Ltd.',
    'Frontech Private Limited',
    'Tata Consultancy Services',
    'LG Software Company',
    'Decotales Interior',
    'Prabha Eye Clinic and Research Centre',
    'Bajaj Finance Gold Loan',
    'Buhler (India) Pvt. Ltd.',
    'Cycle Pure Agarbathies',
    'Muthoot Fincorp',
    'Kalpataru Projects International Ltd.',
    'Grasim Industries Limited',
    'The Association of People with Disability',
    'Awign Enterprises Pvt. Ltd.',
    'Featherlite Company',
    'CMS Info Systems Ltd.',
    'Sadbhav Engineering Ltd.',
    'Chezzion Consulting Solutions',
    'DealerSocket India Private Limited',
    'StoneX Group Inc.',
    'Country Delight',
    'Cognizant Technology Solutions',
    'Accenture',
    'Vishal Mega Mart',
    'SBI Life Insurance Company Ltd.',
    'Linux Laboratories Private Limited',
    'Toshiba Software India Private Limited',
    'IBM India Private Limited',
    'Ogilvy',
    'DSV Logistics',
    'GM University',
    'Brady Company India Pvt. Ltd.',
    'SILA Solutions Private Limited',
    'India STEM Foundation',
    'Zydus Healthcare Limited',
  ];
  for (const name of requiredNames) {
    assert.ok(alumniCompanies.some((company) => company.name === name), `missing requested organization: ${name}`);
  }

  const removedIds = [
    'retouch-it-services',
    'pristine-pearl-pharma',
    'indusind-general-insurance',
    'labour-department',
    'chitradurga-medical-college',
    'tackle-d',
    'government-hospital-kuwait',
    'oraiyan-groups',
    'ayu-healthcare',
    'sai-advertisers',
    'melodys-ambrosia',
    'niwas-housing-finance',
    'alcon-consulting-engineers',
    'itzu-international',
  ];
  for (const id of removedIds) {
    assert.ok(!alumniCompanies.some((company) => company.id === id), `unresolved employer should be removed: ${id}`);
  }

  const advocates = alumniCompanies.find((company) => company.id === 'advocates');
  const professor = alumniCompanies.find((company) => company.id === 'assistant-professor-government');
  assert.equal(advocates?.name, 'Advocates');
  assert.equal(advocates?.illustration, 'advocates');
  assert.equal(advocates?.objectKey, 'alumni-workplaces/advocates.svg');
  assert.equal(professor?.name, 'Assistant Professor – Government Job');
  assert.equal(professor?.illustration, 'assistant-professor');
  assert.equal(professor?.objectKey, 'alumni-workplaces/assistant-professor-government.svg');
});

test('alumni logo URLs never point to unintended third-party image hosts', () => {
  assert.equal(PUBLIC_R2_ASSET_BASE_URL, 'https://pub-6d2c83b05d87448ea7a86eb3f863e6b5.r2.dev');
  for (const company of alumniCompanies) {
    const url = new URL(company.imageUrl);
    assert.equal(url.origin, PUBLIC_R2_ASSET_BASE_URL);
    assert.equal(url.pathname, `/${company.objectKey}`);
  }
});

test('LinkedIn profile-picture recovery updates Linux Laboratories and Frontech', () => {
  const recovered = [
    ['linux-laboratories', 'alumni-workplaces/linux-laboratories.png', 'https://in.linkedin.com/company/linuxlaboratories'],
    ['frontech', 'alumni-workplaces/frontech.png', 'https://in.linkedin.com/company/frontechonline'],
  ];
  for (const [id, objectKey, sourceUrl] of recovered) {
    const company = alumniCompanies.find((entry) => entry.id === id);
    assert.equal(company?.objectKey, objectKey);
    assert.equal(company?.imageUrl, `${PUBLIC_R2_ASSET_BASE_URL}/${objectKey}`);
    assert.equal(company?.sourceUrl, sourceUrl);
    assert.equal(company?.logoAvailable, true);
    assert.equal(company?.verificationStatus, 'trusted-reference');
  }
});

test('no employer entry remains in text-fallback state', () => {
  const textFallbackEmployers = alumniCompanies.filter(
    (company) => !company.illustration && company.logoAvailable === false,
  );
  assert.deepEqual(textFallbackEmployers, []);
});

test('Suez Projects and Cycle Pure use corrected verified R2 assets exactly once', () => {
  const expected = [
    ['suez-projects', 'Suez Projects Private Limited', 'alumni-workplaces/suez-projects.svg', 'https://www.suez.com/-/media/suez-global/files/india/publication-docs/csr-policy-sppl.pdf'],
    ['cycle-pure-agarbathies', 'Cycle Pure Agarbathies', 'alumni-workplaces/cycle-pure-agarbathies.png', 'https://www.nrrs.com/agarbathi/'],
  ];
  for (const [id, name, objectKey, sourceUrl] of expected) {
    const matches = alumniCompanies.filter((company) => company.id === id);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].name, name);
    assert.equal(matches[0].objectKey, objectKey);
    assert.equal(matches[0].imageUrl, `${PUBLIC_R2_ASSET_BASE_URL}/${objectKey}`);
    assert.equal(matches[0].sourceUrl, sourceUrl);
    assert.equal(matches[0].logoAvailable, true);
    assert.equal(matches[0].verificationStatus, 'official');
  }
});

test('Axis Bank uses a valid replacement SVG rather than the malformed asset', () => {
  const axisBank = alumniCompanies.find((company) => company.id === 'axis-bank');
  assert.equal(axisBank?.objectKey, 'alumni-workplaces/axis-bank.svg');
  assert.equal(axisBank?.imageUrl, `${PUBLIC_R2_ASSET_BASE_URL}/alumni-workplaces/axis-bank.svg`);
  assert.equal(axisBank?.verificationStatus, 'trusted-reference');
  assert.equal(axisBank?.logoAvailable, true);
});

test('official website favicon recovery updates the four verified employers', () => {
  const recovered = [
    ['smarsh', 'alumni-workplaces/smarsh.png'],
    ['axiro-semiconductor', 'alumni-workplaces/axiro-semiconductor.png'],
    ['decotales-interior', 'alumni-workplaces/decotales-interior.png'],
    ['chezzion-consulting', 'alumni-workplaces/chezzion-consulting.png'],
  ];
  for (const [id, objectKey] of recovered) {
    const company = alumniCompanies.find((entry) => entry.id === id);
    assert.equal(company?.objectKey, objectKey);
    assert.equal(company?.logoAvailable, true);
  }
});

test('all available logo and illustration URLs return viewable image responses', async () => {
  for (const company of alumniCompanies) {
    if (company.logoAvailable === false) continue;
    const response = await fetch(company.imageUrl);
    assert.equal(response.status, 200, `missing or inaccessible asset: ${company.name}`);
    const contentType = response.headers.get('content-type') || '';
    assert.match(contentType, /^image\/(?:png|svg\+xml|webp)/, `invalid image content type: ${company.name}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    assert.ok(bytes.byteLength > 32, `empty or invalid image payload: ${company.name}`);
  }
});

test('second official logo recovery pass updates the repaired priority employers', () => {
  const recovered = [
    ['deshpande-foundation', 'alumni-workplaces/deshpande-foundation.png'],
    ['cholamandalam-finance', 'alumni-workplaces/cholamandalam-finance.svg'],
    ['toshiba-software-india', 'alumni-workplaces/toshiba-software-india.png'],
    ['zydus-healthcare', 'alumni-workplaces/zydus-healthcare.png'],
  ];
  for (const [id, objectKey] of recovered) {
    const company = alumniCompanies.find((entry) => entry.id === id);
    assert.equal(company?.objectKey, objectKey);
    assert.equal(company?.logoAvailable, true);
  }
});

test('homepage uses five marquee rows and the requested alternating directions', async () => {
  const component = await readFile(
    new URL('../src/components/AlumniCompaniesShowcase.tsx', import.meta.url),
    'utf8',
  );
  assert.equal((component.match(/data-direction=/g) || []).length, 5);
  assert.deepEqual(
    [...component.matchAll(/data-direction="(right|left)"/g)].map((match) => match[1]),
    ['right', 'left', 'right', 'left', 'right'],
  );
  assert.match(component, /alumni-marquee-right/);
  assert.match(component, /alumni-marquee-left/);
  assert.match(component, /alumni-marquee-right-slow/);
  assert.match(component, /alumni-marquee-left-slow/);
  assert.match(component, /alumni-marquee-right-faster/);
  assert.match(component, /renderCycle\(firstRow, 1\)/);
  assert.match(component, /renderCycle\(firstRow, 21, true\)/);
  assert.match(component, /renderCycle\(secondRow, 2\)/);
  assert.match(component, /renderCycle\(secondRow, 22, true\)/);
  assert.match(component, /renderCycle\(thirdRow, 3\)/);
  assert.match(component, /renderCycle\(thirdRow, 23, true\)/);
  assert.match(component, /renderCycle\(fourthRow, 4\)/);
  assert.match(component, /renderCycle\(fourthRow, 24, true\)/);
  assert.match(component, /renderCycle\(fifthRow, 5\)/);
  assert.match(component, /renderCycle\(fifthRow, 25, true\)/);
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

test('five compact marquee rows use different continuous animations', async () => {
  const css = await readFile(new URL('../src/index.css', import.meta.url), 'utf8');
  assert.match(css, /alumni-marquee-right 54s linear infinite/);
  assert.match(css, /alumni-marquee-left 62s linear infinite/);
  assert.match(css, /\.alumni-marquee-right-slow\s*\{[\s\S]*animation:\s*alumni-marquee-right 70s linear infinite/);
  assert.match(css, /\.alumni-marquee-left-slow\s*\{[\s\S]*animation:\s*alumni-marquee-left 78s linear infinite/);
  assert.match(css, /\.alumni-marquee-right-faster\s*\{[\s\S]*animation:\s*alumni-marquee-right 58s linear infinite/);
  assert.match(css, /width:\s*clamp\(8\.25rem,\s*11vw,\s*10\.5rem\)/);
  assert.match(css, /height:\s*clamp\(4\.25rem,\s*6vw,\s*5rem\)/);
  assert.match(css, /object-fit:\s*contain/);
  assert.match(css, /alumni-company-name/);
});

test('missing logo handling and accessible alt text are implemented', async () => {
  const component = await readFile(
    new URL('../src/components/AlumniCompaniesShowcase.tsx', import.meta.url),
    'utf8',
  );
  assert.match(component, /onError=\{\(\) => setFailed\(true\)\}/);
  assert.match(component, /const showFallback = failed \|\| company\.logoAvailable === false;/);
  assert.match(component, /alt=\{company\.altText \|\|/);
  assert.match(component, /aria-label=\{company\.name\}/);
});

test('special illustrations are separate original SVG assets', async () => {
  const [advocatesSvg, professorSvg] = await Promise.all([
    readFile(new URL('../public/assets/advocates.svg', import.meta.url), 'utf8'),
    readFile(new URL('../public/assets/assistant-professor-government.svg', import.meta.url), 'utf8'),
  ]);
  assert.notEqual(advocatesSvg, professorSvg);
  assert.match(advocatesSvg, /judge's gavel/i);
  assert.match(advocatesSvg, /scales of justice/i);
  assert.match(advocatesSvg, /law books/i);
  assert.match(professorSvg, /professor/i);
  assert.match(professorSvg, /government institution/i);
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

test('mobile showcase CSS prevents page-level horizontal overflow and keeps compact cards', async () => {
  const css = await readFile(new URL('../src/index.css', import.meta.url), 'utf8');
  assert.match(css, /\.alumni-showcase\s*\{[\s\S]*overflow:\s*hidden/);
  assert.match(css, /body\s*\{[\s\S]*overflow-x:\s*clip/);
  assert.match(css, /@keyframes alumni-marquee-right\s*\{\s*from\s*\{\s*transform:\s*translateX\(-50%\)/);
  assert.match(css, /@keyframes alumni-marquee-left\s*\{\s*from\s*\{\s*transform:\s*translateX\(0\)/);
  assert.match(css, /alumni-marquee-right 54s linear infinite/);
  assert.match(css, /alumni-marquee-left 62s linear infinite/);
  assert.match(css, /@keyframes alumni-marquee-right\s*\{[\s\S]*to\s*\{\s*transform:\s*translateX\(0\)/);
  assert.match(css, /@keyframes alumni-marquee-left\s*\{[\s\S]*to\s*\{\s*transform:\s*translateX\(-50%\)/);
  assert.match(css, /@media \(max-width:\s*640px\)[\s\S]*width:\s*7\.25rem/);
  assert.match(css, /@media \(max-width:\s*640px\)[\s\S]*height:\s*4\.25rem/);
});
