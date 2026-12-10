export interface AlumniCompany {
  id: string;
  name: string;
  objectKey: string;
  imageUrl: string;
  sourceUrl: string;
  verificationStatus: 'official' | 'trusted-reference';
}

export const ALUMNI_LOGO_PREFIX = 'alumni-workplaces/';
export const PUBLIC_R2_ASSET_BASE_URL =
  'https://pub-6d2c83b05d87448ea7a86eb3f863e6b5.r2.dev';

const logoUrl = (objectKey: string) => `${PUBLIC_R2_ASSET_BASE_URL}/${objectKey}`;

export const alumniCompanies: AlumniCompany[] = [
  { id: 'enerpac', name: 'Enerpac India Pvt. Ltd.', objectKey: 'alumni-workplaces/enerpac.png', imageUrl: logoUrl('alumni-workplaces/enerpac.png'), sourceUrl: 'https://www.enerpac.com/', verificationStatus: 'official' },
  { id: 'ey', name: 'Ernst & Young India Private Limited (EY)', objectKey: 'alumni-workplaces/ey.svg', imageUrl: logoUrl('alumni-workplaces/ey.svg'), sourceUrl: 'https://www.ey.com/', verificationStatus: 'official' },
  { id: 'quest-global', name: 'Quest Global', objectKey: 'alumni-workplaces/quest-global.svg', imageUrl: logoUrl('alumni-workplaces/quest-global.svg'), sourceUrl: 'https://www.questglobal.com/', verificationStatus: 'official' },
  { id: 'kotak-mahindra-bank', name: 'Kotak Mahindra Bank', objectKey: 'alumni-workplaces/kotak-mahindra-bank.svg', imageUrl: logoUrl('alumni-workplaces/kotak-mahindra-bank.svg'), sourceUrl: 'https://www.kotak.com/', verificationStatus: 'official' },
  { id: 'n26', name: 'N26 Bank SE', objectKey: 'alumni-workplaces/n26.svg', imageUrl: logoUrl('alumni-workplaces/n26.svg'), sourceUrl: 'https://n26.com/', verificationStatus: 'trusted-reference' },
  { id: 'shriram-finance', name: 'Shriram Finance Ltd.', objectKey: 'alumni-workplaces/shriram-finance.png', imageUrl: logoUrl('alumni-workplaces/shriram-finance.png'), sourceUrl: 'https://www.shriramfinance.in/', verificationStatus: 'official' },
  { id: 'deutsche-bank', name: 'Deutsche Bank', objectKey: 'alumni-workplaces/deutsche-bank.svg', imageUrl: logoUrl('alumni-workplaces/deutsche-bank.svg'), sourceUrl: 'https://www.db.com/', verificationStatus: 'trusted-reference' },
  { id: 'krones', name: 'Krones Machinery Pvt. Ltd.', objectKey: 'alumni-workplaces/krones.png', imageUrl: logoUrl('alumni-workplaces/krones.png'), sourceUrl: 'https://www.krones.com/', verificationStatus: 'official' },
  { id: 'bank-of-baroda', name: 'Bank of Baroda', objectKey: 'alumni-workplaces/bank-of-baroda.png', imageUrl: logoUrl('alumni-workplaces/bank-of-baroda.png'), sourceUrl: 'https://www.bankofbaroda.in/', verificationStatus: 'official' },
  { id: 'hdfc-bank', name: 'HDFC Bank', objectKey: 'alumni-workplaces/hdfc-bank.svg', imageUrl: logoUrl('alumni-workplaces/hdfc-bank.svg'), sourceUrl: 'https://www.hdfcbank.com/', verificationStatus: 'trusted-reference' },
  { id: 'blackstone', name: 'Blackstone Inc.', objectKey: 'alumni-workplaces/blackstone.svg', imageUrl: logoUrl('alumni-workplaces/blackstone.svg'), sourceUrl: 'https://ir.blackstone.com/overview/default.aspx', verificationStatus: 'official' },
  { id: 'xencia', name: 'Xencia Technology Solutions Pvt. Ltd.', objectKey: 'alumni-workplaces/xencia.svg', imageUrl: logoUrl('alumni-workplaces/xencia.svg'), sourceUrl: 'https://www.xencia.com/', verificationStatus: 'official' },
  { id: 'prasar-bharati', name: 'Prasar Bharati', objectKey: 'alumni-workplaces/prasar-bharati.png', imageUrl: logoUrl('alumni-workplaces/prasar-bharati.png'), sourceUrl: 'https://prasarbharati.gov.in/', verificationStatus: 'official' },
  { id: 'jio', name: 'Jio', objectKey: 'alumni-workplaces/jio.svg', imageUrl: logoUrl('alumni-workplaces/jio.svg'), sourceUrl: 'https://www.jio.com/', verificationStatus: 'trusted-reference' },
  { id: 'tata-advanced-systems', name: 'Tata Advanced Systems Limited', objectKey: 'alumni-workplaces/tata-advanced-systems.png', imageUrl: logoUrl('alumni-workplaces/tata-advanced-systems.png'), sourceUrl: 'https://www.tataadvancedsystems.com/', verificationStatus: 'official' },
  { id: 'winwire-technologies', name: 'WinWire Technologies India Private Limited', objectKey: 'alumni-workplaces/winwire-technologies.png', imageUrl: logoUrl('alumni-workplaces/winwire-technologies.png'), sourceUrl: 'https://www.winwire.com/', verificationStatus: 'official' },
  { id: 'ntt-data', name: 'NTT DATA', objectKey: 'alumni-workplaces/ntt-data.png', imageUrl: logoUrl('alumni-workplaces/ntt-data.png'), sourceUrl: 'https://www.nttdata.com/', verificationStatus: 'official' },
  { id: 'strides', name: 'Strides Pvt. Ltd.', objectKey: 'alumni-workplaces/strides.png', imageUrl: logoUrl('alumni-workplaces/strides.png'), sourceUrl: 'https://www.strides.com/', verificationStatus: 'official' },
];
