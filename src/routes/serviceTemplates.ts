import { Router, Response } from 'express';
import multer from 'multer';
import { PrismaClient } from '@prisma/client';
import { constants, promises as fs } from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { authenticateToken, AuthenticatedRequest } from '../middleware/auth';
import { getUploadsDirectory, MAX_UPLOAD_BYTES } from '../utils/fileUploader';
import { scanDocument, validateDocumentContents, UploadSecurityError } from '../utils/uploadSecurity';

const TYPES: Record<string, string> = {
  '.pdf': 'application/pdf', '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};
const metadata = { id: true, serviceId: true, fileName: true, fileType: true, size: true, createdAt: true } as const;
const directory = () => path.join(getUploadsDirectory(), '.service-templates');
const checksum = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
let activeChecks = 0;

function filePath(name: string) {
  if (!/^[a-f0-9-]{36}\.(pdf|doc|docx)$/.test(name)) throw new Error('Invalid stored template');
  return path.join(directory(), name);
}

export function createServiceTemplatesRouter(db = new PrismaClient(), authenticate = authenticateToken) {
  const router = Router();
  // Busboy signals a limit when it reaches it; reserve one byte so exactly 10 MB is accepted.
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD_BYTES + 1, files: 1, fields: 0, parts: 2 } });

  async function adminScope(req: AuthenticatedRequest, res: Response, next: any) {
    try {
      const user = req.user!;
      if (!['SUPERADMIN', 'INSTITUTE_ADMIN'].includes(user.role) || (user.role === 'INSTITUTE_ADMIN' && !user.instituteId)) {
        return res.status(403).json({ error: 'Only an assigned institute administrator or superadmin can manage templates.' });
      }
      const service = await db.service.findFirst({ where: { id: req.params.serviceId,
        ...(user.role === 'SUPERADMIN' ? {} : { instituteId: user.instituteId! }) } });
      if (!service) return res.status(404).json({ error: 'Service not found.' });
      next();
    } catch { res.status(500).json({ error: 'Unable to check service access.' }); }
  }

  async function publicScope(req: AuthenticatedRequest, res: Response, next: any) {
    try {
      const service = await db.service.findFirst({ where: { id: req.params.serviceId, isActive: true, institute: { status: 'ACTIVE' } } });
      if (!service) return res.status(404).json({ error: 'Service is unavailable.' });
      next();
    } catch { res.status(500).json({ error: 'Unable to load service templates.' }); }
  }

  async function list(req: AuthenticatedRequest, res: Response) {
    try {
      res.setHeader('Cache-Control', 'no-store');
      res.json(await db.serviceTemplate.findMany({ where: { serviceId: req.params.serviceId }, select: metadata, orderBy: { createdAt: 'asc' } }));
    } catch { res.status(500).json({ error: 'Unable to load service templates.' }); }
  }

  async function download(req: AuthenticatedRequest, res: Response) {
    try {
      const template = await db.serviceTemplate.findFirst({ where: { id: req.params.templateId, serviceId: req.params.serviceId } });
      if (!template) return res.status(404).json({ error: 'Template not found.' });
      const location = filePath(template.storedName);
      const entry = await fs.lstat(location);
      if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('Unsafe template');
      const handle = await fs.open(location, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      let bytes: Buffer;
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_UPLOAD_BYTES || stat.size !== template.size) throw new Error('Invalid template size');
        bytes = await handle.readFile();
      } finally { await handle.close(); }
      if (checksum(bytes) !== template.sha256 || TYPES[path.extname(template.storedName)] !== template.fileType) throw new Error('Template changed');
      res.setHeader('Content-Type', template.fileType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Disposition', `attachment; filename="service-template${path.extname(template.storedName)}"; filename*=UTF-8''${encodeURIComponent(template.fileName).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16))}`);
      res.send(bytes);
    } catch { res.status(423).json({ error: 'This template is unavailable or has changed. Please contact the institute administrator.' }); }
  }

  const admin = '/admin/services/:serviceId/templates';
  const student = '/public/services/:serviceId/templates';
  router.get(admin, authenticate, adminScope, list);
  router.get(`${admin}/:templateId/download`, authenticate, adminScope, download);
  router.get(student, publicScope, list);
  router.get(`${student}/:templateId/download`, publicScope, download);

  router.post(admin, authenticate, adminScope, upload.single('file'), async (req: AuthenticatedRequest, res: Response) => {
    const file = req.file;
    if (file && file.size > MAX_UPLOAD_BYTES) return res.status(413).json({ error: 'Template must be 10 MB or smaller.' });
    const extension = path.extname(file?.originalname || '').toLowerCase();
    const type = TYPES[extension];
    if (!file || !type || !file.size || (file.mimetype !== type && !['application/octet-stream', 'application/zip'].includes(file.mimetype))) {
      return res.status(400).json({ error: 'Select a non-empty PDF, DOC or DOCX template, up to 10 MB.' });
    }
    if (activeChecks >= 2) return res.status(503).json({ error: 'Template scanning is busy. Please try again shortly.' });
    activeChecks++;
    const storedName = randomUUID() + extension;
    let published = false;
    try {
      await scanDocument(file.buffer);
      await validateDocumentContents(file.buffer, type, 'The template is invalid, damaged, password-protected or contains unsupported macros. Upload a valid PDF, DOC or DOCX.');
      await fs.mkdir(directory(), { recursive: true, mode: 0o700 });
      await fs.writeFile(filePath(storedName), file.buffer, { flag: 'wx', mode: 0o600 });
      published = true;
      const template = await db.$transaction(async tx => {
        // Scope is checked again after scanning so moving/deleting a service cannot attach a file across institutes.
        const service = await tx.service.findFirst({ where: { id: req.params.serviceId,
          ...(req.user!.role === 'SUPERADMIN' ? {} : { instituteId: req.user!.instituteId! }) } });
        if (!service) throw new Error('Service changed');
        const created = await tx.serviceTemplate.create({ data: {
          serviceId: service.id, storedName, fileName: path.basename(file.originalname).replace(/[\x00-\x1f\x7f]/g, '').slice(0, 200),
          fileType: type, size: file.size, sha256: checksum(file.buffer),
        }, select: metadata });
        await tx.auditLog.create({ data: { userId: req.user!.id, userEmail: req.user!.email,
          userName: req.user!.name || 'unknown', action: 'UPLOAD_SERVICE_TEMPLATE',
          details: { serviceId: service.id, templateId: created.id, fileName: created.fileName } } });
        return created;
      });
      published = false; // The committed row now owns the file.
      res.status(201).json(template);
    } catch (error) {
      if (published) {
        await fs.unlink(filePath(storedName)).catch(() => {});
        published = false;
      }
      if (error instanceof UploadSecurityError) res.status(error.status).json({ error: error.message });
      else res.status(500).json({ error: 'Unable to save template. Please try again.' });
    } finally {
      if (published) await fs.unlink(filePath(storedName)).catch(() => {});
      activeChecks--;
    }
  });

  router.delete(`${admin}/:templateId`, authenticate, adminScope, async (req: AuthenticatedRequest, res: Response) => {
    try {
      await db.$transaction(async tx => {
        const template = await tx.serviceTemplate.findFirst({ where: { id: req.params.templateId, serviceId: req.params.serviceId } });
        if (!template) return;
        const service = await tx.service.findFirst({ where: { id: req.params.serviceId,
          ...(req.user!.role === 'SUPERADMIN' ? {} : { instituteId: req.user!.instituteId! }) } });
        if (!service) throw new Error('Service changed');
        await tx.serviceTemplate.delete({ where: { id: template.id } });
        await tx.auditLog.create({ data: { userId: req.user!.id, userEmail: req.user!.email,
          userName: req.user!.name || 'unknown', action: 'REMOVE_SERVICE_TEMPLATE',
          details: { serviceId: template.serviceId, templateId: template.id, fileName: template.fileName } } });
      });
      // Retain the inaccessible file for backup recovery; removal only unpublishes it.
      res.json({ success: true });
    } catch { res.status(500).json({ error: 'Unable to remove template.' }); }
  });

  router.use((error: any, req: AuthenticatedRequest, res: Response, next: any) => {
    if (error instanceof multer.MulterError) return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400)
      .json({ error: error.code === 'LIMIT_FILE_SIZE' ? 'Template must be 10 MB or smaller.' : 'Upload one template file at a time.' });
    next(error);
  });
  return router;
}

export default createServiceTemplatesRouter();
