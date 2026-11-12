import { spawn } from 'child_process';
import { promises as fs } from 'fs';
import * as path from 'path';
import { randomBytes, randomUUID } from 'crypto';
import { getUploadsDirectory } from './fileUploader';
import { BackupSettings, backupStateDirectory, validateBackupSettings } from './backupSettings';

export type CommandRunner = (command: string, args: string[], label: string,
  options?: { env?: NodeJS.ProcessEnv; cwd?: string; timeout?: number }) => Promise<string>;

export const runBackupCommand: CommandRunner = (command, args, label, options = {}) => new Promise((resolve, reject) => {
  const child = spawn(command, args, { shell: false, windowsHide: true,
    env: options.env || process.env, cwd: options.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  let settled = false;
  const finish = (error?: Error) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (error) reject(error); else resolve(output);
  };
  const timer = setTimeout(() => { child.kill('SIGKILL'); }, options.timeout || 600000);
  child.stdout.on('data', (chunk) => {
    output += chunk.toString();
    if (output.length > 2 * 1024 * 1024) {
      output = output.slice(-1024 * 1024);
      output = output.slice(output.indexOf('\n') + 1);
    }
  });
  // Do not expose process output containing connection details through the web API.
  child.stderr.on('data', () => {});
  child.on('error', () => finish(new Error(`${label} could not start. Check installed tools and service permissions.`)));
  child.on('close', (code) => finish(code === 0 ? undefined : new Error(`${label} failed. Check the backup setup and server permissions.`)));
});

export function verifyNetAppMount(settings: BackupSettings, output: string) {
  const data = JSON.parse(output);
  const mounts = data.filesystems;
  const expected = `//${settings.serverIp}/${settings.share}`.toLowerCase();
  if (!Array.isArray(mounts) || mounts.length !== 1 || mounts[0].target !== settings.mountPath
    || !['cifs', 'smb3'].includes(mounts[0].fstype)
    || String(mounts[0].source).replace(/\/$/, '').toLowerCase() !== expected) {
    throw new Error('The mounted SMB share does not match the saved NetApp IP/share. Update the Ubuntu mount before backing up.');
  }
}

export async function checkBackupDestination(settings: BackupSettings, run = runBackupCommand, platform = process.platform) {
  validateBackupSettings(settings);
  if (platform !== 'linux') throw new Error('NetApp backup checks run on the Ubuntu production server.');
  const output = await run('/usr/bin/findmnt', ['--mountpoint', settings.mountPath, '--json', '--output', 'TARGET,SOURCE,FSTYPE'], 'SMB mount check', { timeout: 15000 });
  verifyNetAppMount(settings, output);
  if (await fs.realpath(settings.mountPath) !== settings.mountPath) throw new Error('The mount path must not be a symbolic link.');
  let target = settings.mountPath;
  for (const part of settings.folder.split('/')) {
    target = path.join(target, part);
    await fs.mkdir(target, { mode: 0o700 }).catch((error) => { if (error.code !== 'EEXIST') throw error; });
    const entry = await fs.lstat(target);
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('Backup destination must contain only real directories.');
  }
  const probe = path.join(target, `.registrar-write-test-${randomUUID()}`);
  try { await fs.writeFile(probe, 'Registrar backup destination test', { flag: 'wx', mode: 0o600 }); }
  finally { await fs.unlink(probe).catch(() => {}); }
  const repository = path.join(target, 'repository');
  const repositoryEntry = await fs.lstat(repository).catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
  if (repositoryEntry && (!repositoryEntry.isDirectory() || repositoryEntry.isSymbolicLink())) throw new Error('Repository must be a real directory on the SMB share.');
  return { destination: target, repository, message: 'SMB share matches and the backup folder is writable.' };
}

export function databaseBackupEnvironment(databaseUrl = process.env.DATABASE_URL) {
  if (!databaseUrl) throw new Error('DATABASE_URL is required for database backup.');
  const url = new URL(databaseUrl);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.pathname.slice(1)) {
    throw new Error('This portal backup requires the configured PostgreSQL database.');
  }
  // Prisma-only query options (for example schema/connection_limit) are not libpq parameters.
  const env: NodeJS.ProcessEnv = { ...process.env,
    PGHOST: url.hostname.replace(/^\[|\]$/g, ''), PGPORT: url.port || '5432', PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
    PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password), PGCONNECT_TIMEOUT: '15',
  };
  if (url.searchParams.has('sslmode')) env.PGSSLMODE = url.searchParams.get('sslmode')!;
  return env;
}

export async function executeBackup(settings: BackupSettings, run = runBackupCommand, checkDestination = checkBackupDestination) {
  const target = await checkDestination(settings, run);
  const state = backupStateDirectory();
  await fs.mkdir(state, { recursive: true, mode: 0o700 });
  const keyPath = path.join(state, 'repository-password');
  try { await fs.writeFile(keyPath, randomBytes(48).toString('base64'), { flag: 'wx', mode: 0o600 }); }
  catch (error: any) { if (error.code !== 'EEXIST') throw error; }
  await fs.chmod(keyPath, 0o600);
  const resticEnv: NodeJS.ProcessEnv = { ...process.env, RESTIC_PASSWORD_FILE: keyPath,
    RESTIC_CACHE_DIR: path.join(state, 'cache'), GODEBUG: 'asyncpreemptoff=1' };
  delete resticEnv.RESTIC_PASSWORD;
  delete resticEnv.RESTIC_PASSWORD_COMMAND;
  const common = ['--repo', target.repository, '--password-file', keyPath];
  let repositoryExists = true;
  try { await fs.stat(path.join(target.repository, 'config')); }
  catch (error: any) { if (error.code === 'ENOENT') repositoryExists = false; else throw error; }
  if (!repositoryExists) {
    // Never initialize over an unrelated existing directory.
    const contents = await fs.readdir(target.repository).catch((error) => { if (error.code === 'ENOENT') return []; throw error; });
    if (contents.length) throw new Error('The destination contains an unrecognized repository. Choose an empty backup folder.');
    await run('/usr/bin/restic', [...common, 'init'], 'Encrypted repository initialization', { env: resticEnv });
  }
  await run('/usr/bin/restic', [...common, 'snapshots', '--json'], 'Repository access check', { env: resticEnv });
  const staging = await fs.mkdtemp(path.join(state, 'staging-'));
  await fs.chmod(staging, 0o700);
  try {
    const dbEnv = databaseBackupEnvironment();
    await run('/usr/bin/pg_dump', ['--format=custom', '--no-owner', '--no-acl', '--file', path.join(staging, 'database.dump')],
      'PostgreSQL export', { env: dbEnv, timeout: 3600000 });
    const dump = await fs.stat(path.join(staging, 'database.dump'));
    if (dump.size === 0) throw new Error('Database export was empty. Backup stopped.');
    await run('/usr/bin/pg_restore', ['--list', path.join(staging, 'database.dump')], 'Database archive validation');
    const uploads = getUploadsDirectory();
    const approvals = `${uploads}.security`;
    if (!(await fs.stat(uploads)).isDirectory()) throw new Error('Upload source directory is missing.');
    if (!(await fs.stat(approvals)).isDirectory()) throw new Error('Document approval directory is missing.');
    const within = (child: string, parent: string) => child === parent || child.startsWith(`${parent}${path.sep}`);
    if (within(state, uploads) || within(target.repository, uploads) || within(uploads, target.repository)) {
      throw new Error('Backup state, repository and source documents must use separate directories.');
    }
    await fs.writeFile(path.join(staging, 'manifest.json'), JSON.stringify({ version: 1, createdAt: new Date().toISOString(),
      database: 'PostgreSQL custom-format dump; roles/grants must be provisioned separately', uploads, approvals,
      timezone: 'Asia/Kolkata', destination: `//${settings.serverIp}/${settings.share}/${settings.folder}` }, null, 2), { mode: 0o600 });
    // Keep a stable database path in snapshots while using a private temporary working directory.
    const result = await run('/usr/bin/restic', [...common, 'backup', '--json', '--tag', 'met-registrar',
      '--exclude-caches', 'database.dump', 'manifest.json', uploads, approvals], 'Encrypted database and file backup',
    { env: resticEnv, cwd: staging, timeout: 7200000 });
    const summary = result.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)).find((line) => line.message_type === 'summary');
    if (!summary?.snapshot_id) throw new Error('The backup command did not confirm a completed snapshot.');
    await run('/usr/bin/restic', [...common, 'check'], 'Backup repository integrity check', { env: resticEnv, timeout: 7200000 });
    await checkDestination(settings, run);
    return { snapshotId: String(summary.snapshot_id), destination: target.destination };
  } finally {
    // staging is created by mkdtemp beneath the fixed private state root, never from GUI input.
    if (path.dirname(staging) !== state || !path.basename(staging).startsWith('staging-')) throw new Error('Unsafe staging cleanup path.');
    await fs.rm(staging, { recursive: true, force: true });
  }
}
