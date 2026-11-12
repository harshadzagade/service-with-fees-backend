const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const crypto = require('node:crypto');
const { recordSuccessfulPayment, recordFailedPayment } = require('../dist/utils/paymentProcessor');
const { createPaymentsRouter } = require('../dist/routes/payments');

// A transactional store verifies commit/rollback and retry behavior without touching production data.
function paymentDatabase() {
  let state = {
    applications: [
      { id: 'a', payuTxnId: 'txn', status: 'PENDING', totalAmount: '100.10', studentEmail: 'student@example.invalid', studentName: 'Student',
        service: { institute: { code: 'MET', payuMerchantKey: 'real-test-key', payuSalt: 'test-salt' } } },
      { id: 'b', payuTxnId: 'txn', status: 'PENDING', totalAmount: '20.20', studentEmail: 'student@example.invalid', studentName: 'Student',
        service: { institute: { code: 'MET', payuMerchantKey: 'real-test-key', payuSalt: 'test-salt' } } },
    ], logs: {}, audits: [],
  };
  let version = 0;
  const database = {
    get state() { return state; },
    failAt: null, conflicts: [], attempts: 0,
    application: { findFirst: async ({ where }) => state.applications.find((app) => app.payuTxnId === where.payuTxnId) || null },
    async $transaction(work, options) {
      assert.equal(options.isolationLevel, 'Serializable');
      database.attempts++;
      if (database.conflicts.length) throw Object.assign(new Error('Conflict'), { code: database.conflicts.shift() });
      const initialVersion = version;
      const draft = JSON.parse(JSON.stringify(state));
      const fail = (step) => { if (database.failAt === step) throw new Error(`Failure at ${step}`); };
      const tx = {
        application: {
          findMany: async ({ where }) => draft.applications.filter((app) => app.payuTxnId === where.payuTxnId),
          updateMany: async ({ where, data }) => {
            let count = 0;
            for (const app of draft.applications) if (app.payuTxnId === where.payuTxnId && app.status === where.status) {
              app.status = data.status; count++;
            }
            fail('application');
            return { count };
          },
        },
        paymentLog: {
          findUnique: async ({ where }) => draft.logs[where.payuTxnId] || null,
          create: async ({ data }) => {
            if (draft.logs[data.payuTxnId]) throw Object.assign(new Error('Duplicate'), { code: 'P2002' });
            draft.logs[data.payuTxnId] = data; fail('payment'); return data;
          },
          upsert: async ({ where, create, update }) => {
            draft.logs[where.payuTxnId] = draft.logs[where.payuTxnId]
              ? { ...draft.logs[where.payuTxnId], ...update } : create;
            fail('payment');
            return draft.logs[where.payuTxnId];
          },
        },
        auditLog: { create: async ({ data }) => { draft.audits.push(data); fail('audit'); return data; } },
      };
      const result = await work(tx);
      fail('commit');
      if (version !== initialVersion) throw Object.assign(new Error('Serialization conflict'), { code: 'P2034' });
      state = JSON.parse(JSON.stringify(draft));
      version++;
      return result;
    },
  };
  return database;
}

test('payment log, applications and audit all roll back on a failure', async () => {
  for (const step of ['application', 'payment', 'audit', 'commit']) {
    const db = paymentDatabase();
    const original = JSON.stringify(db.state);
    db.failAt = step;
    await assert.rejects(recordSuccessfulPayment(db, 'txn', '120.30', {}), /Failure at/);
    assert.equal(JSON.stringify(db.state), original);
  }
});

test('success commits once and duplicate callbacks preserve fulfilled applications', async () => {
  const db = paymentDatabase();
  assert.equal((await recordSuccessfulPayment(db, 'txn', '120.30', {})).changed, true);
  db.state.applications[0].status = 'FULFILLED';
  assert.equal((await recordSuccessfulPayment(db, 'txn', '120.30', {})).changed, false);
  assert.equal(db.state.logs.txn.status, 'SUCCESS');
  assert.equal(db.state.applications[0].status, 'FULFILLED');
  assert.equal(db.state.audits.length, 1);
});

test('verified success upgrades a failed log and late failures cannot overwrite success', async () => {
  const db = paymentDatabase();
  await recordFailedPayment(db, 'txn', '120.30', {});
  assert.equal(db.state.logs.txn.status, 'FAILED');
  await recordSuccessfulPayment(db, 'txn', '120.30', {});
  await recordFailedPayment(db, 'txn', '120.30', {});
  assert.equal(db.state.logs.txn.status, 'SUCCESS');
  assert.ok(db.state.applications.every((app) => app.status === 'SUCCESS'));
  assert.equal(db.state.audits.length, 2);
});

test('repairs a historical successful log with pending applications', async () => {
  const db = paymentDatabase();
  db.state.logs.txn = { payuTxnId: 'txn', amount: '120.30', status: 'SUCCESS' };
  assert.equal((await recordSuccessfulPayment(db, 'txn', '120.30', {})).changed, true);
  assert.ok(db.state.applications.every((app) => app.status === 'SUCCESS'));
  assert.equal(db.state.audits[0].details.repairedPendingApplications, true);
});

test('validates amounts exactly and rejects missing transactions', async () => {
  for (const amount of ['NaN', 'Infinity', '-120.30', '120.301', '1e2', '0', '120.31']) {
    const db = paymentDatabase();
    await assert.rejects(recordSuccessfulPayment(db, 'txn', amount, {}));
    assert.deepEqual(db.state.logs, {});
    assert.ok(db.state.applications.every((app) => app.status === 'PENDING'));
  }
  await assert.rejects(recordSuccessfulPayment(paymentDatabase(), 'missing', '120.30', {}), /Transaction not found/);
});

test('concurrent success callbacks commit once; serialization and uniqueness conflicts are retried', async () => {
  const db = paymentDatabase();
  const results = await Promise.all([recordSuccessfulPayment(db, 'txn', '120.30', {}), recordSuccessfulPayment(db, 'txn', '120.30', {})]);
  assert.deepEqual(results.map((result) => result.changed).sort(), [false, true]);
  assert.equal(db.state.audits.length, 1);
  const retry = paymentDatabase();
  retry.conflicts = ['P2034', 'P2002'];
  await recordSuccessfulPayment(retry, 'txn', '120.30', {});
  assert.equal(retry.attempts, 3);
  const exhausted = paymentDatabase();
  exhausted.conflicts = ['P2034', 'P2034', 'P2034', 'P2034'];
  await assert.rejects(recordSuccessfulPayment(exhausted, 'txn', '120.30', {}));
  assert.deepEqual(exhausted.state.logs, {});
});

test('HTTP callbacks bind the merchant and hash, and send email only after a committed success', async () => {
  const db = paymentDatabase();
  const emails = [];
  const app = express();
  app.use(express.json());
  app.use('/api/payments', createPaymentsRouter(db, async (message) => {
    assert.equal(db.state.logs.txn.status, 'SUCCESS');
    assert.ok(db.state.applications.every((application) => application.status !== 'PENDING'));
    emails.push(message);
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const callback = (changes = {}, endpoint = 'webhook') => {
    const payload = { key: 'real-test-key', txnid: 'txn', amount: '120.30', status: 'success',
      productinfo: 'Services', firstname: 'Student', email: 'student@example.invalid', ...changes };
    payload.hash = changes.hash || crypto.createHash('sha512').update(
      `test-salt|${payload.status}|||||||||||${payload.email}|${payload.firstname}|${payload.productinfo}|${payload.amount}|${payload.txnid}|${payload.key}`
    ).digest('hex');
    return fetch(`${origin}/api/payments/${endpoint}`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), redirect: 'manual' });
  };
  try {
    assert.equal((await callback({ key: 'MOCK_ATTACKER' })).status, 400);
    assert.equal((await callback({ hash: 'forged' })).status, 400);
    assert.equal((await callback()).status, 200);
    assert.equal((await callback({}, 'callback/success')).status, 302);
    assert.equal(emails.length, 1);
    assert.equal((await callback({ status: 'failure' }, 'callback/failure')).status, 302);
    assert.equal(db.state.logs.txn.status, 'SUCCESS');
    assert.equal((await callback({ status: 'failure' }, 'callback/success')).status, 400);
    assert.equal(emails.length, 1);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
