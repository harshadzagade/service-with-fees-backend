const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
process.env.JWT_SECRET = 'test-only-availability-secret-12345678901234567890';
const { changeServiceAvailability } = require('../dist/utils/serviceAvailability');
const { createServiceStatusRouter } = require('../dist/routes/serviceStatus');
const { createPublicRouter } = require('../dist/routes/public');

function databaseFixture() {
  const institutes = { one: { id: 'one', status: 'ACTIVE', payuMerchantKey: 'MOCK_KEY_ONE', payuSalt: 'test' },
    two: { id: 'two', status: 'ACTIVE' } };
  const service = (id, instituteId, isActive) => ({ id, instituteId, isActive, name: id, formSchema: [],
    feeCalculationType: 'FIXED', basePrice: 100, additionalPrice: 0, gstRate: 18, isGstExempt: true,
    includedQuantity: 1, institute: { name: instituteId } });
  let state = { services: [service('active', 'one', true), service('inactive', 'one', false), service('other', 'two', true)],
    audits: [], applications: [] };
  const db = {
    institutes, get state() { return state; }, failAudit: false,
    institute: { findUnique: async ({ where }) => institutes[where.id] },
    programme: { findUnique: async ({ where }) => where.id === 'programme' ? { id: 'programme', instituteId: 'one' } : null },
    service: { findMany: async ({ where }) => state.services.filter((row) => row.instituteId === where.instituteId
      && (!where.id || where.id.in.includes(row.id)) && row.isActive === where.isActive
      && (!where.institute || institutes[row.instituteId].status === where.institute.status)) },
    application: { create: async ({ data }) => { const created = { id: `app-${state.applications.length}`, ...data }; state.applications.push(created); return created; } },
    async $transaction(work) {
      const draft = structuredClone(state);
      const result = await work({
        service: {
          findFirst: async ({ where }) => draft.services.find((row) => row.id === where.id
            && (!where.instituteId || row.instituteId === where.instituteId)),
          update: async ({ where, data }) => {
            draft.services = draft.services.map((row) => row.id === where.id ? { ...row, ...data } : row);
            return draft.services.find((row) => row.id === where.id);
          },
        },
        auditLog: { create: async ({ data }) => { if (db.failAudit) throw new Error('Audit failed'); draft.audits.push(data); return data; } },
      });
      state = draft;
      return result;
    },
  };
  return db;
}

const admin = { id: 'admin', name: 'Admin', email: 'admin@example.invalid', role: 'INSTITUTE_ADMIN', instituteId: 'one' };

test('service status changes are scoped, auditable and preserve all existing rows', async () => {
  const db = databaseFixture();
  db.state.applications.push({ id: 'paid', serviceId: 'active', status: 'FULFILLED' });
  await changeServiceAvailability(db, admin, 'active', false);
  assert.equal(db.state.services.find((row) => row.id === 'active').isActive, false);
  assert.equal(db.state.services.find((row) => row.id === 'other').isActive, true);
  assert.equal(db.state.applications[0].status, 'FULFILLED');
  assert.equal(db.state.services.length, 3);
  assert.equal(db.state.audits[0].action, 'DEACTIVATE_SERVICE');
  await changeServiceAvailability(db, admin, 'active', false);
  assert.equal(db.state.audits.length, 1);
  await changeServiceAvailability(db, admin, 'active', true);
  assert.equal(db.state.audits[1].action, 'ACTIVATE_SERVICE');
});

test('other institutes, accountants, unassigned admins and invalid status values are rejected', async () => {
  const db = databaseFixture();
  await assert.rejects(changeServiceAvailability(db, admin, 'other', false), (error) => error.status === 404);
  for (const actor of [{ ...admin, role: 'ACCOUNTANT' }, { ...admin, instituteId: undefined }]) {
    await assert.rejects(changeServiceAvailability(db, actor, 'active', false), (error) => error.status === 403);
  }
  for (const value of ['false', null, undefined, 0]) {
    await assert.rejects(changeServiceAvailability(db, admin, 'active', value), (error) => error.status === 400);
  }
  await changeServiceAvailability(db, { ...admin, role: 'SUPERADMIN' }, 'other', false);
  assert.equal(db.state.services.find((row) => row.id === 'other').isActive, false);
});

test('audit failure rolls back a status change', async () => {
  const db = databaseFixture(); db.failAudit = true;
  await assert.rejects(changeServiceAvailability(db, admin, 'active', false), /Audit failed/);
  assert.equal(db.state.services.find((row) => row.id === 'active').isActive, true);
});

test('public service list and checkout enforce availability including stale and mixed carts', async () => {
  const db = databaseFixture();
  const app = express(); app.use(express.json());
  app.use('/api/public', createPublicRouter(db));
  app.use('/api/admin/services', createServiceStatusRouter(db, (req, res, next) => { req.user = admin; next(); }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const available = () => fetch(`${origin}/api/public/institutes/one/services`).then((response) => response.json());
  const checkout = (ids) => fetch(`${origin}/api/public/checkout`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ studentEmail: 'test@example.invalid', studentName: 'Test', studentPhone: '1234567890', studentRollNo: '1',
      instituteId: 'one', programmeId: 'programme', cart: ids.map((serviceId) => ({ serviceId, submittedData: {}, files: [] })) }) });
  const toggle = (id, isActive) => fetch(`${origin}/api/admin/services/${id}/status`, { method: 'PUT',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ isActive }) });
  try {
    assert.deepEqual((await available()).map((row) => row.id), ['active']);
    assert.equal((await checkout(['active', 'inactive'])).status, 400);
    assert.equal(db.state.applications.length, 0);
    assert.equal((await toggle('active', false)).status, 200);
    assert.deepEqual(await available(), []);
    assert.equal((await checkout(['active'])).status, 400);
    assert.equal(db.state.applications.length, 0);
    assert.equal((await toggle('active', true)).status, 200);
    assert.equal((await checkout(['active'])).status, 200);
    assert.equal(db.state.applications.length, 1);
    db.institutes.one.status = 'INACTIVE';
    assert.deepEqual(await available(), []);
    assert.equal((await checkout(['active'])).status, 400);
    assert.equal(db.state.applications.length, 1);
  } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
});
