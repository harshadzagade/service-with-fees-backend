import { promises as fs } from 'fs';
import * as path from 'path';
import { getUploadsDirectory, DOCUMENT_TYPES } from './fileUploader';
import { approveDocument, readStoredDocument, revokeDocumentApproval, isSafeStoredName } from './documentStore';
import { scanDocument, validateDocumentContents, UploadSecurityError } from './uploadSecurity';

export async function scanExistingDocuments() {
  // Confirm the daemon is reachable before touching any previous approvals.
  await scanDocument(Buffer.from('Registrar existing-document scan preflight.'));
  const directory = getUploadsDirectory();
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const results: { file: string; status: string; reason?: string }[] = [];
  let stopped = false;
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!isSafeStoredName(entry.name)) continue;
    if (stopped) { results.push({ file: entry.name, status: 'not-scanned' }); continue; }
    try {
      await revokeDocumentApproval(entry.name);
      if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('Not a regular document file.');
      const fileType = DOCUMENT_TYPES[path.extname(entry.name).toLowerCase()];
      if (!fileType) throw new Error('Unsupported document type.');
      const bytes = await readStoredDocument(entry.name);
      await scanDocument(bytes);
      await validateDocumentContents(bytes, fileType);
      await approveDocument(entry.name, bytes, fileType);
      results.push({ file: entry.name, status: 'approved' });
    } catch (error: any) {
      results.push({ file: entry.name, status: 'blocked', reason: error.message });
      // Do not falsely classify the rest of the directory when the scanner goes offline.
      if (error instanceof UploadSecurityError && error.status === 503) stopped = true;
    }
  }
  const reportDirectory = `${directory}.scan-reports`;
  await fs.mkdir(reportDirectory, { recursive: true, mode: 0o700 });
  await fs.chmod(reportDirectory, 0o700);
  const reportPath = path.join(reportDirectory, `scan-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  await fs.writeFile(reportPath, JSON.stringify({ scannedAt: new Date().toISOString(), results }, null, 2),
    { flag: 'wx', mode: 0o600 });
  return { results, reportPath };
}
