const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { PDFDocument } = require('pdf-lib');
const { startFakeScanner } = require('./fakeScanner.cjs');
process.env.JWT_SECRET = 'test-only-registrar-security-secret-123456789abcdef';
const { requireJwtSecret, JWT_SECRET, JWT_ISSUER, ADMIN_AUDIENCE } = require('../dist/config/security');
const { createAuthenticateToken } = require('../dist/middleware/auth');
const { createDocumentsRouter, blockPublicDocuments } = require('../dist/routes/documents');
const { approveDocument, loadApprovedDocument, localDocumentName } = require('../dist/utils/documentStore');
const { scanExistingDocuments } = require('../dist/utils/scanExistingDocuments');

test('rejects missing/weak JWT configuration before starting the server', () => {
  for (const value of ['', 'short', 'met_registrar_jwt_secret_key_2026_xyz', 'your_secure_secret_passphrase_extended']) {
    assert.throws(() => requireJwtSecret(value), /JWT_SECRET must be configured/);
  }
  assert.equal(requireJwtSecret(JWT_SECRET), JWT_SECRET);
  const child = spawnSync(process.execPath, ['dist/index.js'], {
    cwd: path.resolve(__dirname, '..'), env: { ...process.env, JWT_SECRET: '', NODE_ENV: 'production' }, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(child.status, 1);
  assert.match(child.stderr, /JWT_SECRET must be configured/);
  assert.doesNotMatch(child.stdout, /Listening on/);
});

test('document authorization and existing-file security lifecycle', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'registrar-private-'));
  process.env.UPLOAD_DIR = path.join(directory, 'uploads');
  await fs.mkdir(process.env.UPLOAD_DIR);
  const scanner = await startFakeScanner();
  process.env.CLAMAV_PORT = String(scanner.port);
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const bytes = Buffer.from(await pdf.save());
  await fs.writeFile(path.join(process.env.UPLOAD_DIR, 'legacy.pdf'), bytes);
  const document = { id: 'doc-1', fileName: 'Student marksheet.pdf', s3Url: 'https://old-domain.example/uploads/legacy.pdf' };
  const users = {
    own: { id: 'own', email: 'own@example.invalid', role: 'INSTITUTE_ADMIN', instituteId: 'institute-a' },
    other: { id: 'other', email: 'other@example.invalid', role: 'INSTITUTE_ADMIN', instituteId: 'institute-b' },
    super: { id: 'super', email: 'super@example.invalid', role: 'SUPERADMIN', instituteId: null },
    accountant: { id: 'accountant', email: 'accountant@example.invalid', role: 'ACCOUNTANT', instituteId: 'institute-a' },
    unassigned: { id: 'unassigned', email: 'unassigned@example.invalid', role: 'INSTITUTE_ADMIN', instituteId: null },
  };
  const database = {
    user: { findUnique: async ({ where }) => users[where.id] || null },
    document: { findFirst: async ({ where }) => where.id === document.id
      && (!where.application || where.application.service.instituteId === 'institute-a') ? document : null },
  };
  const app = express();
  app.use('/uploads', blockPublicDocuments);
  app.use('/api/admin/documents', createDocumentsRouter(database, createAuthenticateToken(database)));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const token = (id, options = {}, key = JWT_SECRET) => jwt.sign({ id, role: 'SUPERADMIN' }, key,
    { expiresIn: '1h', issuer: JWT_ISSUER, audience: ADMIN_AUDIENCE, ...options });
  const download = (value) => fetch(`${origin}/api/admin/documents/doc-1/download`, {
    headers: value ? { Authorization: `Bearer ${value}` } : {},
  });
  try {
    await t.test('old URLs are blocked; old files require scanning even for administrators', async () => {
      assert.equal((await fetch(`${origin}/uploads/legacy.pdf`)).status, 403);
      assert.equal((await download(token('own'))).status, 423);
    });
    await t.test('scans existing documents and preserves rejected originals for review', async () => {
      await fs.writeFile(path.join(process.env.UPLOAD_DIR, 'disguised.pdf'), 'MZ invalid executable');
      const report = await scanExistingDocuments();
      assert.equal(report.results.find((entry) => entry.file === 'legacy.pdf').status, 'approved');
      assert.equal(report.results.find((entry) => entry.file === 'disguised.pdf').status, 'blocked');
      assert.equal(await fs.readFile(path.join(process.env.UPLOAD_DIR, 'disguised.pdf'), 'utf8'), 'MZ invalid executable');
      await assert.rejects(loadApprovedDocument('disguised.pdf'));
      assert.equal(JSON.parse(await fs.readFile(report.reportPath, 'utf8')).results.length, 2);
    });
    await t.test('allows own institute and superadmin, denies other institutes and accountant', async () => {
      for (const id of ['own', 'super']) {
        const result = await download(token(id));
        assert.equal(result.status, 200);
        assert.match(result.headers.get('cache-control'), /no-store/);
        assert.equal(result.headers.get('x-content-type-options'), 'nosniff');
        assert.match(result.headers.get('content-disposition'), /attachment/);
        assert.deepEqual(Buffer.from(await result.arrayBuffer()), bytes);
      }
      assert.equal((await download(token('other'))).status, 404);
      // Token claims say SUPERADMIN, but the current database role is authoritative.
      assert.equal((await download(token('accountant'))).status, 403);
      assert.equal((await download(token('unassigned'))).status, 403);
      assert.equal((await download(token('deleted'))).status, 401);
    });
    await t.test('rejects anonymous, forged, expired, wrong-audience and wrong-algorithm tokens', async () => {
      for (const value of [undefined, 'invalid', token('own', {}, 'another-secret-12345678901234567890'),
        token('own', { expiresIn: -1 }), token('own', { audience: 'registrar-upload' }), token('own', { algorithm: 'HS384' }),
        jwt.sign({ id: 'own' }, JWT_SECRET, { issuer: JWT_ISSUER, audience: ADMIN_AUDIENCE })]) {
        assert.equal((await download(value)).status, 401);
      }
    });
    await t.test('blocks modified approved files until they are scanned again', async () => {
      await fs.appendFile(path.join(process.env.UPLOAD_DIR, 'legacy.pdf'), '\nchanged');
      assert.equal((await download(token('own'))).status, 423);
      await fs.writeFile(path.join(process.env.UPLOAD_DIR, 'legacy.pdf'), bytes);
      await approveDocument('legacy.pdf', bytes, 'application/pdf');
    });
    await t.test('scanner detection revokes approval without deleting existing documents', async () => {
      scanner.onScan = (received) => { scanner.mode = received.equals(bytes) ? 'infected' : 'clean'; };
      await scanExistingDocuments();
      assert.equal((await download(token('own'))).status, 423);
      assert.deepEqual(await fs.readFile(path.join(process.env.UPLOAD_DIR, 'legacy.pdf')), bytes);
      scanner.onScan = null;
      scanner.mode = 'error';
      await assert.rejects(scanExistingDocuments(), /scanning is temporarily unavailable/);
    });
    await t.test('rejects path escapes in stored document locations', () => {
      for (const value of ['/uploads/..%2Fsecret.pdf', '/uploads/a%5Cb.pdf', '/uploads/%00.pdf', 'https://example.invalid/other.pdf']) {
        assert.throws(() => localDocumentName(value));
      }
    });
  } finally {
    await scanner.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    delete process.env.UPLOAD_DIR;
    delete process.env.CLAMAV_PORT;
    await fs.rm(directory, { recursive: true, force: true });
  }
});
