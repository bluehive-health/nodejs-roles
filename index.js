// Match scalar legacy fields only. An array containing an allowed value must
// not turn a malformed or revoked assignment into an active one.
const allowedList = values => ({ $in: values, $not: { $type: 'array' } });
const allowed = (...values) => allowedList(values);
const isId = value => typeof value === 'string' && value.length > 0 && value.trim() === value;

const primaryRead = { readPreference: 'primary' };

// A null selector also matches missing fields. All grant reads must agree on
// membership lifecycle and exact, single-valued identities, even in anyScope mode.
function activeSelector(scopes, userIds) {
  return {
    user: { $not: { $type: 'array' } },
    'user._id': userIds ? allowedList([...new Set(userIds)]) : { $type: 'string', $ne: '', $not: { $type: 'array' } },
    scope: scopes
      ? { $exists: true, ...allowedList([...new Set(scopes)]) }
      : { $type: ['string', 'null'], $ne: '', $not: { $type: 'array' } },
    accepted: allowed(null, true),
    active: allowed(null, true),
    disabled: allowed(null, false),
    status: allowed(null, 'active', 'accepted', 'verified'),
    visibility: allowed(null, 'active', 'visible', 'private', 'public'),
    deletedAt: allowed(null),
    revokedAt: allowed(null),
  };
}

function inheritedMatch(roles) {
  return { $elemMatch: { _id: allowedList(roles.filter(isId)) } };
}

function legacyScopes(options) {
  if (options.anyScope) return undefined;
  return options.onlyScoped ? [options.scope] : [options.scope, null];
}

function roleNames(row, directOnly = false) {
  const names = new Set();
  const primary = Array.isArray(row.role) ? row.role : [row.role];
  const inherited = !directOnly && Array.isArray(row.inheritedRoles) ? row.inheritedRoles : [];
  const legacy = Array.isArray(row.roles) ? row.roles : [];
  for (const entry of [...primary, ...inherited, ...legacy]) {
    const name = typeof entry === 'string' ? entry : entry?._id;
    if (isId(name)) names.add(name);
  }
  return [...names];
}

class Roles {
  constructor(db) {
    this.db = db;
    this.rolesCollection = db.collection('roles');
    this.roleAssignmentCollection = db.collection('role-assignment');
  }

  /**
   * Check if role name is valid
   * @param {string} roleName
   * @private
   */
  _checkRoleName(roleName) {
    if (
      !roleName ||
      typeof roleName !== 'string' ||
      roleName.trim() !== roleName
    ) {
      throw new Error(`Invalid role name '${roleName}'.`);
    }
  }

  /**
   * Check if scope name is valid
   * @param {string} scopeName
   * @private
   */
  _checkScopeName(scopeName) {
    if (scopeName === null) return;

    if (
      !scopeName ||
      typeof scopeName !== 'string' ||
      scopeName.trim() !== scopeName
    ) {
      throw new Error(`Invalid scope name '${scopeName}'.`);
    }
  }

  /**
   * Normalize options
   * @param {Object|string} options
   * @returns {Object}
   * @private
   */
  _normalizeOptions(options) {
    options = options === undefined ? {} : options;

    if (options === null || typeof options === 'string' || typeof options === 'number') {
      options = { scope: options };
    }

    options.scope = this._normalizeScopeName(options.scope);

    return options;
  }

  /**
   * Normalize role options, optionally overriding scope via a dedicated arg.
   * Supports both Meteor-style `scope` string and options objects.
   * @param {Object|string|number|null|undefined} options
   * @param {string|null|undefined} scope
   * @returns {Object}
   * @private
   */
  _normalizeOptionsWithScope(options, scope) {
    const normalizedOptions = this._normalizeOptions(options);

    if (scope !== undefined) {
      normalizedOptions.scope = this._normalizeScopeName(scope);
    }

    return normalizedOptions;
  }

  /**
   * Normalize scope name
   * @param {string} scopeName
   * @returns {string|null}
   * @private
   */
  _normalizeScopeName(scopeName) {
    // map undefined and null to null
    if (scopeName == null) {
      return null;
    } else {
      return scopeName;
    }
  }

  /**
   * Create a new role.
   * @param {string} roleName Name of role.
   * @param {Object} [options] Options: unlessExists
   * @returns {Promise<string|null>} ID of the new role or null.
   */
  async createRoleAsync(roleName, options = {}) {
    this._checkRoleName(roleName);

    options = { unlessExists: false, ...options };

    const existingRole = await this.rolesCollection.findOne({ _id: roleName });

    if (existingRole) {
      await this.rolesCollection.updateOne(
        { _id: roleName },
        { $setOnInsert: { children: [] } },
        { upsert: true }
      );
      return null;
    } else {
      const result = await this.rolesCollection.insertOne({
        _id: roleName,
        children: []
      });
      return result.insertedId;
    }
  }

  /**
   * Delete an existing role.
   * @param {string} roleName Name of role.
   */
  async deleteRoleAsync(roleName) {
    this._checkRoleName(roleName);

    // Remove all assignments
    await this.roleAssignmentCollection.deleteMany({
      'role._id': roleName
    });

    // Remove from parent roles
    await this.rolesCollection.updateMany(
      { 'children._id': roleName },
      { $pull: { children: { _id: roleName } } }
    );

    // Delete the role
    await this.rolesCollection.deleteOne({ _id: roleName });
  }

  /**
   * Read active grants for exactly the requested scopes. Global grants are
   * included only for an explicit null scope. No membership is implied.
   * @param {{scopes: Array<string|null>, userIds?: string[], session?: object, includeAssigned?: boolean}} options
   * @returns {Promise<Array<{userId: string, scope: string|null, roles: string[], assigned?: string[]}>>}
   */
  async getActiveRoleAssignmentsAsync({ scopes, userIds, session, includeAssigned = false } = {}) {
    if (!Array.isArray(scopes)) throw new TypeError('scopes must be an array');
    for (const scope of scopes) this._checkScopeName(scope);
    if (userIds !== undefined && (!Array.isArray(userIds) || !userIds.every(isId))) {
      throw new TypeError('userIds must be an array of nonempty strings');
    }
    if (!scopes.length || userIds?.length === 0) return [];

    const rows = await this.roleAssignmentCollection.find(activeSelector(scopes, userIds), {
      projection: { _id: 0, 'user._id': 1, scope: 1, role: 1, inheritedRoles: 1, roles: 1 },
      readPreference: 'primary',
      session,
    }).toArray();

    const result = [];
    for (const row of rows) {
      const userId = row.user?._id;
      const roles = roleNames(row);
      if (isId(userId) && roles.length) {
        const grant = { userId, scope: row.scope, roles };
        if (includeAssigned) grant.assigned = roleNames(row, true);
        result.push(grant);
      }
    }
    return result;
  }

  /**
   * Deny-only check for first-time provisioning. Even a revoked or
   * ambiguous match means a person must review the earlier assignment.
   * Never use this result to grant access or infer active membership.
   * @param {{scope: string, userId: string, session?: object}} options
   * @returns {Promise<boolean>}
   */
  async hasScopedAssignmentHistoryAsync({ scope, userId, session } = {}) {
    if (!isId(scope) || !isId(userId)) throw new TypeError('A scope and user ID are required');
    const existing = await this.roleAssignmentCollection.findOne(
      { scope, 'user._id': userId },
      { ...primaryRead, projection: { _id: 1 }, session }
    );
    return Boolean(existing);
  }

  /**
   * Replace an explicit, already authorized permission set in one workspace.
   * Accepts a flat permission list, without expanding the role hierarchy.
   * The caller must validate the project, authorization and selected grants
   * inside the same transaction. Pass [] to remove active grants.
   * @param {{scope: string, userId: string, roleIds: string[], session: object}} options
   */
  async replaceScopedRoleAssignmentsAsync({ scope, userId, roleIds, session } = {}) {
    if (!isId(scope) || !isId(userId) || !Array.isArray(roleIds) || !roleIds.every(isId)) {
      throw new TypeError('An exact scope, user and list of role names are required');
    }
    if (session?.inTransaction?.() !== true) throw new Error('An active transaction is required');
    const entries = [...new Set(roleIds)].map(id => ({
      user: { _id: userId }, scope, role: { _id: id }, inheritedRoles: [{ _id: id }],
    }));
    await this.roleAssignmentCollection.deleteMany(activeSelector([scope], [userId]), { session });
    if (entries.length) await this.roleAssignmentCollection.insertMany(entries, { session });
  }

  /**
   * Add users to roles. Pass options.session to use a caller-owned transaction.
   * @param {string|string[]} users User ID(s)
   * @param {string|string[]} roles Role name(s)
   * @param {Object|string} [options] Options or scope
   */
  async addUsersToRolesAsync(users, roles, options = {}, scope) {
    options = this._normalizeOptionsWithScope(options, scope);

    users = Array.isArray(users) ? users : [users];
    roles = Array.isArray(roles) ? roles : [roles];

    for (const userId of users) {
      for (const roleName of roles) {
        await this._addUserToRoleAsync(userId, roleName, options);
      }
    }
  }

  /**
   * Add a user to a role internally
   * @param {string} userId
   * @param {string} roleName
   * @param {Object} options
   * @private
   */
  async _addUserToRoleAsync(userId, roleName, options = {}) {
    this._checkRoleName(roleName);
    this._checkScopeName(options.scope);

    const scope = options.scope || null;
    const { session } = options;

    if (!isId(userId)) throw new TypeError('A user ID is required');
    // Check if an active assignment already exists
    const existing = await this.roleAssignmentCollection.findOne({
      ...activeSelector([scope], [userId]),
      'role._id': roleName,
    }, { ...primaryRead, projection: { _id: 1 }, session });

    if (existing) return;

    // Get the role document
    const role = await this.rolesCollection.findOne(
      { _id: roleName }, { projection: { _id: 1, 'children._id': 1 }, session }
    );
    if (!role) {
      throw new Error(`Role '${roleName}' does not exist.`);
    }

    // Get inherited roles
    const inheritedRoles = await this._getInheritedRoleNamesAsync(role, session);

    await this.roleAssignmentCollection.insertOne({
      role: { _id: roleName },
      user: { _id: userId },
      scope,
      inheritedRoles: inheritedRoles.map(r => ({ _id: r }))
    }, { session });
  }

  /**
   * Get inherited role names
   * @param {Object} role
   * @returns {Promise<string[]>}
   * @private
   */
  async _getInheritedRoleNamesAsync(role, session) {
    const inherited = new Set([role._id]);

    const processRole = async (r) => {
      if (r.children) {
        for (const child of r.children) {
          if (!inherited.has(child._id)) {
            inherited.add(child._id);
            const childRole = await this.rolesCollection.findOne(
              { _id: child._id }, { projection: { _id: 1, 'children._id': 1 }, session }
            );
            if (childRole) {
              await processRole(childRole);
            }
          }
        }
      }
    };

    await processRole(role);
    return Array.from(inherited);
  }

  /**
   * Check if user is in role
   * @param {string|Object} user User ID or user object
   * @param {string|string[]} roles Role name(s)
   * @param {Object|string} [options] Options or scope
   * @returns {Promise<boolean>}
   */
  async userIsInRoleAsync(user, roles, options = {}, scope) {
    options = this._normalizeOptionsWithScope(options, scope);

    // Ensure array to simplify checks and ignore nullish role inputs.
    roles = Array.isArray(roles) ? roles : [roles];
    roles = roles.filter((roleName) => roleName != null);

    if (!roles.length) return false;

    this._checkScopeName(options.scope);

    // Set default options
    options = { anyScope: false, ...options };

    let userId;
    if (user && typeof user === 'object') {
      userId = user._id;
    } else {
      userId = user;
    }

    if (!isId(userId)) return false;
    const query = activeSelector(legacyScopes(options), [userId]);
    query.inheritedRoles = inheritedMatch(roles);
    const count = await this.roleAssignmentCollection.countDocuments(query, {
      ...primaryRead, limit: 1, session: options.session,
    });
    return count > 0;
  }

  /**
   * Get roles for user
   * @param {string|Object} user
   * @param {Object} [options]
   * @returns {Promise<string[]>}
   */
  async getRolesForUserAsync(user, options = {}) {
    const userId = typeof user === 'string' ? user : user._id;
    options = this._normalizeOptions(options);

    // Set default options
    options = {
      fullObjects: false,
      onlyAssigned: false,
      anyScope: false,
      onlyScoped: false,
      ...options
    };

    if (!isId(userId)) return [];
    this._checkScopeName(options.scope);
    const query = activeSelector(legacyScopes(options), [userId]);
    const assignments = await this.roleAssignmentCollection.find(query, {
      ...primaryRead, session: options.session,
      projection: { _id: 0, 'role._id': 1, ...(!options.onlyAssigned && { 'inheritedRoles._id': 1 }) },
    }).toArray();
    const roles = new Set();
    for (const assignment of assignments) {
      if (isId(assignment.role?._id)) roles.add(assignment.role._id);
      if (!options.onlyAssigned && Array.isArray(assignment.inheritedRoles)) {
        for (const inherited of assignment.inheritedRoles) {
          if (isId(inherited?._id)) roles.add(inherited._id);
        }
      }
    }

    return Array.from(roles);
  }

  /**
   * Remove users from roles
   * @param {string|string[]} users
   * @param {string|string[]} roles
   * @param {Object} [options]
   */
  async removeUsersFromRolesAsync(users, roles, options = {}) {
    options = this._normalizeOptions(options);
    users = Array.isArray(users) ? users : [users];
    roles = Array.isArray(roles) ? roles : [roles];

    for (const userId of users) {
      for (const roleName of roles) {
        await this._removeUserFromRoleAsync(userId, roleName, options);
      }
    }
  }

  /**
   * Remove user from role internally
   * @param {string} userId
   * @param {string} roleName
   * @param {Object} options
   * @private
   */
  async _removeUserFromRoleAsync(userId, roleName, options = {}) {
    this._checkRoleName(roleName);
    this._checkScopeName(options.scope);

    if (!isId(userId)) throw new TypeError('A user ID is required');
    const query = activeSelector([options.scope], [userId]);
    query['role._id'] = roleName;

    await this.roleAssignmentCollection.deleteMany(query, { session: options.session });
  }

  /**
   * Set user roles (replace existing)
   * @param {string|string[]} users
   * @param {string|string[]} roles
   * @param {Object} [options]
   */
  async setUserRolesAsync(users, roles, options = {}) {
    options = this._normalizeOptions(options);
    users = Array.isArray(users) ? users : [users];
    roles = Array.isArray(roles) ? roles : [roles];

    this._checkScopeName(options.scope);
    if (!users.every(isId) || !roles.every(isId)) throw new TypeError('User and role IDs are required');
    for (const userId of users) {
      const removeQuery = activeSelector([options.scope], [userId]);
      await this.roleAssignmentCollection.deleteMany(removeQuery, { session: options.session });

      // Add new roles
      if (roles.length > 0) {
        await this.addUsersToRolesAsync(userId, roles, options);
      }
    }
  }

  /**
   * Add roles to parent
   * @param {string|string[]} rolesNames
   * @param {string} parentName
   */
  async addRolesToParentAsync(rolesNames, parentName) {
    rolesNames = Array.isArray(rolesNames) ? rolesNames : [rolesNames];

    for (const roleName of rolesNames) {
      await this._addRoleToParentAsync(roleName, parentName);
    }
  }

  /**
   * Add role to parent internally
   * @param {string} roleName
   * @param {string} parentName
   * @private
   */
  async _addRoleToParentAsync(roleName, parentName) {
    this._checkRoleName(roleName);
    this._checkRoleName(parentName);

    const role = await this.rolesCollection.findOne({ _id: roleName });
    if (!role) {
      throw new Error(`Role '${roleName}' does not exist.`);
    }

    // Detect cycles
    const inherited = await this._getInheritedRoleNamesAsync(role);
    if (inherited.includes(parentName)) {
      throw new Error(`Roles '${roleName}' and '${parentName}' would form a cycle.`);
    }

    const result = await this.rolesCollection.updateOne(
      {
        _id: parentName,
        'children._id': { $ne: role._id }
      },
      {
        $push: {
          children: { _id: role._id }
        }
      }
    );

    if (result.modifiedCount === 0) return;

    // Update inherited roles in assignments
    const inheritedRoles = [role._id, ...inherited].map(r => ({ _id: r }));

    await this.roleAssignmentCollection.updateMany(
      { 'inheritedRoles._id': parentName },
      {
        $push: {
          inheritedRoles: { $each: inheritedRoles }
        }
      }
    );
  }

  /**
   * Remove roles from parent
   * @param {string|string[]} rolesNames
   * @param {string} parentName
   */
  async removeRolesFromParentAsync(rolesNames, parentName) {
    rolesNames = Array.isArray(rolesNames) ? rolesNames : [rolesNames];

    for (const roleName of rolesNames) {
      await this._removeRoleFromParentAsync(roleName, parentName);
    }
  }

  /**
   * Remove role from parent internally
   * @param {string} roleName
   * @param {string} parentName
   * @private
   */
  async _removeRoleFromParentAsync(roleName, parentName) {
    this._checkRoleName(roleName);
    this._checkRoleName(parentName);

    const role = await this.rolesCollection.findOne({ _id: roleName });
    if (!role) return;

    await this.rolesCollection.updateOne(
      { _id: parentName },
      { $pull: { children: { _id: role._id } } }
    );

    // Update inherited roles in assignments
    const inheritedRoles = await this._getInheritedRoleNamesAsync(role);
    const rolesToRemove = [role._id, ...inheritedRoles].map(r => ({ _id: r }));

    await this.roleAssignmentCollection.updateMany(
      { 'inheritedRoles._id': parentName },
      {
        $pull: {
          inheritedRoles: { $in: rolesToRemove }
        }
      }
    );
  }

  /**
   * Check if parentRole is parent of childRole
   * @param {string} parentRoleName
   * @param {string} childRoleName
   * @returns {Promise<boolean>}
   */
  async isParentOfAsync(parentRoleName, childRoleName) {
    if (parentRoleName === childRoleName) {
      return true;
    }

    if (!parentRoleName || !childRoleName) {
      return false;
    }

    this._checkRoleName(parentRoleName);
    this._checkRoleName(childRoleName);

    const rolesToCheck = [parentRoleName];
    const visited = new Set();

    while (rolesToCheck.length > 0) {
      const roleName = rolesToCheck.pop();

      if (roleName === childRoleName) {
        return true;
      }

      if (visited.has(roleName)) continue;
      visited.add(roleName);

      const role = await this.rolesCollection.findOne({ _id: roleName });
      if (!role) continue;

      rolesToCheck.push(...role.children.map(r => r._id));
    }

    return false;
  }

  /**
   * Get users in role
   * @param {string|string[]} roles
   * @param {Object} [options]
   * @returns {Promise<string[]>} Array of user IDs
   */
  async getUsersInRoleAsync(roles, options = {}) {
    options = this._normalizeOptions(options);

    // Set default options
    options = { anyScope: false, onlyScoped: false, ...options };

    roles = Array.isArray(roles) ? roles : [roles];

    this._checkScopeName(options.scope);
    const selector = activeSelector(legacyScopes(options));
    selector.inheritedRoles = inheritedMatch(roles);
    const assignments = await this.roleAssignmentCollection.find(selector, {
      ...primaryRead, session: options.session, projection: { _id: 0, 'user._id': 1 },
    }).toArray();
    const userIds = [...new Set(assignments.map(a => a.user._id).filter(isId))];

    return userIds;
  }

  /**
   * Rename a role
   * @param {string} oldName
   * @param {string} newName
   */
  async renameRoleAsync(oldName, newName) {
    this._checkRoleName(oldName);
    this._checkRoleName(newName);

    if (oldName === newName) return;

    const role = await this.rolesCollection.findOne({ _id: oldName });
    if (!role) {
      throw new Error(`Role '${oldName}' does not exist.`);
    }

    // Insert new role
    const newRole = { ...role, _id: newName };
    await this.rolesCollection.insertOne(newRole);

    // Update assignments
    await this.roleAssignmentCollection.updateMany(
      { 'role._id': oldName },
      { $set: { 'role._id': newName } }
    );

    await this.roleAssignmentCollection.updateMany(
      { 'inheritedRoles._id': oldName },
      { $set: { 'inheritedRoles.$._id': newName } }
    );

    // Update parent references
    await this.rolesCollection.updateMany(
      { 'children._id': oldName },
      { $set: { 'children.$._id': newName } }
    );

    // Remove old role
    await this.rolesCollection.deleteOne({ _id: oldName });
  }

  /**
   * Rename a scope
   * @param {string} oldName
   * @param {string} newName
   */
  async renameScopeAsync(oldName, newName) {
    this._checkScopeName(oldName);
    this._checkScopeName(newName);

    if (oldName === newName) return;

    await this.roleAssignmentCollection.updateMany(
      { scope: oldName },
      { $set: { scope: newName } }
    );
  }

  /**
   * Remove a scope
   * @param {string} name
   * @param {{session?: object}} [options]
   */
  async removeScopeAsync(name, { session } = {}) {
    this._checkScopeName(name);

    await this.roleAssignmentCollection.deleteMany({ scope: name }, { session });
  }

  /**
   * Get all roles
   * @returns {Promise<string[]>}
   */
  async getAllRoles() {
    const roles = await this.rolesCollection.find({}).toArray();
    return roles.map(r => r._id);
  }

  /**
   * Get scopes for user
   * @param {string|Object} user
   * @param {string|string[]} [roles]
   * @returns {Promise<string[]>}
   */
  async getScopesForUserAsync(user, roles) {
    const userId = typeof user === 'string' ? user : user._id;

    if (!isId(userId)) return [];
    const selector = activeSelector(undefined, [userId]);
    selector.scope = { $type: 'string', $not: { $type: 'array' } };
    if (roles) selector.inheritedRoles = inheritedMatch(Array.isArray(roles) ? roles : [roles]);
    const assignments = await this.roleAssignmentCollection.find(selector, {
      ...primaryRead, projection: { _id: 0, scope: 1 },
    }).toArray();
    const scopes = [...new Set(assignments.map(a => a.scope).filter(isId))];

    return scopes;
  }

  // Add more methods as needed...
}

module.exports = Roles;
