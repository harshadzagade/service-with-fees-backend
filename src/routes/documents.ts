import { Router, Response, RequestHandler } from 'express';
import { PrismaClient } from '@prisma/client';
import { authenticateToken, AuthenticatedRequest } from '../middleware/auth';
import { DocumentAccessError, loadApprovedDocument, localDocumentName } from '../utils/documentStore';

export const blockPublicDocuments: RequestHandler = (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.status(403).json({ error: 'Documents are private. Please download through the admin portal.' });
};

export function createDocumentsRouter(database = new PrismaClient(), authenticate: RequestHandler = authenticateToken) {
  const router = Router();
  router.get('/:id/download', authenticate, async (req: AuthenticatedRequest, res: Response) => {
    res.set({ 'Cache-Control': 'no-store, private', 'X-Content-Type-Options': 'nosniff' });
    const user = req.user;
    if (!user || !['SUPERADMIN', 'INSTITUTE_ADMIN'].includes(user.role)
      || (user.role !== 'SUPERADMIN' && !user.instituteId)) {
      return res.status(403).json({ error: 'Administrator document access is required.' });
    }
    try {
      const document = await database.document.findFirst({
        where: {
          id: req.params.id,
          ...(user.role === 'SUPERADMIN' ? {} : { application: { service: { instituteId: user.instituteId } } }),
        },
      });
      if (!document) return res.status(404).json({ error: 'Document not found.' });
      const checked = await loadApprovedDocument(localDocumentName(document.s3Url));
      res.attachment(document.fileName.replace(/[\r\n]/g, '_'));
      res.type(checked.fileType);
      return res.send(checked.bytes);
    } catch (error: any) {
      if (error instanceof DocumentAccessError) return res.status(error.status).json({ error: error.message });
      if (error.code === 'ENOENT') return res.status(404).json({ error: 'Document not found.' });
      console.error('Private document download failed:', error);
      return res.status(500).json({ error: 'Unable to download document.' });
    }
  });
  return router;
}

export default createDocumentsRouter();
