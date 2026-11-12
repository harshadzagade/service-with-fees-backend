import { Router, RequestHandler } from 'express';
import { authenticateToken, AuthenticatedRequest } from '../middleware/auth';
import { backupStateDirectory, listBackupJobs, loadBackupSettings, queueBackup, readBackupJson, saveBackupSettings, validateBackupSettings } from '../utils/backupSettings';
import { checkBackupDestination } from '../utils/backupEngine';
import { promises as fs } from 'fs';
import * as path from 'path';

const defaultServices = { loadBackupSettings, listBackupJobs, queueBackup, readBackupJson, saveBackupSettings,
  checkBackupDestination, backupStateDirectory };

export function createBackupsRouter(authenticate: RequestHandler = authenticateToken, services = defaultServices) {
  const router = Router();
  router.use(authenticate, (req: AuthenticatedRequest, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.user?.role !== 'SUPERADMIN') return res.status(403).json({ error: 'Only superadmins can manage backups.' });
    next();
  });
  router.get('/', async (req, res) => {
    try {
      const [saved, jobs, worker] = await Promise.all([services.loadBackupSettings(), services.listBackupJobs(), services.readBackupJson('worker.json')]);
      const passwordConfigured = await fs.stat(path.join(services.backupStateDirectory(), 'repository-password')).then(() => true).catch(() => false);
      const checkedAt = (worker as { checkedAt?: string } | null)?.checkedAt;
      const workerRecent = !!checkedAt && Date.now() - Date.parse(checkedAt) < 5 * 60000;
      res.json({ ...saved, jobs: jobs.slice(0, 30), worker, workerRecent, passwordConfigured, timezone: 'Asia/Kolkata', platform: process.platform });
    } catch { res.status(500).json({ error: 'Unable to read backup settings.' }); }
  });
  router.put('/settings', async (req, res) => {
    try {
      const settings = validateBackupSettings(req.body);
      if (settings.enabled) await services.checkBackupDestination(settings);
      const saved = await services.saveBackupSettings(settings);
      res.json(saved);
    } catch (error: any) { res.status(400).json({ error: error.errors?.[0]?.message || error.message || 'Unable to save backup settings.' }); }
  });
  router.post('/test', async (req, res) => {
    try { res.json(await services.checkBackupDestination(validateBackupSettings(req.body))); }
    catch (error: any) { res.status(400).json({ error: error.errors?.[0]?.message || error.message || 'Destination test failed.' }); }
  });
  router.post('/run', async (req: AuthenticatedRequest, res) => {
    try {
      const saved = await services.loadBackupSettings();
      const jobs = await services.listBackupJobs();
      if (jobs.some((job) => ['queued', 'running'].includes(job.status))) return res.status(409).json({ error: 'A backup is already queued or running.' });
      await services.checkBackupDestination(saved.settings);
      const job = await services.queueBackup('manual', req.user!.id, saved.settings);
      res.status(202).json({ job, message: 'Backup queued. The Ubuntu backup worker will pick it up on its next tick.' });
    } catch (error: any) { res.status(400).json({ error: error.message || 'Unable to queue backup.' }); }
  });
  return router;
}

export default createBackupsRouter();
