const userRepository = require('../../../auth/repositories/UserRepository');
const notificationRepository = require('../repositories/NotificationRepository');
const fcmPushService = require('../services/FcmPushService');

function readBool(value) {
  if (value === true || value === 1 || value === '1') return true;
  if (typeof value === 'string') return value.toLowerCase() === 'true';
  return false;
}

function normalizeMbId(req) {
  return (
    req.body?.mb_id ||
    req.body?.mbId ||
    req.query?.mb_id ||
    req.query?.mbId ||
    ''
  )
    .toString()
    .trim();
}

class NotificationController {
  /** POST /api/user/fcm-token */
  async registerFcmToken(req, res) {
    try {
      const mbId = normalizeMbId(req);
      const fcmToken = (req.body?.fcm_token || req.body?.fcmToken || '').toString().trim();
      const platform = (req.body?.platform || 'android').toString().trim().toLowerCase();

      if (!mbId) {
        return res.status(400).json({ success: false, message: 'mb_id가 필요합니다.' });
      }
      if (!fcmToken) {
        return res.status(400).json({ success: false, message: 'fcm_token이 필요합니다.' });
      }

      const user = await userRepository.findByMbId(mbId);
      if (!user) {
        return res.status(404).json({ success: false, message: '회원을 찾을 수 없습니다.' });
      }

      await notificationRepository.upsertFcmToken({ mbId, fcmToken, platform });

      // 로그인 직후: 오늘 첫로그인 포인트가 있으면 이 기기 토큰으로 푸시
      // (지급은 login API, 푸시는 여기서 — 답변 푸시와 같이 토큰 확보 후 발송)
      let loginPointPush = null;
      try {
        const pointRepo = require('../../point/repositories/PointRepository');
        const pushFn = pointRepo.pushTodayLoginPointIfPending;
        if (typeof pushFn === 'function') {
          loginPointPush = await pushFn(mbId, fcmToken);
          console.log('[FCM] 첫로그인 포인트 푸시', mbId, loginPointPush);
        } else {
          console.warn('[FCM] pushTodayLoginPointIfPending 미로드 — 서버 재시작 필요');
        }
      } catch (e) {
        console.warn('[FCM] 첫로그인 포인트 푸시 실패:', e?.message || e);
      }

      return res.json({
        success: true,
        message: 'FCM 토큰이 등록되었습니다.',
        loginPointPush,
      });
    } catch (error) {
      console.error('[NotificationController] registerFcmToken:', error);
      return res.status(500).json({
        success: false,
        message: `FCM 토큰 등록 실패: ${error.message}`,
      });
    }
  }

  /** GET /api/user/notification-settings?mb_id= */
  async getNotificationSettings(req, res) {
    try {
      const mbId = normalizeMbId(req);
      if (!mbId) {
        return res.status(400).json({ success: false, message: 'mb_id가 필요합니다.' });
      }

      const row = await notificationRepository.findSettingsByMbId(mbId);
      if (!row) {
        return res.status(404).json({ success: false, message: '회원을 찾을 수 없습니다.' });
      }

      res.set('Cache-Control', 'private, max-age=30');
      return res.json({
        success: true,
        data: {
          order_agree: readBool(row.mb_notif_order),
          marketing_agree: readBool(row.mb_notif_marketing),
          app_push_agree: readBool(row.mb_notif_app_push),
          sms_agree: readBool(row.mb_notif_sms),
        },
      });
    } catch (error) {
      console.error('[NotificationController] getNotificationSettings:', error);
      return res.status(500).json({
        success: false,
        message: `알림 설정 조회 실패: ${error.message}`,
      });
    }
  }

  /** PUT /api/user/notification-settings */
  async updateNotificationSettings(req, res) {
    try {
      const mbId = normalizeMbId(req);
      if (!mbId) {
        return res.status(400).json({ success: false, message: 'mb_id가 필요합니다.' });
      }

      const settings = {
        orderAgree: readBool(req.body?.order_agree ?? req.body?.orderAgree),
        marketingAgree: readBool(req.body?.marketing_agree ?? req.body?.marketingAgree),
        appPushAgree: readBool(req.body?.app_push_agree ?? req.body?.appPushAgree),
        smsAgree: readBool(req.body?.sms_agree ?? req.body?.smsAgree),
      };

      const updated = await notificationRepository.updateSettings(mbId, settings);
      if (!updated) {
        return res.status(404).json({ success: false, message: '회원을 찾을 수 없습니다.' });
      }

      return res.json({
        success: true,
        message: '알림 설정이 저장되었습니다.',
        data: {
          order_agree: settings.orderAgree,
          marketing_agree: settings.marketingAgree,
          app_push_agree: settings.appPushAgree,
          sms_agree: settings.smsAgree,
        },
      });
    } catch (error) {
      console.error('[NotificationController] updateNotificationSettings:', error);
      return res.status(500).json({
        success: false,
        message: `알림 설정 저장 실패: ${error.message}`,
      });
    }
  }

  categoryFromType(type) {
    switch (String(type || '').toLowerCase()) {
      case 'login':
        return '로그인';
      case 'contact':
      case 'inquiry':
      case 'qna':
        return '1:1문의';
      case 'review':
        return '리뷰';
      case 'point':
        return '포인트 적립';
      case 'coupon':
        return '쿠폰';
      case 'announcement':
      case 'notice':
        return '공지사항';
      case 'event':
        return '이벤트';
      default:
        return '알림';
    }
  }

  asText(value) {
    if (value == null) return '';
    if (Buffer.isBuffer(value)) return value.toString('utf8');
    if (typeof value === 'object' && value.type === 'Buffer' && Array.isArray(value.data)) {
      return Buffer.from(value.data).toString('utf8');
    }
    return String(value);
  }

  toInboxItem(row) {
    const type = this.asText(row.type);
    const category = this.asText(row.category) || this.categoryFromType(type);
    return {
      id: this.asText(row.notification_id),
      notification_id: this.asText(row.notification_id),
      type,
      category,
      title: this.asText(row.title),
      body: this.asText(row.body),
      description: this.asText(row.body),
      link_id: this.asText(row.link_id) || null,
      is_read: row.is_read === 1 || row.is_read === true || row.is_read === '1',
      created_at: row.created_at,
    };
  }

  /** GET /api/user/notifications?mb_id=&limit= */
  async listNotifications(req, res) {
    try {
      const mbId = normalizeMbId(req);
      if (!mbId) {
        return res.status(400).json({ success: false, message: 'mb_id가 필요합니다.' });
      }
      const limit = Number(req.query?.limit || 10);
      const rows = await notificationRepository.listInbox(mbId, limit);
      res.set('Cache-Control', 'private, max-age=15');
      return res.json({
        success: true,
        data: rows.map((row) => this.toInboxItem(row)),
      });
    } catch (error) {
      console.error('[NotificationController] listNotifications:', error);
      return res.status(500).json({
        success: false,
        message: `알림 목록 조회 실패: ${error.message}`,
      });
    }
  }

  /** POST /api/user/notifications/read */
  async markNotificationRead(req, res) {
    try {
      const mbId = normalizeMbId(req);
      const notificationId = (
        req.body?.notification_id ||
        req.body?.notificationId ||
        req.body?.id ||
        ''
      )
        .toString()
        .trim();
      if (!mbId) {
        return res.status(400).json({ success: false, message: 'mb_id가 필요합니다.' });
      }
      if (!notificationId) {
        return res.status(400).json({ success: false, message: 'notification_id가 필요합니다.' });
      }
      await notificationRepository.markInboxRead(mbId, notificationId);
      return res.json({ success: true });
    } catch (error) {
      console.error('[NotificationController] markNotificationRead:', error);
      return res.status(500).json({
        success: false,
        message: `알림 읽음 처리 실패: ${error.message}`,
      });
    }
  }

  /** DELETE /api/user/notifications/:notificationId */
  async deleteNotification(req, res) {
    try {
      const mbId = normalizeMbId(req);
      const notificationId = (
        req.params?.notificationId ||
        req.body?.notification_id ||
        ''
      )
        .toString()
        .trim();
      if (!mbId) {
        return res.status(400).json({ success: false, message: 'mb_id가 필요합니다.' });
      }
      if (!notificationId) {
        return res.status(400).json({ success: false, message: 'notification_id가 필요합니다.' });
      }
      await notificationRepository.deleteInboxItem(mbId, notificationId);
      return res.json({ success: true });
    } catch (error) {
      console.error('[NotificationController] deleteNotification:', error);
      return res.status(500).json({
        success: false,
        message: `알림 삭제 실패: ${error.message}`,
      });
    }
  }

  /**
   * POST /api/user/fcm-test (개발용 — title/body/data 로 본인에게 테스트 푸시)
   */
  async sendTestPush(req, res) {
    try {
      if (process.env.NODE_ENV === 'production' && process.env.FCM_TEST_ENABLED !== 'true') {
        return res.status(403).json({ success: false, message: '테스트 푸시는 비활성화되어 있습니다.' });
      }

      const mbId = normalizeMbId(req);
      const title = (req.body?.title || '보미오라 테스트').toString();
      const body = (req.body?.body || '푸시 알림 테스트입니다.').toString();
      const data = req.body?.data && typeof req.body.data === 'object' ? req.body.data : { type: 'order' };

      if (!mbId) {
        return res.status(400).json({ success: false, message: 'mb_id가 필요합니다.' });
      }

      const rows = await notificationRepository.findTokensByMbId(mbId);
      const tokens = rows.map((r) => r.fcm_token);
      const result = await fcmPushService.sendMulticast(tokens, { title, body, data });

      return res.json({ success: true, data: result });
    } catch (error) {
      console.error('[NotificationController] sendTestPush:', error);
      return res.status(500).json({
        success: false,
        message: `테스트 푸시 실패: ${error.message}`,
      });
    }
  }
}

module.exports = new NotificationController();
