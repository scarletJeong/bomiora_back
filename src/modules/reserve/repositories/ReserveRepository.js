const pool = require('../../../config/database');

function str(value) {
  if (value == null) return '';
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  if (value && value.type === 'Buffer' && Array.isArray(value.data)) {
    return Buffer.from(value.data).toString('utf8');
  }
  return String(value);
}

class ReserveRepository {
  async query(sql, params = []) {
    const [rows] = await pool.query(sql, params);
    return rows;
  }

  async queryOne(sql, params = []) {
    const rows = await this.query(sql, params);
    return rows[0] || null;
  }

  async columnExists(table, column) {
    const row = await this.queryOne(
      `SELECT 1 AS ok
         FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = ?
          AND COLUMN_NAME = ?
        LIMIT 1`,
      [table, column]
    );
    return Boolean(row);
  }

  async tableExists(table) {
    const row = await this.queryOne(
      `SELECT 1 AS ok
         FROM INFORMATION_SCHEMA.TABLES
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = ?
        LIMIT 1`,
      [table]
    );
    return Boolean(row);
  }
}

module.exports = {
  reserveRepository: new ReserveRepository(),
  str,
};
