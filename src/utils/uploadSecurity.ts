import * as net from 'net';
import * as path from 'path';
import { Worker } from 'worker_threads';

export class UploadSecurityError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

const unavailable = () => new UploadSecurityError(503,
  'Document scanning is temporarily unavailable. Please try again.');

// INSTREAM sends bytes to the local daemon; the daemon never needs access to private files.
export async function scanDocument(bytes: Buffer): Promise<void> {
  const port = process.env.CLAMAV_PORT;
  const timeout = Number(process.env.CLAMAV_TIMEOUT_MS || 30000);
  if (!Number.isInteger(timeout) || timeout < 100 || timeout > 120000
    || (port && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535))) {
    throw unavailable();
  }
  return new Promise((resolve, reject) => {
    const socket = port
      ? net.createConnection({ host: '127.0.0.1', port: Number(port) })
      : net.createConnection({ path: process.env.CLAMAV_SOCKET || '/var/run/clamav/clamd.ctl' });
    let finished = false;
    let response = Buffer.alloc(0);
    const finish = (error?: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => finish(unavailable()), timeout);
    socket.on('error', () => finish(unavailable()));
    socket.on('close', () => finish(unavailable()));
    socket.on('connect', () => {
      const length = Buffer.alloc(4);
      length.writeUInt32BE(bytes.length);
      socket.write(Buffer.concat([Buffer.from('zINSTREAM\0'), length, bytes, Buffer.alloc(4)]));
    });
    socket.on('data', (chunk: Buffer) => {
      response = Buffer.concat([response, chunk]);
      if (response.length > 4096) return finish(unavailable());
      const end = response.indexOf(0);
      if (end < 0) return;
      const verdict = response.subarray(0, end).toString('utf8');
      if (verdict === 'stream: OK') return finish();
      if (/^stream: .+ FOUND$/.test(verdict)) {
        return finish(new UploadSecurityError(422,
          'This document failed the malware scan. Please upload a safe document.'));
      }
      // Scanner errors, skipped scans and unknown replies must never count as clean.
      finish(unavailable());
    });
  });
}

// Parse untrusted documents off the HTTP thread with bounded memory and runtime.
export async function validateDocumentContents(bytes: Buffer, fileType: string,
  invalidMessage = 'The document is invalid, damaged, encrypted or does not match its file type. Please upload a valid PDF, JPG or PNG.'): Promise<void> {
  return new Promise((resolve, reject) => {
    const sourceMode = path.extname(__filename) === '.ts';
    const worker = new Worker(path.join(__dirname, `documentValidationWorker.${sourceMode ? 'ts' : 'js'}`), {
      workerData: { bytes, fileType },
      ...(sourceMode ? { execArgv: ['-r', 'ts-node/register'] } : {}),
      resourceLimits: { maxOldGenerationSizeMb: sourceMode ? 256 : 128, stackSizeMb: 8 },
    });
    let finished = false;
    const finish = (valid: boolean) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      void worker.terminate();
      if (valid) resolve();
      else reject(new UploadSecurityError(422, invalidMessage));
    };
    const timer = setTimeout(() => finish(false), 15000);
    worker.on('message', (result) => finish(result === true));
    worker.on('error', () => finish(false));
    worker.on('exit', () => finish(false));
  });
}
