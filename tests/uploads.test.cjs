const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { PDFDocument } = require('pdf-lib');
const { startFakeScanner } = require('./fakeScanner.cjs');
process.env.JWT_SECRET = 'test-only-secret-32-bytes-registrar-uploads-123456789';
const { createDocumentsRouter, blockPublicDocuments } = require('../dist/routes/documents');
const { verifyUploadClaim } = require('../dist/utils/documentStore');

// Uploads always use the server disk, even if obsolete cloud settings remain.
process.env.AWS_ACCESS_KEY_ID = 'unused';
process.env.AWS_SECRET_ACCESS_KEY = 'unused';
process.env.AWS_S3_BUCKET = 'unused';
delete process.env.BACKEND_URL;
const uploadsRouter = require('../dist/routes/uploads').default;
const publicRouter = require('../dist/routes/public').default;
// Prisma initialization also loads .env; isolate public-origin tests after all router imports.
delete process.env.BACKEND_URL;

test('document upload HTTP flow and validation', async (t) => {
  const scanner = await startFakeScanner();
  process.env.CLAMAV_PORT = String(scanner.port);
  process.env.CLAMAV_TIMEOUT_MS = '2000';
  const originalCwd = process.cwd();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'registrar-uploads-'));
  const previousUploadDir = process.env.UPLOAD_DIR;
  process.env.UPLOAD_DIR = path.join(directory, 'persistent-documents');
  process.chdir(directory);
  const app = express();
  app.set('trust proxy', 1);
  app.use('/api/public', uploadsRouter);
  app.use(express.json());
  app.use('/api/public', publicRouter);
  app.use('/uploads', blockPublicDocuments);
  const documents = new Map();
  app.use('/api/admin/documents', createDocumentsRouter({ document: {
    findFirst: async ({ where }) => documents.get(where.id),
  } }, (req, res, next) => {
    req.user = { id: 'test-admin', role: 'SUPERADMIN', email: 'test@example.invalid' };
    next();
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const presign = (body, headers = {}) => fetch(`${origin}/api/public/prepare-upload`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const pdf = await PDFDocument.create();
  pdf.addPage();
  pdf.setSubject('A'.repeat(300000));
  const pdfBytes = Buffer.from(await pdf.save({ useObjectStreams: false }));
  assert.ok(pdfBytes.length > 1024 * 1024);
  const image = sharp({ create: { width: 16, height: 16, channels: 3, background: '#fff' } });
  const jpegBytes = await image.clone().jpeg().toBuffer();
  const pngBytes = await image.clone().png().toBuffer();
  const put = (name, bytes, type = 'application/pdf') => fetch(`${origin}/api/public/upload-local?fileName=${encodeURIComponent(name)}`, {
    method: 'PUT', headers: { 'Content-Type': type }, body: bytes,
  });
  const assertPrivateAndCleaned = async (name) => {
    assert.equal((await fetch(`${origin}/uploads/${name}`)).status, 403);
    assert.deepEqual(await fs.readdir(`${process.env.UPLOAD_DIR}.quarantine`), []);
  };
  try {
    await t.test('PDF/JPG/PNG round trip preserves bytes, including a file above 1 MB', async () => {
      for (const [name, type, bytes] of [['marksheet #1 & final.pdf', 'application/pdf', pdfBytes], ['photo.jpg', 'image/jpeg', jpegBytes], ['scan.png', 'image/png', pngBytes]]) {
        const response = await presign({ fileName: name, fileType: type, fileSize: bytes.length });
        assert.equal(response.status, 200);
        const data = await response.json();
        assert.equal(data.storage, 'local');
        assert.equal(new URL(data.uploadUrl).origin, origin);
        const result = await fetch(data.uploadUrl, { method: 'PUT', headers: { 'Content-Type': type }, body: bytes });
        assert.equal(result.status, 200);
        const uploadResponse = await result.json();
        assert.equal(typeof uploadResponse.uploadToken, 'string');
        await verifyUploadClaim(data.fileUrl, type, uploadResponse.uploadToken);
        await assert.rejects(verifyUploadClaim(data.fileUrl, type, undefined), /upload is missing/);
        await assert.rejects(verifyUploadClaim(`${origin}/uploads/another.pdf`, type, uploadResponse.uploadToken), /upload is missing/);
        documents.set(name, { id: name, fileName: name, s3Url: data.fileUrl });
        assert.equal((await fetch(data.fileUrl)).status, 403);
        const downloaded = await fetch(`${origin}/api/admin/documents/${encodeURIComponent(name)}/download`);
        assert.equal(downloaded.status, 200);
        assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), bytes);
        assert.deepEqual(scanner.scanned.at(-1), bytes);
        const storedName = new URL(data.uploadUrl).searchParams.get('fileName');
        assert.deepEqual(await fs.readFile(path.join(process.env.UPLOAD_DIR, storedName)), bytes);
        const overwrite = await fetch(data.uploadUrl, { method: 'PUT', headers: { 'Content-Type': type }, body: bytes });
        assert.equal(overwrite.status, 409);
      }
    });
    await t.test('keeps uploads private while the scanner is running', async () => {
      scanner.onScan = async () => {
        assert.equal((await fetch(`${origin}/uploads/pending.pdf`)).status, 403);
        assert.equal((await fs.readdir(`${process.env.UPLOAD_DIR}.quarantine`)).length, 1);
      };
      assert.equal((await put('pending.pdf', pdfBytes)).status, 200);
      scanner.onScan = null;
      assert.deepEqual(await fs.readdir(`${process.env.UPLOAD_DIR}.quarantine`), []);
    });
    await t.test('rejects disguised, corrupted and mismatched documents', async () => {
      for (const [name, bytes, type] of [
        ['fake.pdf', Buffer.from('MZ executable renamed to PDF'), 'application/pdf'],
        ['broken.pdf', Buffer.from('%PDF-1.7\ninvalid\n%%EOF'), 'application/pdf'],
        ['broken.png', pngBytes.subarray(0, 24), 'image/png'],
        ['mismatch.jpg', pngBytes, 'image/jpeg'],
        ['mismatch.pdf', jpegBytes, 'application/pdf'],
        ['text.png', Buffer.from('plain text'), 'image/png'],
      ]) {
        const result = await put(name, bytes, type);
        assert.equal(result.status, 422, name);
        assert.match((await result.json()).error, /invalid/);
        await assertPrivateAndCleaned(name);
      }
    });
    await t.test('rejects malware and removes quarantine files', async () => {
      scanner.mode = 'infected';
      const result = await put('infected.pdf', pdfBytes);
      assert.equal(result.status, 422);
      assert.match((await result.json()).error, /malware/);
      await assertPrivateAndCleaned('infected.pdf');
      scanner.mode = 'clean';
    });
    await t.test('fails closed on scanner errors, malformed replies, disconnects and timeouts', async () => {
      process.env.CLAMAV_TIMEOUT_MS = '100';
      for (const mode of ['error', 'malformed', 'incomplete', 'disconnect', 'timeout']) {
        scanner.mode = mode;
        const result = await put(`scanner-${mode}.pdf`, pdfBytes);
        assert.equal(result.status, 503, mode);
        assert.match((await result.json()).error, /scanning is temporarily unavailable/);
        await assertPrivateAndCleaned(`scanner-${mode}.pdf`);
      }
      process.env.CLAMAV_TIMEOUT_MS = '2000';
      scanner.mode = 'fragmented';
      assert.equal((await put('fragmented.pdf', pdfBytes)).status, 200);
      scanner.mode = 'clean';
    });
    await t.test('uses the public HTTPS origin and explicit BACKEND_URL', async () => {
      const body = { fileName: 'test.pdf', fileType: 'application/pdf', fileSize: 10 };
      const forwarded = await (await presign(body, { 'X-Forwarded-Proto': 'https' })).json();
      assert.ok(forwarded.uploadUrl.startsWith(`https://127.0.0.1:${server.address().port}/`));
      process.env.BACKEND_URL = 'https://academicservices.met.edu/';
      const configured = await (await presign(body)).json();
      assert.ok(configured.uploadUrl.startsWith('https://academicservices.met.edu/api/'));
      assert.ok(configured.fileUrl.startsWith('https://academicservices.met.edu/uploads/'));
      delete process.env.BACKEND_URL;
    });
    await t.test('bounds concurrent checks and recovers after uploads finish', async () => {
      scanner.delay = 200;
      const responses = await Promise.all([0, 1, 2].map((index) => put(`concurrent-${index}.pdf`, pdfBytes)));
      assert.deepEqual(responses.map((response) => response.status).sort(), [200, 200, 503]);
      scanner.delay = 0;
      assert.equal((await put('after-busy.pdf', pdfBytes)).status, 200);
      assert.deepEqual(await fs.readdir(`${process.env.UPLOAD_DIR}.quarantine`), []);
    });
    await t.test('rejects invalid metadata and file sizes', async () => {
      for (const body of [ {}, { fileName: 123, fileType: 'application/pdf' },
        { fileName: 'test.html', fileType: 'text/html' },
        { fileName: 'test.pdf', fileType: 'image/png' },
        { fileName: 'test.pdf', fileType: 'application/pdf', fileSize: 0 },
        { fileName: 'test.pdf', fileType: 'application/pdf', fileSize: 10485761 } ]) {
        assert.equal((await presign(body)).status, 400);
      }
    });
    await t.test('checkout rejects a copied filename without proof of a successful upload', async () => {
      const response = await fetch(`${origin}/api/public/checkout`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ studentEmail: 'test@example.invalid', studentName: 'Test', studentPhone: '1234567890',
          studentRollNo: '123', instituteId: 'test', programmeId: 'test',
          cart: [{ serviceId: 'test', submittedData: {}, files: [{ fileName: 'other.pdf',
            fileType: 'application/pdf', s3Url: `${origin}/uploads/other.pdf` }] }] }),
      });
      assert.equal(response.status, 400);
      assert.match((await response.json()).error, /upload is missing/);
    });
    await t.test('rejects traversal, empty files and bodies above 10 MB', async () => {
      const put = (name, body) => fetch(`${origin}/api/public/upload-local?fileName=${encodeURIComponent(name)}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/pdf' }, body,
      });
      assert.equal((await put('../escape.pdf', 'data')).status, 400);
      assert.equal((await put('empty.pdf', '')).status, 400);
      const oversized = await put('large.pdf', Buffer.alloc(10485761));
      assert.equal(oversized.status, 413);
      assert.match((await oversized.json()).error, /10 MB/);
      await assert.rejects(fs.stat(path.join(process.env.UPLOAD_DIR, 'large.pdf')), { code: 'ENOENT' });
    });
    await t.test('rejects uploads when the scanner is not running', async () => {
      await scanner.close();
      const result = await put('offline.pdf', pdfBytes);
      assert.equal(result.status, 503);
      assert.match((await result.json()).error, /scanning is temporarily unavailable/);
      await assertPrivateAndCleaned('offline.pdf');
    });
  } finally {
    await scanner.close();
    delete process.env.CLAMAV_PORT;
    delete process.env.CLAMAV_TIMEOUT_MS;
    delete process.env.BACKEND_URL;
    if (previousUploadDir === undefined) delete process.env.UPLOAD_DIR;
    else process.env.UPLOAD_DIR = previousUploadDir;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    process.chdir(originalCwd);
    await fs.rm(directory, { recursive: true, force: true });
  }
});
