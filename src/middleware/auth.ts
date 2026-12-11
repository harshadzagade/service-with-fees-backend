import { Request, Response, NextFunction } from 'express';
import { PrismaClient } from '@prisma/client';
import { clearSessionCookie, credentialHash, hashSession, readSessionCookie, requireTrustedOrigin,
  SESSION_IDLE_MS, validCsrf } from '../utils/adminSessions';

const prisma = new PrismaClient();

export interface AuthenticatedRequest extends Request {
  adminSession?: { id: string; token: string; expiresAt: Date; lastSeenAt: Date };
  user?: {
    id: string;
    email: string;
    name?: string;
    role: string;
    instituteId?: string;
  };
}

export function createAuthenticateToken(database = prisma) {
  return async function authenticate(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    res.setHeader('Cache-Control', 'no-store');
    const token = readSessionCookie(req);
    if (!token) {
      clearSessionCookie(res);
      return res.status(401).json({ error: 'Please sign in again.' });
    }
    try {
      const session = await database.adminSession.findUnique({ where: { id: hashSession(token) }, include: { user: true } });
      const now = new Date();
      if (!session || !session.user || session.expiresAt <= now
        || session.lastSeenAt.getTime() <= now.getTime() - SESSION_IDLE_MS
        || session.credentialHash !== credentialHash(session.user.password)) {
        if (session) await database.adminSession.deleteMany({ where: { id: session.id } });
        clearSessionCookie(res);
        return res.status(401).json({ error: 'Session expired or revoked. Please sign in again.' });
      }
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
        let trusted = false;
        requireTrustedOrigin(req, res, () => { trusted = true; });
        if (!trusted) return;
        if (!validCsrf(req, token)) return res.status(403).json({ code: 'CSRF_INVALID', error: 'Session security check failed. Refresh the page and try again.' });
      }
      // Session checks are read-only so background revalidation cannot extend idle time.
      if (!req.originalUrl.split('?')[0].endsWith('/auth/session')) {
        const updated = await database.adminSession.updateMany({ where: { id: session.id,
          expiresAt: { gt: now }, lastSeenAt: { gt: new Date(now.getTime() - SESSION_IDLE_MS) } }, data: { lastSeenAt: now } });
        if (!updated.count) { clearSessionCookie(res); return res.status(401).json({ error: 'Session revoked. Please sign in again.' }); }
        session.lastSeenAt = now;
      }
      const user = session.user;
      req.user = { id: user.id, email: user.email, name: user.name, role: user.role, instituteId: user.instituteId || undefined };
      req.adminSession = { id: session.id, token, expiresAt: session.expiresAt, lastSeenAt: session.lastSeenAt };
      next();
    } catch (error) {
      console.error('Authentication lookup failed:', error);
      return res.status(503).json({ error: 'Authentication is temporarily unavailable.' });
    }
  };
}

export const authenticateToken = createAuthenticateToken();

export function authorizeRoles(...roles: string[]) {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (!req.user || !roles.includes(req.user.role)) {
      if (req.user) {
        // Log unauthorized attempt to auditLog
        await prisma.auditLog.create({
          data: {
            userId: req.user.id,
            userEmail: req.user.email,
            userName: req.user.name || 'unknown',
            action: 'UNAUTHORIZED_ACCESS_ATTEMPT',
            details: {
              url: req.originalUrl,
              method: req.method,
              ip: req.ip || req.headers['x-forwarded-for'] || '',
              userAgent: req.headers['user-agent'] || '',
            }
          }
        }).catch((err) => {
          console.error('Failed to log unauthorized access attempt:', err);
        });
      }
      return res.status(403).json({ error: 'Unauthorized role access' });
    }
    next();
  };
}
