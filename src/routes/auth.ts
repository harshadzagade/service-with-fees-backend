import { Router, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { AuthenticatedRequest, createAuthenticateToken } from '../middleware/auth';
import { clearSessionCookie, credentialHash, csrfForSession, hashSession, newSessionToken,
  readSessionCookie, requireTrustedOrigin, safeSessionUser, SESSION_IDLE_MS, SESSION_MAX_AGE_MS, setSessionCookie } from '../utils/adminSessions';

export function createAuthRouter(database = new PrismaClient()) {
  const router = Router();
  const authenticate = createAuthenticateToken(database);
  router.use((req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  router.post('/login', requireTrustedOrigin, async (req, res) => {
    const { email, password } = req.body || {};
    if (typeof email !== 'string' || !email || email.length > 254 || typeof password !== 'string' || !password || password.length > 1024) {
      return res.status(400).json({ error: 'A valid email and password are required.' });
    }
    if (process.env.NODE_ENV === 'production' && !req.secure) return res.status(400).json({ error: 'HTTPS is required to sign in.' });
    try {
      const user = await database.user.findUnique({ where: { email }, include: { institute: { select: { name: true } } } });
      if (!user || !await bcrypt.compare(password, user.password)) {
        await database.auditLog.create({ data: { userId: user?.id || null, userEmail: email, userName: user?.name || 'unknown',
          action: 'FAILED_LOGIN_ATTEMPT', details: { metadata: { ip: req.ip, userAgent: req.get('user-agent') || '' } } } }).catch(() => {});
        return res.status(401).json({ error: 'Invalid email or password' });
      }
      const token = newSessionToken();
      const now = new Date();
      const expiresAt = new Date(now.getTime() + SESSION_MAX_AGE_MS);
      await database.$transaction(async tx => {
        const previous = readSessionCookie(req);
        if (previous) await tx.adminSession.deleteMany({ where: { id: hashSession(previous) } });
        await tx.adminSession.deleteMany({ where: { OR: [ { expiresAt: { lte: now } }, { lastSeenAt: { lte: new Date(now.getTime() - SESSION_IDLE_MS) } } ] } });
        await tx.adminSession.create({ data: { id: hashSession(token), userId: user.id,
          credentialHash: credentialHash(user.password), expiresAt, lastSeenAt: now } });
        await tx.auditLog.create({ data: { userId: user.id, userEmail: user.email, userName: user.name,
          action: 'ADMIN_LOGIN', details: { metadata: { ip: req.ip, userAgent: req.get('user-agent') || '' } } } });
      });
      setSessionCookie(res, token);
      res.json({ user: safeSessionUser(user), csrfToken: csrfForSession(token), expiresAt, idleExpiresAt: new Date(now.getTime() + SESSION_IDLE_MS) });
    } catch {
      res.status(503).json({ error: 'Sign in is temporarily unavailable. Please try again.' });
    }
  });
  router.get('/session', authenticate, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const user = await database.user.findUnique({ where: { id: req.user!.id }, include: { institute: { select: { name: true } } } });
      if (!user) { clearSessionCookie(res); return res.status(401).json({ error: 'Please sign in again.' }); }
      res.json({ user: safeSessionUser(user), csrfToken: csrfForSession(req.adminSession!.token), expiresAt: req.adminSession!.expiresAt,
        idleExpiresAt: new Date(req.adminSession!.lastSeenAt.getTime() + SESSION_IDLE_MS) });
    } catch { res.status(503).json({ error: 'Unable to verify your session. Please try again.' }); }
  });
  router.post('/logout', authenticate, async (req: AuthenticatedRequest, res: Response) => {
    try {
      await database.adminSession.deleteMany({ where: { id: req.adminSession!.id } });
      clearSessionCookie(res);
      res.json({ success: true });
    } catch { res.status(503).json({ error: 'Unable to end the session. Please try signing out again.' }); }
  });
  return router;
}
export default createAuthRouter();
