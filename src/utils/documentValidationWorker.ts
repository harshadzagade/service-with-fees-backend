import { parentPort, workerData } from 'worker_threads';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';

async function validate(): Promise<boolean> {
  const bytes = Buffer.from(workerData.bytes);
  const fileType = workerData.fileType;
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
