import 'dotenv/config';

export function requireJwtSecret(value = process.env.JWT_SECRET): string {
  if (!value || Buffer.byteLength(value, 'utf8') < 32
    || /met_registrar_jwt_secret|your[_ -]?(secure|secret)|change[_ -]?me|replace[_ -]?me/i.test(value)) {
    throw new Error('JWT_SECRET must be configured with at least 32 random bytes. Generate one with: openssl rand -hex 32');
  }
  return value;
}

export const JWT_SECRET = requireJwtSecret();
export const JWT_ISSUER = 'met-registrar';
export const ADMIN_AUDIENCE = 'registrar-admin';
