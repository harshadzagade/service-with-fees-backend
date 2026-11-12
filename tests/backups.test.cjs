const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const express = require('express');
process.env.JWT_SECRET = 'test-only-backup-secret-with-at-least-32-bytes-123456789';
const settingsStore = require('../dist/utils/backupSettings');
const { validateBackupSettings, nextWeeklyBackup, loadBackupSettings, saveBackupSettings, listBackupJobs, queueBackup, writeBackupJson } = settingsStore;
const { verifyNetAppMount, checkBackupDestination, databaseBackupEnvironment, executeBackup } = require('../dist/utils/backupEngine');
const { runBackupTick } = require('../dist/utils/backupScheduler');
const { createBackupsRouter } = require('../dist/routes/backups');
const settings = { enabled: false, serverIp: '192.168.4.69', share: 'Applications', mountPath: '/mnt/met-netapp',
  folder: 'MET-Registrar', dayOfWeek: 0, time: '02:00' };

async function privateState(work) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'registrar-backup-test-'));
  const previous = { BACKUP_STATE_DIR: process.env.BACKUP_STATE_DIR, UPLOAD_DIR: process.env.UPLOAD_DIR,
    DATABASE_URL: process.env.DATABASE_URL, BACKUP_ALLOWED_MOUNT_ROOT: process.env.BACKUP_ALLOWED_MOUNT_ROOT };
  process.env.BACKUP_STATE_DIR = path.join(directory, 'state');
  process.env.UPLOAD_DIR = path.join(directory, 'uploads');
  process.env.DATABASE_URL = 'postgresql://backup-user:test-password@localhost:5432/registrar?schema=public&connection_limit=5';
  delete process.env.BACKUP_ALLOWED_MOUNT_ROOT;
  try { await work(directory); }
  finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await fs.rm(directory, { recursive: true, force: true });
  }
}

test('weekly schedule uses IST and moves to the next week at the exact scheduled instant', () => {
  assert.equal(nextWeeklyBackup(0, '02:00', new Date('2026-11-07T00:00:00Z')), '2026-11-07T20:30:00.000Z');
  assert.equal(nextWeeklyBackup(0, '02:00', new Date('2026-11-07T20:30:00Z')), '2026-11-14T20:30:00.000Z');
});

test('settings reject traversal, arbitrary commands, invalid shares and destinations outside /mnt', () => {
  assert.deepEqual(validateBackupSettings(settings), settings);
  for (const changes of [{ mountPath: '/etc' }, { mountPath: '/mnt/../etc' }, { folder: '../uploads' },
    { folder: '/absolute' }, { folder: 'nested//bad' }, { share: 'Applications/other' }, { serverIp: 'not-an-ip' },
    { time: '25:00' }, { command: 'arbitrary shell' }]) {
    assert.throws(() => validateBackupSettings({ ...settings, ...changes }));
  }
});

test('SMB mount checks reject a wrong server, wrong share, local filesystem and absent mount', async () => {
  const mount = { target: settings.mountPath, source: '//192.168.4.69/Applications', fstype: 'cifs' };
  assert.doesNotThrow(() => verifyNetAppMount(settings, JSON.stringify({ filesystems: [mount] })));
  for (const changes of [{ source: '//192.168.4.70/Applications' }, { source: '//192.168.4.69/Other' }, { fstype: 'ext4' }, { target: '/mnt/other' }]) {
    assert.throws(() => verifyNetAppMount(settings, JSON.stringify({ filesystems: [{ ...mount, ...changes }] })));
  }
  await assert.rejects(checkBackupDestination(settings, async () => JSON.stringify({ filesystems: [] }), 'linux'), /does not match/);
  await assert.rejects(checkBackupDestination(settings, async () => { throw new Error('not mounted'); }, 'linux'), /not mounted/);
  await assert.rejects(checkBackupDestination(settings, async () => '', 'win32'), /Ubuntu/);
});

test('database credentials go through the environment and Prisma-only parameters are excluded', () => {
  const env = databaseBackupEnvironment('postgresql://backup%40user:p%40ss@localhost:5433/registrar?schema=public&sslmode=require');
  assert.equal(env.PGUSER, 'backup@user');
  assert.equal(env.PGPASSWORD, 'p@ss');
  assert.equal(env.PGPORT, '5433');
  assert.equal(env.PGSSLMODE, 'require');
  assert.equal(env.PGDATABASE, 'registrar');
  assert.throws(() => databaseBackupEnvironment('mysql://user:pass@localhost/test'), /PostgreSQL/);
});

test('weekly jobs catch up once, persist status and keep GUI configuration changes', async () => privateState(async () => {
  const initial = await loadBackupSettings();
  assert.equal(initial.settings.enabled, false);
  await saveBackupSettings({ ...settings, enabled: true }, new Date('2026-10-31T00:00:00Z'));
  const now = new Date('2026-11-07T00:00:00Z');
  let runs = 0;
  await runBackupTick(async () => { runs++; return { snapshotId: 'snapshot-one' }; }, now);
  await runBackupTick(async () => { runs++; return { snapshotId: 'unexpected' }; }, now);
  assert.equal(runs, 1);
  assert.equal((await listBackupJobs())[0].status, 'success');
  assert.equal((await loadBackupSettings()).nextRunAt, '2026-11-07T20:30:00.000Z');
  await queueBackup('manual', 'admin', settings);
  await runBackupTick(async (jobSettings) => {
    assert.equal(jobSettings.serverIp, '192.168.4.69');
    await saveBackupSettings({ ...settings, serverIp: '192.168.4.70' });
    return { snapshotId: 'snapshot-two' };
  }, now);
  assert.equal((await loadBackupSettings()).settings.serverIp, '192.168.4.70');
}));

test('failed and interrupted runs cannot be presented as successful backups', async () => privateState(async () => {
  const interrupted = await queueBackup('manual', 'admin', settings);
  await writeBackupJson(`job-${interrupted.id}.json`, { ...interrupted, status: 'running' });
  await queueBackup('manual', 'admin', settings);
  await runBackupTick(async () => { throw new Error('Destination disconnected'); });
  const jobs = await listBackupJobs();
  assert.equal(jobs.length, 2);
  assert.ok(jobs.every((job) => job.status === 'failed' && !job.snapshotId));
  assert.ok(jobs.some((job) => job.message.includes('interrupted')));
}));

test('backup engine exports DB before files, validates snapshots and cleans private staging', async () => privateState(async (directory) => {
  await fs.mkdir(process.env.UPLOAD_DIR);
  await fs.mkdir(`${process.env.UPLOAD_DIR}.security`);
  await fs.writeFile(path.join(process.env.UPLOAD_DIR, 'document.pdf'), 'test source bytes');
  const target = { destination: path.join(directory, 'netapp'), repository: path.join(directory, 'netapp', 'repository') };
  const calls = [];
  let destinationChecks = 0;
  const run = async (command, args, label, options) => {
    calls.push({ command, args, label });
    assert.ok(!args.some((arg) => arg.includes('test-password')));
    if (command.endsWith('pg_dump')) {
      assert.equal(options.env.PGPASSWORD, 'test-password');
      await fs.writeFile(args[args.indexOf('--file') + 1], 'custom database dump fixture');
    }
    if (args.includes('backup')) return JSON.stringify({ message_type: 'summary', snapshot_id: 'snapshot-123' }) + '\n';
    return '[]';
  };
  const result = await executeBackup(settings, run, async () => { destinationChecks++; return target; });
  assert.equal(result.snapshotId, 'snapshot-123');
  assert.equal(destinationChecks, 2);
  const labels = calls.map((call) => call.label);
  assert.ok(labels.indexOf('PostgreSQL export') < labels.indexOf('Encrypted database and file backup'));
  assert.ok(labels.includes('Database archive validation'));
  assert.ok(labels.includes('Backup repository integrity check'));
  const backupArgs = calls.find((call) => call.args.includes('backup')).args;
  assert.ok(backupArgs.includes(process.env.UPLOAD_DIR));
  assert.ok(backupArgs.includes(`${process.env.UPLOAD_DIR}.security`));
  assert.ok(!backupArgs.some((arg) => arg.includes('quarantine')));
  const contents = await fs.readdir(process.env.BACKUP_STATE_DIR);
  assert.ok(contents.includes('repository-password'));
  assert.ok(!contents.some((name) => name.startsWith('staging-')));
  await assert.rejects(executeBackup(settings, async (command, args, label) => {
    if (command.endsWith('pg_dump')) throw new Error('Export failed');
    return '[]';
  }, async () => target), /Export failed/);
  assert.ok(!(await fs.readdir(process.env.BACKUP_STATE_DIR)).some((name) => name.startsWith('staging-')));
}));

test('backup API is superadmin-only and persists settings without exposing secrets', async () => privateState(async () => {
  const authenticate = (req, res, next) => {
    const role = req.get('X-Test-Role');
    if (!role) return res.sendStatus(401);
    req.user = { id: 'admin-id', role }; next();
  };
  const services = { ...settingsStore, checkBackupDestination: async () => ({ message: 'Writable SMB share' }) };
  const app = express(); app.use(express.json());
  app.use('/api/admin/backups', createBackupsRouter(authenticate, services));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/admin/backups`;
  const request = (endpoint = '', role = 'SUPERADMIN', method = 'GET', body) => fetch(url + endpoint, {
    method, headers: { ...(role ? { 'X-Test-Role': role } : {}), 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  try {
    for (const role of [null, 'INSTITUTE_ADMIN', 'ACCOUNTANT']) {
      assert.equal((await request('', role)).status, role ? 403 : 401);
      assert.equal((await request('/run', role, 'POST')).status, role ? 403 : 401);
    }
    assert.equal((await request('/settings', 'SUPERADMIN', 'PUT', { ...settings, enabled: true })).status, 200);
    assert.equal((await request('/test', 'SUPERADMIN', 'POST', settings)).status, 200);
    const state = await (await request()).json();
    assert.equal(state.settings.serverIp, '192.168.4.69');
    assert.ok(state.nextRunAt);
    assert.equal(state.passwordConfigured, false);
    assert.doesNotMatch(JSON.stringify(state), /test-password|JWT_SECRET|PGPASSWORD/);
    assert.equal((await request('/run', 'SUPERADMIN', 'POST')).status, 202);
    assert.equal((await request('/run', 'SUPERADMIN', 'POST')).status, 409);
    assert.equal((await request('/settings', 'SUPERADMIN', 'PUT', { ...settings, folder: '../bad' })).status, 400);
  } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
}));
