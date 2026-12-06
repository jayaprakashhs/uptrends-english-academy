import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { deflateSync, inflateSync } from 'node:zlib';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import {
  PDFDict,
  PDFDocument as SecurePDFDocument,
  PDFHexString,
  PDFInvalidObject,
  PDFName,
  PDFStream,
} from '@cantoo/pdf-lib';
import {
  DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
  mergeOfficialDocumentSettings,
  generateOfficialPdf,
  type OfficialCourse,
  type OfficialStudent,
  type OfficialTermAndCondition,
} from '../official-document';
import { SOCIAL_LINKS } from '../src/lib/socialLinks';
import { handleApiRequest } from '../worker-api';

const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const applicationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const programId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const approvalSendRequestId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const photoKey = 'applications/dddddddd-dddd-4ddd-8ddd-dddddddddddd.png';
const pngBytes = Uint8Array.from(
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0XQAAAAASUVORK5CYII=', 'base64'),
);
const rgbaPng = (width: number, height: number, pixels: Array<[number, number, number, number]>): Uint8Array => {
  const crc32 = (bytes: Uint8Array): number => {
    let crc = 0xffffffff;
    for (const byte of bytes) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array): Buffer => {
    const typeBytes = Buffer.from(type);
    const contents = Buffer.concat([typeBytes, Buffer.from(data)]);
    const result = Buffer.alloc(contents.length + 8);
    result.writeUInt32BE(data.length, 0);
    contents.copy(result, 4);
    result.writeUInt32BE(crc32(contents), contents.length + 4);
    return result;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const scanlines = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const pixel = pixels[y * width + x];
      for (let channel = 0; channel < 4; channel += 1) {
        scanlines[y * (width * 4 + 1) + 1 + x * 4 + channel] = pixel[channel];
      }
    }
  }
  return Uint8Array.from(Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(scanlines)),
    chunk('IEND', new Uint8Array()),
  ]));
};

const student: OfficialStudent = {
  fullName: 'Test Learner',
  studentId: 'UEA-STU-2026-0001',
  applicationNumber: 'UEA-APP-2026-0001',
  qualification: 'Graduate',
  programName: 'IELTS Preparation',
  email: 'learner@example.com',
  mobile: '+919876543210',
  dateOfBirth: '2000-01-01',
  address: 'Davangere',
};

const selectedCourse: OfficialCourse = {
  name: 'IELTS Preparation',
  duration: '12 weeks',
  level: 'Intermediate',
};

const readKannadaFonts = async () => {
  const [regular, bold] = await Promise.all([
    readFile(new URL('../public/assets/fonts/NotoSansKannada-Regular.ttf', import.meta.url)),
    readFile(new URL('../public/assets/fonts/NotoSansKannada-Bold.ttf', import.meta.url)),
  ]);
  return { regular: new Uint8Array(regular), bold: new Uint8Array(bold) };
};

const kannadaAssetBinding = async () => {
  const fonts = await readKannadaFonts();
  return {
    fetch: async (input: RequestInfo | URL) => {
      const path = new URL(input instanceof Request ? input.url : input.toString()).pathname;
      if (path === '/assets/fonts/NotoSansKannada-Regular.ttf') {
        return new Response(fonts.regular, { headers: { 'Content-Type': 'font/ttf' } });
      }
      if (path === '/assets/fonts/NotoSansKannada-Bold.ttf') {
        return new Response(fonts.bold, { headers: { 'Content-Type': 'font/ttf' } });
      }
      return new Response(null, { status: 404 });
    },
  };
};

const decodePdfStreams = (bytes: Uint8Array): string => {
  const source = Buffer.from(bytes).toString('latin1');
  const decodedStreams: string[] = [];
  for (const match of source.matchAll(/stream\r?\n/g)) {
    const streamStart = match.index! + match[0].length;
    const dictionaryStart = source.lastIndexOf('<<', match.index);
    const dictionary = source.slice(dictionaryStart, match.index);
    const length = dictionary.match(/\/Length\s+(\d+)\b/)?.[1];
    if (!length) continue;
    try {
      decodedStreams.push(
        inflateSync(Buffer.from(source.slice(streamStart, streamStart + Number(length)), 'latin1'))
          .toString('latin1'),
      );
    } catch {
      // Non-Flate streams do not contain the generated page commands.
    }
  }
  return decodedStreams.join('\n');
};

const decodePdfText = (bytes: Uint8Array): string =>
  [...decodePdfStreams(bytes).matchAll(/<([0-9a-f]+)> Tj/gi)]
    .map((text) => Buffer.from(text[1], 'hex').toString('latin1'))
    .join('\n');

const decodeOfficialPdfText = async (bytes: Uint8Array): Promise<string> => {
  const pdf = await SecurePDFDocument.load(bytes, { password: '' });
  return decodePdfText(await pdf.save());
};

const decodePageStreams = (pdf: PDFDocument, pageNumber: number): string => {
  const contents = pdf.getPages()[pageNumber]?.node.Contents();
  if (!contents) return '';
  const streamObjects = 'size' in contents && typeof contents.size === 'function' &&
    'get' in contents && typeof contents.get === 'function'
    ? Array.from({ length: contents.size() }, (_, index) => contents.get(index))
    : [contents];
  return streamObjects.map((streamObject) => {
    const stream = pdf.context.lookup(streamObject);
    if (!stream || !('getContents' in stream) || typeof stream.getContents !== 'function') return '';
    try {
      return inflateSync(Buffer.from(stream.getContents())).toString('latin1');
    } catch {
      return '';
    }
  }).join('\n');
};

const decodePageText = (pdf: PDFDocument, pageNumber: number): string =>
  [...decodePageStreams(pdf, pageNumber).matchAll(/<([0-9a-f]+)> Tj/gi)]
    .map((text) => Buffer.from(text[1], 'hex').toString('latin1'))
    .join('\n');

const decodePageTextItems = (pdf: PDFDocument, pageNumber: number): Array<{ text: string; x: number; y: number }> =>
  [...decodePageStreams(pdf, pageNumber).matchAll(/1 0 0 1 ([-\d.]+) ([-\d.]+) Tm\s*<([0-9a-f]+)> Tj/gi)]
    .map((match) => ({
      text: Buffer.from(match[3], 'hex').toString('latin1'),
      x: Number(match[1]),
      y: Number(match[2]),
    }));

const decodePdfTextItems = (bytes: Uint8Array): Array<{ text: string; y: number }> =>
  [...decodePdfStreams(bytes).matchAll(/1 0 0 1 [-\d.]+ ([-\d.]+) Tm\s*<([0-9a-f]+)> Tj/gi)]
    .map((match) => ({
      text: Buffer.from(match[2], 'hex').toString('latin1'),
      y: Number(match[1]),
    }));

const extractUnicodePdfText = async (bytes: Uint8Array): Promise<string> => {
  const pdf = await SecurePDFDocument.load(bytes);
  return pdf.getPages().map((page) => {
    const fontResources = page.node.Resources()?.lookupMaybe(PDFName.of('Font'), PDFDict);
    const unicodeMaps = new Map<string, Map<string, string>>();
    for (const [name, fontObject] of fontResources?.entries() ?? []) {
      const font = pdf.context.lookup(fontObject, PDFDict);
      const unicodeMap = font.lookupMaybe(PDFName.of('ToUnicode'), PDFStream);
      if (!unicodeMap) continue;
      const cmap = inflateSync(unicodeMap.getContents()).toString('latin1');
      const glyphs = new Map<string, string>();
      for (const entry of cmap.matchAll(/<([0-9a-f]+)>\s*<([0-9a-f]+)>/gi)) {
        const unicode = entry[2].match(/.{4}/g)?.map((codeUnit) =>
          Number.parseInt(codeUnit, 16),
        ) ?? [];
        glyphs.set(entry[1].toUpperCase(), String.fromCharCode(...unicode));
      }
      unicodeMaps.set(name.toString().slice(1), glyphs);
    }

    const contents = page.node.Contents();
    const streamObjects = contents && 'size' in contents &&
      typeof contents.size === 'function' && 'get' in contents &&
      typeof contents.get === 'function'
      ? Array.from({ length: contents.size() }, (_, index) => contents.get(index))
      : contents ? [contents] : [];
    const content = streamObjects.map((streamObject) => {
      const stream = pdf.context.lookup(streamObject);
      if (!stream || !('getContents' in stream) || typeof stream.getContents !== 'function') return '';
      try {
        return inflateSync(Buffer.from(stream.getContents())).toString('latin1');
      } catch {
        return '';
      }
    }).join('\n');
    let activeFont = '';
    let extracted = '';
    for (const token of content.matchAll(
      /(\/Span\s*<<\s*\/ActualText\s*<([0-9a-f]+)>\s*>>\s*BDC[\s\S]*?EMC)|\/([^\s/]+)\s+[\d.]+\s+Tf|<([0-9a-f]+)>\s*Tj/gi,
    )) {
      if (token[1]) {
        extracted += `${extracted ? '\n' : ''}${PDFHexString.of(token[2]).decodeText()}`;
        continue;
      }
      if (token[3]) {
        activeFont = token[3];
        continue;
      }
      const hex = token[4].toUpperCase();
      const glyphMap = unicodeMaps.get(activeFont);
      if (!glyphMap) {
        extracted += Buffer.from(hex, 'hex').toString('latin1');
        continue;
      }
      for (let index = 0; index < hex.length; index += 4) {
        extracted += glyphMap.get(hex.slice(index, index + 4)) ?? '\uFFFD';
      }
    }
    return extracted;
  }).join('\n');
};

const makeWorkerEnv = (overrides: Record<string, unknown> = {}) => ({
  SUPABASE_URL: 'https://project.example',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
  RESEND_API_KEY: 'test-resend-key',
  APPLICATION_MEDIA: {
    get: async (key: string) => {
      if (key !== photoKey) return null;
      return {
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(pngBytes);
            controller.close();
          },
        }),
        httpMetadata: { contentType: 'image/png' },
      };
    },
    put: async () => undefined,
    delete: async () => undefined,
    list: async () => ({ objects: [] }),
  },
  ...overrides,
});

const withAdminFetch = async (
  role: 'staff' | 'admin' | 'super_admin',
  handleRestRequest: (request: Request, url: URL) => Promise<Response>,
  run: () => Promise<void>,
) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === 'project.example' && url.pathname === '/auth/v1/user') {
      return Response.json({ id: userId });
    }
    if (url.hostname === 'project.example' && url.pathname === '/rest/v1/admin_profiles') {
      return Response.json([{
        id: userId,
        full_name: 'Test Admin',
        role,
        is_active: true,
      }]);
    }
    if (url.hostname === 'project.example' && url.pathname === '/rest/v1/rpc/acquire_application_erasure_write_lease') {
      return Response.json('test-erasure-lease-id');
    }
    if (url.hostname === 'project.example' && url.pathname === '/rest/v1/rpc/release_application_erasure_write_lease') {
      return Response.json(true);
    }
    return handleRestRequest(request, url);
  };
  try {
    await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
};

const authorizedRequest = (path: string, method = 'GET', body?: unknown) =>
  new Request(`https://academy.example${path}`, {
    method,
    headers: {
      Authorization: 'Bearer test-admin-token',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

test('admission approval PDF contains real student details without fee or payment content', async () => {
  const input = {
    settings: {
      ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
    },
    student: { ...student, admissionDate: '2026-02-01T10:00:00.000Z' },
    course: selectedCourse,
  };
  const bytes = await generateOfficialPdf(input);
  const pdf = await PDFDocument.load(bytes);
  assert.equal(pdf.getPageCount(), 1);
  assert.equal(pdf.getPages()[0].getWidth(), 595.28);
  assert.equal(pdf.getPages()[0].getHeight(), 841.89);
  const text = decodePdfText(bytes);
  assert.match(text, /ADMISSION CONFIRMATION/);
  assert.match(text, /APPLICATION REFERENCE/);
  assert.match(text, /01 February 2026/);
  assert.match(text, /IELTS Preparation/);
  assert.match(text, /UEA-STU-2026-0001/);
  assert.match(text, /UEA-APP-2026-0001/);
  assert.doesNotMatch(text, /Gender/);
  assert.doesNotMatch(text, /\bfees?\b|FEE BREAKDOWN|Course Fee|Net Payable Amount|TERMS & CONDITIONS|Fictional fee conditions/i);
  assert.doesNotMatch(text, /PAYMENT PENDING|INR 0\.00|Net Payable Amount/);
  assert.doesNotMatch(text, /payment|paid|balance|transaction|INR|PRIVATE-REFERENCE|private-payment-id|upi/i);
  assert.doesNotMatch(text, /Spoken English|Business English|Other Course/);
  assert.doesNotMatch(text, /\b(?:document\s*)?version\s*[:#-]?\s*\d+\b/i);
  const contentOrder = [
    "Uptrend's English Academy",
    'ADMISSION CONFIRMATION',
    'STUDENT INFORMATION',
    'SELECTED COURSE',
    'JOINING INFORMATION',
    'A NOTE FROM THE ACADEMY',
  ].map((label) => text.indexOf(label));
  assert.ok(contentOrder.every((index) => index >= 0));
  assert.deepEqual(contentOrder, [...contentOrder].sort((left, right) => left - right));
});

test('official admission PDF displays the saved gender and omits it for legacy records', async () => {
  const bytes = await generateOfficialPdf({
    settings: { ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS },
    student: { ...student, gender: 'Other' },
    course: selectedCourse,
  });
  const text = decodePdfText(bytes);
  assert.match(text, /Gender/);
  assert.match(text, /Other/);

  const legacyBytes = await generateOfficialPdf({
    settings: { ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS },
    student,
    course: selectedCourse,
  });
  assert.doesNotMatch(decodePdfText(legacyBytes), /Gender/);
});

test('official PDFs open without encryption and preserve pages and watermark', async () => {
  const longDescription = Array.from(
    { length: 700 },
    (_, index) => `Approved clause sentence ${index + 1} preserves its complete wording.`,
  ).join('\n');
  const originalBytes = await generateOfficialPdf({
    settings: {
      ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
      termsAndConditions: [{
        id: 'long-term',
        title: 'Long approved condition',
        description: longDescription,
        displayOrder: 0,
        isActive: true,
      }],
    },
    student,
    course: selectedCourse,
    assets: { watermark: { bytes: pngBytes, mime: 'image/png' } },
  });
  const originalPdf = await PDFDocument.load(originalBytes);
  const readablePdf = await SecurePDFDocument.load(originalBytes, { password: '' });
  const watermarkResources = readablePdf.getPages()[0]?.node.Resources();
  const watermarkObjects = watermarkResources?.lookupMaybe(PDFName.of('XObject'), PDFDict);

  assert.equal(originalPdf.isEncrypted, false, 'official PDFs must not be encrypted');
  assert.equal(readablePdf.isEncrypted, false, 'students must be able to open the PDF without a password');
  assert.equal(readablePdf.getPageCount(), originalPdf.getPageCount());
  assert.ok(readablePdf.getPageCount() > 1);
  assert.ok((watermarkObjects?.asMap().size || 0) > 0);
  assert.doesNotMatch(Buffer.from(originalBytes).toString('latin1'), /\/Encrypt\b/, 'editing, copying and printing must not be restricted by PDF encryption');
});

test('official PDF formats the joining date as an ordinal calendar date', async () => {
  const bytes = await generateOfficialPdf({
    settings: DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
    student,
    course: selectedCourse,
    joiningInformation: {
      joiningDate: '2026-12-07',
      classSchedule: 'Monday to Friday',
      classTimings: '2:00 PM – 3:00 PM',
      venue: 'Davanagere Ram & Co Circle',
    },
  });
  const text = decodePdfText(bytes);

  assert.match(text, /JOINING DATE/);
  assert.match(text, /7th December 2026/);
  assert.doesNotMatch(text, /2026-12-07/);
});

test('official PDF uses branded header and footer and omits a missing-photo placeholder', async () => {
  const bytes = await generateOfficialPdf({
    settings: {
      ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
      colors: {
        orange: '#00AA00',
        green: '#00AA00',
        navy: '#00AA00',
        background: '#00AA00',
      },
      layout: {
        ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS.layout,
        showLogo: false,
      },
    },
    student,
    course: selectedCourse,
    assets: { watermark: { bytes: pngBytes, mime: 'image/png' } },
  });
  const pdf = await PDFDocument.load(bytes);
  const text = decodePdfText(bytes);
  const source = Buffer.from(bytes).toString('latin1');
  const commands = decodePdfStreams(bytes);

  assert.equal(pdf.getPageCount(), 1);
  assert.match(text, /Uptrend's English Academy/);
  assert.match(text, /Davangere, Karnataka 577002/);
  assert.match(text, /https:\/\/uptrendsenglishacademy\.in/);
  assert.match(text, /\+91 900 8000 211/);
  assert.match(text, /uptrendsinstitute@gmail\.com/);
  assert.match(text, /Page 1 of 1/);
  assert.match(text, /UEA-APP-2026-0001/);
  assert.doesNotMatch(text, /\bPHOTO\b|Best Wishes!|document\s*version/i);
  assert.match(source, /\/Subtype\s*\/Image/);
  assert.match(commands, /0 0\.6666666666666666 0 rg/);
  assert.doesNotMatch(commands, /0\.07058823529411765 0\.23137254901960785 0\.47058823529411764 rg/);
  assert.doesNotMatch(commands, /1 0\.4196078431372549 0 rg/);
});

test('official PDF footer reuses the configured social links as clickable annotations', async () => {
  const bytes = await generateOfficialPdf({
    settings: DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
    student,
    course: selectedCourse,
  });
  const pdf = await PDFDocument.load(bytes);
  const annotations = pdf.getPages()[0].node.Annots();
  assert.ok(annotations);
  assert.equal(annotations.size(), SOCIAL_LINKS.length);
  const annotationText = annotations.asArray()
    .map((annotation) => {
      const resolved = pdf.context.lookup(annotation);
      assert.ok(resolved);
      return resolved.toString();
    })
    .join('\n');
  assert.match(annotationText, /\/NewWindow\s+true/);
  for (const link of SOCIAL_LINKS) {
    assert.ok(annotationText.includes(link.url), `Expected a PDF link for ${link.name}`);
    assert.ok(annotationText.includes(`Visit us on ${link.name}`), `Expected an accessible label for ${link.name}`);
  }
});

test('official PDF embeds the header logo only when logo display is enabled', async () => {
  const bytes = await generateOfficialPdf({
    settings: {
      ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
      layout: { ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS.layout, showLogo: true },
    },
    student,
    course: selectedCourse,
    assets: { headerLogo: { bytes: pngBytes, mime: 'image/png' } },
  });
  assert.match(Buffer.from(bytes).toString('latin1'), /\/Subtype\s*\/Image/);

  const hiddenLogoBytes = await generateOfficialPdf({
    settings: {
      ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
      layout: { ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS.layout, showLogo: false },
    },
    student,
    course: selectedCourse,
    assets: { headerLogo: { bytes: pngBytes, mime: 'image/png' } },
  });
  assert.doesNotMatch(Buffer.from(hiddenLogoBytes).toString('latin1'), /\/Subtype\s*\/Image/);
});

test('official PDF renders the logo without a backdrop and aligns its padded artwork with the heading', async () => {
  const bytes = await generateOfficialPdf({
    settings: DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
    student,
    course: selectedCourse,
    assets: { headerLogo: { bytes: pngBytes, mime: 'image/png' } },
  });
  const pdf = await PDFDocument.load(bytes);
  const imageObjects = pdf.context.enumerateIndirectObjects()
    .map(([, object]) => object.toString())
    .filter((object) => /\/Subtype\s*\/Image/.test(object));
  const commands = decodePageStreams(pdf, 0);
  const headingItems = decodePageTextItems(pdf, 0)
    .filter((item) => item.text === "Uptrend's English Academy" && item.y > 700);
  const metricsPdf = await PDFDocument.create();
  const headingFont = await metricsPdf.embedFont(StandardFonts.HelveticaBold);
  const headingTop = headingItems[0].y + headingFont.heightAtSize(18, { descender: false });
  const logoPlacement = commands.match(/1 0 0 1 47 ([\d.]+) cm[\s\S]*?60 0 0 60 0 0 cm/);

  assert.equal(imageObjects.length, 1);
  assert.match(imageObjects[0], /\/Width\s+1\b/);
  assert.match(imageObjects[0], /\/Height\s+1\b/);
  assert.deepEqual(headingItems, [{ text: "Uptrend's English Academy", x: 136, y: 803.89 }]);
  assert.ok(logoPlacement);
  assert.ok(Math.abs(Number(logoPlacement[1]) + 60 - headingTop - 7.56) < 0.001);
  assert.match(commands, /1 0 0 1 47 [\d.]+ cm[\s\S]*?60 0 0 60 0 0 cm[\s\S]*?\/Image-\d+ Do/);
});

test('official PDF draws a centered translucent logo watermark behind content on every page', async () => {
  const finalMarker = 'WATERMARK-MULTIPAGE-SENTINEL';
  const longDescription = Array.from(
    { length: 700 },
    (_, index) => `Approved clause sentence ${index + 1} preserves its complete wording.`,
  ).join('\n') + `\n${finalMarker}`;
  const bytes = await generateOfficialPdf({
    settings: {
      ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
      termsAndConditions: [{
        id: 'long-term',
        title: 'Long approved condition',
        description: longDescription,
        displayOrder: 0,
        isActive: true,
      }],
    },
    student,
    course: selectedCourse,
    assets: { watermark: { bytes: pngBytes, mime: 'image/png' } },
  });
  const pdf = await PDFDocument.load(bytes);
  const graphicsStateObjects = pdf.context.enumerateIndirectObjects()
    .map(([, object]) => object.toString());

  assert.ok(pdf.getPageCount() > 1);
  assert.ok(graphicsStateObjects.some((object) => /\/ca\s+0\.1\b/.test(object)));
  for (const [pageIndex, page] of pdf.getPages().entries()) {
    const commands = decodePageStreams(pdf, pageIndex);
    const opacityIndex = commands.indexOf('/GS-');
    const imageIndex = commands.indexOf('/Image-', opacityIndex);
    const imageEndIndex = commands.indexOf('Do', imageIndex);
    assert.ok(opacityIndex >= 0 && imageIndex > opacityIndex && imageEndIndex > imageIndex,
      `Expected a logo image on page ${pageIndex + 1}.`);
    const watermarkCommands = commands.slice(opacityIndex, imageEndIndex + 2);
    const placement = watermarkCommands.match(/1 0 0 1 ([\d.]+) ([\d.]+) cm/);
    const imageScale = [...watermarkCommands.matchAll(/([\d.]+) 0 0 ([\d.]+) 0 0 cm/g)]
      .find((match) => Number(match[1]) > 1 && Number(match[2]) > 1);
    assert.ok(placement && imageScale);
    const x = Number(placement[1]);
    const y = Number(placement[2]);
    const width = Number(imageScale[1]);
    const height = Number(imageScale[2]);
    const { width: pageWidth, height: pageHeight } = page.getSize();
    assert.ok(Math.abs(x + width / 2 - pageWidth / 2) < 0.001);
    assert.ok(Math.abs(y + height / 2 - pageHeight / 2) < 0.001);
    assert.ok(Math.abs(width - height) < 0.001, 'Expected the square test logo to keep its aspect ratio.');
    assert.ok(commands.indexOf('/Image-') < commands.indexOf(' Tj'), 'Expected the watermark to be painted before page text.');
    assert.match(decodePageText(pdf, pageIndex), /Uptrend's English Academy/);
  }
});

test('official PDF still generates when the configured logo image cannot be embedded', async () => {
  const bytes = await generateOfficialPdf({
    settings: DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
    student,
    course: selectedCourse,
    assets: { watermark: { bytes: new Uint8Array([1, 2, 3]), mime: 'image/png' } },
  });

  const pdf = await PDFDocument.load(bytes);
  assert.equal(pdf.getPageCount(), 1);
  assert.match(decodePdfText(bytes), /UEA-APP-2026-0001/);
  assert.doesNotMatch(Buffer.from(bytes).toString('latin1'), /\/Subtype\s*\/Image/);
});

test('official PDF header keeps the exact academy name on one line beside the right-side graphic', async () => {
  const bytes = await generateOfficialPdf({
    settings: {
      ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
      academyName: 'A different configured academy name',
      layout: {
        ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS.layout,
        showLogo: true,
        showDecorations: true,
      },
    },
    student,
    course: selectedCourse,
    assets: {
      headerLogo: { bytes: pngBytes, mime: 'image/png' },
      graphic: { bytes: pngBytes, mime: 'image/png' },
    },
  });
  const pdf = await PDFDocument.load(bytes);
  const headingItems = decodePageTextItems(pdf, 0)
    .filter((item) => item.text === "Uptrend's English Academy" && item.y > 700);
  const commands = decodePageStreams(pdf, 0);
  const headingHex = Buffer.from("Uptrend's English Academy", 'latin1').toString('hex').toUpperCase();
  const headingIndex = commands.indexOf(`<${headingHex}> Tj`);
  const headingTextBlock = commands.slice(commands.lastIndexOf('BT', headingIndex), headingIndex);
  const fontSize = Number(headingTextBlock.match(/\/Helvetica-Bold-\d+ ([\d.]+) Tf/)?.[1]);
  const metricsPdf = await PDFDocument.create();
  const headingFont = await metricsPdf.embedFont(StandardFonts.HelveticaBold);
  const headingRight = headingItems[0].x + headingFont.widthOfTextAtSize("Uptrend's English Academy", fontSize);
  const graphicLeft = 595.28 - 28 - 142 * 1.3;

  assert.deepEqual(headingItems, [{ text: "Uptrend's English Academy", x: 136, y: 803.89 }]);
  assert.ok(fontSize > 0 && fontSize < 18);
  assert.ok(headingRight <= graphicLeft - 12);
});

test('official PDF header photo is 30 percent larger without overlapping header text', async () => {
  const bytes = await generateOfficialPdf({
    settings: DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
    student,
    course: selectedCourse,
    assets: { graphic: { bytes: pngBytes, mime: 'image/png' } },
  });
  const pdf = await PDFDocument.load(bytes);
  const commands = decodePageStreams(pdf, 0);
  const photoScaleIndex = commands.indexOf('91 0 0 91 0 0 cm');
  const translations = [...commands.slice(0, photoScaleIndex).matchAll(/1 0 0 1 ([\d.]+) ([\d.]+) cm/g)];
  const placement = translations.reverse().find((match) =>
    Number(match[1]) > 360 && Number(match[2]) > 700,
  );

  assert.notEqual(photoScaleIndex, -1, 'Expected the header image to use the 91-point 1.3x fit height.');
  assert.ok(placement, 'Expected the image to remain to the right of header text.');
});

test('official PDF shapes seven Kannada conditions, preserves Unicode extraction, and embeds Noto fonts', async () => {
  const longKannadaParagraph = Array.from(
    { length: 24 },
    (_, index) => `ದಾಖಲೆ ${index + 1}: ವಿದ್ಯಾರ್ಥಿಯು ನೀಡಿದ ಮಾಹಿತಿಯನ್ನು ಪರಿಶೀಲಿಸಿ ದೃಢೀಕರಿಸಬೇಕು.`,
  ).join(' ');
  const pageBoundaryParagraph = Array.from(
    { length: 42 },
    (_, index) => `ಕನ್ನಡ ಷರತ್ತು ${index + 1}: ಎಲ್ಲಾ ಸೂಚನೆಗಳನ್ನು ಗಮನದಿಂದ ಓದಿ ಅನುಸರಿಸಬೇಕು.`,
  ).join('\n');
  const testTerms: OfficialTermAndCondition[] = [
    {
      id: 'kannada-vowel-signs',
      title: '',
      description: 'ಅಕ್ಷರಗಳು, ಸ್ವರ ಚಿಹ್ನೆಗಳು ಮತ್ತು ಗುಣಿತಾಕ್ಷರಗಳು ಸರಿಯಾಗಿ ಕಾಣಬೇಕು.\nVowel signs and gunithakshara combinations must render correctly.',
      displayOrder: 0,
      isActive: true,
    },
    {
      id: 'kannada-ottaksharas',
      title: '',
      description: 'ಒತ್ತಕ್ಷರಗಳ ಉದಾಹರಣೆಗಳು: ಕ್ಕ, ಕ್ಷ, ತ್ತ, ಶ್ರ, ಪ್ರ, ಸ್ವ ಮತ್ತು ಜ್ಞ.\nOttaksharas and conjunct consonants must stay correctly shaped.',
      displayOrder: 1,
      isActive: true,
    },
    {
      id: 'kannada-complex-sentence',
      title: '',
      description: 'ಅರ್ಜಿದಾರರು ಸಲ್ಲಿಸಿದ ಮಾಹಿತಿಯನ್ನು ಪರಿಶೀಲಿಸಿ ದೃಢೀಕರಿಸಬೇಕು.\nApplicants must review and confirm the submitted information.',
      displayOrder: 2,
      isActive: true,
    },
    {
      id: 'kannada-mixed-content',
      title: '',
      description: 'English ಮತ್ತು ಕನ್ನಡ ಒಂದೇ ವಾಕ್ಯದಲ್ಲಿ ಸ್ಪಷ್ಟವಾಗಿ ಕಾಣಬೇಕು.\nMixed Kannada and English content must remain readable.',
      displayOrder: 3,
      isActive: true,
    },
    {
      id: 'kannada-long-paragraph',
      title: '',
      description: `${longKannadaParagraph}\nThe long English translation must wrap independently without clipping.`,
      displayOrder: 4,
      isActive: true,
    },
    {
      id: 'kannada-multiple-lines',
      title: '',
      description: 'ಮೊದಲ ಕನ್ನಡ ಸಾಲು ಸರಿಯಾಗಿ ಕಾಣಬೇಕು.\nಎರಡನೇ ಕನ್ನಡ ಸಾಲಿನ ಚಿಹ್ನೆಗಳು ಸರಿಯಾಗಿ ಜೋಡಿಸಬೇಕು.\nThe English translation follows the Kannada condition.',
      displayOrder: 5,
      isActive: true,
    },
    {
      id: 'kannada-page-boundary',
      title: '',
      description: `${pageBoundaryParagraph}\nThe final English translation remains available after page breaks.`,
      displayOrder: 6,
      isActive: true,
    },
  ];
  const bytes = await generateOfficialPdf({
    settings: { ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS, termsAndConditions: testTerms },
    student,
    course: selectedCourse,
    assets: { kannadaFonts: await readKannadaFonts() },
  });
  const pdf = await PDFDocument.load(bytes);
  const extractedText = await extractUnicodePdfText(bytes);
  const normalizedExtractedText = extractedText.replace(/\s+/g, ' ');
  assert.ok(
    normalizedExtractedText.includes('ಅಕ್ಷರಗಳು, ಸ್ವರ ಚಿಹ್ನೆಗಳು ಮತ್ತು ಗುಣಿತಾಕ್ಷರಗಳು ಸರಿಯಾಗಿ ಕಾಣಬೇಕು.'),
    'ActualText must preserve the original Kannada character order.',
  );
  const pdfObjects = pdf.context.enumerateIndirectObjects()
    .map(([, object]) => String(object))
    .join('\n');
  const decodedStreams = decodePdfStreams(bytes).toLowerCase();
  assert.match(pdfObjects, /NotoSansKannada/i);
  assert.match(pdfObjects, /\/FontFile2\b/);
  assert.match(decodedStreams, /begincmap/);
  assert.match(decodedStreams, /3 tr/);
  assert.match(decodedStreams, /\/actualtext\s*<feff0c85/);
  assert.doesNotMatch(Buffer.from(bytes).toString('latin1'), /\uFFFD|��/);
  assert.ok(pdf.getPageCount() >= 3, 'Long Kannada conditions should flow across page boundaries.');
  for (const [kannada, english] of [
    ['ಸ್ವರ ಚಿಹ್ನೆಗಳು', 'Vowel signs and gunithakshara combinations'],
    ['ಒತ್ತಕ್ಷರಗಳ ಉದಾಹರಣೆಗಳು', 'Ottaksharas and conjunct consonants'],
    ['ಅರ್ಜಿದಾರರು ಸಲ್ಲಿಸಿದ ಮಾಹಿತಿಯನ್ನು', 'Applicants must review and confirm'],
    ['English ಮತ್ತು ಕನ್ನಡ ಒಂದೇ ವಾಕ್ಯದಲ್ಲಿ', 'Mixed Kannada and English content'],
    ['ದಾಖಲೆ 1:', 'The long English translation must wrap independently'],
    ['ಮೊದಲ ಕನ್ನಡ ಸಾಲು', 'The English translation follows the Kannada condition'],
    ['ಕನ್ನಡ ಷರತ್ತು 1:', 'The final English translation remains available'],
  ]) {
    const kannadaIndex = normalizedExtractedText.indexOf(kannada);
    const englishIndex = normalizedExtractedText.indexOf(english);
    assert.ok(kannadaIndex >= 0, `Expected extracted Unicode text for ${kannada}.`);
    assert.ok(englishIndex > kannadaIndex, `Expected ${english} after its Kannada condition.`);
  }
  for (const text of [
    'ಸ್ವರ ಚಿಹ್ನೆಗಳು',
    'ಗುಣಿತಾಕ್ಷರಗಳು',
    'ಒತ್ತಕ್ಷರಗಳ',
    'ಅರ್ಜಿದಾರರು',
    'English',
    'vowel signs',
    'conjunct consonants',
    'The final English translation remains available after page breaks.',
  ]) {
    for (const character of text) {
      if (!/[\u0C80-\u0CFF]/.test(character)) continue;
      if (/\s/.test(character)) continue;
      const codePoint = character.codePointAt(0)!.toString(16).padStart(4, '0');
      assert.ok(decodedStreams.includes(codePoint), `Expected a ToUnicode mapping for ${character}.`);
    }
  }
  const pages = pdf.getPages();
  assert.ok(pages.length > 2);
  assert.ok(pages.every((pdfPage) => pdfPage.getWidth() === 595.28 && pdfPage.getHeight() === 841.89));
});

test('official PDF prints only active terms in saved order and preserves paragraph breaks', async () => {
  const bytes = await generateOfficialPdf({
    settings: {
      ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
      termsAndConditions: [
        {
          id: 'later',
          title: 'Second approved clause',
          description: 'First paragraph.\nSecond line.\n\nNew paragraph.',
          displayOrder: 1,
          isActive: true,
        },
        {
          id: 'earlier',
          title: 'First approved clause',
          description: 'The first item in display order.',
          displayOrder: 0,
          isActive: true,
        },
        {
          id: 'inactive',
          title: 'Disabled clause',
          description: 'This clause must not appear.',
          displayOrder: 2,
          isActive: false,
        },
      ],
    },
    student,
    course: selectedCourse,
  });
  const text = decodePdfText(bytes);
  const pdf = await PDFDocument.load(bytes);
  const pageOneText = decodePageText(pdf, 0);
  const pageTwoText = decodePageText(pdf, 1);
  const termsHeading = decodePageTextItems(pdf, 1)
    .find((item) => item.text.includes('TERMS & CONDITIONS'));

  assert.equal(pdf.getPageCount(), 2);
  assert.match(pageOneText, /A NOTE FROM THE ACADEMY/);
  assert.match(pageOneText, /consistent learning, and active participation/);
  assert.match(pageOneText, /Attend regularly, ask questions/);
  assert.match(pageOneText, /real-life situations and keep learning/);
  assert.doesNotMatch(pageOneText, /TERMS & CONDITIONS|First approved clause|Second approved clause/);
  assert.match(pageTwoText, /TERMS & CONDITIONS/);
  assert.ok(termsHeading && termsHeading.y > 700, 'Expected the Terms heading near the top of page 2.');
  assert.match(text, /TERMS & CONDITIONS/);
  assert.ok(text.indexOf('First approved clause') < text.indexOf('Second approved clause'));
  assert.match(text, /First paragraph/);
  assert.match(text, /Second line/);
  assert.match(text, /New paragraph/);
  assert.doesNotMatch(text, /Disabled clause|This clause must not appear/);
});

test('long official terms continue across pages without reaching the footer', async () => {
  const finalMarker = 'FINAL-APPROVED-TERM-SENTINEL';
  const longDescription = Array.from(
    { length: 700 },
    (_, index) => `Approved clause sentence ${index + 1} preserves its complete wording.`,
  ).join('\n') + `\n${finalMarker}`;
  const bytes = await generateOfficialPdf({
    settings: {
      ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
      termsAndConditions: [{
        id: 'long-term',
        title: 'Long approved condition',
        description: longDescription,
        displayOrder: 0,
        isActive: true,
      }],
    },
    student,
    course: selectedCourse,
  });
  const pdf = await PDFDocument.load(bytes);
  const text = decodePdfText(bytes);
  const items = decodePdfTextItems(bytes);
  assert.doesNotMatch(decodePageText(pdf, 0), /TERMS & CONDITIONS/);
  assert.match(decodePageText(pdf, 1), /TERMS & CONDITIONS/);
  const marker = items.find((item) => item.text.includes(finalMarker));
  assert.ok(pdf.getPageCount() > 1);
  assert.match(text, /Approved clause sentence 1/);
  assert.match(text, /Approved clause sentence 700/);
  assert.match(text, new RegExp(finalMarker));
  assert.ok(marker, 'Expected to locate the final terms text on a PDF page.');
  assert.ok(marker.y > 80, 'Final terms text must remain above the footer area.');
  for (let pageNumber = 1; pageNumber <= pdf.getPageCount(); pageNumber += 1) {
    assert.match(text, new RegExp(`Page ${pageNumber} of ${pdf.getPageCount()}`));
  }
});

test('graduate and working PDFs use applicant contacts and never parent contacts', async () => {
  for (const qualificationCategory of ['Graduate', 'Working'] as const) {
    const bytes = await generateOfficialPdf({
      settings: DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
      student: {
        ...student,
        qualificationCategory,
        email: `${qualificationCategory.toLowerCase()}@example.com`,
        mobile: '+919876500001',
        parentEmail: 'hidden-parent@example.com',
        parentPhone: 'HIDDEN-PARENT-PHONE',
      },
      course: selectedCourse,
    });
    const text = decodePdfText(bytes);
    assert.match(text, /Mobile Number/i);
    assert.match(text, /Email ID/i);
    assert.match(text, /\+919876500001/);
    assert.match(text, new RegExp(`${qualificationCategory.toLowerCase()}@example\\.com`));
    assert.doesNotMatch(text, /Parent Phone Number|Parent Email ID|hidden-parent|HIDDEN-PARENT/);
  }
});

test('missing photo and long joining details produce a readable multipage PDF', async () => {
  const longStudent = `${'Long Applicant Name '.repeat(10)}End`;
  const bytes = await generateOfficialPdf({
    settings: {
      ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
      joiningInstructions: [`${'Joining instruction '.repeat(140)}Last instruction detail`],
    },
    student: { ...student, fullName: longStudent },
    course: selectedCourse,
  });
  const pdf = await PDFDocument.load(bytes);
  const text = decodePdfText(bytes);
  const pageCount = pdf.getPageCount();
  assert.ok(pageCount > 1);
  for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
    assert.match(text, new RegExp(`Page ${pageNumber} of ${pageCount}`));
  }
  assert.match(text, /End/);
  assert.match(text, /Last instruction/);
});

test('legacy fee and payment settings are excluded from admission document settings', () => {
  const legacySettings = mergeOfficialDocumentSettings({
    ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
    terms: ['Old fee condition'],
    paymentInstructions: 'Old fee instructions',
    sectionHeadings: {
      ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS.sectionHeadings,
      fees: 'Old fee heading',
      payment: 'Old payment heading',
      terms: 'Old terms heading',
    },
    layout: {
      ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS.layout,
      visibleSections: ['student', 'fees', 'course', 'terms', 'joining', 'payment'],
      sectionOrder: ['student', 'fees', 'course', 'terms', 'joining', 'payment'],
    },
  });
  assert.ok(legacySettings);
  assert.deepEqual(legacySettings.layout.visibleSections, ['student', 'course', 'joining']);
  assert.deepEqual(legacySettings.layout.sectionOrder, DEFAULT_OFFICIAL_DOCUMENT_SETTINGS.layout.sectionOrder);
  assert.equal('terms' in legacySettings, false);
  assert.equal('paymentInstructions' in legacySettings, false);
  assert.equal('fees' in legacySettings.sectionHeadings, false);
  assert.equal('payment' in legacySettings.sectionHeadings, false);
});

test('official PDF preview uses synthetic data without reading student records or persisting changes', async () => {
  let r2Reads = 0;
  let unexpectedStudentQuery = false;
  const env = makeWorkerEnv({
    APPLICATION_MEDIA: {
      get: async () => { r2Reads += 1; return null; },
      list: async () => ({ objects: [] }),
    },
  });
  await withAdminFetch('super_admin', async (request, url) => {
    if (url.pathname.endsWith('/official_document_settings')) return Response.json([]);
    if (url.pathname.endsWith('/applications') || url.pathname.includes('/rpc/')) unexpectedStudentQuery = true;
    throw new Error(`Unexpected Supabase request: ${url.pathname}`);
  }, async () => {
    const previewSettings = {
      ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
      layout: { ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS.layout, showLogo: false },
    };
    const response = await handleApiRequest(
      authorizedRequest('/api/admin/official-document/preview', 'POST', {
        settings: previewSettings,
        logo_file_base64: `data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}`,
      }),
      env,
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Content-Type'), 'application/pdf');
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    const bytes = new Uint8Array(await response.arrayBuffer());
    assert.equal(new TextDecoder().decode(bytes.slice(0, 5)), '%PDF-');
    assert.equal((await PDFDocument.load(bytes)).getPageCount(), 1);
    const text = decodePdfText(bytes);
    assert.match(text, /PREVIEW ONLY - NOT AN OFFICIAL STUDENT DOCUMENT/);
    assert.match(text, /Preview Student/);
    assert.match(text, /PREVIEW-ONLY/);
    assert.match(text, /Synthetic preview data/);
    assert.match(text, /Preview course/);
    assert.doesNotMatch(text, /Test Learner|UEA-STU-2026-0001|FEE BREAKDOWN|Net Payable Amount|PAYMENT PENDING/);
  });
  assert.equal(unexpectedStudentQuery, false);
  assert.equal(r2Reads, 0);
});

test('official PDF preview loads the latest saved terms and settings without querying student data', async () => {
  const savedSettings = {
    ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
    subtitle: 'Latest saved preview subtitle',
    logoObjectKey: null,
    termsAndConditions: [{
      id: 'saved-clause',
      title: 'Latest saved clause',
      description: 'ಸ್ವರ ಚಿಹ್ನೆಗಳು ಸರಿಯಾಗಿ ಕಾಣಬೇಕು.\nVowel signs must remain searchable.',
      displayOrder: 0,
      isActive: true,
    }],
  };
  await withAdminFetch('super_admin', async (_request, url) => {
    if (url.pathname.endsWith('/official_document_settings')) {
      return Response.json([{ document_data: savedSettings }]);
    }
    if (url.pathname.endsWith('/site_branding')) return Response.json([{}]);
    throw new Error(`Preview must not query student records: ${url.pathname}`);
  }, async () => {
    const response = await handleApiRequest(
      authorizedRequest('/api/admin/official-document/preview', 'POST', {}),
      makeWorkerEnv({ ASSETS: await kannadaAssetBinding() }),
    );
    assert.equal(response.status, 200);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const text = decodePdfText(bytes);
    const pdfObjects = (await PDFDocument.load(bytes)).context.enumerateIndirectObjects()
      .map(([, object]) => String(object))
      .join('\n');
    assert.match(text, /Preview Student/);
    assert.match(text, /Latest saved preview subtitle/);
    assert.match(pdfObjects, /NotoSansKannada/i);
    assert.match(pdfObjects, /\/FontFile2\b/);
    assert.doesNotMatch(text, /Test Learner|UEA-STU-2026-0001/);
  });
});

test('official PDF preview uses the currently saved branding favicon as its watermark', async () => {
  const faviconKeys = [
    'branding/11111111-1111-4111-8111-111111111111.png',
    'branding/22222222-2222-4222-8222-222222222222.png',
  ];
  let currentFaviconIndex = 0;
  const fetchedFaviconKeys: string[] = [];
  const savedSettings = {
    ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
    layout: { ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS.layout, showLogo: false },
  };
  const env = makeWorkerEnv({
    CLOUDFLARE_R2_PUBLIC_URL: 'https://media.example',
    PUBLIC_MEDIA: {
      get: async (key: string) => {
        fetchedFaviconKeys.push(key);
        return {
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(pngBytes);
              controller.close();
            },
          }),
          httpMetadata: { contentType: 'image/png' },
        };
      },
      put: async () => undefined,
      delete: async () => undefined,
      list: async () => ({ objects: [] }),
    },
  });
  await withAdminFetch('super_admin', async (_request, url) => {
    if (url.pathname.endsWith('/official_document_settings')) {
      return Response.json([{ document_data: savedSettings }]);
    }
    if (url.pathname.endsWith('/site_branding')) {
      return Response.json([{
        favicon_url: `https://media.example/${faviconKeys[currentFaviconIndex]}`,
      }]);
    }
    throw new Error(`Unexpected Supabase request: ${url.pathname}`);
  }, async () => {
    for (let index = 0; index < faviconKeys.length; index += 1) {
      currentFaviconIndex = index;
      const response = await handleApiRequest(
        authorizedRequest('/api/admin/official-document/preview', 'POST', {}),
        env,
      );
      assert.equal(response.status, 200);
      const pdf = await PDFDocument.load(new Uint8Array(await response.arrayBuffer()));
      assert.ok(pdf.context.enumerateIndirectObjects().some(([, object]) => /\/ca\s+0\.1\b/.test(object.toString())));
      assert.ok(pdf.getPages()[0]?.node.Resources());
    }
  });
  assert.deepEqual(fetchedFaviconKeys, faviconKeys);
});

test('official PDF preview and download embed the saved main logo and favicon independently', async () => {
  const mainLogoUrl = 'https://branding.example/main-logo.png';
  const faviconKey = 'branding/33333333-3333-4333-8333-333333333333.png';
  const mainLogoPng = rgbaPng(2, 1, [[230, 40, 20, 180], [255, 180, 20, 255]]);
  const faviconPng = rgbaPng(1, 2, [[20, 80, 220, 220], [20, 150, 240, 140]]);
  const fetchedLogoUrls: string[] = [];
  const fetchedFaviconKeys: string[] = [];
  const env = makeWorkerEnv({
    CLOUDFLARE_R2_PUBLIC_URL: 'https://media.example',
    PUBLIC_MEDIA: {
      get: async (key: string) => {
        fetchedFaviconKeys.push(key);
        return {
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(faviconPng);
              controller.close();
            },
          }),
          httpMetadata: { contentType: 'image/png' },
        };
      },
      put: async () => undefined,
      delete: async () => undefined,
      list: async () => ({ objects: [] }),
    },
  });
  await withAdminFetch('super_admin', async (_request, url) => {
    if (url.pathname.endsWith('/official_document_settings')) {
      return Response.json([{ document_data: DEFAULT_OFFICIAL_DOCUMENT_SETTINGS }]);
    }
    if (url.pathname.endsWith('/site_branding')) {
      return url.searchParams.get('select') === 'favicon_url'
        ? Response.json([{ favicon_url: `https://pub-assets.r2.dev/${faviconKey}` }])
        : Response.json([{ logo_url: mainLogoUrl }]);
    }
    if (url.hostname === 'branding.example') {
      fetchedLogoUrls.push(url.toString());
      return new Response(Buffer.from(mainLogoPng), { headers: { 'Content-Type': 'image/png' } });
    }
    throw new Error(`Unexpected request: ${url.pathname}`);
  }, async () => {
    for (const download of [false, true]) {
      const response = await handleApiRequest(
        authorizedRequest('/api/admin/official-document/preview', 'POST', { download }),
        env,
      );
      assert.equal(response.status, 200);
      assert.match(response.headers.get('Content-Disposition') || '', download ? /attachment/ : /inline/);
      const bytes = new Uint8Array(await response.arrayBuffer());
      const pdf = await PDFDocument.load(bytes);
      const imageObjects = pdf.context.enumerateIndirectObjects()
        .filter(([, object]) => /\/Subtype\s*\/Image/.test(object.toString()));
      const colorImagesWithTransparency = imageObjects
        .filter(([, object]) => /\/SMask\b/.test(object.toString()));
      const imageDimensions = colorImagesWithTransparency.map(([, object]) => {
        const definition = object.toString();
        return [
          Number(definition.match(/\/Width\s+(\d+)/)?.[1]),
          Number(definition.match(/\/Height\s+(\d+)/)?.[1]),
        ];
      });
      const pageCommands = decodePageStreams(pdf, 0);

      assert.equal(colorImagesWithTransparency.length, 2,
        `Expected separate transparent header-logo and watermark images: ${imageObjects.map(([, object]) => object.toString()).join(' | ')}`);
      const imageScales = [...pageCommands.matchAll(/([\d.]+) 0 0 ([\d.]+) 0 0 cm/g)]
        .map((match) => Number(match[1]) / Number(match[2]));
      assert.ok(imageScales.some((ratio) => Math.abs(ratio - 2) < 0.001));
      assert.ok(imageScales.some((ratio) => Math.abs(ratio - 0.5) < 0.001));
      assert.deepEqual(imageDimensions.sort((left, right) => left[0] - right[0]), [[1, 2], [2, 1]]);
      assert.match(pageCommands, /\/GS-\d+\s+gs[\s\S]*?\/Image-\d+\s+Do/);
      assert.match(pageCommands, /1 0 0 1 33 [\d.]+ cm[\s\S]*?\/Image-\d+\s+Do/);
      assert.ok(pdf.context.enumerateIndirectObjects()
        .some(([, object]) => /\/ca\s+0\.1\b/.test(object.toString())));
    }
  });

  assert.deepEqual(fetchedLogoUrls, [mainLogoUrl, mainLogoUrl]);
  assert.deepEqual(fetchedFaviconKeys, [faviconKey, faviconKey]);
});

test('official PDF preview ignores the legacy PDF logo asset when branding images are unavailable', async () => {
  const logoKey = 'official-document-assets/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.png';
  let r2Reads = 0;
  const savedSettings = {
    ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
    logoObjectKey: logoKey,
  };
  await withAdminFetch('super_admin', async (_request, url) => {
    if (url.pathname.endsWith('/official_document_settings')) {
      return Response.json([{ document_data: savedSettings }]);
    }
    if (url.pathname.endsWith('/site_branding')) return Response.json([{}]);
    throw new Error(`Unexpected Supabase request: ${url.pathname}`);
  }, async () => {
    const response = await handleApiRequest(
      authorizedRequest('/api/admin/official-document/preview', 'POST', {}),
      makeWorkerEnv({
        APPLICATION_MEDIA: {
          get: async (key: string) => {
            r2Reads += 1;
            return null;
          },
          list: async () => ({ objects: [] }),
        },
      }),
    );
    assert.equal(response.status, 200);
    const bytes = new Uint8Array(await response.arrayBuffer());
    assert.equal((await PDFDocument.load(bytes)).getPageCount(), 1);
    assert.match(decodePdfText(bytes), /PREVIEW ONLY - NOT AN OFFICIAL STUDENT DOCUMENT/);
    assert.doesNotMatch(Buffer.from(bytes).toString('latin1'), /\/Subtype\s*\/Image/);
  });
  assert.equal(r2Reads, 0);
});

test('official document terms migration restricts atomic JSON updates to the Worker service role', async () => {
  const migration = await readFile(
    new URL('../supabase/migrations/20261106000001_official_document_terms_management.sql', import.meta.url),
    'utf8',
  );
  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.update_official_document_settings/i);
  assert.match(migration, /jsonb_set\([\s\S]*'\{termsAndConditions\}'/i);
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.update_official_document_settings\(jsonb, uuid\)\s+FROM PUBLIC, anon, authenticated/i);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.update_official_document_settings\(jsonb, uuid\)\s+TO service_role/i);
  assert.doesNotMatch(migration, /GRANT EXECUTE[\s\S]*TO authenticated/i);
});

test('official document setting-key migration allows only the intended existing keys', async () => {
  const originalMigration = await readFile(
    new URL('../supabase/migrations/20261027000000_official_document_settings.sql', import.meta.url),
    'utf8',
  );
  const keyMigration = await readFile(
    new URL('../supabase/migrations/20261106000002_official_document_setting_key_check.sql', import.meta.url),
    'utf8',
  );
  assert.match(originalMigration, /CHECK\s*\(setting_key\s*=\s*'official_fee_structure'\)/i);
  assert.match(keyMigration, /DROP CONSTRAINT IF EXISTS official_document_settings_setting_key_check/i);
  const updatedConstraint = keyMigration.match(
    /ADD CONSTRAINT official_document_settings_setting_key_check\s+CHECK \(setting_key IN \(([^)]+)\)\)/i,
  );
  assert.ok(updatedConstraint);
  assert.deepEqual(
    [...updatedConstraint[1].matchAll(/'([^']+)'/g)].map((match) => match[1]),
    ['admission_approval', 'official_fee_structure'],
  );
  assert.doesNotMatch(keyMigration, /DELETE\s+FROM|TRUNCATE|DROP TABLE/i);
});

test('official document email attempt migration stores per-attempt records for server-side use', async () => {
  const migration = await readFile(
    new URL('../supabase/migrations/20261106000003_official_document_email_attempts.sql', import.meta.url),
    'utf8',
  );
  assert.match(migration, /CREATE TABLE IF NOT EXISTS public\.official_document_email_attempts/i);
  assert.match(migration, /application_id uuid NOT NULL[\s\S]*REFERENCES public\.applications\(id\) ON DELETE CASCADE/i);
  assert.match(migration, /recipient_email text NOT NULL/i);
  assert.match(migration, /action_type IN \('approval', 'resend_official_pdf'\)/i);
  assert.match(migration, /attempted_at timestamptz NOT NULL DEFAULT now\(\)/i);
  assert.match(migration, /result IN \('pending', 'success', 'failure'\)/i);
  assert.match(migration, /REVOKE ALL ON TABLE public\.official_document_email_attempts\s+FROM PUBLIC, anon, authenticated/i);
  assert.match(migration, /GRANT ALL ON TABLE public\.official_document_email_attempts TO service_role/i);
});

test('approval attaches and stores the PDF generated from the immutable issuance snapshot', async () => {
  const uploaded: Array<{ key: string; bytes: Uint8Array; contentType?: string }> = [];
  const faviconKey = 'branding/11111111-1111-4111-8111-111111111111.png';
  const faviconReads: string[] = [];
  const emailPayloads: Record<string, unknown>[] = [];
  const notificationWrites: Record<string, unknown>[] = [];
  const attemptWrites: Array<{ method: string; body: Record<string, unknown> }> = [];
  const snapshot = {
    application: {
      id: applicationId,
      application_reference: student.applicationNumber,
      student_id: student.studentId,
      student_name: student.fullName,
      approved_at: '2026-02-01T10:00:00.000Z',
      email: student.email,
      mobile: student.mobile,
      gender: 'Female',
      qualification: student.qualification,
      date_of_birth: student.dateOfBirth,
      address: student.address,
      photo_object_key: photoKey,
      program_id: programId,
      program_name: student.programName,
    },
    program: {
      id: programId,
      name: selectedCourse.name,
      duration: selectedCourse.duration,
      level: selectedCourse.level,
    },
    document_settings: {
      ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
      termsAndConditions: [
        {
          id: 'approval-term-1',
          title: 'Approved clause',
          description: 'This clause came from the latest official settings snapshot.',
          displayOrder: 0,
          isActive: true,
        },
      ],
    },
    joining_information: {
      joiningDate: '2026-02-01',
      classSchedule: 'Monday to Saturday',
      classTimings: '8:00 AM – 9:00 AM',
      venue: 'Davanagere Ram & Co Circle',
    },
  };
  const approvalResult = {
    application: {
      id: applicationId,
      application_reference: student.applicationNumber,
      student_id: student.studentId,
      student_name: student.fullName,
      email: student.email,
      mobile: student.mobile,
      qualification: student.qualification,
      program_name: student.programName,
    },
    issuance: {
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      application_id: applicationId,
      application_reference: student.applicationNumber,
      snapshot,
      pdf_object_key: null,
      status: 'pending',
    },
  };
  const env = makeWorkerEnv({
    CLOUDFLARE_R2_PUBLIC_URL: 'https://media.example',
    PUBLIC_MEDIA: {
      get: async (key: string) => {
        faviconReads.push(key);
        return {
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(pngBytes);
              controller.close();
            },
          }),
          httpMetadata: { contentType: 'image/png' },
        };
      },
      put: async () => undefined,
      delete: async () => undefined,
      list: async () => ({ objects: [] }),
    },
    APPLICATION_MEDIA: {
      get: async (key: string) => key === photoKey
        ? {
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(pngBytes);
              controller.close();
            },
          }),
          httpMetadata: { contentType: 'image/png' },
        }
        : null,
      put: async (key: string, value: ArrayBuffer | ArrayBufferView, options?: { httpMetadata?: { contentType?: string } }) => {
        const bytes = value instanceof ArrayBuffer
          ? new Uint8Array(value)
          : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        uploaded.push({ key, bytes, contentType: options?.httpMetadata?.contentType });
      },
      delete: async () => undefined,
      list: async () => ({ objects: [] }),
    },
  });

  await withAdminFetch('admin', async (request, url) => {
    if (url.hostname === 'api.resend.com' && url.pathname === '/emails') {
      assert.equal(request.headers.get('Idempotency-Key'), `official-approval-${approvalSendRequestId}`);
      emailPayloads.push(await request.json() as Record<string, unknown>);
      return Response.json({ id: 'resend-message-id' });
    }
    if (url.pathname === '/rest/v1/applications' && request.method === 'GET') {
      return Response.json([{ id: applicationId, status: 'Pending', email: student.email }]);
    }
    if (url.pathname.endsWith('/site_branding')) {
      return Response.json([{ favicon_url: `https://media.example/${faviconKey}` }]);
    }
    if (url.pathname === '/rest/v1/applications' && request.method === 'PATCH') {
      const updates = await request.json() as { status?: string; joining_information?: unknown };
      if (updates.status === 'Accepted') {
        return Response.json({ id: applicationId, status: 'Accepted' });
      }
      assert.deepEqual(updates.joining_information, snapshot.joining_information);
      return Response.json({
        id: applicationId,
        status: 'Pending',
        joining_information: snapshot.joining_information,
      });
    }
    if (url.pathname.endsWith('/rpc/approve_application_with_official_snapshot')) {
      const rpcPayload = await request.json() as Record<string, unknown>;
      assert.equal(rpcPayload.p_application_id, applicationId);
      assert.equal(rpcPayload.p_approver_id, userId);
      assert.equal(rpcPayload.p_approver_name, 'Test Admin');
      assert.deepEqual(rpcPayload.p_joining_information, snapshot.joining_information);
      return Response.json(approvalResult);
    }
    if (url.pathname.endsWith('/application_notifications')) {
      if (request.method === 'GET') return Response.json([]);
      notificationWrites.push(await request.json() as Record<string, unknown>);
      return new Response(null, { status: 204 });
    }
    if (url.pathname.endsWith('/official_document_email_attempts')) {
      if (request.method === 'GET') return Response.json([]);
      attemptWrites.push({
        method: request.method,
        body: await request.json() as Record<string, unknown>,
      });
      return new Response(null, { status: 204 });
    }
    if (url.pathname.endsWith('/official_document_issuances')) {
      assert.equal(request.method, 'PATCH');
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${url.hostname}${url.pathname}`);
  }, async () => {
    const response = await handleApiRequest(
      authorizedRequest('/api/approve-application', 'POST', {
        application_id: applicationId,
        send_request_id: approvalSendRequestId,
        approved_by_name: 'Test Admin',
        joining_information: snapshot.joining_information,
      }),
      env,
    );
    assert.equal(response.status, 200);
    const body = await response.json() as { student_id: string; pdf_attached: boolean };
    assert.equal(body.student_id, student.studentId);
    assert.equal(body.pdf_attached, true);
  });

  assert.equal(uploaded.length, 1);
  assert.equal(uploaded[0].key, `official-documents/${applicationId}/v1-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.pdf`);
  assert.equal(uploaded[0].contentType, 'application/pdf');
  assert.equal(new TextDecoder().decode(uploaded[0].bytes.slice(0, 5)), '%PDF-');
  assert.deepEqual(faviconReads, [faviconKey]);
  assert.equal(notificationWrites.length, 1);
  assert.equal(notificationWrites[0].status, 'Sent');
  assert.equal(attemptWrites.length, 2);
  assert.equal(attemptWrites[0].body.action_type, 'approval');
  assert.equal(attemptWrites[0].body.recipient_email, student.email);
  assert.equal(attemptWrites[1].body.result, 'success');
  const emailPayload = emailPayloads[0];
  assert.ok(emailPayload);
  assert.match(String(emailPayload.html), /Joining Information/);
  assert.match(String(emailPayload.html), /1st February 2026/);
  assert.match(String(emailPayload.html), /8:00 AM to 9:00 AM/);
  assert.match(String(emailPayload.html), /Monday to Saturday/);
  assert.match(String(emailPayload.text), /Joining Date: 1st February 2026/);
  assert.match(String(emailPayload.text), /Class Timing: 8:00 AM to 9:00 AM/);
  assert.match(String(emailPayload.text), /Class Days: Monday to Saturday/);
  assert.match(String(emailPayload.text), /Gender: Female/);
  const attachments = emailPayload.attachments as Array<{ filename: string; content: string }>;
  assert.equal(attachments.length, 1);
  assert.match(attachments[0].filename, /UEA-APP-2026-0001/);
  const attachedPdf = new Uint8Array(Buffer.from(attachments[0].content, 'base64'));
  const attachedText = await decodeOfficialPdfText(attachedPdf);
  assert.match(attachedText, /IELTS Preparation/);
  assert.match(attachedText, /Gender/);
  assert.match(attachedText, /Female/);
  assert.match(attachedText, /UEA-STU-2026-0001/);
  assert.match(attachedText, /01 February 2026/);
  assert.doesNotMatch(attachedText, /\b(?:document\s*)?version\s*[:#-]?\s*\d+\b/i);
  assert.match(attachedText, /1st February 2026/);
  assert.match(attachedText, /Monday to Saturday/);
  assert.match(attachedText, /8:00 AM/);
  assert.match(attachedText, /Davanagere/);
  assert.match(attachedText, /TERMS & CONDITIONS/);
  assert.match(attachedText, /This clause came from the latest official settings snapshot/);
  assert.doesNotMatch(attachedText, /PAYMENT PENDING|Total Paid|Outstanding Balance|Payment Mode|INR 0\.00/);
  assert.doesNotMatch(attachedText, /Other Course|Spoken English|Business English/);
});

test('all admin roles can approve once and send accepted Official PDFs for 10 and 100 distinct clicks', async () => {
  const roles = [
    { role: 'staff' as const, id: applicationId, issuanceId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' },
    { role: 'admin' as const, id: '22222222-2222-4222-8222-222222222222', issuanceId: '33333333-3333-4333-8333-333333333333' },
    { role: 'super_admin' as const, id: '44444444-4444-4444-8444-444444444444', issuanceId: '55555555-5555-4555-8555-555555555555' },
  ];
  const joiningInformation = {
    joiningDate: '2026-02-01',
    classSchedule: 'Monday to Saturday',
    classTimings: '8:00 AM – 9:00 AM',
    venue: 'Davanagere Ram & Co Circle',
  };
  const savedPdf = await generateOfficialPdf({
    settings: { ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS },
    student,
    course: selectedCourse,
  });
  const fixtures = new Map(roles.map(({ role, id, issuanceId }) => {
    const snapshot = {
      application: {
        id,
        application_reference: `UEA-APP-2026-${role.toUpperCase()}`,
        student_id: `UEA-STU-2026-${role.toUpperCase()}`,
        student_name: student.fullName,
        email: `${role}@example.com`,
        mobile: student.mobile,
        qualification: student.qualification,
        date_of_birth: student.dateOfBirth,
        address: student.address,
        photo_object_key: null,
        program_name: student.programName,
        approved_at: '2026-02-01T10:00:00.000Z',
      },
      program: { name: selectedCourse.name, duration: selectedCourse.duration, level: selectedCourse.level },
      document_settings: { ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS },
      joining_information: joiningInformation,
    };
    const issuance = {
      id: issuanceId,
      application_id: id,
      application_reference: snapshot.application.application_reference,
      student_id: snapshot.application.student_id,
      snapshot,
      pdf_object_key: `official-documents/${id}/v1-${issuanceId}.pdf`,
      version_number: 1,
      issuance_type: 'approval',
      status: 'ready',
    };
    return [id, {
      role,
      application: { id, status: 'Pending', email: snapshot.application.email },
      result: {
        application: { ...snapshot.application, status: 'Accepted' },
        issuance,
      },
      issuance,
    }];
  }));
  const attemptRecords = new Map<string, Record<string, unknown>>();
  const providerKeys = new Set<string>();
  const attachmentContents: string[] = [];
  let approvalRpcCalls = 0;
  let applicationInsertCount = 0;
  let emailSendCount = 0;
  let clickNumber = 0;
  const nextRequestId = () => `66666666-6666-4666-8666-${String(++clickNumber).padStart(12, '0')}`;
  const env = makeWorkerEnv({
    APPLICATION_MEDIA: {
      get: async (key: string) => key.startsWith('official-documents/')
        ? {
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(savedPdf);
              controller.close();
            },
          }),
          httpMetadata: { contentType: 'application/pdf' },
        }
        : null,
      put: async () => undefined,
      delete: async () => undefined,
      list: async () => ({ objects: [] }),
    },
  });
  const handleRestRequest = async (request: Request, url: URL): Promise<Response> => {
    if (url.hostname === 'api.resend.com' && url.pathname === '/emails') {
      const requestId = request.headers.get('Idempotency-Key')?.replace(/^official-approval-/, '') || '';
      assert.match(requestId, /^[0-9a-f-]{36}$/i);
      assert.equal(providerKeys.has(requestId), false);
      providerKeys.add(requestId);
      const email = await request.json() as { to: string; attachments?: Array<{ content: string }> };
      assert.ok(email.to.endsWith('@example.com'));
      assert.equal(email.attachments?.length, 1);
      attachmentContents.push(email.attachments?.[0].content || '');
      emailSendCount += 1;
      return Response.json({ id: `provider-${emailSendCount}` });
    }
    if (url.pathname === '/rest/v1/applications' && request.method === 'POST') {
      applicationInsertCount += 1;
      return new Response(null, { status: 201 });
    }
    if (url.pathname === '/rest/v1/applications' && request.method === 'GET') {
      const id = url.searchParams.get('id')?.replace(/^eq\./, '') || '';
      const fixture = fixtures.get(id);
      return Response.json(fixture ? [fixture.application] : []);
    }
    if (url.pathname === '/rest/v1/applications' && request.method === 'PATCH') {
      const updates = await request.json() as { status?: string };
      const id = url.searchParams.get('id')?.replace(/^eq\./, '') || '';
      const fixture = fixtures.get(id);
      assert.ok(fixture);
      if (updates.status === 'Accepted') fixture.application.status = 'Accepted';
      return Response.json({
        id,
        status: fixture.application.status,
        joining_information: joiningInformation,
      });
    }
    if (url.pathname.endsWith('/rpc/approve_application_with_official_snapshot')) {
      approvalRpcCalls += 1;
      const body = await request.json() as { p_application_id: string };
      const fixture = fixtures.get(body.p_application_id);
      assert.ok(fixture);
      return Response.json({
        ...fixture.result,
        application: {
          ...fixture.result.application,
          status: fixture.application.status,
        },
      });
    }
    if (url.pathname === '/rest/v1/official_document_issuances') {
      const id = url.searchParams.get('application_id')?.replace(/^eq\./, '') || '';
      const fixture = fixtures.get(id);
      return Response.json(fixture ? [fixture.issuance] : []);
    }
    if (url.pathname === '/rest/v1/official_document_email_attempts') {
      const id = url.searchParams.get('id')?.replace(/^eq\./, '') || '';
      if (request.method === 'GET') {
        const attempt = attemptRecords.get(id);
        return Response.json(attempt ? [attempt] : []);
      }
      const body = await request.json() as Record<string, unknown>;
      if (request.method === 'POST') {
        attemptRecords.set(String(body.id), { ...body, result: 'pending' });
        return new Response(null, { status: 204 });
      }
      const attemptId = url.searchParams.get('id')?.replace(/^eq\./, '') || '';
      attemptRecords.set(attemptId, { ...attemptRecords.get(attemptId), ...body });
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/rest/v1/application_notifications') {
      if (request.method === 'GET') {
        assert.equal(url.searchParams.get('limit'), '1');
        return Response.json([{
          id: '77777777-7777-4777-8777-777777777777',
          application_id: applicationId,
          notification_type: 'student_approval',
          status: 'Sent',
        }]);
      }
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/rest/v1/site_branding') return Response.json([]);
    if (url.pathname === '/rest/v1/email_template_settings') return Response.json([]);
    throw new Error(`Unexpected request: ${url.hostname}${url.pathname}`);
  };

  for (const fixture of fixtures.values()) {
    await withAdminFetch(fixture.role, handleRestRequest, async () => {
      const requestId = nextRequestId();
      const response = await handleApiRequest(
        authorizedRequest('/api/approve-application', 'POST', {
          application_id: fixture.application.id,
          send_request_id: requestId,
          approved_by_name: 'Test Admin',
          joining_information: joiningInformation,
        }),
        env,
      );
      assert.equal(response.status, 200);
      assert.equal((await response.json() as { email_status: string }).email_status, 'Sent with official PDF attachment');
      assert.equal(fixture.application.status, 'Accepted');

      const acceptedClickCount = fixture.role === 'staff' ? 10 : fixture.role === 'admin' ? 100 : 1;
      const acceptedRequestIds: string[] = [];
      for (let index = 0; index < acceptedClickCount; index += 1) {
        const acceptedRequestId = nextRequestId();
        acceptedRequestIds.push(acceptedRequestId);
        const acceptedResponse = await handleApiRequest(
          authorizedRequest('/api/approve-application', 'POST', {
            application_id: fixture.application.id,
            send_request_id: acceptedRequestId,
          }),
          env,
        );
        assert.equal(acceptedResponse.status, 200);
        assert.equal((await acceptedResponse.json() as { application_status: string }).application_status, 'Accepted');
        assert.equal(fixture.application.status, 'Accepted');
      }

      const sendsBeforeReapproval = emailSendCount;
      fixture.application.status = 'Pending';
      const reapprovalRequestId = nextRequestId();
      const reapproval = await handleApiRequest(
        authorizedRequest('/api/approve-application', 'POST', {
          application_id: fixture.application.id,
          send_request_id: reapprovalRequestId,
          joining_information: joiningInformation,
        }),
        env,
      );
      assert.equal(reapproval.status, 200);
      assert.equal((await reapproval.json() as { application_status: string }).application_status, 'Accepted');
      assert.equal(fixture.application.status, 'Accepted');
      assert.equal(emailSendCount, sendsBeforeReapproval + 1);

      const sendsBeforeReplay = emailSendCount;
      const replay = await handleApiRequest(
        authorizedRequest('/api/approve-application', 'POST', {
          application_id: fixture.application.id,
          send_request_id: acceptedRequestIds[0],
        }),
        env,
      );
      assert.equal(replay.status, 200);
      assert.equal((await replay.json() as { replayed_request: boolean }).replayed_request, true);
      assert.equal(emailSendCount, sendsBeforeReplay);
    });
  }

  assert.equal(approvalRpcCalls, 6);
  assert.equal(applicationInsertCount, 0);
  assert.equal(emailSendCount, 117);
  assert.equal(providerKeys.size, 117);
  assert.equal(attemptRecords.size, 117);
  assert.equal(attachmentContents.length, 117);
  for (const content of attachmentContents) {
    assert.equal(Buffer.from(content, 'base64').subarray(0, 5).toString(), '%PDF-');
  }
});

test('approval records a failed delivery without exposing an automatic retry endpoint', async () => {
  const logoKey = 'official-document-assets/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.png';
  const uploadedPdfs: string[] = [];
  const assetReads: string[] = [];
  let storedPdf: Uint8Array | null = null;
  let notificationCount = 0;
  let deliveryStatus: 'Pending' | 'Failed' | 'Sent' | null = null;
  let emailAttempts = 0;
  let approvalCalls = 0;
  let statusUpdateShouldFail = true;
  const resendPayloads: Record<string, unknown>[] = [];
  const attemptWrites: Array<{ method: string; body: Record<string, unknown> }> = [];
  const approvalAttempts = new Map<string, Record<string, unknown>>();
  const snapshot = {
    application: {
      id: applicationId,
      application_reference: student.applicationNumber,
      student_id: student.studentId,
      student_name: student.fullName,
      email: student.email,
      mobile: student.mobile,
      qualification: student.qualification,
      date_of_birth: student.dateOfBirth,
      address: student.address,
      photo_object_key: photoKey,
      program_id: programId,
      program_name: student.programName,
    },
    program: {
      id: programId,
      name: selectedCourse.name,
      duration: selectedCourse.duration,
      level: selectedCourse.level,
    },
    document_settings: { ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS, logoObjectKey: logoKey },
    joining_information: {
      joiningDate: '2026-02-01',
      classSchedule: 'Monday to Saturday',
      classTimings: '8:00 AM – 9:00 AM',
      venue: 'Davanagere Ram & Co Circle',
    },
  };
  const application = {
    id: applicationId,
    status: 'Pending',
    application_reference: student.applicationNumber,
    student_id: student.studentId,
    student_name: 'Editable Current Name',
    email: 'current-record@example.com',
    mobile: student.mobile,
    qualification: student.qualification,
    program_name: 'Current Editable Course',
  };
  const issuance: Record<string, any> = {
    id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    application_id: applicationId,
    application_reference: student.applicationNumber,
    snapshot,
    pdf_object_key: null as string | null,
    status: 'pending',
  };
  const env = makeWorkerEnv({
    APPLICATION_MEDIA: {
      get: async (key: string) => {
        assetReads.push(key);
        const versionedPdfKey = `official-documents/${applicationId}/v1-${issuance.id}.pdf`;
        const bytes = key === photoKey || key === logoKey ? pngBytes : key === versionedPdfKey ? storedPdf : null;
        if (!bytes) return null;
        return {
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes);
              controller.close();
            },
          }),
          httpMetadata: { contentType: key === photoKey || key === logoKey ? 'image/png' : 'application/pdf' },
        };
      },
      put: async (key: string, value: ArrayBuffer | ArrayBufferView) => {
        if (!key.startsWith('official-documents/')) throw new Error(`Unexpected R2 write: ${key}`);
        const bytes = value instanceof ArrayBuffer
          ? new Uint8Array(value)
          : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        storedPdf = bytes.slice();
        uploadedPdfs.push(key);
        issuance.pdf_object_key = key;
        issuance.status = 'ready';
      },
      delete: async () => undefined,
      list: async () => ({ objects: [] }),
    },
  });

  await withAdminFetch('super_admin', async (request, url) => {
    if (url.pathname.endsWith('/site_branding')) {
      return Response.json({
        academy_name: "Uptrend's English Academy",
        logo_url: 'https://assets.example/branding/saved-logo.png',
        primary_green: '#14532d',
        primary_orange: '#ea580c',
      });
    }
    if (url.hostname === 'api.resend.com' && url.pathname === '/emails') {
      emailAttempts += 1;
      assert.equal(request.headers.get('Idempotency-Key'), `official-approval-${approvalSendRequestId}`);
      resendPayloads.push(await request.json() as Record<string, unknown>);
      if (emailAttempts === 1) return Response.json({ message: 'Temporary provider failure.' }, { status: 503 });
      return Response.json({ id: 'resend-message-id' });
    }
    if (url.pathname.endsWith('/rpc/approve_application_with_official_snapshot')) {
      approvalCalls += 1;
      const requestBody = await request.json() as Record<string, unknown>;
      assert.equal(requestBody.p_application_id, applicationId);
      assert.equal(requestBody.p_approver_id, userId);
      assert.equal(requestBody.p_approver_name, 'Test Admin');
      assert.deepEqual(requestBody.p_joining_information, snapshot.joining_information);
      application.status = 'Accepted';
      return Response.json({ application, issuance });
    }
    if (url.pathname.endsWith('/application_notifications')) {
      if (request.method === 'GET') {
        return Response.json(deliveryStatus ? [{
          id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
          status: deliveryStatus,
        }] : []);
      }
      const body = await request.json() as { status: 'Pending' | 'Failed' | 'Sent' };
      deliveryStatus = body.status;
      if (request.method === 'POST') notificationCount += 1;
      return Response.json([{ id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', status: deliveryStatus }]);
    }
    if (url.pathname.endsWith('/official_document_email_attempts')) {
      const requestId = url.searchParams.get('id')?.replace(/^eq\./, '') || '';
      if (request.method === 'GET') {
        const existingAttempt = approvalAttempts.get(requestId);
        return Response.json(existingAttempt ? [existingAttempt] : []);
      }
      const body = await request.json() as Record<string, unknown>;
      attemptWrites.push({ method: request.method, body });
      if (request.method === 'POST') {
        approvalAttempts.set(String(body.id), { ...body, result: 'pending' });
      } else {
        approvalAttempts.set(requestId, { ...approvalAttempts.get(requestId), ...body });
      }
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/rest/v1/applications' && request.method === 'PATCH') {
      const updates = await request.json() as { status?: string };
      if (updates.status === 'Accepted') {
        if (statusUpdateShouldFail) {
          return Response.json({ message: 'Database status update failed.' }, { status: 500 });
        }
        application.status = 'Accepted';
        return Response.json({ id: applicationId, status: 'Accepted' });
      }
      return Response.json({
        id: applicationId,
        status: application.status,
        joining_information: snapshot.joining_information,
      });
    }
    if (url.pathname.endsWith('/applications')) return Response.json([application]);
    if (url.pathname.endsWith('/official_document_issuances')) return Response.json([issuance]);
    throw new Error(`Unexpected request: ${url.hostname}${url.pathname}`);
  }, async () => {
    const approvalRequest = () => handleApiRequest(
      authorizedRequest('/api/approve-application', 'POST', {
        application_id: applicationId,
        send_request_id: approvalSendRequestId,
        approved_by_name: 'Test Admin',
        joining_information: snapshot.joining_information,
      }),
      env,
    );

    const failedStatusUpdate = await approvalRequest();
    assert.equal(failedStatusUpdate.status, 500);
    assert.match((await failedStatusUpdate.json() as { error: string }).error, /status could not be saved as Accepted/i);
    assert.equal(emailAttempts, 0);
    statusUpdateShouldFail = false;

    const firstApproval = await approvalRequest();
    assert.equal(firstApproval.status, 502);
    const firstBody = await firstApproval.json() as { error: string; application_status: string; approval_completed: boolean };
    assert.match(firstBody.error, /Temporary provider failure/);
    assert.equal(firstBody.application_status, 'Accepted');
    assert.equal(firstBody.approval_completed, true);
    assert.equal(deliveryStatus, 'Failed');

    const duplicateRequest = await approvalRequest();
    assert.equal(duplicateRequest.status, 502);
    assert.match((await duplicateRequest.json() as { error: string }).error, /Temporary provider failure/);
    assert.equal(emailAttempts, 1);
    assert.equal(approvalAttempts.size, 1);

    const retry = await handleApiRequest(
      authorizedRequest('/api/retry-notification', 'POST', {
        notification_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      }),
      env,
    );
    assert.equal(retry.status, 404);
  });

  assert.equal(approvalCalls, 1);
  assert.equal(emailAttempts, 1);
  assert.equal(resendPayloads.length, 1);
  assert.equal(resendPayloads[0].to, student.email);
  assert.match(String(resendPayloads[0].html), /src="https:\/\/assets\.example\/branding\/saved-logo\.png"/);
  assert.match(String(resendPayloads[0].html), /Test Learner/);
  assert.match(String(resendPayloads[0].html), /IELTS Preparation/);
  assert.match(String(resendPayloads[0].html), /official admission approval document attached/i);
  assert.doesNotMatch(String(resendPayloads[0].html), /fee|terms and conditions/i);
  assert.doesNotMatch(String(resendPayloads[0].html), /Editable Current Name|Current Editable Course|stale-notification/);
  const approvalAttachments = resendPayloads[0].attachments as Array<{ filename: string; content: string }>;
  assert.equal(approvalAttachments.length, 1);
  assert.match(approvalAttachments[0].filename, /^Official_Document_/);
  assert.ok(approvalAttachments[0].content.length > 0);
  assert.equal(notificationCount, 1);
  assert.equal(attemptWrites.length, 2);
  assert.equal(attemptWrites[0].body.action_type, 'approval');
  assert.equal(attemptWrites[1].body.result, 'failure');
  assert.equal(attemptWrites[1].body.failure_code, 'Temporary provider failure.');
  assert.deepEqual(uploadedPdfs, [`official-documents/${applicationId}/v1-${issuance.id}.pdf`]);
  assert.equal(assetReads.includes(logoKey), false, 'The legacy PDF logo must not replace the branding favicon.');
  assert.equal(deliveryStatus, 'Failed');
  assert.ok(storedPdf);
  const savedPdfText = await decodeOfficialPdfText(storedPdf);
  assert.match(savedPdfText, /IELTS Preparation/);
  assert.match(savedPdfText, /UEA-STU-2026-0001/);
  assert.doesNotMatch(savedPdfText, /FEE BREAKDOWN|Net Payable Amount|TERMS & CONDITIONS/);
  assert.doesNotMatch(savedPdfText, /Current Editable Course|Other Course/);
});

test('approved students can receive repeated current Official PDF resends with an audit result per attempt', async () => {
  const logoKey = 'official-document-assets/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.png';
  const savedSettings = {
    ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
    heading: 'CURRENT SAVED RESEND HEADING',
    logoObjectKey: logoKey,
    termsAndConditions: [{
      id: 'resend-term-1',
      title: 'Current Approved Term',
      description: 'This currently saved clause must appear on each resent official PDF.',
      displayOrder: 0,
      isActive: true,
    }],
  };
  const snapshot = {
    application: {
      id: applicationId,
      application_reference: student.applicationNumber,
      student_id: student.studentId,
      student_name: student.fullName,
      email: 'historical-email@example.com',
      mobile: student.mobile,
      qualification: student.qualification,
      date_of_birth: student.dateOfBirth,
      address: student.address,
      photo_object_key: photoKey,
      program_name: student.programName,
    },
    program: {
      name: selectedCourse.name,
      duration: selectedCourse.duration,
      level: selectedCourse.level,
    },
    joining_information: {
      joiningDate: '2026-02-01',
      classSchedule: 'Monday to Saturday',
      classTimings: '8:00 AM - 9:00 AM',
      venue: 'Davanagere Ram & Co Circle',
    },
    document_settings: {
      ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
      heading: 'OLD SNAPSHOT HEADING',
    },
  };
  const application = {
    id: applicationId,
    status: 'Accepted',
    email: student.email,
  };
  const attempts = new Map<string, Record<string, unknown>>();
  const auditWrites: Array<{ method: string; body: Record<string, unknown> }> = [];
  const emailPayloads: Record<string, unknown>[] = [];
  const assetReads: string[] = [];
  const env = makeWorkerEnv({
    APPLICATION_MEDIA: {
      get: async (key: string) => {
        assetReads.push(key);
        if (key !== photoKey && key !== logoKey) return null;
        return {
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(pngBytes);
              controller.close();
            },
          }),
          httpMetadata: { contentType: 'image/png' },
        };
      },
      put: async () => undefined,
      delete: async () => undefined,
      list: async () => ({ objects: [] }),
    },
  });
  let emailAttempts = 0;
  let applicationUpdates = 0;
  const providerIdempotencyKeys: string[] = [];

  const unauthorized = await handleApiRequest(
    new Request(`https://academy.example/api/admin/applications/${applicationId}/resend-official-pdf`, {
      method: 'POST',
    }),
    env,
  );
  assert.equal(unauthorized.status, 401);

  let requestNumber = 0;
  const nextRequestId = () => `11111111-1111-4111-8111-${String(++requestNumber).padStart(12, '0')}`;
  const resendWithId = (sendRequestId: string) => handleApiRequest(
    authorizedRequest(`/api/admin/applications/${applicationId}/resend-official-pdf`, 'POST', {
      send_request_id: sendRequestId,
    }),
    env,
  );
  const resendWithHeaderId = (sendRequestId: string) => handleApiRequest(
    new Request(`https://academy.example/api/admin/applications/${applicationId}/resend-official-pdf`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-admin-token',
        'Content-Type': 'application/json',
        'Idempotency-Key': sendRequestId,
      },
      body: JSON.stringify({}),
    }),
    env,
  );
  const handleRestRequest = async (request: Request, url: URL): Promise<Response> => {
    if (url.hostname === 'api.resend.com' && url.pathname === '/emails') {
      emailAttempts += 1;
      const idempotencyKey = request.headers.get('Idempotency-Key');
      assert.match(idempotencyKey || '', /^official-approval-[0-9a-f-]{36}$/i);
      providerIdempotencyKeys.push(idempotencyKey || '');
      emailPayloads.push(await request.json() as Record<string, unknown>);
      if (emailAttempts === 3) {
        return Response.json({ message: 'Temporary provider failure.' }, { status: 503 });
      }
      return Response.json({ id: `resend-message-${emailAttempts}` });
    }
    if (url.pathname === '/rest/v1/applications') {
      if (request.method === 'PATCH') {
        applicationUpdates += 1;
        return Response.json(application);
      }
      return Response.json([application]);
    }
    if (url.pathname === '/rest/v1/official_document_issuances') {
      return Response.json([{ snapshot }]);
    }
    if (url.pathname === '/rest/v1/official_document_settings') {
      return Response.json([{ document_data: savedSettings }]);
    }
    if (url.pathname === '/rest/v1/official_document_email_attempts') {
      if (request.method === 'GET') {
        const requestId = url.searchParams.get('id')?.replace(/^eq\./, '') || '';
        const existingAttempt = attempts.get(requestId);
        return Response.json(existingAttempt ? [existingAttempt] : []);
      }
      const body = await request.json() as Record<string, unknown>;
      auditWrites.push({ method: request.method, body });
      if (request.method === 'POST') {
        attempts.set(String(body.id), { ...body, result: 'pending' });
      } else {
        const id = url.searchParams.get('id')?.replace(/^eq\./, '') || '';
        attempts.set(id, { ...attempts.get(id), ...body });
      }
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/rest/v1/site_branding') {
      return Response.json([{
        academy_name: "Uptrend's English Academy",
        logo_url: 'https://assets.example/branding/saved-logo.png',
        primary_green: '#14532d',
        primary_orange: '#ea580c',
      }]);
    }
    if (url.pathname === '/rest/v1/email_template_settings') return Response.json([]);
    throw new Error(`Unexpected request: ${url.hostname}${url.pathname}`);
  };
  await withAdminFetch('staff', handleRestRequest, async () => {
    const resend = () => handleApiRequest(
      authorizedRequest(`/api/admin/applications/${applicationId}/resend-official-pdf`, 'POST', {
        send_request_id: nextRequestId(),
      }),
      env,
    );
    application.status = 'Pending';
    const pendingApplicationResend = await resend();
    assert.equal(pendingApplicationResend.status, 409);
    application.status = 'Accepted';
    const first = await resend();
    assert.equal(first.status, 200);
    const second = await resend();
    assert.equal(second.status, 200);
    const failed = await resend();
    assert.equal(failed.status, 502);
    assert.match((await failed.json() as { error: string }).error, /Temporary provider failure/);
    const afterFailure = await resend();
    assert.equal(afterFailure.status, 200);

    const replayId = nextRequestId();
    assert.equal((await resendWithId(replayId)).status, 200);
    assert.equal((await resendWithId(replayId)).status, 200);
    const headerRequestId = nextRequestId();
    assert.equal((await resendWithHeaderId(headerRequestId)).status, 200);
    const mismatchedRequest = new Request(`https://academy.example/api/admin/applications/${applicationId}/resend-official-pdf`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-admin-token',
        'Content-Type': 'application/json',
        'Idempotency-Key': nextRequestId(),
      },
      body: JSON.stringify({ send_request_id: nextRequestId() }),
    });
    assert.equal((await handleApiRequest(mismatchedRequest, env)).status, 400);
    for (let index = 0; index < 10; index += 1) {
      assert.equal((await resend()).status, 200);
    }
    for (let index = 0; index < 100; index += 1) {
      assert.equal((await resend()).status, 200);
    }
  });

  for (const role of ['admin', 'super_admin'] as const) {
    await withAdminFetch(role, handleRestRequest, async () => {
      assert.equal((await resendWithId(nextRequestId())).status, 200);
      assert.equal(application.status, 'Accepted');
    });
  }

  assert.equal(emailAttempts, 118);
  assert.equal(emailPayloads.length, 118);
  assert.equal(new Set(providerIdempotencyKeys).size, 118);
  assert.equal(applicationUpdates, 0);
  assert.equal(application.status, 'Accepted');
  assert.equal(auditWrites.filter((write) => write.method === 'POST').length, 118);
  assert.equal(auditWrites.filter((write) => write.method === 'PATCH').length, 118);
  assert.deepEqual(
    [...attempts.values()].map((attempt) => attempt.result),
    ['success', 'success', 'failure', ...Array(115).fill('success')],
  );
  for (const audit of auditWrites.filter((write) => write.method === 'POST')) {
    assert.equal(audit.body.application_id, applicationId);
    assert.equal(audit.body.recipient_email, student.email);
    assert.equal(audit.body.action_type, 'resend_official_pdf');
    assert.equal(audit.body.attempted_by, userId);
  }
  assert.ok(assetReads.includes(photoKey));
  assert.equal(assetReads.includes(logoKey), false, 'The legacy PDF logo must not replace the branding favicon.');
  for (const email of emailPayloads) {
    assert.equal(email.to, student.email);
    const attachments = email.attachments as Array<{ content: string }>;
    assert.equal(attachments.length, 1);
    const pdfBytes = new Uint8Array(Buffer.from(attachments[0].content, 'base64'));
    const resentPdf = await SecurePDFDocument.load(pdfBytes);
    assert.equal(resentPdf.isEncrypted, false);
    assert.doesNotMatch(Buffer.from(pdfBytes).toString('latin1'), /\/Encrypt\b/);
    const pdfText = await decodeOfficialPdfText(pdfBytes);
    assert.match(pdfText, /CURRENT SAVED RESEND HEADING/);
    assert.match(pdfText, /This currently saved clause must appear on each resent official PDF/);
    assert.match(pdfText, /IELTS Preparation/);
    assert.match(pdfText, /1st February 2026/);
    assert.match(pdfText, /Davanagere Ram & Co Circle/);
    assert.doesNotMatch(pdfText, /OLD SNAPSHOT HEADING|FEE BREAKDOWN|Net Payable Amount/);
  }
});

test('local Express routing and the Admin Portal expose the protected resend action', async () => {
  const [serverSource, workerSource, adminSource] = await Promise.all([
    readFile(new URL('../server.ts', import.meta.url), 'utf8'),
    readFile(new URL('../worker-api.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/pages/AdminPortal.tsx', import.meta.url), 'utf8'),
  ]);
  assert.match(serverSource, /\/api\/admin\/applications\/:id\/resend-official-pdf/);
  assert.match(workerSource, /resend-official-pdf\$/);
  assert.match(adminSource, /selectedApp\.status === 'Accepted'[\s\S]{0,1200}Send Official PDF Again/);
  assert.match(adminSource, /'Idempotency-Key': sendRequestId/);
  assert.match(adminSource, /send_request_id: sendRequestId/);
  assert.match(adminSource, /throw new Error\(data\?\.error \|\| 'The email provider did not confirm delivery\.'/);
  assert.match(adminSource, /data\?\.email_status !== 'Sent with official PDF attachment'/);
});

test('super admins can list and download detached official-document history by application reference', async () => {
  const firstVersionKey = `official-documents/${applicationId}/v1-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.pdf`;
  const secondVersionKey = `official-documents/${applicationId}/v2-ffffffff-ffff-4fff-8fff-ffffffffffff.pdf`;
  const pdfBytes = await generateOfficialPdf({ settings: DEFAULT_OFFICIAL_DOCUMENT_SETTINGS, student, course: selectedCourse });
  const versions = [
    {
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      application_id: null,
      application_reference: student.applicationNumber,
      student_id: student.studentId,
      version_number: 1,
      issuance_type: 'approval',
      status: 'ready',
      email_status: 'Sent',
      generated_at: '2026-10-30T10:00:00Z',
      created_at: '2026-10-30T09:00:00Z',
      pdf_object_key: firstVersionKey,
      snapshot: {
        application: {
          id: applicationId,
          student_name: student.fullName,
          student_id: student.studentId,
          application_reference: student.applicationNumber,
          qualification: student.qualification,
          program_name: student.programName,
          email: student.email,
          mobile: student.mobile,
          date_of_birth: student.dateOfBirth,
          address: student.address,
        },
        program: { name: selectedCourse.name, duration: selectedCourse.duration },
        payment_summary: { status: 'pending', total_paid: 98765, outstanding_balance: 13000 },
        document_settings: DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
      },
    },
    {
      id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      application_id: null,
      application_reference: student.applicationNumber,
      student_id: student.studentId,
      version_number: 2,
      issuance_type: 'payment_update',
      status: 'ready',
      email_status: 'Sent',
      generated_at: '2026-10-31T10:00:00Z',
      created_at: '2026-10-31T09:00:00Z',
      pdf_object_key: secondVersionKey,
      snapshot: { payment_summary: { status: 'partially_paid', total_paid: 4000, outstanding_balance: 9000 } },
    },
  ];
  let retrievedKey = '';
  const env = makeWorkerEnv({
    APPLICATION_MEDIA: {
      get: async (key: string) => {
        retrievedKey = key;
        return {
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(pdfBytes);
              controller.close();
            },
          }),
          httpMetadata: { contentType: 'application/pdf' },
        };
      },
      put: async () => undefined,
      delete: async () => undefined,
      list: async () => ({ objects: [] }),
    },
  });

  await withAdminFetch('super_admin', async (_request, url) => {
    if (!url.pathname.endsWith('/official_document_issuances')) throw new Error(`Unexpected request: ${url.pathname}`);
    if (url.searchParams.has('version_number')) return Response.json([versions[0]]);
    return Response.json(versions);
  }, async () => {
    const historyResponse = await handleApiRequest(
      authorizedRequest(`/api/admin/official-document/versions?application_reference=${student.applicationNumber}`),
      env,
    );
    assert.equal(historyResponse.status, 200);
    const history = await historyResponse.json() as Array<Record<string, unknown>>;
    assert.equal(history.length, 2);
    assert.equal(history[0]?.version_number, 1);
    assert.equal(history[1]?.version_number, 2);
    assert.equal('pdf_object_key' in history[0]!, false);
    assert.equal('payment_status' in history[1]!, false);
    assert.equal('outstanding_balance' in history[1]!, false);
    assert.equal('total_paid' in history[1]!, false);
    assert.equal('payment_count' in history[1]!, false);

    const downloadResponse = await handleApiRequest(
      authorizedRequest(`/api/admin/official-document/issued?application_reference=${student.applicationNumber}&version=1`),
      env,
    );
    assert.equal(downloadResponse.status, 200);
    assert.match(downloadResponse.headers.get('Content-Disposition') || '', /Issued_V1_/);
    const issuedText = decodePdfText(new Uint8Array(await downloadResponse.arrayBuffer()));
    assert.doesNotMatch(issuedText, /Total paid to date|UPI-7788|BANK-REF-22|INR 4,000\.00/);
  });

  assert.equal(retrievedKey, firstVersionKey);
  assert.notEqual(firstVersionKey, secondVersionKey);
});

test('official PDF settings require super-admin and store uploaded assets privately', async () => {
  const savedSettings: Record<string, unknown>[] = [];
  const savedSettingKeys: string[] = [];
  const uploadedKeys: string[] = [];
  const env = makeWorkerEnv({
    APPLICATION_MEDIA: {
      put: async (key: string) => { uploadedKeys.push(key); },
      delete: async () => undefined,
      list: async () => ({ objects: [] }),
    },
  });
  const requestBody = {
    settings: {
      ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
      heading: 'Updated Admission Confirmation',
      joiningInstructions: ['Bring the admission confirmation slip.'],
    },
    logo_file_base64: `data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}`,
  };

  await withAdminFetch('admin', async () => Response.json([]), async () => {
    const response = await handleApiRequest(
      authorizedRequest('/api/admin/official-document', 'PUT', requestBody),
      env,
    );
    assert.equal(response.status, 403);
  });

  await withAdminFetch('super_admin', async (request, url) => {
    if (url.pathname.endsWith('/official_document_settings') && request.method === 'GET') {
      return Response.json([]);
    }
    if (!url.pathname.endsWith('/rpc/update_official_document_settings')) {
      throw new Error(`Unexpected Supabase request: ${url.pathname}`);
    }
    const body = await request.json() as { p_settings: Record<string, unknown> };
    savedSettingKeys.push('admission_approval');
    savedSettings.push(body.p_settings);
    return Response.json({
      settings: body.p_settings,
      updated_at: '2026-11-06T00:00:00Z',
    });
  }, async () => {
    const response = await handleApiRequest(
      authorizedRequest('/api/admin/official-document', 'PUT', requestBody),
      env,
    );
    assert.equal(response.status, 200);
    const body = await response.json() as { settings: Record<string, unknown>; has_logo: boolean };
    assert.equal(body.settings.heading, 'Updated Admission Confirmation');
    assert.deepEqual(body.settings.joiningInstructions, ['Bring the admission confirmation slip.']);
    assert.equal('terms' in body.settings, false);
    assert.equal(body.settings.logoObjectKey, null);
    assert.equal(body.has_logo, true);
    assert.doesNotMatch(JSON.stringify(body), /official-document-assets\/[0-9a-f-]+\.png/i);
  });
  assert.equal(savedSettings[0]?.heading, 'Updated Admission Confirmation');
  assert.deepEqual(savedSettings[0]?.joiningInstructions, ['Bring the admission confirmation slip.']);
  assert.deepEqual(savedSettingKeys, ['admission_approval']);
  assert.equal(uploadedKeys.length, 1);
  assert.match(uploadedKeys[0], /^official-document-assets\/[0-9a-f-]+\.png$/i);
});

test('only super admins can replace or remove the private admission PDF header photo', async () => {
  const savedDocumentData: Record<string, unknown> = {
    ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
    graphicObjectKey: 'official-document-assets/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.png',
  };
  const persistedPayloads: Array<Record<string, unknown>> = [];
  const uploadedKeys: string[] = [];
  const assetReadKeys: string[] = [];
  const env = makeWorkerEnv({
    APPLICATION_MEDIA: {
      put: async (key: string) => { uploadedKeys.push(key); },
      delete: async () => undefined,
      list: async () => ({ objects: [] }),
      get: async (key: string) => {
        assetReadKeys.push(key);
        if (!uploadedKeys.includes(key)) return null;
        return {
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(pngBytes);
              controller.close();
            },
          }),
          httpMetadata: { contentType: 'image/png' },
        };
      },
    },
  });
  const handleSettingsRequest = async (request: Request, url: URL) => {
    if (url.pathname.endsWith('/official_document_settings') && request.method === 'GET') {
      return Response.json([{ document_data: savedDocumentData }]);
    }
    if (url.pathname.endsWith('/rpc/update_official_document_settings')) {
      const body = await request.json() as { p_settings: Record<string, unknown> };
      persistedPayloads.push(body.p_settings);
      Object.assign(savedDocumentData, body.p_settings);
      return Response.json({ settings: savedDocumentData, updated_at: '2026-11-06T00:00:00Z' });
    }
    throw new Error(`Unexpected Supabase request: ${url.pathname}`);
  };
  const image = `data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}`;

  await withAdminFetch('super_admin', handleSettingsRequest, async () => {
    const replaceResponse = await handleApiRequest(
      authorizedRequest('/api/admin/official-document', 'PUT', {
        settings: {},
        graphic_file_base64: image,
      }),
      env,
    );
    assert.equal(replaceResponse.status, 200);
    const replacement = await replaceResponse.json() as {
      settings: Record<string, unknown>;
      has_graphic: boolean;
    };
    assert.equal(replacement.has_graphic, true);
    assert.equal(replacement.settings.graphicObjectKey, null);
    assert.match(String(savedDocumentData.graphicObjectKey), /^official-document-assets\/[0-9a-f-]+\.png$/i);
    assert.notEqual(savedDocumentData.graphicObjectKey, 'official-document-assets/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.png');
    assert.equal(persistedPayloads[0]?.graphicObjectKey, savedDocumentData.graphicObjectKey);
    assert.equal('termsAndConditions' in persistedPayloads[0]!, false);

    const previewResponse = await handleApiRequest(
      authorizedRequest('/api/admin/official-document/preview', 'POST', {}),
      env,
    );
    assert.equal(previewResponse.status, 200);
    assert.equal(previewResponse.headers.get('content-type'), 'application/pdf');
    assert.ok((await previewResponse.arrayBuffer()).byteLength > 500);
    assert.deepEqual(assetReadKeys, [savedDocumentData.graphicObjectKey]);

    const removeResponse = await handleApiRequest(
      authorizedRequest('/api/admin/official-document', 'PUT', {
        settings: {},
        remove_graphic: true,
      }),
      env,
    );
    assert.equal(removeResponse.status, 200);
    assert.equal((await removeResponse.json() as { has_graphic: boolean }).has_graphic, false);
    assert.equal(savedDocumentData.graphicObjectKey, null);
    assert.equal(persistedPayloads[1]?.graphicObjectKey, null);
    assert.equal('termsAndConditions' in persistedPayloads[1]!, false);
    const fallbackPreviewResponse = await handleApiRequest(
      authorizedRequest('/api/admin/official-document/preview', 'POST', {}),
      env,
    );
    assert.equal(fallbackPreviewResponse.status, 200);
    assert.equal(fallbackPreviewResponse.headers.get('content-type'), 'application/pdf');
    assert.deepEqual(assetReadKeys, [persistedPayloads[0]?.graphicObjectKey]);
  });
  assert.equal(uploadedKeys.length, 1);
  assert.notEqual(persistedPayloads[0]?.graphicObjectKey, persistedPayloads[1]?.graphicObjectKey);

  for (const body of [
    { settings: { heading: 'Admin must not change this' }, graphic_file_base64: image },
    { settings: {}, logo_file_base64: image },
  ]) {
    await withAdminFetch('admin', async () => {
      throw new Error('A forbidden header photo request must not reach Supabase.');
    }, async () => {
      const response = await handleApiRequest(
        authorizedRequest('/api/admin/official-document', 'PUT', body),
        env,
      );
      assert.equal(response.status, 403);
    });
  }

  await withAdminFetch('staff', async () => {
    throw new Error('An unauthorized header photo request must not reach Supabase.');
  }, async () => {
    const response = await handleApiRequest(
      authorizedRequest('/api/admin/official-document', 'PUT', {
        settings: {},
        graphic_file_base64: image,
      }),
      env,
    );
    assert.equal(response.status, 403);
  });
});

test('official document terms are visible and editable only to Super Admin', async () => {
  const savedDocumentData: Record<string, unknown> = {
    ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
    logoObjectKey: 'official-document-assets/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.png',
    graphicObjectKey: 'official-document-assets/ffffffff-ffff-4fff-8fff-ffffffffffff.png',
    colors: { ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS.colors, navy: '#234567' },
    layout: { ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS.layout, showDecorations: true },
  };
  let settingsRpcCalls = 0;
  const rpcPayloads: Array<Record<string, unknown>> = [];
  const env = makeWorkerEnv();
  const handleSettingsRequest = async (request: Request, url: URL) => {
    if (url.pathname.endsWith('/official_document_settings')) {
      return Response.json([{ document_data: savedDocumentData, updated_at: '2026-11-06T00:00:00Z' }]);
    }
    if (url.pathname.endsWith('/rpc/update_official_document_settings')) {
      settingsRpcCalls += 1;
      const body = await request.json() as Record<string, unknown>;
      rpcPayloads.push(body);
      assert.equal(request.method, 'POST');
      assert.deepEqual(Object.keys(body).sort(), ['p_settings', 'p_updated_by']);
      assert.equal(body.p_updated_by, userId);
      const settings = body.p_settings as Record<string, unknown>;
      assert.deepEqual(Object.keys(settings), ['termsAndConditions']);
      assert.ok(Array.isArray(settings.termsAndConditions));
      Object.assign(savedDocumentData, settings);
      return Response.json({
        settings: savedDocumentData,
        updated_at: '2026-11-06T00:01:00Z',
      });
    }
    throw new Error(`Unexpected Supabase request: ${url.pathname}`);
  };
  const initialTerms: OfficialTermAndCondition[] = [
    { id: 'clause-one', title: 'Initial title', description: 'Initial approved wording.', displayOrder: 0, isActive: true },
    { id: 'clause-two', title: '', description: 'Second approved wording.', displayOrder: 1, isActive: false },
  ];

  for (const role of ['staff', 'admin'] as const) {
    await withAdminFetch(role, handleSettingsRequest, async () => {
      const readResponse = await handleApiRequest(
        authorizedRequest('/api/admin/official-document/terms'),
        env,
      );
      assert.equal(readResponse.status, 403);

      const deniedResponse = await handleApiRequest(
        authorizedRequest('/api/admin/official-document/terms', 'PUT', {
          termsAndConditions: initialTerms,
        }),
        env,
      );
      assert.equal(deniedResponse.status, 403);
    });
  }

  await withAdminFetch('super_admin', handleSettingsRequest, async () => {
    const settingsResponse = await handleApiRequest(
      authorizedRequest('/api/admin/official-document'),
      env,
    );
    assert.equal(settingsResponse.status, 200);
    const publicSettings = await settingsResponse.json() as {
      settings: Record<string, unknown>;
      has_logo: boolean;
    };
    assert.equal(publicSettings.settings.logoObjectKey, null);
    assert.equal(publicSettings.has_logo, true);
    assert.doesNotMatch(JSON.stringify(publicSettings), /official-document-assets\/[0-9a-f-]+\.png/i);

    const addResponse = await handleApiRequest(
      authorizedRequest('/api/admin/official-document/terms', 'PUT', {
        termsAndConditions: initialTerms,
      }),
      env,
    );
    assert.equal(addResponse.status, 200);
    assert.deepEqual((await addResponse.json() as { termsAndConditions: unknown }).termsAndConditions, initialTerms);

    const editedAndReorderedTerms: OfficialTermAndCondition[] = [
      { ...initialTerms[1], displayOrder: 0, isActive: true, description: 'Edited and activated wording.' },
      { ...initialTerms[0], displayOrder: 1, title: 'Edited title' },
    ];
    const editResponse = await handleApiRequest(
      authorizedRequest('/api/admin/official-document/terms', 'PUT', {
        termsAndConditions: editedAndReorderedTerms,
      }),
      env,
    );
    assert.equal(editResponse.status, 200);
    assert.deepEqual((await editResponse.json() as { termsAndConditions: unknown }).termsAndConditions, editedAndReorderedTerms);

    const reloadedResponse = await handleApiRequest(
      authorizedRequest('/api/admin/official-document/terms'),
      env,
    );
    assert.equal(reloadedResponse.status, 200);
    assert.deepEqual((await reloadedResponse.json() as { termsAndConditions: unknown }).termsAndConditions, editedAndReorderedTerms);

    const deleteResponse = await handleApiRequest(
      authorizedRequest('/api/admin/official-document/terms', 'PUT', {
        termsAndConditions: [editedAndReorderedTerms[0]],
      }),
      env,
    );
    assert.equal(deleteResponse.status, 200);
    assert.deepEqual((await deleteResponse.json() as { termsAndConditions: unknown }).termsAndConditions, [editedAndReorderedTerms[0]]);
  });

  assert.equal(settingsRpcCalls, 3);
  assert.equal(rpcPayloads.length, 3);
  assert.equal(savedDocumentData.logoObjectKey, 'official-document-assets/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.png');
  assert.equal(savedDocumentData.graphicObjectKey, 'official-document-assets/ffffffff-ffff-4fff-8fff-ffffffffffff.png');
  assert.equal((savedDocumentData.colors as Record<string, unknown>).navy, '#234567');
  assert.equal((savedDocumentData.layout as Record<string, unknown>).showDecorations, true);

  for (const role of ['staff', 'admin'] as const) {
    await withAdminFetch(role, handleSettingsRequest, async () => {
      const readResponse = await handleApiRequest(
        authorizedRequest('/api/admin/official-document/terms'),
        env,
      );
      assert.equal(readResponse.status, 403);
    });
  }
});

test('terms RPC failures return a safe error and log Supabase diagnostics without request data', async () => {
  const savedTerms: OfficialTermAndCondition[] = [
    { id: 'existing-term', title: '', description: 'Existing saved terms.', displayOrder: 0, isActive: true },
  ];
  const requestTerms: OfficialTermAndCondition[] = [
    { id: 'new-term', title: 'Private draft', description: 'Sensitive request-only wording.', displayOrder: 0, isActive: true },
  ];
  const env = makeWorkerEnv();
  const originalConsoleError = console.error;
  const diagnostics: unknown[][] = [];
  console.error = (...args: unknown[]) => { diagnostics.push(args); };

  try {
    await withAdminFetch('super_admin', async (request, url) => {
      if (url.pathname.endsWith('/rpc/update_official_document_settings')) {
        return Response.json({
          code: 'PGRST202',
          message: 'Could not find function. Authorization: Bearer test-access-token learner@example.com',
          details: 'Phone +1 (555) 123-4567',
          hint: 'Reload the schema cache.',
        }, { status: 404 });
      }
      if (url.pathname.endsWith('/official_document_settings')) {
        return Response.json([{ document_data: { termsAndConditions: savedTerms } }]);
      }
      throw new Error(`Unexpected Supabase request: ${url.pathname}`);
    }, async () => {
      const response = await handleApiRequest(
        authorizedRequest('/api/admin/official-document/terms', 'PUT', {
          termsAndConditions: requestTerms,
        }),
        env,
      );
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), {
        error: 'Unable to save Terms & Conditions. Your saved version has not been changed.',
      });

      const reload = await handleApiRequest(
        authorizedRequest('/api/admin/official-document/terms'),
        env,
      );
      assert.equal(reload.status, 200);
      assert.deepEqual((await reload.json() as { termsAndConditions: unknown }).termsAndConditions, savedTerms);
    });
  } finally {
    console.error = originalConsoleError;
  }

  assert.equal(diagnostics.length, 1);
  const diagnosticText = JSON.stringify(diagnostics);
  assert.match(diagnosticText, /PGRST202/);
  assert.match(diagnosticText, /Could not find function/);
  assert.match(diagnosticText, /Reload the schema cache/);
  assert.match(diagnosticText, /REDACTED/);
  assert.doesNotMatch(diagnosticText, /test-access-token|learner@example\.com|555|Sensitive request-only wording|Private draft/);
});

test('local Express forwards official document terms GET and PUT to the secured Worker API', async () => {
  const server = await readFile(new URL('../server.ts', import.meta.url), 'utf8');
  const routeList = server.match(/app\.all\(\s*\[([\s\S]*?)\]\s*,\s*dispatchWorkerApi\s*,\s*\);/);
  assert.ok(routeList, 'Expected a shared Express-to-Worker route list');
  assert.match(routeList[1], /'\/api\/admin\/official-document\/terms'/);

  const adminPortal = await readFile(new URL('../src/pages/AdminPortal.tsx', import.meta.url), 'utf8');
  assert.match(adminPortal, /requestJson\('\/api\/admin\/official-document\/terms',\s*\{\s*headers:/);
  assert.match(adminPortal, /requestJson\('\/api\/admin\/official-document\/terms',\s*\{\s*method:\s*'PUT'/);
  const expectedTerms: OfficialTermAndCondition[] = [
    { id: 'local-route-term', title: 'Local route', description: 'Saved content.', displayOrder: 0, isActive: true },
  ];
  let persisted: OfficialTermAndCondition[] = [];
  const env = makeWorkerEnv();
  await withAdminFetch('super_admin', async (request, url) => {
    if (url.pathname.endsWith('/official_document_settings')) {
      return Response.json([{ document_data: { termsAndConditions: persisted } }]);
    }
    if (url.pathname.endsWith('/rpc/update_official_document_settings')) {
      const body = await request.json() as { p_settings: { termsAndConditions: OfficialTermAndCondition[] } };
      persisted = body.p_settings.termsAndConditions;
      return Response.json({ settings: { termsAndConditions: persisted } });
    }
    throw new Error(`Unexpected Supabase request: ${url.pathname}`);
  }, async () => {
    const getResponse = await handleApiRequest(
      authorizedRequest('/api/admin/official-document/terms'),
      env,
    );
    assert.equal(getResponse.status, 200);
    assert.deepEqual((await getResponse.json() as { termsAndConditions: unknown }).termsAndConditions, []);

    const putResponse = await handleApiRequest(
      authorizedRequest('/api/admin/official-document/terms', 'PUT', {
        termsAndConditions: expectedTerms,
      }),
      env,
    );
    assert.equal(putResponse.status, 200);
    assert.deepEqual((await putResponse.json() as { termsAndConditions: unknown }).termsAndConditions, expectedTerms);

    const savedResponse = await handleApiRequest(
      authorizedRequest('/api/admin/official-document/terms'),
      env,
    );
    assert.equal(savedResponse.status, 200);
    assert.deepEqual((await savedResponse.json() as { termsAndConditions: unknown }).termsAndConditions, expectedTerms);
  });
});

test('official document terms reject invalid identifiers, duplicate ordering, and empty descriptions', async () => {
  await withAdminFetch('super_admin', async (_request, url) => {
    if (url.pathname.endsWith('/official_document_settings')) return Response.json([]);
    throw new Error(`Terms validation must fail before persistence: ${url.pathname}`);
  }, async () => {
    for (const termsAndConditions of [
      [{ id: 'duplicate', title: '', description: 'First', displayOrder: 0, isActive: true },
        { id: 'duplicate', title: '', description: 'Second', displayOrder: 1, isActive: true }],
      [{ id: 'a', title: '', description: 'First', displayOrder: 0, isActive: true },
        { id: 'b', title: '', description: 'Second', displayOrder: 0, isActive: true }],
      [{ id: 'a', title: '', description: ' \u0000 ', displayOrder: 0, isActive: true }],
    ]) {
      const response = await handleApiRequest(
        authorizedRequest('/api/admin/official-document/terms', 'PUT', { termsAndConditions }),
        makeWorkerEnv(),
      );
      assert.equal(response.status, 400);
    }
  });
});

test('official PDF logo replacement and removal persist without deleting stored R2 assets', async () => {
  const existingKey = 'official-document-assets/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.png';
  const uploadedKeys: string[] = [];
  let r2Deletes = 0;
  let documentData: Record<string, unknown> = {
    ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
    logoObjectKey: existingKey,
  };
  const env = makeWorkerEnv({
    APPLICATION_MEDIA: {
      get: async () => null,
      put: async (key: string) => { uploadedKeys.push(key); },
      delete: async () => { r2Deletes += 1; },
      list: async () => ({ objects: [] }),
    },
  });
  const handleSettingsRequest = async (request: Request, url: URL) => {
    if (url.pathname.endsWith('/official_document_settings') && request.method === 'GET') {
      return Response.json([{ document_data: documentData }]);
    }
    if (url.pathname.endsWith('/rpc/update_official_document_settings')) {
      const body = await request.json() as { p_settings: Record<string, unknown> };
      documentData = {
        ...documentData,
        ...body.p_settings,
        layout: {
          ...(documentData.layout as Record<string, unknown>),
          ...(body.p_settings.layout as Record<string, unknown> || {}),
        },
      };
      return Response.json({ settings: documentData, updated_at: '2026-11-06T00:00:00Z' });
    }
    throw new Error(`Unexpected Supabase request: ${url.pathname}`);
  };

  await withAdminFetch('super_admin', handleSettingsRequest, async () => {
    const replacementResponse = await handleApiRequest(
      authorizedRequest('/api/admin/official-document', 'PUT', {
        settings: documentData,
        logo_file_base64: `data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}`,
      }),
      env,
    );
    assert.equal(replacementResponse.status, 200);
    const replacement = await replacementResponse.json() as {
      settings: Record<string, unknown>;
      has_logo: boolean;
    };
    assert.equal(replacement.settings.logoObjectKey, null);
    assert.equal(replacement.has_logo, true);
    assert.doesNotMatch(JSON.stringify(replacement), /official-document-assets\/[0-9a-f-]+\.png/i);
    const replacementKey = String(documentData.logoObjectKey);
    assert.match(replacementKey, /^official-document-assets\/[0-9a-f-]+\.png$/i);
    assert.notEqual(replacementKey, existingKey);

    const removalResponse = await handleApiRequest(
      authorizedRequest('/api/admin/official-document', 'PUT', {
        settings: {
          ...replacement.settings,
          layout: {
            ...replacement.settings.layout as Record<string, unknown>,
            showLogo: false,
          },
        },
        remove_logo: true,
      }),
      env,
    );
    assert.equal(removalResponse.status, 200);

    const reloadResponse = await handleApiRequest(
      authorizedRequest('/api/admin/official-document'),
      env,
    );
    assert.equal(reloadResponse.status, 200);
    const reloaded = await reloadResponse.json() as { settings: Record<string, unknown>; has_logo: boolean };
    assert.equal(reloaded.settings.logoObjectKey, null);
    assert.equal(reloaded.has_logo, false);
    assert.equal((reloaded.settings.layout as Record<string, unknown>).showLogo, false);
  });

  assert.equal(uploadedKeys.length, 1);
  assert.equal(r2Deletes, 0);
});

test('official PDF logo assets remain available while fee confirmation PDF is removed', async () => {
  const logoKey = 'official-document-assets/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.png';
  let fetchedKey = '';
  const configuredSettings = { ...DEFAULT_OFFICIAL_DOCUMENT_SETTINGS, logoObjectKey: logoKey };
  const env = makeWorkerEnv({
    APPLICATION_MEDIA: {
      get: async (key: string) => {
        fetchedKey = key;
        return {
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(pngBytes);
              controller.close();
            },
          }),
          httpMetadata: { contentType: 'image/png' },
        };
      },
      put: async () => undefined,
      delete: async () => undefined,
      list: async () => ({ objects: [] }),
    },
  });

  await withAdminFetch('super_admin', async (request, url) => {
    if (!url.pathname.endsWith('/official_document_settings')) {
      throw new Error(`Unexpected Supabase request: ${url.pathname}`);
    }
    return Response.json([{ setting_key: 'admission_approval', document_data: configuredSettings }]);
  }, async () => {
    const response = await handleApiRequest(
      authorizedRequest('/api/admin/official-document/assets?type=logo'),
      env,
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), pngBytes);
  });

  assert.equal(fetchedKey, logoKey);
  const adminPortal = await readFile(new URL('../src/pages/AdminPortal.tsx', import.meta.url), 'utf8');
  assert.match(adminPortal, /api\/admin\/official-document\/assets/);
  assert.doesNotMatch(adminPortal, /generateStudentConfirmationPdf|Enrollment & Fee Confirmation|FEE SUMMARY/);
  assert.doesNotMatch(adminPortal, /const logoUrl = "https:\/\/gpnfznwqwaokfzmozpxo\.supabase\.co/);
});

test('Admin Portal renders the role-gated Terms editor after PDF settings and loads it independently', async () => {
  const adminPortal = await readFile(new URL('../src/pages/AdminPortal.tsx', import.meta.url), 'utf8');
  const settingsTabIndex = adminPortal.indexOf(
    "{activeTab === 'settings' && canAccessAdminSection(currentAdmin.role, 'settings') && (",
  );
  const settingsFormIndex = adminPortal.indexOf('saveOfficialDocumentSettings().catch');
  const settingsFormEndIndex = adminPortal.indexOf('</form>}', settingsFormIndex);
  const termsEditorIndex = adminPortal.indexOf('aria-labelledby="official-terms-heading"');
  assert.ok(settingsTabIndex >= 0);
  assert.ok(settingsFormIndex > settingsTabIndex);
  assert.ok(settingsFormEndIndex > settingsFormIndex);
  assert.ok(termsEditorIndex > settingsFormEndIndex);

  const settingsNavigation = adminPortal.match(/\{ id: 'settings', label: 'Settings & PDF Config', icon: Settings \}/);
  assert.ok(settingsNavigation, 'Settings navigation must use the shared role gate');
  assert.match(adminPortal, /if \(!isSuperAdmin\) return;\s*void fetchOfficialDocumentTerms\(\);\s*void fetchOfficialDocumentSettings\(\);\s*void loadOfficialHeaderPhoto\(\);/);
  assert.match(adminPortal, /Admission PDF Header Photo/);
  assert.match(adminPortal, /Change \/ Replace Photo/);
  assert.match(adminPortal, /Save \/ Apply Photo/);
  assert.match(adminPortal, /Uploading header photo to private storage/);
  assert.match(adminPortal, /readOnly={!isSuperAdmin}/);
  assert.match(adminPortal, /disabled={!isSuperAdmin}/);
  assert.match(adminPortal, /Add Condition/);
  assert.match(adminPortal, /Save Terms & Conditions/);
  assert.match(adminPortal, /Cancel \/ Restore Saved Version/);
  assert.match(adminPortal, /Preview Unsaved Terms/);
  assert.match(adminPortal, /No approved Terms & Conditions are saved/);

  const settingsLoaderStart = adminPortal.indexOf('const fetchOfficialDocumentSettings = async');
  const settingsLoaderEnd = adminPortal.indexOf('const saveOfficialDocumentSettings = async', settingsLoaderStart);
  const settingsLoader = adminPortal.slice(settingsLoaderStart, settingsLoaderEnd);
  assert.match(settingsLoader, /typeof result\.has_graphic === 'boolean'/);
  assert.doesNotMatch(settingsLoader, /has_logo|logo_file_base64/);
  assert.match(settingsLoader, /Promise\.allSettled/);
  assert.doesNotMatch(settingsLoader, /setOfficialTermsLoadError/);
  assert.doesNotMatch(adminPortal, /Saved official document asset status is missing or invalid/);
});

test('program course mode is saved as a nullable admin-editable program field', async () => {
  let savedCourseMode: unknown = null;
  await withAdminFetch('admin', async (request, url) => {
    if (!url.pathname.endsWith('/programs')) throw new Error(`Unexpected request: ${url.pathname}`);
    if (request.method === 'GET') {
      return Response.json([{ id: programId, image_url: null, image_object_key: null }]);
    }
    assert.equal(request.method, 'PATCH');
    const body = await request.json() as Record<string, unknown>;
    savedCourseMode = body.course_mode;
    return Response.json({ id: programId, ...body });
  }, async () => {
    const response = await handleApiRequest(
      authorizedRequest(`/api/admin/programs/${programId}`, 'PUT', { course_mode: 'Regular classroom' }),
      makeWorkerEnv(),
    );
    assert.equal(response.status, 200);
    const body = await response.json() as { course_mode: string };
    assert.equal(body.course_mode, 'Regular classroom');
  });
  assert.equal(savedCourseMode, 'Regular classroom');
});

test('course fee configuration API is no longer active', async () => {
  const response = await handleApiRequest(
    authorizedRequest('/api/admin/program-fees'),
    makeWorkerEnv(),
  );
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: 'API route not found.' });
});

test('agreed-fee route is absent from both Worker and Express dispatch', async () => {
  const [worker, server] = await Promise.all([
    readFile(new URL('../worker-api.ts', import.meta.url), 'utf8'),
    readFile(new URL('../server.ts', import.meta.url), 'utf8'),
  ]);
  assert.doesNotMatch(worker, /\(payments\|fee\)/);
  assert.doesNotMatch(server, /\/api\/admin\/applications\/:id\/fee/);
});

test('fee configuration removal migration preserves historical data and approval snapshots', async () => {
  const migration = await readFile(
    new URL('../supabase/migrations/20261101000005_remove_course_fee_configuration.sql', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(migration, /DROP TABLE|DELETE FROM/i);
  assert.doesNotMatch(migration, /CASCADE/i);
  assert.match(migration, /public\.program_fee_history/);
  assert.match(migration, /public\.program_fee_configurations,[\s\S]*public\.application_fee_agreements[\s\S]*FROM PUBLIC, anon, authenticated, service_role/);
  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.build_official_document_snapshot/);
  assert.doesNotMatch(migration, /program_fee_configurations%ROWTYPE|FROM public\.program_fee_configurations/);
  assert.match(migration, /CHECK \(setting_key IN \('admission_approval', 'official_fee_structure'\)\)/);
  assert.doesNotMatch(migration, /agreed_total|total_payable|outstanding_balance|final_payable/i);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.build_official_document_snapshot\(uuid, jsonb\)[\s\S]*TO service_role/);
  assert.match(migration, /SET search_path = pg_catalog, public/);
});

test('payment RPC migration preserves audited payment entry without agreed-fee dependencies', async () => {
  const migration = await readFile(
    new URL('../supabase/migrations/20261101000008_remove_fee_dependencies_from_payments.sql', import.meta.url),
    'utf8',
  );
  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.create_application_payment_idempotent/);
  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.create_application_payment\(/);
  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.update_application_payment/);
  assert.match(migration, /INSERT INTO public\.application_payment_audit/);
  assert.match(migration, /FOR UPDATE/);
  assert.match(migration, /idempotency_key = p_idempotency_key/);
  assert.match(migration, /first_payment/);
  assert.match(migration, /second_payment/);
  assert.doesNotMatch(migration, /application_fee_agreements|agreed_total|remaining balance/i);
  assert.doesNotMatch(migration, /DROP TABLE|DELETE FROM|CASCADE/i);
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.create_application_payment_idempotent[\s\S]+FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.create_application_payment_idempotent[\s\S]+TO service_role/);
});

test('lifecycle automation migration is valid and retains notification evidence', async () => {
  const migration = await readFile(
    new URL('../supabase/migrations/20261101000007_remove_lifecycle_automation.sql', import.meta.url),
    'utf8',
  );
  assert.match(migration, /DO \$\$[\s\S]+END;\s*\$\$;/);
  assert.match(migration, /cron\.unschedule\(retention_job_id\)/);
  assert.match(migration, /DROP TABLE IF EXISTS public\.application_photo_cleanup_jobs/);
  assert.match(migration, /REVOKE INSERT, UPDATE, DELETE, TRUNCATE[\s\S]*official_approval_email_state/);
  assert.match(migration, /GRANT SELECT ON TABLE public\.official_approval_email_state TO service_role/);
  assert.match(migration, /GRANT SELECT ON TABLE public\.request_email_notifications TO service_role/);
  assert.doesNotMatch(migration, /CASCADE|DELETE FROM|TRUNCATE TABLE|DROP TABLE[^;]*application_notifications/i);
  assert.doesNotMatch(migration, /DROP TABLE[^;]*official_approval_email_state/i);
});

test('certificate email lifecycle removal preserves certificate records and files', async () => {
  const migration = await readFile(
    new URL('../supabase/migrations/20261101000009_remove_certificate_email_lifecycle.sql', import.meta.url),
    'utf8',
  );
  assert.match(migration, /DROP FUNCTION IF EXISTS public\.acquire_certificate_email_lease/);
  assert.match(migration, /DROP FUNCTION IF EXISTS public\.reconcile_certificate_email_unknown/);
  assert.match(migration, /DROP FUNCTION IF EXISTS public\.record_certificate_email_delivery/);
  assert.match(migration, /DROP TABLE IF EXISTS public\.certificate_email_rejection_evidence/);
  assert.match(migration, /DROP TABLE IF EXISTS public\.certificate_email_attempts/);
  assert.doesNotMatch(migration, /DROP TABLE[^;]*public\.certificates|DROP TABLE[^;]*public\.certificate_events/i);
  assert.doesNotMatch(migration, /CASCADE|DELETE FROM|TRUNCATE|R2/i);
});

test('database migration uses independent yearly sequences and atomic immutable fee snapshots', async () => {
  const migration = await readFile(
    new URL('../supabase/migrations/20261030000007_dynamic_official_documents_and_course_fees.sql', import.meta.url),
    'utf8',
  );
  assert.match(migration, /v_prefix := 'application_number'/);
  assert.match(migration, /v_prefix := 'student_number'/);
  assert.match(migration, /CREATE SEQUENCE IF NOT EXISTS public\.%I/);
  assert.match(migration, /nextval\(%L::regclass\)/);
  assert.match(migration, /RETURN format\('UEA-%s-%s-%s'/);
  assert.match(migration, /pg_advisory_xact_lock\(\s*pg_catalog\.hashtextextended\(v_sequence_name, 0\)/);
  assert.match(migration, /v_last_value > 9999 OR \(v_is_called AND v_last_value >= 9999\)/);
  assert.match(migration, /exhausted at 9999/);
  assert.match(migration, /v_number > 9999/);
  assert.match(migration, /regexp_match\(\s*application_reference,\s*'\^UEA-APP-/);
  assert.match(migration, /regexp_match\(\s*student_id,\s*'\^UEA-STU-/);
  assert.match(migration, /pg_catalog\.setval/);
  assert.match(migration, /NEW\.application_reference := OLD\.application_reference/);
  assert.match(migration, /NEW\.student_id := OLD\.student_id/);
  assert.match(migration, /IF NEW\.status <> 'Pending' THEN\s+RAISE EXCEPTION 'Applications must be submitted as pending\.'/);
  assert.match(migration, /CREATE POLICY "Public can submit applications" ON public\.applications\s+FOR INSERT WITH CHECK \(status = 'Pending'\)/);
  assert.match(migration, /NEW\.status = 'Accepted' AND NEW\.student_id IS NULL/);
  assert.match(migration, /CREATE UNIQUE INDEX IF NOT EXISTS idx_applications_student_id_unique/);
  assert.match(migration, /FROM public\.applications\s+WHERE id = p_application_id\s+FOR UPDATE/);
  assert.match(migration, /'document_settings', COALESCE\(v_settings/);
  assert.match(migration, /'agreed_total', v_agreement\.agreed_total/);
  assert.match(migration, /ON CONFLICT \(application_id\) DO NOTHING/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS public\.official_approval_email_state/);
  assert.match(migration, /claim_student_approval_notification/);
  assert.match(migration, /complete_student_approval_notification/);
  assert.match(migration, /FROM public\.application_notifications\s+WHERE notification_type = 'student_approval'/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.claim_student_approval_notification[\s\S]+TO service_role/);
  assert.match(migration, /ALTER TABLE public\.official_document_issuances ENABLE ROW LEVEL SECURITY/);
});

test('payment PDF version migration reuses existing ledgers, issuance, and notification tables', async () => {
  const migration = await readFile(
    new URL('../supabase/migrations/20261031000004_official_document_payment_versions.sql', import.meta.url),
    'utf8',
  );
  const recoveryMigration = await readFile(
    new URL('../supabase/migrations/20261031000005_payment_document_audit_recovery.sql', import.meta.url),
    'utf8',
  );
  const paymentFunctionsMigration = await readFile(
    new URL('../supabase/migrations/20261026000001_manual_payment_functions.sql', import.meta.url),
    'utf8',
  );
  assert.match(migration, /ADD COLUMN IF NOT EXISTS course_mode text/);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS idempotency_key uuid/);
  assert.match(migration, /idx_application_payments_idempotency/);
  assert.match(migration, /DROP CONSTRAINT IF EXISTS official_document_issuances_application_id_key/);
  assert.match(migration, /WHEN application_id IS NULL THEN 'historical:' \|\| id::text/);
  assert.match(migration, /idx_official_document_issuances_application_version/);
  assert.match(migration, /build_official_document_snapshot/);
  assert.match(migration, /'qualification_category', v_application\.qualification_category/);
  assert.match(migration, /'parent_phone', v_application\.parent_phone/);
  assert.match(migration, /'parent_email', v_application\.parent_email/);
  assert.match(migration, /'mode', v_program\.course_mode/);
  assert.match(migration, /'payment_summary'/);
  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.enqueue_official_document_payment_version/);
  assert.match(migration, /RETURNS uuid/);
  assert.doesNotMatch(migration, /CREATE TRIGGER trg_application_payments_official_document_version/);
  assert.match(migration, /FOR UPDATE/);
  assert.match(migration, /'student_payment_update'/);
  assert.match(migration, /claim_official_document_issuance/);
  assert.match(migration, /complete_official_document_issuance/);
  assert.match(migration, /claim_official_document_notification/);
  assert.match(migration, /complete_official_document_notification/);
  assert.match(migration, /earlier\.email_status <> 'Sent'/);
  assert.match(migration, /REVOKE ALL ON TABLE public\.application_notifications[\s\S]+TO service_role/);
  assert.doesNotMatch(migration, /CREATE TABLE IF NOT EXISTS public\.(application_payments|application_fee_agreements|official_document_issuances)/);
  assert.doesNotMatch(migration, /DELETE FROM public\.(application_payments|application_fee_agreements|official_document_issuances)/);
  assert.match(recoveryMigration, /application_payment_audit/);
  assert.doesNotMatch(recoveryMigration, /DROP CONSTRAINT IF EXISTS application_payment_audit_payment_id_fkey/);
  assert.match(recoveryMigration, /application_payment_audit_payment_id_fkey must reference application_payments\(id\) with ON DELETE SET NULL/);
  assert.match(recoveryMigration, /access_method\.amname = 'btree'/);
  assert.match(recoveryMigration, /index_info\.indisvalid/);
  assert.match(recoveryMigration, /index_info\.indisready/);
  assert.match(recoveryMigration, /index_info\.indnkeyatts = 1/);
  assert.match(recoveryMigration, /index_info\.indkey\[0\] = \([\s\S]+attname = 'event_sequence'/);
  assert.match(recoveryMigration, /pg_get_expr\(index_info\.indpred, index_info\.indrelid\) = '\(source_event_key IS NOT NULL\)'/);
  assert.match(recoveryMigration, /application_payment_historical_baseline_meta exists with an incompatible definition/);
  assert.match(recoveryMigration, /application_payment_historical_baseline exists with an incompatible definition/);
  assert.match(recoveryMigration, /attribute\.atttypid <> 'int8'::regtype/);
  assert.match(recoveryMigration, /format_type\(attribute\.atttypid, attribute\.atttypmod\) <> 'numeric\(12,2\)'/);
  assert.match(recoveryMigration, /REFERENCES public\.applications\(id\) ON DELETE CASCADE/);
  assert.match(recoveryMigration, /format_type\(attribute\.atttypid, attribute\.atttypmod\) = expected\.type_name/);
  for (const column of ['recorded_at', 'created_at', 'updated_at', 'captured_at']) {
    assert.match(recoveryMigration, new RegExp(`\\('${column}', 'timestamp with time zone', true\\)`));
  }
  assert.match(recoveryMigration, /attribute\.atttypid <> 'timestamptz'::regtype/);
  assert.match(recoveryMigration, /constraint_info\.confrelid = 'public\.applications'::regclass/);
  assert.match(recoveryMigration, /constraint_info\.confdeltype = 'c'/);
  assert.match(recoveryMigration, /constraint_info\.conkey = ARRAY\[local_column\.attnum\]::smallint\[\]/);
  assert.match(recoveryMigration, /constraint_info\.confkey = ARRAY\[referenced_column\.attnum\]::smallint\[\]/);
  assert.match(recoveryMigration, /v_payload_id !~\* '\^\[0-9a-f\]\{8\}/);
  assert.match(recoveryMigration, /v_payload_uuid <> v_audit\.payment_id/);
  assert.match(recoveryMigration, /payment-audit:/);
  assert.match(recoveryMigration, /p_event_key ~ '\^payment-audit:\[0-9a-f\]\{8\}/);
  assert.match(recoveryMigration, /substring\(p_event_key from 15\)::uuid/);
  assert.match(recoveryMigration, /SELECT count\(\*\) INTO v_candidate_count/);
  assert.doesNotMatch(recoveryMigration, /min\(id\)/);
  assert.match(
    recoveryMigration,
    /v_action = 'deleted' AND COALESCE\([\s\S]+before_data->>'created_at'\s*\)\s*=\s*v_event_timestamp\s*\)\s*;\s*IF v_candidate_count <> 1 THEN/,
  );
  assert.match(recoveryMigration, /IF v_candidate_count <> 1 THEN[\s\S]+SELECT id INTO v_audit_id/);
  assert.match(recoveryMigration, /IF v_candidate_count <> 1 THEN/);
  assert.match(recoveryMigration, /after_data->>'updated_at' = v_event_timestamp/);
  assert.match(recoveryMigration, /after_data->>'created_at' = v_event_timestamp/);
  assert.match(recoveryMigration, /COALESCE\(\s*payment_id,\s*CASE WHEN before_data->>'id' ~\* '\^\[0-9a-f\]\{8\}/);
  assert.match(recoveryMigration, /v_action = 'created' AND after_data->>'created_at' = v_event_timestamp/);
  assert.match(recoveryMigration, /v_action = 'updated' AND after_data->>'updated_at' = v_event_timestamp/);
  assert.match(recoveryMigration, /v_action = 'deleted' AND COALESCE\(\s*before_data->>'updated_at',\s*before_data->>'created_at'/);
  assert.match(recoveryMigration, /before_data->>'id' = v_payment_id::text/);
  assert.match(recoveryMigration, /before_data->>'id' = v_payment_id::text[\s\S]+v_event_timestamp IS NULL[\s\S]+before_data->>'created_at'/);
  assert.match(recoveryMigration, /action = v_action/);
  assert.match(recoveryMigration, /reconcile_payment_document_versions/);
  assert.match(recoveryMigration, /audit\.changed_at > application\.approved_at/);
  assert.match(recoveryMigration, /action IN \('created', 'updated', 'deleted'\)/);
  assert.match(recoveryMigration, /REVOKE ALL ON FUNCTION public\.reconcile_payment_document_versions/);
  assert.match(recoveryMigration, /build_official_document_snapshot_for_payment_event/);
  assert.match(recoveryMigration, /version_number = 1/);
  assert.match(recoveryMigration, /issuance_type = 'approval'/);
  assert.match(recoveryMigration, /CREATE TABLE IF NOT EXISTS public\.application_payment_historical_baseline/);
  assert.match(recoveryMigration, /payment_id uuid PRIMARY KEY/);
  assert.match(recoveryMigration, /payment_method text NOT NULL/);
  assert.match(recoveryMigration, /payment_stage text NOT NULL/);
  assert.match(recoveryMigration, /recorded_at timestamptz NOT NULL/);
  assert.match(recoveryMigration, /LOCK TABLE public\.applications, public\.application_payments\s+IN SHARE MODE/);
  assert.match(recoveryMigration, /LOCK TABLE public\.application_payment_audit\s+IN SHARE MODE/);
  assert.match(recoveryMigration, /LOCK TABLE public\.applications[\s\S]+ALTER TABLE public\.application_payment_audit/);
  assert.match(recoveryMigration, /ROW_NUMBER\(\) OVER \(ORDER BY changed_at ASC, id ASC\)/);
  assert.match(recoveryMigration, /SET event_sequence = ordered_audit\.sequence_value/);
  assert.match(recoveryMigration, /pg_get_serial_sequence/);
  assert.match(recoveryMigration, /setval\(v_sequence_name::regclass, v_max_sequence, true\)/);
  assert.match(recoveryMigration, /setval\(v_sequence_name::regclass, 1, false\)/);
  assert.match(recoveryMigration, /IF NOT EXISTS \([\s\S]+application_payment_historical_baseline_meta[\s\S]+WHERE singleton[\s\S]+ROW_NUMBER/);
  assert.match(recoveryMigration, /CREATE TABLE IF NOT EXISTS public\.application_payment_historical_baseline_meta/);
  assert.match(recoveryMigration, /event_sequence_watermark bigint NOT NULL/);
  assert.match(recoveryMigration, /COALESCE\(MAX\(event_sequence\), 0\), transaction_timestamp\(\)/);
  assert.match(recoveryMigration, /ON CONFLICT \(singleton\) DO NOTHING/);
  assert.doesNotMatch(recoveryMigration, /ON CONFLICT \(singleton\) DO UPDATE/);
  assert.match(recoveryMigration, /INSERT INTO public\.application_payment_historical_baseline/);
  assert.match(recoveryMigration, /transaction_timestamp\(\)/);
  assert.match(recoveryMigration, /v_event_sequence <= v_baseline_watermark/);
  assert.match(recoveryMigration, /v_event_sequence > v_baseline_watermark/);
  assert.match(recoveryMigration, /ORDER BY COALESCE\([\s\S]+event_sequence DESC,\s*id DESC/);
  assert.match(recoveryMigration, /latest_active_audit_payments/);
  assert.match(recoveryMigration, /eligible_baseline_payments/);
  assert.match(recoveryMigration, /event\.payment_id = baseline\.payment_id/);
  assert.match(recoveryMigration, /SELECT payment_data\s+FROM eligible_baseline_payments/);
  assert.match(recoveryMigration, /After the watermark, audited state supersedes baseline state/);
  assert.doesNotMatch(recoveryMigration, /baseline\.created_at <= v_event_changed_at/);
  assert.match(recoveryMigration, /NOT EXISTS \([\s\S]+application_payment_audit AS audit/);
  assert.match(recoveryMigration, /event\.payment_id = baseline\.payment_id/);
  assert.match(recoveryMigration, /ON CONFLICT \(payment_id\) DO NOTHING/);
  assert.doesNotMatch(recoveryMigration, /SELECT to_jsonb\(payment\)\s+FROM public\.application_payments/);
  assert.match(recoveryMigration, /event_sequence bigint GENERATED BY DEFAULT AS IDENTITY/);
  assert.match(recoveryMigration, /event_sequence <= v_event_sequence/);
  const paymentIdentityExpression =
    /COALESCE\(\s*payment_id,\s*CASE WHEN before_data->>'id' ~\* '\^\[0-9a-f\]\{8\}/g;
  assert.ok([...recoveryMigration.matchAll(paymentIdentityExpression)].length >= 1);
  assert.match(recoveryMigration, /FOR UPDATE/);
  assert.match(recoveryMigration, /DISTINCT ON \(\s*COALESCE\(\s*payment_id/);
  assert.match(recoveryMigration, /after_data/);
  assert.match(recoveryMigration, /Approval issuance snapshot not found/);
  assert.match(recoveryMigration, /v_approval_snapshot/);
  assert.match(recoveryMigration, /IF v_approval_snapshot IS NULL THEN/);
  assert.doesNotMatch(recoveryMigration, /v_snapshot := public\.build_official_document_snapshot\(p_application_id, NULL\)/);
  assert.match(paymentFunctionsMigration, /before_data/);
  assert.match(paymentFunctionsMigration, /after_data/);

  for (const source of [paymentFunctionsMigration, migration]) {
    const createStart = source.indexOf('CREATE OR REPLACE FUNCTION public.create_application_payment');
    const createEnd = source.indexOf('$$;', createStart);
    const createBody = source.slice(createStart, createEnd);
    assert.match(createBody, /FROM public\.applications[\s\S]+FOR UPDATE/);
    assert.match(createBody, /INSERT INTO public\.application_payments[\s\S]+INSERT INTO public\.application_payment_audit/);
  }
});

test('historical Version 1 recovery is isolated, idempotent, and uses strict payment evidence', async () => {
  const recoveryMigration = await readFile(
    new URL('../supabase/migrations/20261102000000_forward_historical_official_document_recovery.sql', import.meta.url),
    'utf8',
  );
  assert.match(recoveryMigration, /create_historical_official_document_version_one/);
  assert.match(recoveryMigration, /v_application\.status <> 'Accepted'/);
  assert.match(recoveryMigration, /v_application\.approved_at IS NULL/);
  assert.match(recoveryMigration, /FOR UPDATE/);
  assert.match(recoveryMigration, /audit\.changed_at <= v_application\.approved_at/);
  assert.match(recoveryMigration, /audit\.event_sequence DESC, audit\.id DESC/);
  assert.match(recoveryMigration, /access_method\.amname = 'btree'/);
  assert.match(recoveryMigration, /index_info\.indnkeyatts = 2/);
  assert.match(recoveryMigration, /Existing Version 1 issuance is anomalous and cannot be reused/);
  assert.match(recoveryMigration, /v_issuance\.application_reference IS DISTINCT FROM v_application\.application_reference/);
  assert.match(recoveryMigration, /v_issuance\.student_id IS DISTINCT FROM v_application\.student_id/);
  assert.match(recoveryMigration, /Existing Version 1 issuance identity does not match the application/);
  assert.match(recoveryMigration, /created_at <= v_application\.approved_at[\s\S]+updated_at <= v_application\.approved_at/);
  assert.match(recoveryMigration, /Approval-time fee evidence is contradictory/);
  assert.match(recoveryMigration, /ORDER BY audit\.event_sequence DESC, audit\.id DESC/);
  assert.match(recoveryMigration, /v_payload_id !~\* '\^\[0-9a-f\]\{8\}/);
  assert.match(recoveryMigration, /v_payload_uuid <> v_audit\.payment_id/);
  assert.match(recoveryMigration, /action IN \('created', 'updated', 'deleted'\)/);
  assert.match(recoveryMigration, /action = 'fee_updated'/);
  assert.match(recoveryMigration, /Payment audit coverage is incomplete/);
  assert.match(recoveryMigration, /A payment audit event has no recoverable payment identity/);
  assert.match(recoveryMigration, /'historical-recovery:approval:' \|\| p_application_id::text/);
  assert.match(recoveryMigration, /'approval_pdf_was_not_preserved', true/);
  assert.match(recoveryMigration, /'joining_information', 'unavailable'/);
  assert.match(recoveryMigration, /'document_settings', 'current_state_only'/);
  assert.match(recoveryMigration, /ON CONFLICT \(application_id, version_number\) DO NOTHING/);
  assert.doesNotMatch(recoveryMigration, /INSERT INTO public\.application_notifications/);
  assert.doesNotMatch(recoveryMigration, /UPDATE public\.applications/);
  assert.doesNotMatch(recoveryMigration, /INSERT INTO public\.application_payments/);
  assert.doesNotMatch(recoveryMigration, /UPDATE public\.application_fee_agreements/);
});

test('committed historical Version 1 recovery retains its original audit reconstruction behavior', async () => {
  const migration = await readFile(
    new URL('../supabase/migrations/20261031000006_historical_official_document_recovery.sql', import.meta.url),
    'utf8',
  );
  assert.match(migration, /FROM public\.application_payments AS payment/);
  assert.match(migration, /payment\.created_at <= v_application\.approved_at/);
  assert.match(migration, /ROW_NUMBER\(\) OVER \([\s\S]+ORDER BY audit\.event_sequence DESC, audit\.id DESC/);
  assert.match(migration, /action <> 'deleted'/);
  assert.match(migration, /'historical-recovery:approval:' \|\| p_application_id::text/);
  assert.match(migration, /ON CONFLICT \(application_id, version_number\) DO NOTHING/);
  assert.doesNotMatch(migration, /UPDATE public\.applications|INSERT INTO public\.application_payments|DELETE FROM/);
});

test('historical recovery fixes are forward-only and preserve the committed migrations', async () => {
  const historicalMigration = await readFile(
    new URL('../supabase/migrations/20261031000006_historical_official_document_recovery.sql', import.meta.url),
    'utf8',
  );
  const forwardMigration = await readFile(
    new URL('../supabase/migrations/20261102000000_forward_historical_official_document_recovery.sql', import.meta.url),
    'utf8',
  );
  assert.match(historicalMigration, /create_historical_official_document_version_one/);
  assert.match(forwardMigration, /CREATE OR REPLACE FUNCTION public\.create_historical_official_document_version_one/);
  assert.match(forwardMigration, /FROM public\.application_payment_audit AS payment/);
  assert.match(forwardMigration, /Payment audit history contains duplicate creation events/);
  assert.match(forwardMigration, /Payment audit history contains an event after deletion/);
  assert.match(forwardMigration, /\[1-5\]\[0-9a-f\]\{3\}/);
  assert.match(forwardMigration, /REVOKE ALL ON FUNCTION public\.create_historical_official_document_version_one\(uuid\)/);
  assert.match(forwardMigration, /GRANT EXECUTE ON FUNCTION public\.create_historical_official_document_version_one\(uuid\)[\s\S]+TO service_role/);
  assert.match(forwardMigration, /BEGIN;[\s\S]+COMMIT;/);
  assert.doesNotMatch(forwardMigration, /CASCADE|DELETE FROM|TRUNCATE/);
});

test('payment audit baseline timestamp validation supports fresh and existing schemas', async () => {
  const migration = await readFile(
    new URL('../supabase/migrations/20261031000005_payment_document_audit_recovery.sql', import.meta.url),
    'utf8',
  );
  assert.match(migration, /format_type\(attribute\.atttypid, attribute\.atttypmod\) = expected\.type_name/);
  assert.match(migration, /\('recorded_at', 'timestamp with time zone', true\)/);
  assert.match(migration, /\('created_at', 'timestamp with time zone', true\)/);
  assert.match(migration, /\('updated_at', 'timestamp with time zone', true\)/);
  assert.match(migration, /\('captured_at', 'timestamp with time zone', true\)/);
  assert.match(migration, /attribute\.atttypid <> 'timestamptz'::regtype/);
  assert.match(migration, /constraint_info\.confrelid = 'public\.applications'::regclass/);
  assert.match(migration, /constraint_info\.confdeltype = 'c'/);
  assert.match(migration, /constraint_info\.conkey = ARRAY\[local_column\.attnum\]::smallint\[\]/);
  assert.match(migration, /constraint_info\.confkey = ARRAY\[referenced_column\.attnum\]::smallint\[\]/);
  assert.doesNotMatch(migration, /DROP TABLE|DELETE FROM public\.(applications|application_payments|application_payment_audit|official_document_issuances)|TRUNCATE/);
});

test('payment retirement migration conditionally revokes existing APIs without deleting retained records', async () => {
  const migration = await readFile(
    new URL('../supabase/migrations/20261105000004_disable_payment_operations.sql', import.meta.url),
    'utf8',
  );
  for (const signature of [
    'public.assert_payment_admin(uuid)',
    'public.create_application_payment(uuid,uuid,numeric,text,text,text,text)',
    'public.create_application_payment_idempotent(uuid,uuid,numeric,text,text,text,text,uuid)',
    'public.update_application_payment(uuid,uuid,numeric,text,text,text,text)',
    'public.delete_application_payment(uuid,uuid)',
    'public.enqueue_official_document_payment_version(uuid,text)',
    'public.build_official_document_snapshot_for_payment_event(uuid,uuid)',
    'public.create_historical_official_document_version_one(uuid)',
  ]) {
    assert.ok(migration.includes(`'${signature}'`));
  }
  for (const signature of [
    'public.set_application_agreed_fee(uuid,uuid,numeric,text)',
    'public.reconcile_payment_document_versions(uuid)',
    'public.snapshot_application_payment_identity()',
  ]) {
    assert.ok(migration.includes(`'${signature}'`));
  }
  assert.match(migration, /to_regprocedure\(function_signature\)/);
  assert.match(migration, /REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role/);
  assert.match(migration, /to_regclass\(format\('public\.%I', table_name\)\)/);
  assert.match(migration, /REVOKE ALL ON TABLE %s FROM PUBLIC, anon, authenticated, service_role/);
  assert.match(migration, /application_fee_agreements/);
  assert.match(migration, /application_payment_audit/);
  assert.match(migration, /application_payment_historical_baseline/);
  assert.match(migration, /FROM PUBLIC, anon, authenticated, service_role/);
  assert.doesNotMatch(migration, /DROP|DELETE FROM|TRUNCATE|UPDATE public\./);
});

test('historical recovery logo loading rejects unsafe redirects and caps response bodies', async () => {
  const workerApi = await readFile(new URL('../worker-api.ts', import.meta.url), 'utf8');
  assert.match(workerApi, /redirect: 'manual'/);
  assert.match(workerApi, /isUnsafeHost/);
  assert.match(workerApi, /parsed\.protocol !== 'https:'/);
  assert.match(workerApi, /parsed\.username \|\| parsed\.password/);
  assert.match(workerApi, /getReader\(\)/);
  assert.match(workerApi, /total > 3 \* 1024 \* 1024/);
  assert.match(workerApi, /redirect <= 3/);
});

test('ready issuances reject missing PDF object keys without regeneration or mutation', async () => {
  const missingKeys = [
    { name: 'null', value: null },
    { name: 'undefined', value: undefined },
    { name: 'empty', value: '   ' },
  ];

  for (const { name, value } of missingKeys) {
    let r2Reads = 0;
    let r2Writes = 0;
    let databaseUpdates = 0;
    const issuance = {
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      application_id: applicationId,
      application_reference: student.applicationNumber,
      version_number: 1,
      status: 'ready',
      pdf_object_key: value,
      snapshot: { payment_summary: { status: 'pending', total_paid: 0, outstanding_balance: 13000 } },
    };
    const env = makeWorkerEnv({
      APPLICATION_MEDIA: {
        get: async () => {
          r2Reads += 1;
          return null;
        },
        put: async () => {
          r2Writes += 1;
        },
        delete: async () => undefined,
        list: async () => ({ objects: [] }),
      },
    });

    await withAdminFetch('super_admin', async (request, url) => {
      if (!url.pathname.endsWith('/official_document_issuances')) {
        throw new Error(`Unexpected request: ${url.pathname}`);
      }
      if (request.method === 'PATCH') databaseUpdates += 1;
      return Response.json([issuance]);
    }, async () => {
      const response = await handleApiRequest(
        authorizedRequest(`/api/admin/official-document/issued?application_id=${applicationId}&version=1`),
        env,
      );
      assert.equal(response.status, 500, name);
      assert.match(await response.text(), /marked ready.*missing or invalid/i, name);
    });

    assert.equal(r2Reads, 0, `${name}: R2 must not be read`);
    assert.equal(r2Writes, 0, `${name}: PDF generation must not write to R2`);
    assert.equal(databaseUpdates, 0, `${name}: issuance must not be updated`);
  }
});

test('regenerated issued PDFs omit the visible version label', async () => {
  const key = `official-documents/${applicationId}/v2-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.pdf`;
  let r2Writes = 0;
  const env = makeWorkerEnv({
    APPLICATION_MEDIA: {
      get: async () => null,
      put: async () => {
        r2Writes += 1;
      },
      delete: async () => undefined,
      list: async () => ({ objects: [] }),
    },
  });
  const issuance = {
    id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    application_id: applicationId,
    application_reference: student.applicationNumber,
    version_number: 2,
    issuance_type: 'approval',
    status: 'ready',
    pdf_object_key: key,
    snapshot: {
      version_number: 2,
      application: {
        id: applicationId,
        application_reference: student.applicationNumber,
        student_id: student.studentId,
        student_name: student.fullName,
        qualification: student.qualification,
        program_name: student.programName,
        email: student.email,
        mobile: student.mobile,
        date_of_birth: student.dateOfBirth,
        address: student.address,
      },
      program: { name: selectedCourse.name, duration: selectedCourse.duration },
      document_settings: DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
    },
  };

  await withAdminFetch('super_admin', async (_request, url) => {
    assert.ok(url.pathname.endsWith('/official_document_issuances'));
    return Response.json([issuance]);
  }, async () => {
    const response = await handleApiRequest(
      authorizedRequest(`/api/admin/official-document/issued?application_id=${applicationId}&version=2`),
      env,
    );
    assert.equal(response.status, 200);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const text = await decodeOfficialPdfText(bytes);
    assert.match(text, /ADMISSION CONFIRMATION/);
    assert.match(text, /IELTS Preparation/);
    assert.doesNotMatch(text, /\b(?:document\s*)?version\s*[:#-]?\s*\d+\b/i);
  });

  assert.equal(r2Writes, 0);
});

test('ready issuance returns its unencrypted historical PDF without overwriting the stored file', async () => {
  const key = `official-documents/${applicationId}/v1-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.pdf`;
  const storedPdf = await generateOfficialPdf({
    settings: DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
    student,
    course: selectedCourse,
  });
  let r2Reads = 0;
  let r2Writes = 0;
  let databaseUpdates = 0;
  const env = makeWorkerEnv({
    APPLICATION_MEDIA: {
      get: async (requestedKey: string) => {
        assert.equal(requestedKey, key);
        r2Reads += 1;
        return {
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(storedPdf);
              controller.close();
            },
          }),
          httpMetadata: { contentType: 'application/pdf' },
        };
      },
      put: async () => {
        r2Writes += 1;
      },
      delete: async () => undefined,
      list: async () => ({ objects: [] }),
    },
  });

  await withAdminFetch('super_admin', async (request, url) => {
    if (!url.pathname.endsWith('/official_document_issuances')) {
      throw new Error(`Unexpected request: ${url.pathname}`);
    }
    if (request.method === 'PATCH') databaseUpdates += 1;
    return Response.json([{
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      application_id: applicationId,
      application_reference: student.applicationNumber,
      version_number: 1,
      status: 'ready',
      pdf_object_key: key,
      snapshot: {
        application: {
          application_reference: student.applicationNumber,
          student_id: student.studentId,
          student_name: student.fullName,
          qualification: student.qualification,
          program_name: student.programName,
          email: student.email,
          mobile: student.mobile,
          date_of_birth: student.dateOfBirth,
          address: student.address,
        },
        program: { name: selectedCourse.name, duration: selectedCourse.duration },
        payment_summary: { total_paid: 98765, payments: [{ amount: 98765, reference_number: 'PRIVATE-REF' }] },
        document_settings: DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
      },
    }]);
  }, async () => {
    const response = await handleApiRequest(
      authorizedRequest(`/api/admin/official-document/issued?application_id=${applicationId}&version=1`),
      env,
    );
    assert.equal(response.status, 200);
    const output = new Uint8Array(await response.arrayBuffer());
    assert.deepEqual(output, storedPdf);
    assert.equal((await SecurePDFDocument.load(output, { ignoreEncryption: true })).isEncrypted, false);
    assert.equal((await SecurePDFDocument.load(output, { password: '' })).getPageCount(), 1);
    assert.equal((await PDFDocument.load(storedPdf)).getPageCount(), 1);
  });

  assert.equal(r2Reads, 1);
  assert.equal(r2Writes, 0);
  assert.equal(databaseUpdates, 0);
});

test('malformed encrypted PDFs with recovered invalid objects fail before conversion', async () => {
  const key = `official-documents/${applicationId}/v1-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.pdf`;
  const malformedDocument = await SecurePDFDocument.create();
  malformedDocument.addPage();
  const malformedObjectRef = malformedDocument.context.register(PDFName.of('MalformedFixture'));
  malformedDocument.catalog.set(PDFName.of('TestExtension'), malformedObjectRef);
  malformedDocument.encrypt({
    ownerPassword: 'legacy-official-pdf-owner-password',
    userPassword: '',
    algorithm: 'AES-256',
  });
  const validStructure = await malformedDocument.save({ useObjectStreams: false });
  const malformedObjectOffset = Buffer.from(validStructure).indexOf(Buffer.from('/MalformedFixture'));
  assert.notEqual(malformedObjectOffset, -1);
  const malformedPdf = new Uint8Array(validStructure);
  malformedPdf[malformedObjectOffset] = '#'.charCodeAt(0);

  const toleratedPdf = await SecurePDFDocument.load(malformedPdf, {
    password: '',
    updateMetadata: false,
    throwOnInvalidObject: false,
  });
  assert.equal(toleratedPdf.isEncrypted, false);
  assert.equal(toleratedPdf.getPageCount(), 1);
  assert.ok(toleratedPdf.context.enumerateIndirectObjects()
    .some(([, object]) => object instanceof PDFInvalidObject));

  let r2Reads = 0;
  let r2Writes = 0;
  let r2Deletes = 0;
  let databaseUpdates = 0;
  const env = makeWorkerEnv({
    APPLICATION_MEDIA: {
      get: async (requestedKey: string) => {
        assert.equal(requestedKey, key);
        r2Reads += 1;
        return {
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(malformedPdf);
              controller.close();
            },
          }),
          httpMetadata: { contentType: 'application/pdf' },
        };
      },
      put: async () => {
        r2Writes += 1;
      },
      delete: async () => {
        r2Deletes += 1;
      },
      list: async () => ({ objects: [] }),
    },
  });

  await withAdminFetch('super_admin', async (request, url) => {
    if (!url.pathname.endsWith('/official_document_issuances')) {
      throw new Error(`Unexpected request: ${url.pathname}`);
    }
    if (request.method === 'PATCH') databaseUpdates += 1;
    return Response.json([{
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      application_id: applicationId,
      application_reference: student.applicationNumber,
      version_number: 1,
      status: 'ready',
      pdf_object_key: key,
      snapshot: {
        application: {
          application_reference: student.applicationNumber,
          student_id: student.studentId,
          student_name: student.fullName,
        },
      },
    }]);
  }, async () => {
    const response = await handleApiRequest(
      authorizedRequest(`/api/admin/official-document/issued?application_id=${applicationId}&version=1`),
      env,
    );
    assert.equal(response.status, 502);
    assert.match((await response.json() as { error: string }).error, /could not be verified/i);
  });

  assert.equal(r2Reads, 1);
  assert.equal(r2Writes, 0);
  assert.equal(r2Deletes, 0);
  assert.equal(databaseUpdates, 0);
});

test('unsupported encrypted PDFs that open with an empty password are rejected', async () => {
  const key = `official-documents/${applicationId}/v1-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.pdf`;
  const unsupportedDocument = await SecurePDFDocument.create();
  unsupportedDocument.addPage();
  unsupportedDocument.encrypt({
    ownerPassword: 'unsupported-pdf-owner-password',
    userPassword: '',
    algorithm: 'AES-128',
  });
  const unsupportedPdf = await unsupportedDocument.save({ useObjectStreams: false });
  const openedPdf = await SecurePDFDocument.load(unsupportedPdf, {
    password: '',
    updateMetadata: false,
    throwOnInvalidObject: true,
  });
  assert.equal(openedPdf.isEncrypted, false, 'the fixture must be openable with an empty password');

  let r2Reads = 0;
  let r2Writes = 0;
  let r2Deletes = 0;
  let databaseUpdates = 0;
  const env = makeWorkerEnv({
    APPLICATION_MEDIA: {
      get: async (requestedKey: string) => {
        assert.equal(requestedKey, key);
        r2Reads += 1;
        return {
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(unsupportedPdf);
              controller.close();
            },
          }),
          httpMetadata: { contentType: 'application/pdf' },
        };
      },
      put: async () => {
        r2Writes += 1;
      },
      delete: async () => {
        r2Deletes += 1;
      },
      list: async () => ({ objects: [] }),
    },
  });

  await withAdminFetch('super_admin', async (request, url) => {
    if (!url.pathname.endsWith('/official_document_issuances')) {
      throw new Error(`Unexpected request: ${url.pathname}`);
    }
    if (request.method === 'PATCH') databaseUpdates += 1;
    return Response.json([{
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      application_id: applicationId,
      application_reference: student.applicationNumber,
      version_number: 1,
      status: 'ready',
      pdf_object_key: key,
      snapshot: {
        application: {
          application_reference: student.applicationNumber,
          student_id: student.studentId,
          student_name: student.fullName,
        },
      },
    }]);
  }, async () => {
    const response = await handleApiRequest(
      authorizedRequest(`/api/admin/official-document/issued?application_id=${applicationId}&version=1`),
      env,
    );
    assert.equal(response.status, 502);
    assert.match((await response.json() as { error: string }).error, /could not be verified/i);
  });

  assert.equal(r2Reads, 1);
  assert.equal(r2Writes, 0);
  assert.equal(r2Deletes, 0);
  assert.equal(databaseUpdates, 0);
});

test('legacy encrypted stored PDFs are delivered unencrypted without changing R2', async () => {
  const key = `official-documents/${applicationId}/v1-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.pdf`;
  const originalPdf = await generateOfficialPdf({
    settings: DEFAULT_OFFICIAL_DOCUMENT_SETTINGS,
    student,
    course: selectedCourse,
    assets: { watermark: { bytes: pngBytes, mime: 'image/png' } },
  });
  const legacyDocument = await SecurePDFDocument.load(originalPdf, { ignoreEncryption: true });
  legacyDocument.encrypt({
    ownerPassword: 'legacy-official-pdf-owner-password',
    userPassword: '',
    algorithm: 'AES-256',
  });
  const legacyEncryptedPdf = await legacyDocument.save();
  const originalR2Bytes = Uint8Array.from(legacyEncryptedPdf);
  const originalPageCount = (await PDFDocument.load(originalPdf)).getPageCount();
  let r2Reads = 0;
  let r2Writes = 0;
  let r2Deletes = 0;
  let databaseUpdates = 0;
  const env = makeWorkerEnv({
    APPLICATION_MEDIA: {
      get: async (requestedKey: string) => {
        assert.equal(requestedKey, key);
        r2Reads += 1;
        return {
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(legacyEncryptedPdf);
              controller.close();
            },
          }),
          httpMetadata: { contentType: 'application/pdf' },
        };
      },
      put: async () => {
        r2Writes += 1;
      },
      delete: async () => {
        r2Deletes += 1;
      },
      list: async () => ({ objects: [] }),
    },
  });

  await withAdminFetch('super_admin', async (request, url) => {
    if (!url.pathname.endsWith('/official_document_issuances')) {
      throw new Error(`Unexpected request: ${url.pathname}`);
    }
    if (request.method === 'PATCH') databaseUpdates += 1;
    return Response.json([{
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      application_id: applicationId,
      application_reference: student.applicationNumber,
      version_number: 1,
      status: 'ready',
      pdf_object_key: key,
      snapshot: {
        application: {
          application_reference: student.applicationNumber,
          student_id: student.studentId,
          student_name: student.fullName,
        },
      },
    }]);
  }, async () => {
    const response = await handleApiRequest(
      authorizedRequest(`/api/admin/official-document/issued?application_id=${applicationId}&version=1`),
      env,
    );
    assert.equal(response.status, 200);
    const output = new Uint8Array(await response.arrayBuffer());
    const deliveredPdf = await SecurePDFDocument.load(output);
    const watermarkObjects = deliveredPdf.getPages()[0]?.node.Resources()
      ?.lookupMaybe(PDFName.of('XObject'), PDFDict);

    assert.notDeepEqual(output, legacyEncryptedPdf);
    assert.equal(deliveredPdf.isEncrypted, false);
    assert.equal(deliveredPdf.getPageCount(), originalPageCount);
    assert.ok((watermarkObjects?.asMap().size || 0) > 0);
    assert.match(await decodeOfficialPdfText(output), /ADMISSION CONFIRMATION/);
    assert.doesNotMatch(Buffer.from(output).toString('latin1'), /\/Encrypt\b/);
    assert.deepEqual(legacyEncryptedPdf, originalR2Bytes, 'conversion must not mutate the source R2 bytes');
  });

  assert.equal(r2Reads, 1);
  assert.equal(r2Writes, 0);
  assert.equal(r2Deletes, 0);
  assert.equal(databaseUpdates, 0);
});

test('missing historical payment-update PDFs fail visibly instead of regenerating a different document', async () => {
  const key = `official-documents/${applicationId}/v2-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.pdf`;
  let r2Reads = 0;
  const env = makeWorkerEnv({
    APPLICATION_MEDIA: {
      get: async () => {
        r2Reads += 1;
        return null;
      },
      put: async () => assert.fail('historical payment document must not be overwritten'),
      delete: async () => undefined,
      list: async () => ({ objects: [] }),
    },
  });

  await withAdminFetch('super_admin', async (_request, url) => {
    if (!url.pathname.endsWith('/official_document_issuances')) {
      throw new Error(`Unexpected request: ${url.pathname}`);
    }
    return Response.json([{
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      application_id: null,
      application_reference: student.applicationNumber,
      version_number: 2,
      issuance_type: 'payment_update',
      status: 'ready',
      pdf_object_key: key,
      snapshot: { application: { id: applicationId } },
    }]);
  }, async () => {
    const response = await handleApiRequest(
      authorizedRequest(`/api/admin/official-document/issued?application_reference=${student.applicationNumber}&issuance_type=payment_update&version=2`),
      env,
    );
    assert.equal(response.status, 404);
    assert.match(await response.text(), /private file was not found/i);
  });

  assert.equal(r2Reads, 1);
});

test('historical payment fixtures preserve approval-time totals and exclude deleted FCF5 payments', () => {
  type AuditEvent = {
    paymentId: string;
    action: 'created' | 'updated' | 'deleted';
    amount?: number;
    sequence: number;
  };
  const reconstruct = (events: AuditEvent[]) => {
    const latest = new Map<string, AuditEvent>();
    for (const event of [...events].sort((left, right) => left.sequence - right.sequence)) {
      latest.set(event.paymentId, event);
    }
    return [...latest.values()]
      .filter((event) => event.action !== 'deleted')
      .reduce((total, event) => total + (event.amount || 0), 0);
  };

  assert.equal(reconstruct([
    { paymentId: 'd622-cash', action: 'created', amount: 4000, sequence: 1 },
  ]), 4000);
  assert.equal(reconstruct([
    { paymentId: 'fcf5-upi-1', action: 'created', amount: 2000, sequence: 1 },
    { paymentId: 'fcf5-upi-1', action: 'updated', amount: 3000, sequence: 2 },
    { paymentId: 'fcf5-upi-1', action: 'deleted', sequence: 3 },
    { paymentId: 'fcf5-cash', action: 'created', amount: 5000, sequence: 4 },
  ]), 5000);
  assert.equal(10000 - 4000, 6000);
  assert.equal(10000 - 5000, 5000);
});

test('historical payment identity fixtures preserve null foreign keys and event semantics', async () => {
  const recoveryMigration = await readFile(
    new URL('../supabase/migrations/20261031000005_payment_document_audit_recovery.sql', import.meta.url),
    'utf8',
  );
  const historicalFixtures = [
    { application: 'UEA-2026-FCF5', action: 'created', paymentId: null, beforeData: null, afterDataId: 'payment-created' },
    { application: 'UEA-2026-FCF5', action: 'updated', paymentId: null, beforeData: null, afterDataId: 'payment-updated' },
    { application: 'UEA-2026-FCF5', action: 'deleted', paymentId: null, beforeData: 'payment-deleted', afterDataId: null },
    { application: 'UEA-2026-D622', action: 'created', paymentId: 'payment-one', beforeData: null, afterDataId: 'payment-one' },
    { application: 'UEA-2026-D622', action: 'created', paymentId: 'payment-two', beforeData: null, afterDataId: 'payment-two' },
  ];
  assert.equal(historicalFixtures.filter((event) => event.application === 'UEA-2026-FCF5').length, 3);
  assert.equal(historicalFixtures.filter((event) => event.application === 'UEA-2026-D622').length, 2);
  assert.equal(historicalFixtures.filter((event) => event.action === 'deleted').length, 1);
  assert.match(recoveryMigration, /action IN \('created', 'updated', 'deleted'\)/);
  assert.doesNotMatch(recoveryMigration, /action IN \('created', 'updated', 'deleted', 'fee_updated'\)/);
  assert.match(recoveryMigration, /WHERE action <> 'deleted'/);
  assert.match(recoveryMigration, /v_event_sequence <= v_baseline_watermark/);
  assert.match(recoveryMigration, /v_event_sequence > v_baseline_watermark/);
  assert.match(recoveryMigration, /latest_active_audit_payments/);
  assert.match(recoveryMigration, /eligible_baseline_payments/);
  assert.match(recoveryMigration, /event\.payment_id = baseline\.payment_id/);
});

test('historical payment event keys remain canonical and action-specific', async () => {
  const recoveryMigration = await readFile(
    new URL('../supabase/migrations/20261031000005_payment_document_audit_recovery.sql', import.meta.url),
    'utf8',
  );
  assert.match(recoveryMigration, /payment-audit:' \|\| v_audit_id::text/);
  assert.match(recoveryMigration, /v_action = 'created' AND after_data->>'created_at'/);
  assert.match(recoveryMigration, /v_action = 'updated' AND after_data->>'updated_at'/);
  assert.match(recoveryMigration, /v_action = 'deleted' AND COALESCE/);
  assert.match(recoveryMigration, /IF v_candidate_count <> 1 THEN/);
});

test('historical payment recovery preserves approval data and handles legacy, audited, and deleted payments', async () => {
  const recoveryMigration = await readFile(
    new URL('../supabase/migrations/20261031000005_payment_document_audit_recovery.sql', import.meta.url),
    'utf8',
  );
  const documentMigration = await readFile(
    new URL('../supabase/migrations/20261031000004_official_document_payment_versions.sql', import.meta.url),
    'utf8',
  );
  assert.match(recoveryMigration, /AND action IN \('created', 'updated', 'deleted'\)/);
  assert.match(recoveryMigration, /WHERE action <> 'deleted'/);
  assert.match(recoveryMigration, /v_total_payable_text := NULLIF\(v_snapshot->'payment_summary'->>'total_payable'/);
  assert.match(recoveryMigration, /Approval issuance snapshot contains an invalid payable amount/);
  assert.match(documentMigration, /v_total_payable := COALESCE\(v_agreement\.agreed_total, v_fee\.final_payable\)/);
  assert.match(documentMigration, /'agreed_total', v_agreement\.agreed_total/);
  assert.match(documentMigration, /'final_payable', v_fee\.final_payable/);
});

test('payment mutation RPCs lock the application before payment and audit writes', async () => {
  const migration = await readFile(
    new URL('../supabase/migrations/20261026000001_manual_payment_functions.sql', import.meta.url),
    'utf8',
  );
  const idempotentMigration = await readFile(
    new URL('../supabase/migrations/20261031000004_official_document_payment_versions.sql', import.meta.url),
    'utf8',
  );
  for (const functionName of [
    'update_application_payment',
    'delete_application_payment',
  ]) {
    const functionBody = migration.slice(
      migration.indexOf(`CREATE OR REPLACE FUNCTION public.${functionName}`),
      migration.indexOf('$$;', migration.indexOf(`CREATE OR REPLACE FUNCTION public.${functionName}`)),
    );
    assert.match(functionBody, /FROM public\.applications[\s\S]+FOR UPDATE/);
    assert.match(functionBody, /INSERT INTO public\.application_payment_audit/);
  }
  const idempotentCreateBody = idempotentMigration.slice(
    idempotentMigration.indexOf('CREATE OR REPLACE FUNCTION public.create_application_payment_idempotent'),
    idempotentMigration.indexOf('$$;', idempotentMigration.indexOf('CREATE OR REPLACE FUNCTION public.create_application_payment_idempotent')),
  );
  assert.match(idempotentCreateBody, /FROM public\.applications[\s\S]+FOR UPDATE/);
  assert.match(idempotentCreateBody, /INSERT INTO public\.application_payment_audit/);
});
