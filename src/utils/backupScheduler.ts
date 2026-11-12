import { executeBackup } from './backupEngine';
import { BackupSettings, listBackupJobs, loadBackupSettings, nextWeeklyBackup, queueBackup, writeBackupJson } from './backupSettings';

export async function runBackupTick(execute: (settings: BackupSettings) => Promise<{ snapshotId: string }> = executeBackup,
  now = new Date()) {
  await writeBackupJson('worker.json', { checkedAt: now.toISOString(), status: 'idle' });
  let jobs = await listBackupJobs();
  // The systemd service holds flock for the entire invocation, so RUNNING here means an interrupted predecessor.
  for (const job of jobs.filter((entry) => entry.status === 'running')) {
    await writeBackupJson(`job-${job.id}.json`, { ...job, status: 'failed', finishedAt: now.toISOString(),
      message: 'Backup worker was interrupted. Check the storage and request another backup.' });
  }
  const saved = await loadBackupSettings();
  if (saved.settings.enabled && saved.nextRunAt && Date.parse(saved.nextRunAt) <= now.getTime()) {
    if (!jobs.some((job) => job.reason === 'weekly' && job.scheduledFor === saved.nextRunAt && job.settingsRevision === saved.revision)) {
      await queueBackup('weekly', 'weekly-schedule', saved.settings, { scheduledFor: saved.nextRunAt, settingsRevision: saved.revision });
    }
    await writeBackupJson('schedule-progress.json', { revision: saved.revision,
      nextRunAt: nextWeeklyBackup(saved.settings.dayOfWeek, saved.settings.time, now) });
  }
  jobs = await listBackupJobs();
  const job = jobs.filter((entry) => entry.status === 'queued').at(-1);
  if (!job) return;
  job.status = 'running';
  job.startedAt = new Date().toISOString();
  await writeBackupJson(`job-${job.id}.json`, job);
  const heartbeat = () => writeBackupJson('worker.json', { checkedAt: new Date().toISOString(), status: 'running', jobId: job.id });
  await heartbeat();
  const timer = setInterval(() => { void heartbeat().catch(() => {}); }, 30000);
  try {
    const result = await execute(job.settings);
    job.status = 'success';
    job.snapshotId = result.snapshotId;
    job.message = 'Database and document backup completed; repository integrity check passed.';
  } catch (error: any) {
    job.status = 'failed';
    job.message = error.message || 'Backup failed. Check the server setup.';
  } finally {
    clearInterval(timer);
    job.finishedAt = new Date().toISOString();
    await writeBackupJson(`job-${job.id}.json`, job);
    await writeBackupJson('worker.json', { checkedAt: new Date().toISOString(), status: 'idle' });
  }
  return job;
}
