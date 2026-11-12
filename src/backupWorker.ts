import 'dotenv/config';
import { runBackupTick } from './utils/backupScheduler';
import { backupStateDirectory } from './utils/backupSettings';
import { promises as fs } from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';

if (process.platform !== 'linux') {
  console.error('The backup worker must run on Ubuntu, using the provided systemd service and flock lock.');
  process.exitCode = 1;
} else if (process.argv.includes('--locked-worker')) {
  runBackupTick().then((job) => {
    if (job?.status === 'failed') process.exitCode = 1;
  }).catch(() => {
    console.error('Backup worker could not complete. Check the private state directory and backup settings.');
    process.exitCode = 1;
  });
} else {
  // Every normal entry point, including npm run backup:worker, takes the same OS lock.
  fs.mkdir(backupStateDirectory(), { recursive: true, mode: 0o700 }).then(() => {
    const child = spawn('/usr/bin/flock', ['-n', '-E', '75', path.join(backupStateDirectory(), 'worker.lock'),
      process.execPath, __filename, '--locked-worker'], { shell: false, stdio: 'inherit' });
    child.on('error', () => { console.error('Backup worker requires the Ubuntu flock utility.'); process.exitCode = 1; });
    child.on('close', (code) => { process.exitCode = code === 75 ? 0 : (code ?? 1); });
  }).catch(() => { console.error('Backup state directory is not writable.'); process.exitCode = 1; });
}
