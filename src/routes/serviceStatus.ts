import { Router, RequestHandler } from 'express';
import { PrismaClient } from '@prisma/client';
import { authenticateToken, AuthenticatedRequest } from '../middleware/auth';
import { changeServiceAvailability, ServiceAvailabilityError } from '../utils/serviceAvailability';

export function createServiceStatusRouter(database = new PrismaClient(), authenticate: RequestHandler = authenticateToken) {
  const router = Router();
  router.put('/:id/status', authenticate, async (req: AuthenticatedRequest, res) => {
    try {
      if (!req.user) return res.status(401).json({ error: 'Please sign in.' });
      res.json(await changeServiceAvailability(database, req.user, req.params.id, req.body?.isActive));
    } catch (error) {
      if (error instanceof ServiceAvailabilityError) return res.status(error.status).json({ error: error.message });
      console.error('Service availability update failed:', error);
      res.status(500).json({ error: 'Unable to change service status.' });
    }
  });
  return router;
}
export default createServiceStatusRouter();
