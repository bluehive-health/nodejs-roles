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
    const history = { scope: scopes[0], userId: 'alice' };
    assert.equal(await roles.hasScopedAssignmentHistoryAsync(history), false);
    assert.equal(await roles.hasScopedAssignmentHistoryAsync({ ...history, session }), true);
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

test('direct permissions remain separate from inherited ones during a directory read', async () => {
  await assignments.insertOne(assignment());
  assert.deepEqual(await roles.getActiveRoleAssignmentsAsync({
    scopes: ['workspace-a'], userIds: ['alice'], includeAssigned: true,
  }), [{ userId: 'alice', scope: 'workspace-a', roles: ['writer', 'reader'], assigned: ['writer'] }]);
});

test('legacy checks ignore inactive rows, ambiguous users and missing or malformed scopes', async () => {
  await assignments.insertMany([
    assignment({ active: false }), assignment({ deletedAt: new Date() }), assignment({ revokedAt: new Date() }),
    assignment({ user: [{ _id: 'alice' }] }), assignment({ user: { _id: ['alice'] } }),
    assignment({ scope: ['workspace-a'] }), assignment({ scope: null, disabled: true }),
    { user: { _id: 'alice' }, role: { _id: 'reader' }, inheritedRoles: [{ _id: 'reader' }] },
  ]);
  for (const options of ['workspace-a', { anyScope: true }, null]) {
    assert.equal(await roles.userIsInRoleAsync('alice', 'reader', options), false);
    assert.deepEqual(await roles.getRolesForUserAsync('alice', options), []);
  }
  assert.deepEqual(await roles.getUsersInRoleAsync('reader', { anyScope: true }), []);
  assert.deepEqual(await roles.getScopesForUserAsync('alice'), []);
  await assignments.insertOne(assignment({ scope: null }));
  assert.deepEqual(await roles.getUsersInRoleAsync('reader', 'workspace-a'), ['alice']);
  assert.equal(await roles.userIsInRoleAsync('alice', 'reader', 'workspace-a'), true);
  assert.deepEqual(await roles.getRolesForUserAsync('alice', { scope: 'workspace-a', onlyScoped: true }), []);
});

test('replacing grants requires one exact workspace and a live transaction', async () => {
  const command = { scope: 'workspace-a', userId: 'alice', roleIds: ['viewer'] };
  await assignments.insertOne(assignment());
  for (const invalid of [
    {}, { session: {} }, { scope: null }, { scope: ['workspace-a'] }, { userId: ['alice'] },
    { roleIds: 'viewer' }, { roleIds: [''] }, { roleIds: [{ _id: 'reader' }] },
  ]) await assert.rejects(roles.replaceScopedRoleAssignmentsAsync({ ...command, ...invalid }));
  assert.equal(await assignments.countDocuments(), 1);
});

test('the exact editor selection changes atomically without touching other grants', async (t) => {
  const hello = await db.command({ hello: 1 });
  if (!hello.setName && hello.msg !== 'isdbgrid') return t.skip('Transactions require a replica set or mongos');
  const unchanged = [
    assignment({ scope: null }), assignment({ scope: 'elsewhere' }), assignment({ revokedAt: new Date() }),
    assignment({ scope: ['workspace-a'] }), assignment({ user: { _id: 'bob' } }), assignment({ user: [{ _id: 'alice' }] }),
  ];
  await assignments.insertMany([...unchanged, assignment()]);
  const original = await assignments.find().toArray();
  const selector = { scope: 'workspace-a', userId: 'alice' };
  const read = session => roles.getActiveRoleAssignmentsAsync({ scopes: ['workspace-a'], userIds: ['alice'], session });
  await client.withSession(async session => {
    session.startTransaction();
    await roles.replaceScopedRoleAssignmentsAsync({ ...selector, roleIds: ['reader', 'reader'], session });
    assert.deepEqual(await read(session), [{ ...selector, roles: ['reader'] }]);
    assert.deepEqual(await read(), [{ ...selector, roles: ['writer', 'reader'] }]);
    await session.abortTransaction();
    assert.deepEqual(await assignments.find().toArray(), original);
    await session.withTransaction(async () => {
      await roles.replaceScopedRoleAssignmentsAsync({ ...selector, roleIds: [], session });
    });
    assert.deepEqual(await read(), []);
    assert.deepEqual(await assignments.find().toArray(), unchanged);
  });
});

test('a provisioning guard sees historical grants but never authorizes them', async (t) => {
  const query = { scope: 'workspace-a', userId: 'alice' };
  const find = t.mock.method(roles.roleAssignmentCollection, 'findOne');
  for (const input of [
    undefined, { ...query, userId: ['alice'] }, { ...query, scope: null }, { ...query, scope: ' ' },
  ]) await assert.rejects(roles.hasScopedAssignmentHistoryAsync(input), TypeError);
  assert.equal(find.mock.callCount(), 0);

  await assignments.insertMany([
    assignment({ scope: null }), assignment({ scope: 'workspace-b' }), assignment({ user: { _id: 'bob' } }),
  ]);
  assert.equal(await roles.hasScopedAssignmentHistoryAsync(query), false);
  const [, options] = find.mock.calls[0].arguments;
  assert.deepEqual(options.projection, { _id: 1 });
  assert.equal(options.readPreference, 'primary');
  for (const state of [
    { accepted: false }, { revokedAt: new Date() }, { deletedAt: new Date() },
    { user: { _id: ['alice'] } }, { scope: ['workspace-a'] },
  ]) {
    const { insertedId } = await assignments.insertOne(assignment(state));
    assert.equal(await roles.hasScopedAssignmentHistoryAsync(query), true);
    assert.deepEqual(await roles.getRolesForUserAsync('alice', { scope: query.scope, onlyScoped: true }), []);
    await assignments.deleteOne({ _id: insertedId });
  }
  await assignments.insertOne(assignment());
  assert.equal(await roles.hasScopedAssignmentHistoryAsync(query), true);
});

test('a failed hierarchy change restores all active grants, including the original parent', async (t) => {
  const hello = await db.command({ hello: 1 });
  if (!hello.setName && hello.msg !== 'isdbgrid') return t.skip('Transactions require a replica set or mongos');
  const scope = 'workspace-a';
  await assignments.insertMany([assignment(), assignment({ role: { _id: 'viewer' }, revokedAt: new Date() })]);
  const original = await assignments.find().toArray();
  await client.withSession(async session => {
    await assert.rejects(session.withTransaction(async () => {
      await roles.setUserRolesAsync('alice', ['viewer'], { scope, session });
      assert.equal(await roles.userIsInRoleAsync('alice', 'viewer', { scope, session }), true);
      assert.deepEqual(await roles.getRolesForUserAsync('alice', { scope, session }), ['viewer']);
      await roles.removeUsersFromRolesAsync('alice', 'viewer', { scope, session });
      assert.equal(await roles.userIsInRoleAsync('alice', 'viewer', { scope, session }), false);
      await roles.addUsersToRolesAsync('alice', 'unknown', { scope, session });
    }), /does not exist/);
    assert.deepEqual(await assignments.find().toArray(), original);
  });
});
