import { PDFDict, PDFDocument, PDFName, PDFNumber } from '@cantoo/pdf-lib';

export const MIN_OFFICIAL_PDF_OWNER_PASSWORD_LENGTH = 32;

const hasOfficialPdfPermissions = (pdf: PDFDocument): boolean => {
  const encryption = pdf.context.lookupMaybe(pdf.context.trailerInfo.Encrypt, PDFDict);
  const permissions = encryption?.lookupMaybe(PDFName.of('P'), PDFNumber)?.asNumber();
  const revision = encryption?.lookupMaybe(PDFName.of('R'), PDFNumber)?.asNumber();
  const version = encryption?.lookupMaybe(PDFName.of('V'), PDFNumber)?.asNumber();
  const cryptFilters = encryption?.lookupMaybe(PDFName.of('CF'), PDFDict);
  const standardCryptFilter = cryptFilters?.lookupMaybe(PDFName.of('StdCF'), PDFDict);
  const cryptMethod = standardCryptFilter?.lookupMaybe(PDFName.of('CFM'), PDFName)?.decodeText();

  return pdf.isEncrypted &&
    revision === 6 &&
    version === 5 &&
    cryptMethod === 'AESV3' &&
    permissions !== undefined &&
    Boolean(permissions & 4) &&
    Boolean(permissions & 2048) &&
    !(permissions & (8 | 16 | 32 | 256 | 512 | 1024));
};

export async function protectOfficialPdf(
  bytes: Uint8Array,
  ownerPassword: string,
): Promise<Uint8Array> {
  if (ownerPassword.length < MIN_OFFICIAL_PDF_OWNER_PASSWORD_LENGTH) {
    throw new Error('The official PDF owner-password secret is missing or too weak.');
  }

  let pdf = await PDFDocument.load(bytes, { ignoreEncryption: true });
  if (pdf.isEncrypted) {
    const readablePdf = await PDFDocument.load(bytes, { password: '' });
    if (readablePdf.getPageCount() !== pdf.getPageCount()) {
      throw new Error('The existing official PDF could not be verified.');
    }
    if (hasOfficialPdfPermissions(pdf)) return bytes;
    pdf = readablePdf;
  }

  const pageCount = pdf.getPageCount();
  pdf.encrypt({
    userPassword: '',
    ownerPassword,
    algorithm: 'AES-256',
    permissions: {
      printing: 'highResolution',
      modifying: false,
      copying: false,
      annotating: false,
      fillingForms: false,
      contentAccessibility: false,
      documentAssembly: false,
    },
  });

  const protectedBytes = await pdf.save();
  const encryptedPdf = await PDFDocument.load(protectedBytes, { ignoreEncryption: true });
  const readablePdf = await PDFDocument.load(protectedBytes, { password: '' });
  if (!encryptedPdf.isEncrypted ||
    encryptedPdf.getPageCount() !== pageCount ||
    readablePdf.getPageCount() !== pageCount) {
    throw new Error('The official PDF protection could not be verified.');
  }

  return protectedBytes;
}
