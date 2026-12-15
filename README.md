# Node.js Roles

Role-based authorization package for Node.js, ported from [Meteor roles](https://github.com/Meteor-Community-Packages/meteor-roles).

## Features

- Hierarchical roles (roles can have parent/child relationships)
- Scoped roles (roles can be limited to specific contexts)
- MongoDB-based storage
- Async/await support
- Compatible API with Meteor roles package

## Installation

```bash
npm install @bluehive-health/nodejs-roles mongodb
```

## Quick Start

```javascript
const { MongoClient } = require('mongodb');
const Roles = require('@bluehive-health/nodejs-roles');

async function main() {
  const client = new MongoClient('mongodb://localhost:27017');
  await client.connect();
  const db = client.db('myapp');
  const roles = new Roles(db);

  // Create roles
  await roles.createRoleAsync('admin');
  await roles.createRoleAsync('user');

  // Add hierarchy
  await roles.addRolesToParentAsync('user', 'admin');

  // Assign roles (admin inherits editor and user)
  await roles.addUsersToRolesAsync('user123', 'admin');

  // Check permissions
  const isAdmin = await roles.userIsInRoleAsync('user123', 'admin'); // true
  const isUser = await roles.userIsInRoleAsync('user123', 'user'); // true
  const userRoles = await roles.getRolesForUserAsync('user123'); // ['admin', 'editor', 'user']
}
```

## API Reference

### Core Methods

- `createRoleAsync(roleName, options)` - Create a new role
- `deleteRoleAsync(roleName)` - Delete a role
- `addUsersToRolesAsync(users, roles, optionsOrScope, scope?)` - Add users to roles (scope can be a string, in options, or as 4th arg)
- `removeUsersFromRolesAsync(users, roles, options)` - Remove users from roles
- `setUserRolesAsync(users, roles, options)` - Set user's roles (replace existing)
- `userIsInRoleAsync(user, roles, optionsOrScope, scope?)` - Check if user has role (scope can be a string, in options, or as 4th arg)
- `getRolesForUserAsync(user, options)` - Get user's roles
- `getUsersInRoleAsync(roles, options)` - Get users with specific roles
- `getAllRoles()` - Get all defined roles

### Hierarchical Methods

- `addRolesToParentAsync(roles, parent)` - Add roles as children of parent
- `removeRolesFromParentAsync(roles, parent)` - Remove roles from parent
- `isParentOfAsync(parent, child)` - Check if parent is ancestor of child

### Scope Methods

- `getScopesForUserAsync(user, roles)` - Get scopes for user with roles
- `renameScopeAsync(oldName, newName)` - Rename a scope
- `removeScopeAsync(name, { session }?)` - Remove a scope

### Other Methods

- `renameRoleAsync(oldName, newName)` - Rename a role

## Scopes

Scopes allow you to have independent sets of roles for different contexts (e.g., multi-tenant applications, different communities).

```javascript
// Add roles with scopes
await roles.addUsersToRolesAsync('user123', 'admin', 'company1');
await roles.addUsersToRolesAsync('user123', 'user', 'company2');
await roles.addUsersToRolesAsync('user124', 'admin', { scope: 'company1' });
await roles.addUsersToRolesAsync('user125', 'admin', { ifExists: false }, 'company1');

// Check roles in specific scopes
await roles.userIsInRoleAsync('user123', 'admin', 'company1'); // true
await roles.userIsInRoleAsync('user123', 'admin', 'company2'); // false
await roles.userIsInRoleAsync('user123', 'admin', { scope: 'company1' }); // true
await roles.userIsInRoleAsync('user123', 'admin', { anyScope: false }, 'company1'); // true

// Check roles across all scopes (global + specified scope)
await roles.userIsInRoleAsync('user123', 'admin'); // true (checks global scope)

// Get roles for user in specific scope
await roles.getRolesForUserAsync('user123', { scope: 'company1' });

// Get users with role in specific scope
await roles.getUsersInRoleAsync('admin', { scope: 'company1' });

// Get all scopes for a user
await roles.getScopesForUserAsync('user123');

// Get scopes where user has specific role
await roles.getScopesForUserAsync('user123', 'admin');
```

### Scope Options

- `scope`: String - Specific scope to check
- `anyScope`: Boolean - Check roles in any scope (default: false)
- `onlyScoped`: Boolean - Only return scoped roles, exclude global (default: false)

## Options

Many methods accept an `options` object with additional parameters:

- `onlyAssigned`: Boolean - Return only directly assigned roles, not inherited (default: false)
- `fullObjects`: Boolean - Return full objects instead of just names (default: false)

## Active grants for specific scopes

Use `getActiveRoleAssignmentsAsync` when the caller must hold a current grant in an exact scope. Each assignment produces a user ID, its scope and deduplicated role names. The method reads from the primary, accepts legacy string and object roles, and includes stored inherited roles. It does not load user profiles. Check application membership separately.

```js
const grants = await roles.getActiveRoleAssignmentsAsync({
  scopes: ['workspace-a', 'workspace-b'],
  userIds: ['alice'],
});
const canEdit = grants.some(grant =>
  grant.scope === 'workspace-a' && grant.roles.includes('writer')
);
```

- `scopes` is required. Include `null` explicitly to request global grants. Missing scope fields never match. The existing `userIsInRoleAsync` method retains its global fallback.
- Omitting `userIds` selects all assigned users within the requested scopes. An empty array for either selector returns no grants. Build both selectors from authorized identifiers.
- A missing or null lifecycle field preserves the legacy active state. When present, `accepted` and `active` must be true, `disabled` must be false and both deletion and revocation dates must be absent or null. Allowed statuses are `active`, `accepted` and `verified`. Allowed visibility values are `active`, `visible`, `private` and `public`.
- The legacy role, user and scope checks apply these same lifecycle rules. A malformed identity or missing scope cannot act as a global grant. An explicitly global role still participates in legacy lookups unless you select `onlyScoped`.
- Pass `includeAssigned: true` to receive each row's `assigned` list alongside its effective `roles`. Display assigned roles in an editor to avoid turning inherited permissions into independent grants. Always authorize using the effective grants and a current membership.

A first-time signup or listing claim can call `hasScopedAssignmentHistoryAsync({ userId, scope, session })` to stop automatic provisioning when a prior grant exists. It checks the primary and returns a boolean. It deliberately counts revoked, pending and ambiguous records. Use the result only to deny or require review. Never treat it as proof of access. Check it in the same transaction that serializes membership changes. An explicit grant operation can still add a new assignment for a person with previous, inactive grants.

Pass a MongoDB client session to the assignment methods when a membership change and its grants must commit together. Use the same client for the database and session. The application controls commit and rollback.

```js
await client.withSession(session => session.withTransaction(async () => {
  await roles.addUsersToRolesAsync('alice', 'writer', { scope: 'workspace-a', session });
  const grants = await roles.getActiveRoleAssignmentsAsync({
    scopes: ['workspace-a'], userIds: ['alice'], session,
  });
  if (!grants.some(row => row.roles.includes('writer'))) throw new Error('Missing writer grant');
}));
```

Use `setUserRolesAsync` with a session for hierarchical changes. For an editor that already supplies an authorized flat permission list, use `replaceScopedRoleAssignmentsAsync({ userId, scope, roleIds, session })` inside a transaction. This replaces only that user's active grants in a single non-null scope. An empty array removes them. It never expands parent roles. The caller must check current permissions, validate each project role, serialize conflicting membership changes and update the membership with the same session. Retired rows and unrelated grants remain intact. A unique-index conflict aborts the operation.

## Running the tests

Run `npm ci` and `npm test` with Node.js 24 or later. Set `ROLES_TEST_MONGODB_URI` to an isolated MongoDB replica set to exercise transactions. The default is a local MongoDB instance. Each test suite creates and drops its own randomly named database. The transaction test skips standalone servers.

## Database Schema

### Roles Collection
```javascript
{
  _id: "roleName",
  children: [{ _id: "childRole" }]
}
```

### Role Assignments Collection
```javascript
{
  _id: ObjectId,
  role: { _id: "roleName" },
  user: { _id: "userId" },
  scope: "scopeName", // or null
  inheritedRoles: [{ _id: "inheritedRole" }]
}
```

## Differences from Meteor Version

- Requires explicit MongoDB connection
- All methods are async
- Returns user IDs instead of user objects
- No automatic publishing/subscription system
- No client-side sync methods

## License

MIT
