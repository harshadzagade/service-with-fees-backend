import { parentPort, workerData } from 'worker_threads';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import { unzipSync, strFromU8 } from 'fflate';
import * as CFB from 'cfb';
import { XMLParser, XMLValidator } from 'fast-xml-parser';

async function validate(): Promise<boolean> {
  const bytes = Buffer.from(workerData.bytes);
  const fileType = workerData.fileType;
  if (fileType === 'application/msword') {
    if (bytes.subarray(0, 8).toString('hex') !== 'd0cf11e0a1b11ae1') return false;
    const compound = CFB.read(bytes, { type: 'buffer' });
    if (compound.FullPaths.some(name => /(?:^|\/)(?:VBA|Macros|_VBA_PROJECT_CUR)(?:\/|$)/i.test(name))) return false;
    const word = CFB.find(compound, 'WordDocument');
    if (!word?.content || word.content.length < 32) return false;
    const fib = Buffer.from(word.content);
    if (fib.readUInt16LE(0) !== 0xa5ec || (fib.readUInt16LE(10) & 0x8100) !== 0) return false;
    const table = CFB.find(compound, (fib.readUInt16LE(10) & 0x200) ? '1Table' : '0Table');
    return Boolean(table?.content?.length);
  }
  if (fileType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    if (bytes.subarray(0, 4).toString('hex') !== '504b0304') return false;
    let total = 0;
    const names = new Set<string>();
    const files = unzipSync(bytes, { filter: entry => {
      total += entry.originalSize;
      if (names.has(entry.name) || names.size >= 2048 || total > 32 * 1024 * 1024
        || !Number.isSafeInteger(entry.originalSize) || entry.originalSize < 0
        || entry.name.startsWith('/') || entry.name.includes('\\') || entry.name.split('/').includes('..')
        || /vbaProject|macroEnabled/i.test(entry.name)) throw new Error('Unsafe Word archive');
      names.add(entry.name);
      return true;
    } });
    const xml = (name: string) => {
      if (!files[name]) throw new Error('Missing Word part');
      const text = strFromU8(files[name]);
      if (/<!\s*(DOCTYPE|ENTITY)/i.test(text) || XMLValidator.validate(text) !== true) throw new Error('Invalid Word XML');
      return new XMLParser({ ignoreAttributes: false, removeNSPrefix: true, processEntities: false }).parse(text);
    };
    const types = xml('[Content_Types].xml').Types?.Override;
    const overrides = Array.isArray(types) ? types : [types];
    const main = overrides.some(item => item?.['@_PartName'] === '/word/document.xml'
      && item?.['@_ContentType'] === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml');
    return main && xml('word/document.xml').document?.body !== undefined;
  }
  if (fileType === 'application/pdf') {
    if (!/^%PDF-[12]\.\d/.test(bytes.subarray(0, 8).toString('ascii'))
      || !/%%EOF\s*$/.test(bytes.subarray(-1024).toString('latin1'))) return false;
    // Encrypted documents are rejected: neither structure nor antivirus inspection is reliable without decryption.
    const document = await PDFDocument.load(bytes, {
      ignoreEncryption: false, throwOnInvalidObject: true, updateMetadata: false,
    });
    return document.getPages().length > 0;
  }
  const format = fileType === 'image/png' ? 'png' : fileType === 'image/jpeg' ? 'jpeg' : null;
  if (!format) return false;
  const image = sharp(bytes, { failOn: 'warning', limitInputPixels: 20000000 });
  const metadata = await image.metadata();
  if (metadata.format !== format || !metadata.width || !metadata.height
    || (metadata.pages || 1) !== 1) return false;
  // Decode pixels, rather than trusting a file signature or header alone.
  await image.raw().toBuffer();
  return true;
}

validate().then((valid) => parentPort?.postMessage(valid)).catch(() => parentPort?.postMessage(false));
