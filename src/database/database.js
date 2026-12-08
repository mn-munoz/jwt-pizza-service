const mysql = require('mysql2/promise');
const bcrypt = require('bcrypt');
const config = require('../config.js');
const { StatusCodeError } = require('../endpointHelper.js');
const { Role } = require('../model/model.js');
const dbModel = require('./dbModel.js');
const logger = require('../logger.js');

// A bcrypt hash (cost 10, same as real passwords) of a random value nobody knows. Login compares
// against it when the email has no account, so both cases take the same time and nothing matches.
const TIMING_DUMMY_HASH = '$2b$10$zagcQlbqjpOdFIx6vvQvreLx.80bf8XHsgGwTfXaGV7Hy03SeRP4a';

// Largest number of pizzas allowed in one order.
const MAX_ORDER_ITEMS = 20;

// A positive whole-number id, given as a number or a numeric string; otherwise null.
function toId(value) {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

class DB {
  constructor() {
    this.initialized = this.initializeDatabase();
  }

  async getMenu() {
    const connection = await this.getConnection();
    try {
      const rows = await this.query(connection, `SELECT * FROM menu`);
      return rows;
    } finally {
      connection.end();
    }
  }

  async addMenuItem(item) {
    const connection = await this.getConnection();
    try {
      const addResult = await this.query(connection, `INSERT INTO menu (title, description, image, price) VALUES (?, ?, ?, ?)`, [item.title, item.description, item.image, item.price]);
      return { ...item, id: addResult.insertId };
    } finally {
      connection.end();
    }
  }

  async addUser(user) {
    const connection = await this.getConnection();
    try {
      return await this.addUserDirect(connection, user);
    } finally {
      connection.end();
    }
  }

  // Does the work of addUser on a connection the caller owns. initializeDatabase uses it
  // directly, because addUser waits for initialization to finish and would deadlock there.
  async addUserDirect(connection, user) {
    await this.assertEmailAvailable(connection, user.email);
    const hashedPassword = await bcrypt.hash(user.password, 10);

    const userResult = await this.query(connection, `INSERT INTO user (name, email, password) VALUES (?, ?, ?)`, [user.name, user.email, hashedPassword]).catch(this.emailTakenError);
    const userId = userResult.insertId;
    for (const role of user.roles) {
      switch (role.role) {
        case Role.Franchisee: {
          const franchiseId = await this.getID(connection, 'name', role.object, 'franchise');
          await this.query(connection, `INSERT INTO userRole (userId, role, objectId) VALUES (?, ?, ?)`, [userId, role.role, franchiseId]);
          break;
        }
        default: {
          await this.query(connection, `INSERT INTO userRole (userId, role, objectId) VALUES (?, ?, ?)`, [userId, role.role, 0]);
          break;
        }
      }
    }
    return { ...user, id: userId, password: undefined };
  }

  async getUser(email, password) {
    // Never look a user up for login without a real password to check. A missing or
    // empty password must fail, otherwise anyone could log in as any account (including admin).
    if (typeof email !== 'string' || !email || typeof password !== 'string' || !password) {
      throw new StatusCodeError('unknown user', 404);
    }

    const connection = await this.getConnection();
    try {
      const userResult = await this.query(connection, `SELECT * FROM user WHERE email=?`, [email]);
      const user = userResult[0];
      // Always run one bcrypt compare, even for an email with no account. Skipping it made
      // unknown emails answer much faster, which told an attacker which emails are registered.
      const passwordMatches = await bcrypt.compare(password, user?.password || TIMING_DUMMY_HASH);
      if (!user || !user.password || !passwordMatches) {
        throw new StatusCodeError('unknown user', 404);
      }

      const roleResult = await this.query(connection, `SELECT * FROM userRole WHERE userId=?`, [user.id]);
      const roles = roleResult.map((r) => {
        return { objectId: r.objectId || undefined, role: r.role };
      });

      return { ...user, roles: roles, password: undefined };
    } finally {
      connection.end();
    }
  }

  async updateUser(userId, name, email, password) {
    const connection = await this.getConnection();
    try {
      const fields = [];
      const params = [];
      if (password) {
        const hashedPassword = await bcrypt.hash(password, 10);
        fields.push('password=?');
        params.push(hashedPassword);
      }
      if (email) {
        await this.assertEmailAvailable(connection, email, userId);
        fields.push('email=?');
        params.push(email);
      }
      if (name) {
        fields.push('name=?');
        params.push(name);
      }
      if (fields.length > 0) {
        await this.query(connection, `UPDATE user SET ${fields.join(', ')} WHERE id=?`, [...params, userId]).catch(this.emailTakenError);
      }
      if (password) {
        // A password change ends every existing session, including any held by someone who stole a token.
        await this.query(connection, `DELETE FROM auth WHERE userId=?`, [userId]);
      }
    } finally {
      connection.end();
    }
    return this.getUserById(userId);
  }

  async getUserById(userId) {
    const connection = await this.getConnection();
    try {
      const userResult = await this.query(connection, `SELECT id, name, email FROM user WHERE id=?`, [userId]);
      const user = userResult[0];
      if (!user) {
        throw new StatusCodeError('unknown user', 404);
      }
      const roleResult = await this.query(connection, `SELECT * FROM userRole WHERE userId=?`, [userId]);
      const roles = roleResult.map((r) => {
        return { objectId: r.objectId || undefined, role: r.role };
      });

      return { ...user, roles: roles };
    } finally {
      connection.end();
    }
  }

  async listUsers(page = 0, limit = 10, nameFilter = '*') {
    const connection = await this.getConnection();

    page = Math.max(parseInt(page) || 0, 0);
    limit = Math.max(parseInt(limit) || 10, 1);
    const offset = page * limit;
    nameFilter = (typeof nameFilter === 'string' ? nameFilter : '*').replace(/\*/g, '%');

    try {
      let users = await this.query(connection, `SELECT id, name, email FROM user WHERE name LIKE ? ORDER BY id LIMIT ${limit + 1} OFFSET ${offset}`, [nameFilter]);

      const more = users.length > limit;
      if (more) {
        users = users.slice(0, limit);
      }

      if (users.length > 0) {
        const roleResult = await this.query(connection, `SELECT userId, role FROM userRole WHERE userId IN (${users.map(() => '?').join(',')})`, users.map((u) => u.id));
        for (const user of users) {
          user.roles = roleResult.filter((r) => r.userId === user.id).map((r) => ({ role: r.role }));
        }
      }

      return [users, more];
    } finally {
      connection.end();
    }
  }

  async deleteUser(userId) {
    const connection = await this.getConnection();
    try {
      await connection.beginTransaction();
      try {
        await this.query(connection, `DELETE FROM auth WHERE userId=?`, [userId]);
        await this.query(connection, `DELETE FROM userRole WHERE userId=?`, [userId]);
        await this.query(connection, `DELETE FROM user WHERE id=?`, [userId]);
        await connection.commit();
      } catch {
        await connection.rollback();
        throw new StatusCodeError('unable to delete user', 500);
      }
    } finally {
      connection.end();
    }
  }

  async loginUser(userId, token, ttlSeconds) {
    token = this.getTokenSignature(token);
    const connection = await this.getConnection();
    try {
      // Clear out sessions that have already expired so the table does not grow forever.
      await this.query(connection, `DELETE FROM auth WHERE expiresAt IS NULL OR expiresAt <= NOW()`);
      await this.query(
        connection,
        `INSERT INTO auth (token, userId, expiresAt) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ? SECOND))
         ON DUPLICATE KEY UPDATE expiresAt=DATE_ADD(NOW(), INTERVAL ? SECOND)`,
        [token, userId, ttlSeconds, ttlSeconds]
      );
    } finally {
      connection.end();
    }
  }

  // Returns the user behind a still-valid session, as the database has them right now, or null.
  // Roles, name and email come from the tables, not the token, so a role that is removed
  // stops working on the very next request instead of when the token expires.
  async getSessionUser(token, userId) {
    token = this.getTokenSignature(token);
    const connection = await this.getConnection();
    try {
      // A session with no expiry (created before expiry existed) or a past expiry is not valid.
      const authResult = await this.query(connection, `SELECT userId FROM auth WHERE token=? AND expiresAt > NOW()`, [token]);
      if (authResult.length === 0 || authResult[0].userId !== userId) {
        return null;
      }
      const userResult = await this.query(connection, `SELECT id, name, email FROM user WHERE id=?`, [userId]);
      if (userResult.length === 0) {
        return null;
      }
      const roleResult = await this.query(connection, `SELECT role, objectId FROM userRole WHERE userId=?`, [userId]);
      const roles = roleResult.map((r) => ({ objectId: r.objectId || undefined, role: r.role }));
      return { ...userResult[0], roles };
    } finally {
      connection.end();
    }
  }

  async logoutUser(token) {
    token = this.getTokenSignature(token);
    const connection = await this.getConnection();
    try {
      await this.query(connection, `DELETE FROM auth WHERE token=?`, [token]);
    } finally {
      connection.end();
    }
  }

  async getOrders(user, page = 1) {
    const connection = await this.getConnection();
    try {
      const offset = this.getOffset(page, config.db.listPerPage);
      const orders = await this.query(connection, `SELECT id, franchiseId, storeId, date FROM dinerOrder WHERE dinerId=? LIMIT ${offset},${config.db.listPerPage}`, [user.id]);
      for (const order of orders) {
        let items = await this.query(connection, `SELECT id, menuId, description, price FROM orderItem WHERE orderId=?`, [order.id]);
        order.items = items;
      }
      return { dinerId: user.id, orders: orders, page };
    } finally {
      connection.end();
    }
  }

  async addDinerOrder(user, order) {
    if (!order || !Array.isArray(order.items) || order.items.length === 0) {
      throw new StatusCodeError('order must contain at least one item', 400);
    }
    // Each order is saved row by row and sent to the factory, so a huge one ties up the server.
    if (order.items.length > MAX_ORDER_ITEMS) {
      throw new StatusCodeError(`an order can have at most ${MAX_ORDER_ITEMS} items`, 400);
    }
    // The frontend sends ids from a <select>, so accept "3" as well as 3, but nothing else.
    const franchiseId = toId(order.franchiseId);
    const storeId = toId(order.storeId);
    if (franchiseId === null || storeId === null) {
      throw new StatusCodeError('unknown store', 400);
    }
    const menuIds = order.items.map((item) => toId(item?.menuId));
    if (menuIds.includes(null)) {
      throw new StatusCodeError('unknown menu item', 400);
    }

    const connection = await this.getConnection();
    try {
      // The store must exist and belong to the franchise named, or the order would count
      // toward the revenue of a store (or franchise) it was never placed at.
      const storeRows = await this.query(connection, `SELECT id FROM store WHERE id=? AND franchiseId=?`, [storeId, franchiseId]);
      if (storeRows.length === 0) {
        throw new StatusCodeError('unknown store', 400);
      }

      // Never trust the price or description the client sends: take both from the menu table.
      // One query for all items, and every item is checked before anything is inserted.
      const uniqueMenuIds = [...new Set(menuIds)];
      const menuRows = await this.query(connection, `SELECT id, title, price FROM menu WHERE id IN (${uniqueMenuIds.map(() => '?').join(',')})`, uniqueMenuIds);
      const menuById = new Map(menuRows.map((row) => [row.id, row]));
      if (menuById.size !== uniqueMenuIds.length) {
        throw new StatusCodeError('unknown menu item', 400);
      }
      const items = menuIds.map((id) => {
        const menuItem = menuById.get(id);
        return { menuId: menuItem.id, description: menuItem.title, price: menuItem.price };
      });

      // All or nothing: a failure partway through must not leave an order with missing items.
      await connection.beginTransaction();
      try {
        const orderResult = await this.query(connection, `INSERT INTO dinerOrder (dinerId, franchiseId, storeId, date) VALUES (?, ?, ?, now())`, [user.id, franchiseId, storeId]);
        const orderId = orderResult.insertId;
        for (const item of items) {
          await this.query(connection, `INSERT INTO orderItem (orderId, menuId, description, price) VALUES (?, ?, ?, ?)`, [orderId, item.menuId, item.description, item.price]);
        }
        await connection.commit();
        return { franchiseId, storeId, items, id: orderId };
      } catch (err) {
        await connection.rollback();
        throw err;
      }
    } finally {
      connection.end();
    }
  }

  async createFranchise(franchise) {
    const connection = await this.getConnection();
    try {
      for (const admin of franchise.admins) {
        const adminUser = await this.query(connection, `SELECT id, name FROM user WHERE email=?`, [admin.email]);
        if (adminUser.length == 0) {
          throw new StatusCodeError(`unknown user for franchise admin ${admin.email} provided`, 404);
        }
        admin.id = adminUser[0].id;
        admin.name = adminUser[0].name;
      }

      const franchiseResult = await this.query(connection, `INSERT INTO franchise (name) VALUES (?)`, [franchise.name]);
      franchise.id = franchiseResult.insertId;

      for (const admin of franchise.admins) {
        await this.query(connection, `INSERT INTO userRole (userId, role, objectId) VALUES (?, ?, ?)`, [admin.id, Role.Franchisee, franchise.id]);
      }

      return franchise;
    } finally {
      connection.end();
    }
  }

  async deleteFranchise(franchiseId) {
    const connection = await this.getConnection();
    try {
      await connection.beginTransaction();
      try {
        await this.query(connection, `DELETE FROM store WHERE franchiseId=?`, [franchiseId]);
        await this.query(connection, `DELETE FROM userRole WHERE objectId=?`, [franchiseId]);
        await this.query(connection, `DELETE FROM franchise WHERE id=?`, [franchiseId]);
        await connection.commit();
      } catch {
        await connection.rollback();
        throw new StatusCodeError('unable to delete franchise', 500);
      }
    } finally {
      connection.end();
    }
  }

  async getFranchises(authUser, page = 0, limit = 10, nameFilter = '*') {
    const connection = await this.getConnection();

    // page and limit come straight from the query string and are put into the SQL text, so force them to integers.
    page = Math.max(parseInt(page) || 0, 0);
    limit = Math.min(Math.max(parseInt(limit) || 10, 1), 100);
    const offset = page * limit;
    nameFilter = (typeof nameFilter === 'string' ? nameFilter : '*').replace(/\*/g, '%');

    try {
      let franchises = await this.query(connection, `SELECT id, name FROM franchise WHERE name LIKE ? LIMIT ${limit + 1} OFFSET ${offset}`, [nameFilter]);

      const more = franchises.length > limit;
      if (more) {
        franchises = franchises.slice(0, limit);
      }

      for (const franchise of franchises) {
        if (authUser?.isRole(Role.Admin)) {
          await this.getFranchise(franchise);
        } else {
          franchise.stores = await this.query(connection, `SELECT id, name FROM store WHERE franchiseId=?`, [franchise.id]);
        }
      }
      return [franchises, more];
    } finally {
      connection.end();
    }
  }

  async getUserFranchises(userId) {
    const connection = await this.getConnection();
    try {
      let franchiseIds = await this.query(connection, `SELECT objectId FROM userRole WHERE role='franchisee' AND userId=?`, [userId]);
      if (franchiseIds.length === 0) {
        return [];
      }

      franchiseIds = franchiseIds.map((v) => v.objectId);
      const franchises = await this.query(connection, `SELECT id, name FROM franchise WHERE id in (${franchiseIds.join(',')})`);
      for (const franchise of franchises) {
        await this.getFranchise(franchise);
      }
      return franchises;
    } finally {
      connection.end();
    }
  }

  async getFranchise(franchise) {
    const connection = await this.getConnection();
    try {
      franchise.admins = await this.query(connection, `SELECT u.id, u.name, u.email FROM userRole AS ur JOIN user AS u ON u.id=ur.userId WHERE ur.objectId=? AND ur.role='franchisee'`, [franchise.id]);

      franchise.stores = await this.query(connection, `SELECT s.id, s.name, COALESCE(SUM(oi.price), 0) AS totalRevenue FROM dinerOrder AS do JOIN orderItem AS oi ON do.id=oi.orderId RIGHT JOIN store AS s ON s.id=do.storeId WHERE s.franchiseId=? GROUP BY s.id`, [franchise.id]);

      return franchise;
    } finally {
      connection.end();
    }
  }

  async createStore(franchiseId, store) {
    const connection = await this.getConnection();
    try {
      const insertResult = await this.query(connection, `INSERT INTO store (franchiseId, name) VALUES (?, ?)`, [franchiseId, store.name]);
      return { id: insertResult.insertId, franchiseId, name: store.name };
    } finally {
      connection.end();
    }
  }

  async deleteStore(franchiseId, storeId) {
    const connection = await this.getConnection();
    try {
      await this.query(connection, `DELETE FROM store WHERE franchiseId=? AND id=?`, [franchiseId, storeId]);
    } finally {
      connection.end();
    }
  }

  // One account per email: login and franchise-admin lookups find users by email,
  // so a second account with the same email would be unreachable or mistaken for the first.
  // excludeUserId lets a user "change" their email to the one they already have.
  async assertEmailAvailable(connection, email, excludeUserId = null) {
    const rows = await this.query(connection, `SELECT id FROM user WHERE email=? AND id<>?`, [email, excludeUserId ?? 0]);
    if (rows.length > 0) {
      throw new StatusCodeError('email already in use', 409);
    }
  }

  // Two requests can pass assertEmailAvailable at the same moment; the UNIQUE index catches the
  // second one. Turn that into the same 409 instead of a raw MySQL error.
  emailTakenError(err) {
    if (err.code === 'ER_DUP_ENTRY') {
      throw new StatusCodeError('email already in use', 409);
    }
    throw err;
  }

  getOffset(currentPage = 1, listPerPage) {
    return (currentPage - 1) * [listPerPage];
  }

  getTokenSignature(token) {
    const parts = token.split('.');
    if (parts.length > 2) {
      return parts[2];
    }
    return '';
  }

  async query(connection, sql, params) {
    logger.dbLogger(sql);
    const [results] = await connection.execute(sql, params);
    return results;
  }

  async getID(connection, key, value, table) {
    const [rows] = await connection.execute(`SELECT id FROM ${table} WHERE ${key}=?`, [value]);
    if (rows.length > 0) {
      return rows[0].id;
    }
    throw new Error('No ID found');
  }

  async getConnection() {
    // Make sure the database is initialized before trying to get a connection.
    await this.initialized;
    return this._getConnection();
  }

  async _getConnection(setUse = true) {
    const connection = await mysql.createConnection({
      host: config.db.connection.host,
      port: config.db.connection.port,
      user: config.db.connection.user,
      password: config.db.connection.password,
      connectTimeout: config.db.connection.connectTimeout,
      decimalNumbers: true,
    });
    if (setUse) {
      await connection.query(`USE ${config.db.connection.database}`);
    }
    return connection;
  }

  async initializeDatabase() {
    try {
      const connection = await this._getConnection(false);
      try {
        const dbExists = await this.checkDatabaseExists(connection);
        console.log(dbExists ? 'Database exists' : 'Database does not exist, creating it');

        await connection.query(`CREATE DATABASE IF NOT EXISTS ${config.db.connection.database}`);
        await connection.query(`USE ${config.db.connection.database}`);

        if (!dbExists) {
          console.log('Successfully created database');
        }

        for (const statement of dbModel.tableCreateStatements) {
          await connection.query(statement);
        }
        await this.addAuthExpiryColumn(connection);
        await this.addUniqueEmailIndex(connection);

        if (!dbExists) {
          const defaultAdmin = { name: '常用名字', email: 'a@jwt.com', password: 'admin', roles: [{ role: Role.Admin }] };
          // Several processes can start against a new database at once and all try to create
          // the admin; the first one wins and the email check rejects the rest, which is fine.
          await this.addUserDirect(connection, defaultAdmin).catch((err) => {
            if (err.statusCode !== 409) throw err;
          });
        }
      } finally {
        connection.end();
      }
    } catch (err) {
      console.error(JSON.stringify({ message: 'Error initializing database', exception: err.message, connection: config.db.connection }));
    }
  }

  // CREATE TABLE IF NOT EXISTS leaves an older auth table untouched, so add the expiry column to it here.
  // Sessions already in the table get a NULL expiry, which isLoggedIn treats as expired: those
  // never-expiring tokens stop working and their users log in again.
  async addAuthExpiryColumn(connection) {
    const [columns] = await connection.execute(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'auth' AND COLUMN_NAME = 'expiresAt'`,
      [config.db.connection.database]
    );
    if (columns.length === 0) {
      await connection.query(`ALTER TABLE auth ADD COLUMN expiresAt DATETIME NULL, ADD INDEX (userId)`);
    }
  }

  // CREATE TABLE IF NOT EXISTS leaves an older user table without UNIQUE(email), so add it here.
  // If the table already holds duplicate emails the index cannot be added: warn and keep running
  // (assertEmailAvailable still blocks new duplicates) so someone can clean the data up by hand.
  async addUniqueEmailIndex(connection) {
    const [indexes] = await connection.execute(
      `SELECT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'user' AND COLUMN_NAME = 'email' AND NON_UNIQUE = 0`,
      [config.db.connection.database]
    );
    if (indexes.length > 0) {
      return;
    }
    const [duplicates] = await connection.execute(`SELECT email FROM user GROUP BY email HAVING COUNT(*) > 1`);
    if (duplicates.length > 0) {
      console.warn(`Cannot add UNIQUE(email) to user: ${duplicates.length} email(s) are used by more than one account. Remove the duplicates and restart.`);
      return;
    }
    await connection.query(`ALTER TABLE user ADD UNIQUE INDEX (email)`);
  }

  async checkDatabaseExists(connection) {
    const [rows] = await connection.execute(`SELECT SCHEMA_NAME FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = ?`, [config.db.connection.database]);
    return rows.length > 0;
  }
}

const db = new DB();
module.exports = { Role, DB: db };
