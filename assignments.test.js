const { after, before, beforeEach, test } = require('node:test');
const { randomUUID } = require('node:crypto');
const assert = require('node:assert/strict');
const { MongoClient } = require('mongodb');
const Roles = require('./index');

const client = new MongoClient(process.env.ROLES_TEST_MONGODB_URI || 'mongodb://127.0.0.1:27017');
const db = client.db(`roles_test_${randomUUID()}`);
const assignments = db.collection('role-assignment');
const roles = new Roles(db);
const assignment = (extra = {}) => ({
  user: { _id: 'alice', email: 'private@example.test' },
  role: { _id: 'writer', notes: 'internal only' },
  inheritedRoles: [{ _id: 'writer' }, { _id: 'reader' }],
  scope: 'workspace-a',
  ...extra,
});

before(async () => {
  await client.connect();
  await db.collection('roles').insertMany([
    { _id: 'writer', children: [{ _id: 'reader' }] },
    { _id: 'reader', children: [{ _id: 'viewer' }] },
    { _id: 'viewer' },
  ]);
  await db.createCollection('role-assignment');
});

beforeEach(async () => assignments.deleteMany({}));
after(async () => {
  try {
    await db.dropDatabase();
  } finally {
    await client.close();
  }
});

test('returns only user, exact scope and normalized role names in one primary read', async (t) => {
  await assignments.insertMany([
    assignment(),
    assignment({ scope: 'workspace-b', role: ['reviewer', { _id: 'operator' }], inheritedRoles: ['viewer'], roles: ['reader'] }),
    assignment({ scope: 'unrelated' }),
    assignment({ user: { _id: 'bob' }, role: 'guest', inheritedRoles: [] }),
    assignment({ scope: null, role: 'global-admin', inheritedRoles: [] }),
    { user: { _id: 'alice' }, role: 'missing-scope' },
  ]);
  const find = t.mock.method(roles.roleAssignmentCollection, 'find');
  const result = await roles.getActiveRoleAssignmentsAsync({
    scopes: ['workspace-a', 'workspace-b', 'workspace-a'], userIds: ['alice'],
  });
  assert.equal(find.mock.callCount(), 1);
  assert.equal(find.mock.calls[0].arguments[1].readPreference, 'primary');
  assert.deepEqual(result.sort((a, b) => a.scope.localeCompare(b.scope)), [
    { userId: 'alice', scope: 'workspace-a', roles: ['writer', 'reader'] },
    { userId: 'alice', scope: 'workspace-b', roles: ['reviewer', 'operator', 'viewer', 'reader'] },
  ]);
  assert.deepEqual(await roles.getActiveRoleAssignmentsAsync({ scopes: [null] }), [
    { userId: 'alice', scope: null, roles: ['global-admin'] },
  ]);
  assert.deepEqual((await roles.getActiveRoleAssignmentsAsync({ scopes: ['workspace-a'] }))
    .map((row) => row.userId).sort(), ['alice', 'bob']);
  assert.equal(await roles.userIsInRoleAsync('alice', 'reader', 'workspace-a'), true);
});

test('ignores retired, pending, malformed and incomplete grants without losing legacy active rows', async () => {
  await assignments.insertMany([
    ...[
      { accepted: false }, { revokedAt: new Date() }, { deletedAt: new Date() },
      { status: 'pending' }, { status: 'unrecognized' }, { visibility: 'deleted' },
      { disabled: true }, { active: false }, { active: [true, false] },
      { scope: ['workspace-a'] }, { user: { _id: ['alice'] } }, { user: {} },
      { role: null, roles: [null, 5, ''], inheritedRoles: [] },
      { role: null, roles: 'administrator', inheritedRoles: 'owner' },
    ].map(assignment),
    { scope: 'workspace-a', user: { _id: 'alice' }, role: 'legacy' },
    assignment({ user: { _id: 'bob' }, accepted: true, status: 'verified', visibility: 'private' }),
  ]);
  const grants = await roles.getActiveRoleAssignmentsAsync({ scopes: ['workspace-a'] });
  assert.deepEqual(grants.sort((a, b) => a.userId.localeCompare(b.userId)), [
    { scope: 'workspace-a', userId: 'alice', roles: ['legacy'] },
    { scope: 'workspace-a', userId: 'bob', roles: ['writer', 'reader'] },
  ]);
});

test('empty batches never widen the query and malformed selectors are rejected before reading', async (t) => {
  const find = t.mock.method(roles.roleAssignmentCollection, 'find');
  assert.deepEqual(await roles.getActiveRoleAssignmentsAsync({ scopes: [] }), []);
  assert.deepEqual(await roles.getActiveRoleAssignmentsAsync({ scopes: ['workspace-a'], userIds: [] }), []);
  for (const options of [
    {}, { scopes: 'workspace-a' }, { scopes: [{ $ne: null }] }, { scopes: [' '] },
    { scopes: ['workspace-a'], userIds: null }, { scopes: ['workspace-a'], userIds: [42] },
    { scopes: ['workspace-a'], userIds: [''] },
  ]) await assert.rejects(roles.getActiveRoleAssignmentsAsync(options));
  assert.equal(find.mock.callCount(), 0);
});

test('assignments, inherited roles, reads and scope removal participate in caller transactions', async (t) => {
  const hello = await db.command({ hello: 1 });
  if (!hello.setName && hello.msg !== 'isdbgrid') return t.skip('Transactions require a replica set or mongos');
  const scopes = ['workspace-a'];
  await client.withSession(async (session) => {
    session.startTransaction();
    await db.collection('roles').updateOne({ _id: 'reader' }, { $set: { children: [] } }, { session });
    await roles.addUsersToRolesAsync('alice', 'writer', { scope: scopes[0], session });
    await roles.addUsersToRolesAsync('alice', 'writer', { scope: scopes[0], session });
    assert.deepEqual(await roles.getActiveRoleAssignmentsAsync({ scopes }), []);
    assert.deepEqual(await roles.getActiveRoleAssignmentsAsync({ scopes, session }), [
      { userId: 'alice', scope: scopes[0], roles: ['writer', 'reader'] },
    ]);
    await session.abortTransaction();
    assert.equal(await assignments.countDocuments(), 0);

    await assignments.insertOne(assignment());
    session.startTransaction();
    await roles.removeScopeAsync(scopes[0], { session });
    assert.deepEqual(await roles.getActiveRoleAssignmentsAsync({ scopes, session }), []);
    assert.equal(await assignments.countDocuments(), 1);
    await session.abortTransaction();
    assert.equal(await assignments.countDocuments(), 1);
  });
});
