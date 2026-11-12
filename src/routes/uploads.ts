import { Router, json, raw, Request, Response, NextFunction } from 'express';
import { promises as fs } from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { scanDocument, validateDocumentContents, UploadSecurityError } from '../utils/uploadSecurity';
import { getLocalUploadUrls, getUploadsDirectory, isValidDocument, MAX_UPLOAD_BYTES } from '../utils/fileUploader';
import { approveDocument, createUploadClaim } from '../utils/documentStore';

const router = Router();
let activeChecks = 0;

// Retain the old endpoint for already deployed browser clients.
router.post(['/prepare-upload', '/presign-upload'], json(), async (req: Request, res: Response) => {
  const { fileName, fileType, fileSize } = req.body || {};
  if (!isValidDocument(fileName, fileType)) {
    return res.status(400).json({ error: 'Please select a PDF, JPG or PNG document.' });
  }
  if (fileSize !== undefined && (!Number.isInteger(fileSize) || fileSize <= 0 || fileSize > MAX_UPLOAD_BYTES)) {
    return res.status(400).json({ error: 'Document must be between 1 byte and 10 MB.' });
  }
  try {
    // BACKEND_URL is the externally reachable origin when running behind a proxy.
    const baseUrl = process.env.BACKEND_URL || `${req.protocol}://${req.get('host')}`;
    res.json(getLocalUploadUrls(fileName, baseUrl));
  } catch (error) {
    console.error('Upload preparation error:', error);
    res.status(500).json({ error: 'Unable to prepare document upload. Please try again.' });
  }
});

router.put('/upload-local', (req: Request, res: Response, next: NextFunction) => {
  const fileName = req.query.fileName;
  // Only accept generated basenames; never allow a client to write outside uploads.
  if (typeof fileName !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/.test(fileName)
    || !isValidDocument(fileName, req.get('content-type'))) {
    return res.status(400).json({ error: 'Invalid document name or type. Use PDF, JPG or PNG.' });
  }
  next();
}, raw({ type: () => true, limit: MAX_UPLOAD_BYTES }), async (req: Request, res: Response) => {
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
    return res.status(400).json({ error: 'The selected document is empty.' });
  }
  const fileName = req.query.fileName as string;
  if (activeChecks >= 2) {
    return res.status(503).json({ error: 'Document checking is busy. Please try uploading again shortly.' });
  }
  activeChecks++;
  let quarantineFile: string | undefined;
  let status = 200;
  let body: object = { success: true, url: `/uploads/${encodeURIComponent(fileName)}` };
  try {
    const uploadDir = getUploadsDirectory();
    await fs.mkdir(uploadDir, { recursive: true });
    // A sibling directory is outside the /uploads static route. Never serve quarantine files.
    const quarantineDir = `${uploadDir}.quarantine`;
    await fs.mkdir(quarantineDir, { recursive: true, mode: 0o700 });
    await fs.chmod(quarantineDir, 0o700);
    quarantineFile = path.join(quarantineDir, `${randomUUID()}.pending`);
    await fs.writeFile(quarantineFile, req.body, { flag: 'wx', mode: 0o600 });
    await scanDocument(req.body);
    await validateDocumentContents(req.body, req.get('content-type')!);
    // Publish atomically and refuse to overwrite existing documents. Both folders must share a filesystem.
    await fs.link(quarantineFile, path.join(uploadDir, fileName));
    await approveDocument(fileName, req.body, req.get('content-type')!);
    body = { success: true, url: `/uploads/${encodeURIComponent(fileName)}`,
      uploadToken: createUploadClaim(fileName, req.body, req.get('content-type')!) };
  } catch (error: any) {
    if (error instanceof UploadSecurityError) {
      status = error.status;
      body = { error: error.message };
    } else {
      if (error.code !== 'EEXIST') console.error('Document upload error:', error);
      status = error.code === 'EEXIST' ? 409 : 500;
      body = { error: 'Unable to save document. Please retry the upload.' };
    }
  } finally {
    if (quarantineFile) {
      await fs.unlink(quarantineFile).catch((error) => console.error('Quarantine cleanup failed:', error));
    }
    activeChecks--;
  }
  res.status(status).json(body);
});

router.use((err: any, req: Request, res: Response, next: NextFunction) => {
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Document must be 10 MB or smaller.' });
  }
  next(err);
});

export default router;
