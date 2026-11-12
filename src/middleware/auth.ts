import { Request, Response, NextFunction } from 'express';
import * as jwt from 'jsonwebtoken';
import { PrismaClient } from '@prisma/client';
import { JWT_SECRET, JWT_ISSUER, ADMIN_AUDIENCE } from '../config/security';

const prisma = new PrismaClient();

export interface AuthenticatedRequest extends Request {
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
    const authHeader = req.headers['authorization'];
    const token = authHeader?.match(/^Bearer ([^\s]+)$/i)?.[1];

    if (!token) {
      return res.status(401).json({ error: 'Access token required' });
    }

    let claims: jwt.JwtPayload;
    try {
      const decoded = jwt.verify(token, JWT_SECRET, {
        algorithms: ['HS256'], issuer: JWT_ISSUER, audience: ADMIN_AUDIENCE,
      });
      if (typeof decoded === 'string' || typeof decoded.id !== 'string'
        || typeof decoded.exp !== 'number') throw new Error('Invalid claims');
      claims = decoded;
    } catch {
      return res.status(401).json({ error: 'Invalid or expired token. Please sign in again.' });
    }
    try {
      // Use the current account permissions; deleted users and old role claims grant no access.
      const user = await database.user.findUnique({ where: { id: claims.id },
        select: { id: true, email: true, name: true, role: true, instituteId: true } });
      if (!user) return res.status(401).json({ error: 'Account no longer exists. Please sign in again.' });
      req.user = { ...user, instituteId: user.instituteId || undefined };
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
