const crypto = require('crypto');
const pool = require('../../../../config/database');
const {
  getKstDateTimeString,
} = require('../utils/requestUtil');

const SOCIAL_TABLE = 'bomiora_member_social_profiles';

class SocialProfileRepository {
  async findByProviderAndIdentifier(provider, identifier) {
    const [rows] = await pool.query(
      `SELECT *
       FROM ${SOCIAL_TABLE}
       WHERE provider = ?
         AND identifier = ?
         AND mb_id IS NOT NULL
         AND mb_id != ''
       ORDER BY mp_no DESC
       LIMIT 1`,
      [provider, String(identifier)]
    );
    return rows[0] || null;
  }

  async findByProviderAndOldIdentifier(provider, identifier) {
    try {
      const [rows] = await pool.query(
        `SELECT *
         FROM ${SOCIAL_TABLE}
         WHERE provider = ?
           AND old_identifier = ?
           AND mb_id IS NOT NULL
           AND mb_id != ''
         ORDER BY mp_no DESC
         LIMIT 1`,
        [provider, String(identifier)]
      );
      return rows[0] || null;
    } catch (error) {
      if (error?.code === 'ER_BAD_FIELD_ERROR') {
        return null;
      }
      throw error;
    }
  }

  async findByProviderAndNewIdentifier(provider, identifier) {
    try {
      const [rows] = await pool.query(
        `SELECT *
         FROM ${SOCIAL_TABLE}
         WHERE provider = ?
           AND new_identifier = ?
           AND mb_id IS NOT NULL
           AND mb_id != ''
         ORDER BY mp_no DESC
         LIMIT 1`,
        [provider, String(identifier)]
      );
      return rows[0] || null;
    } catch (error) {
      if (error?.code === 'ER_BAD_FIELD_ERROR') {
        return null;
      }
      throw error;
    }
  }

  async existsLinkedAccount(provider, identifier) {
    const row = await this.findByProviderAndIdentifier(provider, identifier);
    if (row?.mb_id) return true;
    const linked = await this.findByProviderAndNewIdentifier(provider, identifier);
    return !!linked?.mb_id;
  }

  async findNaverCandidates({ email, phone }) {
    const emailNorm = String(email || '').trim().toLowerCase();
    const phoneDigits = String(phone || '').replace(/[^0-9]/g, '');
    if (!emailNorm && phoneDigits.length < 10) return [];

    try {
      const [rows] = await pool.query(
        `SELECT p.mp_no, p.mb_id, p.identifier, p.new_identifier,
                m.mb_email, m.mb_hp, m.mb_name
         FROM ${SOCIAL_TABLE} p
         INNER JOIN bomiora_member m ON m.mb_id = p.mb_id
         WHERE LOWER(p.provider) = 'naver'
           AND p.mb_id IS NOT NULL
           AND p.mb_id != ''
           AND (p.new_identifier IS NULL OR p.new_identifier = '')
           AND (
             (? <> '' AND LOWER(TRIM(IFNULL(m.mb_email, ''))) = ?)
             OR (? <> '' AND REPLACE(REPLACE(REPLACE(IFNULL(m.mb_hp, ''), '-', ''), ' ', ''), '.', '') = ?)
           )
         ORDER BY p.mp_no DESC
         LIMIT 5`,
        [emailNorm, emailNorm, phoneDigits, phoneDigits]
      );
      return rows;
    } catch (error) {
      if (error?.code === 'ER_BAD_FIELD_ERROR') {
        return [];
      }
      throw error;
    }
  }

  async insertMigrationLog(entry = {}) {
    try {
      await pool.query(
        `INSERT INTO bomiora_social_oauth_migration_log
         (mb_id, provider, status, migration_step, chain_id, mp_no,
          old_identifier, new_identifier, oauth_email, oauth_name, oauth_phone,
          oauth_sid, ip, note, extra_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          String(entry.mbId || ''),
          String(entry.provider || ''),
          String(entry.status || 'failed'),
          String(entry.migrationStep || ''),
          String(entry.chainId || ''),
          Number(entry.mpNo || 0),
          String(entry.oldIdentifier || ''),
          String(entry.newIdentifier || ''),
          String(entry.oauthEmail || ''),
          String(entry.oauthName || ''),
          String(entry.oauthPhone || ''),
          String(entry.oauthSid || ''),
          String(entry.ip || ''),
          String(entry.note || '').slice(0, 500),
          entry.extraJson ? JSON.stringify(entry.extraJson) : null,
        ]
      );
    } catch (error) {
      console.error('[SOCIAL MIGRATION LOG] 기록 실패:', error?.message || error);
    }
  }

  async setNewIdentifier(mbId, provider, newIdentifier, meta = {}) {
    const chainId = String(meta.chainId || crypto.randomBytes(8).toString('hex'));
    const now = getKstDateTimeString();
    let current = null;

    try {
      const [rows] = await pool.query(
        `SELECT mp_no, identifier, new_identifier
         FROM ${SOCIAL_TABLE}
         WHERE mb_id = ? AND provider = ?
         LIMIT 1`,
        [mbId, provider]
      );
      current = rows[0] || null;

      const [result] = await pool.query(
        `UPDATE ${SOCIAL_TABLE}
         SET new_identifier = ?, migrated_at = ?
         WHERE mb_id = ? AND provider = ?`,
        [String(newIdentifier), now, mbId, provider]
      );
      const affected = result?.affectedRows || 0;
      await this.insertMigrationLog({
        mbId,
        provider,
        status: affected > 0 ? 'success' : 'failed',
        migrationStep: 'new_identifier_update',
        chainId,
        mpNo: current?.mp_no || 0,
        oldIdentifier: current?.identifier || '',
        newIdentifier,
        oauthEmail: meta.email,
        oauthName: meta.name || meta.nickname,
        oauthPhone: meta.phone,
        ip: meta.ip,
        note: affected > 0
          ? 'new_identifier UPDATE 성공. identifier 구 값은 유지'
          : 'new_identifier UPDATE 실패. 대상 row 없음',
        extraJson: {
          previousNewIdentifier: current?.new_identifier || '',
          affectedRows: affected,
        },
      });
      if (affected === 0) {
        throw new Error('new_identifier 업데이트 대상이 없습니다.');
      }
      return affected;
    } catch (error) {
      if (error?.message !== 'new_identifier 업데이트 대상이 없습니다.') {
        await this.insertMigrationLog({
          mbId,
          provider,
          status: 'failed',
          migrationStep: 'new_identifier_update',
          chainId,
          mpNo: current?.mp_no || 0,
          oldIdentifier: current?.identifier || '',
          newIdentifier,
          oauthEmail: meta.email,
          oauthName: meta.name || meta.nickname,
          oauthPhone: meta.phone,
          ip: meta.ip,
          note: `new_identifier UPDATE 실패. ${error?.message || error}`,
        });
      }
      throw error;
    }
  }

  /**
   * PHP social_user_profile_replace() — REPLACE INTO social_profiles
   */
  async upsertProfile(mbId, provider, profile = {}) {
    const now = getKstDateTimeString();
    const identifier = String(profile.identifier || '').trim();
    if (!mbId || !provider || !identifier) {
      throw new Error('소셜 프로필 저장에 필요한 값이 없습니다.');
    }

    const objectSha = crypto
      .createHash('sha1')
      .update(JSON.stringify(profile))
      .digest('hex');

    const [existingRows] = await pool.query(
      `SELECT mp_no, identifier, mp_register_day
       FROM ${SOCIAL_TABLE}
       WHERE mb_id = ? AND provider = ?
       LIMIT 1`,
      [mbId, provider]
    );
    const existing = existingRows[0] || null;
    const profileUrl = String(profile.profileUrl || profile.profileurl || '');
    const photoUrl = String(profile.photoUrl || profile.photourl || '');
    const displayName = String(profile.displayName || profile.displayname || '');
    const description = String(profile.description || '');

    if (existing?.mp_no) {
      await pool.query(
        `UPDATE ${SOCIAL_TABLE}
         SET object_sha = ?, profileurl = ?, photourl = ?,
             displayname = ?, description = ?, mp_latest_day = ?
         WHERE mp_no = ?`,
        [objectSha, profileUrl, photoUrl, displayName, description, now, existing.mp_no]
      );
      return;
    }

    await pool.query(
      `INSERT INTO ${SOCIAL_TABLE}
       (mb_id, provider, object_sha, identifier, profileurl, photourl,
        displayname, description, mp_register_day, mp_latest_day)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        mbId,
        provider,
        objectSha,
        identifier,
        profileUrl,
        photoUrl,
        displayName,
        description,
        now,
        now,
      ]
    );
  }
}

module.exports = new SocialProfileRepository();
