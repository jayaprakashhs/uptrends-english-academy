import assert from 'node:assert/strict';
import test from 'node:test';
import { demoClassRequestEmailDetails, renderBrandedEmail, submittedFormDetails } from '../email-template';

test('renders the reference header, fixed navy and orange palette, and dynamic notification content', () => {
  const email = renderBrandedEmail(
    {
      title: 'Application Received',
      greeting: 'Taylor Student',
      paragraphs: ['Your application is ready for review.'],
      status: 'Awaiting review',
      details: [{ label: 'Application Reference', value: 'UEA-APP-2026-0001' }],
    },
    {
      academyName: 'Uptrend Academy',
      logoUrl: 'branding/main-logo.png',
      primaryGreen: '#16a34a',
      primaryOrange: '#16a34a',
      publicAssetBaseUrl: 'https://assets.example',
    },
  );

  assert.match(email.html, /src="https:\/\/assets\.example\/branding\/main-logo\.png"/);
  assert.match(email.html, /alt="Uptrend Academy official logo"/);
  assert.match(email.html, /align="center"/);
  assert.match(email.html, /width="184"[^>]+height:auto/);
  assert.match(email.html, /email-header-waves\.png/);
  assert.match(email.html, /Davangere, Karnataka/);
  assert.match(email.html, /Speak English with Confidence/);
  assert.match(email.html, /color:#123B78/);
  assert.match(email.html, /#EAF3FF/);
  assert.match(email.html, /#FF6B00/);
  assert.doesNotMatch(email.html, /background-color:#(?:14532d|16a34a|ecfdf5)/i);
  assert.match(email.html, /<h1[^>]*>Application Received<\/h1>/);
  assert.match(email.html, /ACADEMY NOTIFICATION/);
  assert.match(email.html, /border-radius:10px/);
  assert.match(email.html, /CURRENT STATUS/);
  assert.match(email.html, /Awaiting review/);
  assert.match(email.html, /background-color:#FFF3E8/);
  assert.match(email.html, /email-hero-students\.jpg/);
  assert.match(email.html, /class="hero-image"/);
  assert.match(email.html, /Application Reference/);
  assert.match(email.html, /href="https:\/\/uptrendsenglishacademy\.in"/);
  assert.match(email.html, /class="detail-label"/);
  assert.match(email.html, /max-width:620px/);
  assert.match(email.text, /Application Received/);
  assert.match(email.text, /Current status: Awaiting review/);
  assert.match(email.text, /Application Reference: UEA-APP-2026-0001/);
  assert.match(email.text, /https:\/\/uptrendsenglishacademy\.in/);
  assert.match(email.text, /Davangere, Karnataka/);
});

test('renders the branded navy footer with contact links, slogan, copyright, and disclaimer', () => {
  const email = renderBrandedEmail({ title: 'Application Received' });

  assert.match(email.html, /Uptrend&#39;s English Academy/);
  assert.match(email.html, /Warm regards/);
  assert.match(email.html, /border-top:4px solid #FF6B00/);
  assert.match(email.html, /background-color:#123B78/);
  assert.match(email.html, /Speak English with Confidence/);
  assert.match(email.html, /Learn English for a Brighter Tomorrow\.\.\./);
  assert.match(email.html, /Davangere, Karnataka/);
  assert.match(email.html, /href="mailto:uptrendsinstitute@gmail\.com"/);
  assert.match(email.html, /href="tel:\+919008000211"/);
  assert.match(email.html, /\+91 9008000211/);
  assert.match(email.html, /Copyright &copy; \d{4} Uptrend&#39;s English Academy/);
  assert.match(email.html, /This is an automated email\. Please do not reply directly to this message\./);
  assert.doesNotMatch(email.html, /bimi-logo\.svg/);
  assert.doesNotMatch(email.html, /Spoken English \| Grammar \| Kids English/);
  assert.match(email.html, /href="https:\/\/uptrendsenglishacademy\.in"/);
  assert.match(email.html, /Davangere, Karnataka/);
  assert.match(email.text, /Visit the academy: https:\/\/uptrendsenglishacademy\.in/);
  assert.match(email.text, /Email: uptrendsinstitute@gmail\.com/);
  assert.match(email.text, /Phone: \+91 9008000211/);
  assert.match(email.text, /Uptrend's English Academy/);
  assert.match(email.text, /automated email/);
});

test('falls back to the existing official logo when the configured logo is missing or unsafe', () => {
  for (const logoUrl of [null, 'http://assets.example/logo.png', 'https://private.r2.cloudflarestorage.com/logo.png']) {
    const email = renderBrandedEmail(
      { title: 'New Request' },
      { academyName: 'Configured Academy', logoUrl },
    );

    assert.match(email.html, /Configured Academy/);
    assert.doesNotMatch(email.html, /src="http:\/\/assets\.example\/logo\.png"/);
    assert.match(email.html, /src="https:\/\/gpnfznwqwaokfzmozpxo\.supabase\.co\/storage\/v1\/object\/public\/Uptrend&#39;s%20English%20Academy-photos\/main_logo\/UEA_main_02\.png"/);
  }
});

test('renders status indicators using the configured brand palette', () => {
  const approved = renderBrandedEmail({ title: 'Approved', status: 'Approved' });
  const pending = renderBrandedEmail({ title: 'Request Received', status: 'Pending' });
  const rejected = renderBrandedEmail({ title: 'Application Update', status: 'Rejected' });

  assert.match(approved.html, /background-color:#EAF3FF/);
  assert.match(approved.html, /color:#123B78/);
  assert.match(pending.html, /background-color:#FFF3E8/);
  assert.match(pending.html, /color:#FF6B00/);
  assert.match(rejected.html, /background-color:#FFF1F2/);
  assert.match(rejected.html, /Rejected/);
});

test('renders saved joining information in its own section and omits unavailable values', () => {
  const email = renderBrandedEmail({
    title: 'Application Approved',
    joiningInformation: {
      joiningDate: '2026-10-22',
      classTimings: '2:00 PM – 3:00 PM',
      classSchedule: 'Monday to Friday',
    },
  });

  assert.match(email.html, /Joining Information/);
  assert.match(email.html, /Joining Date/);
  assert.match(email.html, /22nd October 2026/);
  assert.match(email.html, /Class Timing/);
  assert.match(email.html, /2:00 PM to 3:00 PM/);
  assert.match(email.html, /Class Days/);
  assert.match(email.html, /Monday to Friday/);
  assert.match(email.text, /Joining Information\nJoining Date: 22nd October 2026\nClass Timing: 2:00 PM to 3:00 PM\nClass Days: Monday to Friday/);

  const partialEmail = renderBrandedEmail({
    title: 'Application Approved',
    joiningInformation: { joiningDate: '', classTimings: 'unavailable', classSchedule: '' },
  });
  assert.doesNotMatch(partialEmail.html, /Joining Information|unavailable/);
  assert.doesNotMatch(partialEmail.text, /Joining Information|unavailable/);
});

test('escapes dynamic email content and emits a plain-text alternative', () => {
  const email = renderBrandedEmail({
    title: '<script>alert(1)</script>',
    greeting: 'A <Student> & "Friend"',
    paragraphs: ['Please review <b>this</b> application.'],
    details: [{ label: 'Name', value: '<img src=x onerror=alert(1)>' }],
  });

  assert.doesNotMatch(email.html, /<script>|<img src=x/);
  assert.match(email.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(email.html, /A &lt;Student&gt; &amp; &quot;Friend&quot;/);
  assert.match(email.html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(email.text, /Name: <img src=x onerror=alert\(1\)>/);
});

test('builds notification details from submitted fields with readable labels and empty-value handling', () => {
  const details = submittedFormDetails({
    full_name: 'Taylor Student',
    gender: 'Female',
    program_name: 'Spoken English',
    qualification_category: 'Student',
    parent_name: 'Parent Name',
    additional_information: null,
    consent: true,
    future_form_field: 'Included without a separate email field list',
  });
  const email = renderBrandedEmail({ title: 'New Request', details });

  assert.match(email.text, /Full Name: Taylor Student/);
  assert.match(email.text, /Gender: Female/);
  assert.match(email.text, /Program of Interest: Spoken English/);
  assert.match(email.text, /Qualification Category: Student/);
  assert.match(email.text, /Parent Name: Parent Name/);
  assert.match(email.text, /Additional Information: Not provided/);
  assert.match(email.text, /Consent: Yes/);
  assert.match(email.text, /Future Form Field: Included without a separate email field list/);
});

test('builds academy demo request details using only the selected qualification category fields', () => {
  const categoryCases = [
    {
      category: 'Student',
      included: ['Parent Name', 'School or College Name'],
      excluded: ['College Name', 'Profession or Occupation'],
    },
    {
      category: 'Graduate',
      included: ['College Name'],
      excluded: ['Parent Name', 'School or College Name', 'Profession or Occupation'],
    },
    {
      category: 'Working',
      included: ['Profession or Occupation'],
      excluded: ['Parent Name', 'School or College Name', 'College Name'],
    },
  ];
  const commonDetails = [
    ['Full Name', 'Taylor Example'],
    ['Mobile Number', '+91 90000 00000'],
    ['Email Address', 'taylor@example.com'],
    ['Gender', 'Other'],
    ['Program of Interest', 'Spoken English'],
    ['Educational Qualification / Course', 'B.Com'],
    ['Date of Birth', '2000-01-01'],
    ['Address', '1 Test Street'],
    ['City', 'Davangere'],
    ['Request Date', '06 Dec 2026, 01:55 AM'],
  ];

  for (const { category, included, excluded } of categoryCases) {
    const details = demoClassRequestEmailDetails({
      full_name: 'Taylor Example',
      mobile: '+91 90000 00000',
      email: 'taylor@example.com',
      gender: 'Other',
      program_name: 'Spoken English',
      qualification_category: category,
      parent_name: 'Parent Example',
      school_or_college_name: 'Example School',
      college_name: 'Example College',
      profession: 'Teacher',
      educational_qualification: 'B.Com',
      date_of_birth: '2000-01-01',
      address: '1 Test Street',
      city: 'Davangere',
      additional_information: '',
    }, '06 Dec 2026, 01:55 AM');
    const email = renderBrandedEmail({ title: 'New Free Demo Class Request', details });

    for (const [label, value] of commonDetails) assert.ok(email.text.includes(`${label}: ${value}`));
    assert.ok(email.text.includes(`Qualification Category: ${category}`));
    for (const label of included) assert.match(email.text, new RegExp(`${label}:`));
    const detailLines = email.text.split('\n');
    for (const label of excluded) {
      assert.equal(detailLines.some((line) => line.startsWith(`${label}:`)), false);
    }
    assert.doesNotMatch(email.text, /Additional Information:/);
    assert.doesNotMatch(email.text, /Not provided/);
  }
});

test('does not expose credentials or signed query strings in logo URLs', () => {
  for (const logoUrl of [
    'https://user:password@assets.example/logo.png',
    'https://assets.example/logo.png?token=private',
  ]) {
    const email = renderBrandedEmail(
      { title: 'New Request' },
      { logoUrl },
    );
    assert.doesNotMatch(email.html, /src="[^"]*(?:assets\.example\/logo\.png|token=private)/);
    assert.doesNotMatch(email.html, /bimi-logo\.svg/);
  }
});

test('renders the approved demo request design with a responsive hero, reference, details, and follow-up', () => {
  const email = renderBrandedEmail({
    title: 'Free Demo Class Request Received',
    greeting: 'Taylor Student',
    paragraphs: [
      'Thank you for requesting a free demo class at Uptrend’s English Academy.',
      'Our team will contact you soon to discuss arrangements.',
    ],
    status: 'Pending',
    actionMessage: 'Our team will contact you soon to discuss the demo class schedule and next steps.',
    referenceNumber: 'DEMO-2026-001',
    details: [
      { label: 'Program', value: 'Spoken English (Demo Class)' },
      { label: 'Request Date', value: '06 Nov 2026, 02:05 PM' },
    ],
  });

  assert.match(email.html, /Free Demo Class Request Received/);
  assert.match(email.html, /Dear Taylor Student/);
  assert.match(email.html, /DEMO-2026-001/);
  assert.match(email.html, /Spoken English \(Demo Class\)/);
  assert.match(email.html, /Our team will contact you soon to discuss the demo class schedule/);
  assert.match(email.html, /@media only screen and \(max-width:620px\)/);
  assert.match(email.html, /hero-image-cell/);
  assert.match(email.text, /Reference: DEMO-2026-001/);
  assert.match(email.text, /Request Date: 06 Nov 2026/);
});

test('supports an optional safe student photo and omits missing optional values', () => {
  const email = renderBrandedEmail({
    title: 'Application Received',
    greeting: '',
    paragraphs: [],
    status: '',
    actionMessage: '',
    referenceNumber: '',
    heroImageUrl: 'https://images.example/student.png',
    heroImageAlt: 'Student profile photo',
    details: [
      { label: 'Student', value: 'Taylor Student' },
      { label: 'Optional field', value: '' },
    ],
  });
  const noPhoto = renderBrandedEmail({
    title: 'Update',
    heroImageUrl: null,
    details: [{ label: '', value: '' }],
  });

  assert.match(email.html, /src="https:\/\/images\.example\/student\.png"/);
  assert.match(email.html, /alt="Student profile photo"/);
  assert.doesNotMatch(email.html, /Optional field|undefined|null/);
  assert.doesNotMatch(email.html, /Current status|REFERENCE/);
  assert.doesNotMatch(noPhoto.html, /class="hero-image"/);
  assert.doesNotMatch(noPhoto.html, /Request Details/);
  assert.doesNotMatch(noPhoto.html, /undefined|null/);
});

test('uses the saved public R2 email header photo in responsive previews and outgoing HTML', () => {
  const email = renderBrandedEmail(
    { title: 'Preview', paragraphs: ['Preview content'] },
    {
      headerPhotoUrl: 'email-assets/11111111-1111-4111-8111-111111111111.webp',
      publicAssetBaseUrl: 'https://media.example/',
    },
  );
  assert.match(email.html, /src="https:\/\/media\.example\/email-assets\/11111111-1111-4111-8111-111111111111\.webp"/);
  assert.match(email.html, /@media only screen and \(max-width:620px\)/);
  assert.match(email.html, /\.hero-image\{width:100%!important;max-width:340px!important/);

  const fallback = renderBrandedEmail({ title: 'Preview' });
  assert.match(fallback.html, /https:\/\/uptrendsenglishacademy\.in\/assets\/email-hero-students\.jpg/);
});

test('renders every current notification category through the same branded email component', () => {
  const samples = [
    { title: 'Free Demo Class Request Received', status: 'Pending', actionMessage: 'The team will follow up.' },
    { title: 'Application Received', status: 'Awaiting review', referenceNumber: 'UEA-APP-2026-0001' },
    { title: 'Application Approved', status: 'Approved', referenceNumber: 'UEA-APP-2026-0001' },
    { title: 'New Callback Request', status: 'Pending' },
    { title: 'New Student Application Received', status: 'Pending' },
  ];

  for (const sample of samples) {
    const email = renderBrandedEmail(sample);
    assert.match(email.html, /email-card/);
    assert.match(email.html, /email-header-waves\.png/);
    assert.match(email.html, /email-hero-students\.jpg/);
    assert.match(email.html, new RegExp(sample.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(email.html, /background-color:#123B78/);
    assert.ok(email.text.includes(sample.title));
  }
});
