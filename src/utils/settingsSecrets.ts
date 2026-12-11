import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

const PREFIX = 'enc:v1:';
export type SecretField = 'payuMerchantKey' | 'payuSalt' | 'smtpPassword';

export function requireSettingsEncryptionKey(): Buffer {
  const value = process.env.SETTINGS_ENCRYPTION_KEY;
  if (!value || !/^[a-fA-F0-9]{64}$/.test(value)) {
    throw new Error('SETTINGS_ENCRYPTION_KEY must contain 64 hexadecimal characters generated from 32 random bytes.');
  }
  if (value === process.env.JWT_SECRET) throw new Error('SETTINGS_ENCRYPTION_KEY must be separate from JWT_SECRET.');
  return Buffer.from(value, 'hex');
}

export function encryptSetting(value: string, field: SecretField): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', requireSettingsEncryptionKey(), iv);
  cipher.setAAD(Buffer.from(`met-institute-settings:v1:${field}`));
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return PREFIX + [iv, cipher.getAuthTag(), encrypted].map(part => part.toString('base64url')).join(':');
}

export function decryptSetting(value: string | null | undefined, field: SecretField): string {
  if (!value) return '';
  try {
    if (!value.startsWith(PREFIX)) throw new Error();
    const parts = value.slice(PREFIX.length).split(':');
    if (parts.length !== 3 || parts.some(part => !/^[\w-]+$/.test(part))) throw new Error();
    const [iv, tag, data] = parts.map(part => Buffer.from(part, 'base64url'));
    if (iv.length !== 12 || tag.length !== 16) throw new Error();
    const decipher = createDecipheriv('aes-256-gcm', requireSettingsEncryptionKey(), iv);
    decipher.setAAD(Buffer.from(`met-institute-settings:v1:${field}`));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    // Never include plaintext, ciphertext or cryptographic internals in an error.
    throw new Error('Stored settings cannot be decrypted. Check the encryption key and run the settings migration.');
  }
}

function smtpObject(value: any): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

export function safeInstitute(institute: any) {
  const smtp = smtpObject(institute.smtpConfig);
  return {
    id: institute.id, name: institute.name, code: institute.code, gstin: institute.gstin,
    status: institute.status, createdAt: institute.createdAt, updatedAt: institute.updatedAt,
    payuMerchantKeyConfigured: Boolean(institute.payuMerchantKey),
    payuSaltConfigured: Boolean(institute.payuSalt),
    smtpPasswordConfigured: Boolean(smtp.pass),
    smtpConfig: Object.fromEntries(['host', 'port', 'user', 'ccEmail', 'from']
      .filter(key => smtp[key] !== undefined).map(key => [key, smtp[key]])),
  };
}

export class SettingsInputError extends Error {}

function updatedSecret(value: unknown, previous: string | null | undefined, field: SecretField) {
  // Blank or omitted inputs mean keep the saved value. Clearing requires a separate explicit operation.
  if (value === undefined || value === '') return previous || null;
  if (typeof value !== 'string' || value.length > 4096 || value.startsWith('enc:')) {
    throw new SettingsInputError('Invalid credential value. Enter a replacement value or leave it blank to keep the saved value.');
  }
  return encryptSetting(value, field);
}

export function encryptedInstituteSettings(input: any, previous: any = {}) {
  const oldSmtp = smtpObject(previous.smtpConfig);
  let smtp = { ...oldSmtp };
  if (input.smtpConfig !== undefined) {
    if (!input.smtpConfig || typeof input.smtpConfig !== 'object' || Array.isArray(input.smtpConfig)) {
      throw new SettingsInputError('Invalid SMTP configuration.');
    }
    for (const key of ['host', 'user', 'ccEmail', 'from']) {
      if (input.smtpConfig[key] !== undefined) {
        if (typeof input.smtpConfig[key] !== 'string' || input.smtpConfig[key].length > 1000) {
          throw new SettingsInputError('Invalid SMTP configuration.');
        }
        smtp[key] = input.smtpConfig[key];
      }
    }
    if (input.smtpConfig.port !== undefined) {
      const port = input.smtpConfig.port;
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new SettingsInputError('Invalid SMTP port.');
      smtp.port = port;
    }
    smtp.pass = updatedSecret(input.smtpConfig.pass, oldSmtp.pass, 'smtpPassword');
  }
  return {
    payuMerchantKey: updatedSecret(input.payuMerchantKey, previous.payuMerchantKey, 'payuMerchantKey'),
    payuSalt: updatedSecret(input.payuSalt, previous.payuSalt, 'payuSalt'),
    smtpConfig: smtp,
  };
}

// Also applies to historical audit entries, including { from, to } diffs under a secret key.
export function redactSettingsAudit(value: any): any {
  if (Array.isArray(value)) return value.map(redactSettingsAudit);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key,
    /^(payuMerchantKey|payuSalt|pass|password|smtpPassword)$/i.test(key) ? '[REDACTED]' : redactSettingsAudit(child),
  ]));
}

export function migrateInstituteSettings(institute: any) {
  let changed = false;
  const migrate = (value: any, field: SecretField) => {
    if (!value) return value;
    if (typeof value !== 'string') throw new Error('Invalid stored credential.');
    if (value.startsWith('enc:')) {
      decryptSetting(value, field); // Verify the key; do not silently double-encrypt or accept corruption.
      return value;
    }
    changed = true;
    return encryptSetting(value, field);
  };
  const smtp = { ...smtpObject(institute.smtpConfig) };
  if (smtp.pass) smtp.pass = migrate(smtp.pass, 'smtpPassword');
  const data = {
    payuMerchantKey: migrate(institute.payuMerchantKey, 'payuMerchantKey'),
    payuSalt: migrate(institute.payuSalt, 'payuSalt'),
    smtpConfig: smtp,
  };
  return { changed, data };
}
