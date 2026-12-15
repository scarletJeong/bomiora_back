const crypto = require('crypto');
const pool = require('../../../../config/database');
const { TtlCache } = require('../../../../utils/ttlCache');

const settingsCache = new TtlCache(180_000);

function hashFcmToken(fcmToken) {
  return crypto.createHash('sha256').update(fcmToken, 'utf8').digest('hex');
}

class NotificationRepository {
  cacheKey(mbId) {
    return `settings:${String(mbId || '').trim()}`;
  }

  rememberSettings(mbId, row) {
    const id = String(mbId || '').trim();
    if (!id || !row) return;
    settingsCache.set(this.cacheKey(id), row);
  }

  warmSettings(mbId) {
    const id = String(mbId || '').trim();
    if (!id) return;
    this.findSettingsByMbId(id).catch(() => {});
  }

  async findSettingsByMbId(mbId) {
    const id = String(mbId || '').trim();
    if (!id) return null;
    return settingsCache.getOrSet(this.cacheKey(id), async () => {
      const [rows] = await pool.query(
        `SELECT mb_notif_order, mb_notif_marketing, mb_notif_app_push, mb_notif_sms
         FROM bomiora_member
         WHERE mb_id = ?
         LIMIT 1`,
        [id]
      );
      return rows[0] || null;
    });
  }

  async updateSettings(mbId, settings) {
    const id = String(mbId || '').trim();
    const order = settings.orderAgree ? 1 : 0;
    const marketing = settings.marketingAgree ? 1 : 0;
    const appPush = settings.appPushAgree ? 1 : 0;
    const sms = settings.smsAgree ? 1 : 0;
    const [result] = await pool.query(
      `UPDATE bomiora_member
       SET mb_notif_order = ?,
           mb_notif_marketing = ?,
           mb_notif_app_push = ?,
           mb_notif_sms = ?,
           mb_mailling = ?,
           mb_sms = ?
       WHERE mb_id = ?`,
      [order, marketing, appPush, sms, marketing, marketing, id]
    );
    if (!result.affectedRows) return false;
    this.rememberSettings(id, {
      mb_notif_order: order,
      mb_notif_marketing: marketing,
      mb_notif_app_push: appPush,
      mb_notif_sms: sms,
    });
    return true;
  }

  async upsertFcmToken({ mbId, fcmToken, platform }) {
    const tokenHash = hashFcmToken(fcmToken);
    try {
      await pool.query(
        `INSERT INTO bomiora_member_fcm_token (mb_id, fcm_token, fcm_token_hash, platform)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           mb_id = VALUES(mb_id),
           fcm_token = VALUES(fcm_token),
           platform = VALUES(platform),
           updated_at = CURRENT_TIMESTAMP`,
        [mbId, fcmToken, tokenHash, platform]
      );
    } catch (error) {
      if (error && error.code === 'ER_NO_SUCH_TABLE') {
        console.warn(
          '[NotificationRepository] bomiora_member_fcm_token 없음 — ensureAppSchema 후 재시도 필요'
        );
        return;
      }
      throw error;
    }
  }

  async deleteFcmToken(fcmToken) {
    const tokenHash = hashFcmToken(fcmToken);
    try {
      await pool.query(
        'DELETE FROM bomiora_member_fcm_token WHERE fcm_token_hash = ?',
        [tokenHash]
      );
    } catch (error) {
      if (error && error.code === 'ER_NO_SUCH_TABLE') return;
      throw error;
    }
  }

  async findTokensByMbId(mbId) {
    try {
      const [rows] = await pool.query(
        `SELECT fcm_token, platform
         FROM bomiora_member_fcm_token
         WHERE mb_id = ?`,
        [mbId]
      );
      return rows;
    } catch (error) {
      if (error && error.code === 'ER_NO_SUCH_TABLE') return [];
      throw error;
    }
  }

  async memberExists(mbId) {
    const row = await this.findSettingsByMbId(mbId);
    return !!row;
  }

  /** 알림 인박스 upsert (푸시 발송 시 서버 보관) */
  async upsertInboxItem({
    mbId,
    notificationId,
    type = '',
    category = '',
    title = '',
    body = '',
    linkId = null,
  }) {
    const id = String(mbId || '').trim();
    const notiId = String(notificationId || '').trim();
    if (!id || !notiId) return false;
    await pool.query(
      `INSERT INTO bomiora_member_notification
        (mb_id, notification_id, type, category, title, body, link_id, is_read, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, NOW())
       ON DUPLICATE KEY UPDATE
         type = VALUES(type),
         category = VALUES(category),
         title = VALUES(title),
         body = VALUES(body),
         link_id = VALUES(link_id)`,
      [
        id,
        notiId.slice(0, 100),
        String(type || '').slice(0, 32),
        String(category || '').slice(0, 50),
        String(title || '').slice(0, 255),
        body == null ? '' : String(body),
        linkId == null || linkId === '' ? null : String(linkId).slice(0, 100),
      ]
    );
    return true;
  }

  async listInbox(mbId, limit = 10) {
    const id = String(mbId || '').trim();
    if (!id) return [];
    const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 100);
    const [rows] = await pool.query(
      `SELECT notification_id, type, category, title, body, link_id, is_read, created_at
         FROM bomiora_member_notification
        WHERE mb_id = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?`,
      [id, safeLimit]
    );
    return rows;
  }

  async markInboxRead(mbId, notificationId) {
    const id = String(mbId || '').trim();
    const notiId = String(notificationId || '').trim();
    if (!id || !notiId) return false;
    const [result] = await pool.query(
      `UPDATE bomiora_member_notification
          SET is_read = 1
        WHERE mb_id = ? AND notification_id = ?`,
      [id, notiId]
    );
    return result.affectedRows > 0;
  }

  async deleteInboxItem(mbId, notificationId) {
    const id = String(mbId || '').trim();
    const notiId = String(notificationId || '').trim();
    if (!id || !notiId) return false;
    const [result] = await pool.query(
      `DELETE FROM bomiora_member_notification
        WHERE mb_id = ? AND notification_id = ?`,
      [id, notiId]
    );
    return result.affectedRows > 0;
  }
}

module.exports = new NotificationRepository();
