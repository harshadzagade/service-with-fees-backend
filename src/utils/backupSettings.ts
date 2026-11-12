import { promises as fs } from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { isIP } from 'net';
import { z } from 'zod';

export const backupSchema = z.object({
  enabled: z.boolean(),
  serverIp: z.string().refine((value) => isIP(value) === 4, 'Enter a valid NetApp IPv4 address.'),
  share: z.string().min(1).max(80).regex(/^[a-zA-Z0-9 _.$-]+$/, 'Enter the SMB share name, without slashes.'),
  mountPath: z.string().min(1).max(200),
  folder: z.string().min(1).max(160),
  dayOfWeek: z.number().int().min(0).max(6),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
}).strict();
export type BackupSettings = z.infer<typeof backupSchema>;
export interface SavedBackupSettings { settings: BackupSettings; revision: string; nextRunAt: string | null; updatedAt: string | null; }
export interface BackupJob {
  id: string; reason: 'manual' | 'weekly'; status: 'queued' | 'running' | 'success' | 'failed';
  requestedAt: string; requestedBy: string; startedAt?: string; finishedAt?: string;
  settings: BackupSettings; snapshotId?: string; message?: string;
  scheduledFor?: string; settingsRevision?: string;
}

export function backupStateDirectory() {
  return path.resolve(process.env.BACKUP_STATE_DIR || path.join(process.cwd(), '.backup-state'));
}

export function validateBackupSettings(value: unknown): BackupSettings {
  const settings = backupSchema.parse(value);
  const root = path.posix.resolve(process.env.BACKUP_ALLOWED_MOUNT_ROOT || '/mnt');
  const mount = path.posix.normalize(settings.mountPath);
  if (!settings.mountPath.startsWith('/') || mount !== settings.mountPath || !mount.startsWith(`${root}/`)
    || /[\\\x00-\x1f]/.test(mount)) throw new Error(`Mount path must be a directory beneath ${root}.`);
  if (settings.folder.startsWith('/') || settings.folder.split('/').some((part) => !part || part === '.' || part === '..')
    || /[\\\x00-\x1f]/.test(settings.folder)) throw new Error('Backup folder must be a relative folder without traversal.');
  return settings;
}

export function nextWeeklyBackup(day: number, time: string, after = new Date()): string {
  // Asia/Kolkata is UTC+05:30, with no daylight-saving transition.
  const local = new Date(after.getTime() + 330 * 60000);
  const [hours, minutes] = time.split(':').map(Number);
  local.setUTCDate(local.getUTCDate() + (day - local.getUTCDay() + 7) % 7);
  local.setUTCHours(hours, minutes, 0, 0);
  let utc = local.getTime() - 330 * 60000;
  if (utc <= after.getTime()) utc += 7 * 86400000;
  return new Date(utc).toISOString();
}

export async function writeBackupJson(name: string, value: unknown) {
  const directory = backupStateDirectory();
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.chmod(directory, 0o700);
  const target = path.join(directory, name);
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600 });
    await fs.rename(temporary, target);
  } finally { await fs.unlink(temporary).catch(() => {}); }
}

export async function readBackupJson<T>(name: string): Promise<T | null> {
  try { return JSON.parse(await fs.readFile(path.join(backupStateDirectory(), name), 'utf8')); }
  catch (error: any) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function loadBackupSettings(): Promise<SavedBackupSettings> {
  const saved = await readBackupJson<SavedBackupSettings>('settings.json');
  if (saved) {
    validateBackupSettings(saved.settings);
    const progress = await readBackupJson<{ revision: string; nextRunAt: string }>('schedule-progress.json');
    if (saved.settings.enabled && progress?.revision === saved.revision) saved.nextRunAt = progress.nextRunAt;
    return saved;
  }
  return { settings: { enabled: false, serverIp: '192.168.4.69', share: 'Applications',
    mountPath: '/mnt/met-netapp', folder: 'MET-Registrar', dayOfWeek: 0, time: '02:00' },
  revision: 'initial', nextRunAt: null, updatedAt: null };
}

export async function saveBackupSettings(value: unknown, now = new Date()) {
  const settings = validateBackupSettings(value);
  const saved: SavedBackupSettings = { settings, revision: randomUUID(), updatedAt: now.toISOString(),
    nextRunAt: settings.enabled ? nextWeeklyBackup(settings.dayOfWeek, settings.time, now) : null };
  await writeBackupJson('settings.json', saved);
  return saved;
}

export async function listBackupJobs(): Promise<BackupJob[]> {
  let names: string[];
  try { names = await fs.readdir(backupStateDirectory()); }
  catch (error: any) { if (error.code === 'ENOENT') return []; throw error; }
  const jobs = await Promise.all(names.filter((name) => /^job-[a-f0-9-]+\.json$/.test(name))
    .map((name) => readBackupJson<BackupJob>(name)));
  return jobs.filter((job): job is BackupJob => !!job).sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
}

export async function queueBackup(reason: BackupJob['reason'], requestedBy: string, settings: BackupSettings,
  slot?: { scheduledFor: string; settingsRevision: string }): Promise<BackupJob> {
  validateBackupSettings(settings);
  const job: BackupJob = { id: randomUUID(), reason, status: 'queued', settings,
    requestedAt: new Date().toISOString(), requestedBy, ...slot };
  await writeBackupJson(`job-${job.id}.json`, job);
  return job;
}
