import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { JWT_SECRET } from '../config/security';

export const SESSION_MAX_AGE_MS = 8 * 60 * 60 * 1000;
export const SESSION_IDLE_MS = 30 * 60 * 1000;
export const hashSession = (value: string) => createHash('sha256').update(value).digest('hex');
export const credentialHash = hashSession;
export const sessionCookieName = () => process.env.NODE_ENV === 'production' ? '__Host-met_admin_session' : 'met_admin_session';
export const csrfForSession = (token: string) => createHmac('sha256', JWT_SECRET).update(`admin-csrf:v1:${token}`).digest('hex');
export const newSessionToken = () => randomBytes(32).toString('hex');

export function allowedSessionOrigins(): string[] {
  const configured = [process.env.CLIENT_URL, process.env.BACKEND_URL, ...(process.env.CORS_ORIGINS || '').split(',')].filter(Boolean) as string[];
  if (process.env.NODE_ENV === 'production' && !process.env.CLIENT_URL) throw new Error('CLIENT_URL must be configured for production sessions.');
  const origins = configured.map(value => {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || (process.env.NODE_ENV === 'production' && url.protocol !== 'https:')) throw new Error('Session origins must be valid HTTPS URLs in production.');
    return url.origin;
  });
  if (process.env.NODE_ENV !== 'production') for (const host of ['localhost', '127.0.0.1']) {
    for (const port of [5000, 5173, 5174]) origins.push(`http://${host}:${port}`);
  }
  return [...new Set(origins)];
}

export function requireTrustedOrigin(req: Request, res: Response, next: NextFunction) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.get('origin');
  if (!origin || !allowedSessionOrigins().includes(origin) || req.get('sec-fetch-site') === 'cross-site') {
    return res.status(403).json({ error: 'Request origin is not allowed. Open the application using its configured address.' });
  }
  next();
}

export function readSessionCookie(req: Request): string | undefined {
  const values = (req.headers.cookie || '').split(';').map(part => part.trim())
    .filter(part => part.startsWith(`${sessionCookieName()}=`));
  if (values.length !== 1) return;
  const token = values[0].slice(sessionCookieName().length + 1);
  return /^[a-f0-9]{64}$/.test(token) ? token : undefined;
}

const cookieOptions = () => ({ httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict' as const, path: '/' });
export function setSessionCookie(res: Response, token: string) {
  res.cookie(sessionCookieName(), token, { ...cookieOptions(), maxAge: SESSION_MAX_AGE_MS });
}
export function clearSessionCookie(res: Response) {
  res.clearCookie(sessionCookieName(), cookieOptions());
}
export function validCsrf(req: Request, token: string): boolean {
  const supplied = req.get('x-csrf-token') || '';
  if (!/^[a-f0-9]{64}$/.test(supplied)) return false;
  return timingSafeEqual(Buffer.from(supplied, 'hex'), Buffer.from(csrfForSession(token), 'hex'));
}

export function safeSessionUser(user: any) {
  return { id: user.id, email: user.email, name: user.name, role: user.role,
    instituteId: user.instituteId || null, instituteName: user.institute?.name || null };
}
