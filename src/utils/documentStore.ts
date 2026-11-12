import { promises as fs, constants } from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import * as jwt from 'jsonwebtoken';
import { getUploadsDirectory, MAX_UPLOAD_BYTES } from './fileUploader';
import { JWT_SECRET, JWT_ISSUER } from '../config/security';

export class DocumentAccessError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

export function isSafeStoredName(name: unknown): name is string {
  return typeof name === 'string' && name.length > 0 && name.length <= 255
    && !name.startsWith('.') && !/[\\/:\x00-\x1f]/.test(name) && path.basename(name) === name;
}

export function localDocumentName(url: unknown): string {
  if (typeof url !== 'string') throw new DocumentAccessError(400, 'Invalid document location.');
  let name: string;
  try {
    const pathname = new URL(url, 'http://local.invalid').pathname;
    if (!pathname.startsWith('/uploads/')) throw new Error('Not local');
    name = decodeURIComponent(pathname.slice('/uploads/'.length));
  } catch { throw new DocumentAccessError(400, 'Document is not in local storage.'); }
  if (!isSafeStoredName(name)) throw new DocumentAccessError(400, 'Invalid document location.');
  return name;
}

function approvalPath(name: string): string {
  return path.join(`${getUploadsDirectory()}.security`, `${createHash('sha256').update(name).digest('hex')}.json`);
}

export async function readStoredDocument(name: string): Promise<Buffer> {
  if (!isSafeStoredName(name)) throw new DocumentAccessError(400, 'Invalid document name.');
  const location = path.join(getUploadsDirectory(), name);
  const entry = await fs.lstat(location);
  if (!entry.isFile() || entry.isSymbolicLink()) throw new DocumentAccessError(423, 'Document is not approved for download.');
  const handle = await fs.open(location, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_UPLOAD_BYTES) {
      throw new DocumentAccessError(423, 'Document requires review before download.');
    }
    return await handle.readFile();
  } finally { await handle.close(); }
}

export async function approveDocument(name: string, bytes: Buffer, fileType: string): Promise<void> {
  if (!isSafeStoredName(name)) throw new DocumentAccessError(400, 'Invalid document name.');
  const directory = `${getUploadsDirectory()}.security`;
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.chmod(directory, 0o700);
  const target = approvalPath(name);
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify({
      policy: 1, sha256: createHash('sha256').update(bytes).digest('hex'), fileType, scannedAt: new Date().toISOString(),
    }), { flag: 'wx', mode: 0o600 });
    await fs.rename(temporary, target);
  } finally { await fs.unlink(temporary).catch(() => {}); }
}

export async function revokeDocumentApproval(name: string): Promise<void> {
  if (!isSafeStoredName(name)) throw new DocumentAccessError(400, 'Invalid document name.');
  await fs.unlink(approvalPath(name)).catch((error) => { if (error.code !== 'ENOENT') throw error; });
}

export async function loadApprovedDocument(name: string): Promise<{ bytes: Buffer; fileType: string; sha256: string }> {
  const bytes = await readStoredDocument(name);
  try {
    const approval = JSON.parse(await fs.readFile(approvalPath(name), 'utf8'));
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (approval.policy !== 1 || approval.sha256 !== hash
      || !['application/pdf', 'image/jpeg', 'image/png'].includes(approval.fileType)) throw new Error('Unapproved');
    return { bytes, fileType: approval.fileType, sha256: hash };
  } catch {
    throw new DocumentAccessError(423, 'Document has not passed security checks. Please contact the administrator.');
  }
}

// Possession of an old filename alone must not allow attaching another student's document to a new application.
export function createUploadClaim(name: string, bytes: Buffer, fileType: string): string {
  return jwt.sign({ name, sha256: createHash('sha256').update(bytes).digest('hex'), fileType }, JWT_SECRET,
    { expiresIn: '24h', algorithm: 'HS256', issuer: JWT_ISSUER, audience: 'registrar-upload' });
}

export async function verifyUploadClaim(url: unknown, fileType: unknown, token: unknown): Promise<void> {
  try {
    if (typeof token !== 'string') throw new Error('Missing claim');
    const claim = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'], issuer: JWT_ISSUER, audience: 'registrar-upload' });
    const name = localDocumentName(url);
    if (typeof claim === 'string' || claim.name !== name || claim.fileType !== fileType) throw new Error('Wrong claim');
    const approved = await loadApprovedDocument(name);
    if (approved.sha256 !== claim.sha256 || approved.fileType !== fileType) throw new Error('Changed file');
  } catch {
    throw new DocumentAccessError(400, 'Document upload is missing, expired or has not passed security checks. Please upload it again.');
  }
}
