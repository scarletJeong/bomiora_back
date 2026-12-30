const reserveService = require('../services/ReserveService');

function mbIdOf(req) {
  return String(req.query.mb_id || req.body?.mb_id || '').trim();
}

class ReserveController {
  async search(req, res) {
    try {
      const filters = {
        q: String(req.query.q || '').trim(),
        sido: String(req.query.sido || '').trim(),
        sigungu: String(req.query.sigungu || '').trim(),
        specialty: String(req.query.specialty || '').trim(),
        mbId: mbIdOf(req),
        qNameOnly: String(req.query.q_name_only || '') === '1',
      };
      if (req.query.south && req.query.west && req.query.north && req.query.east) {
        filters.bbox = [
          Number(req.query.south),
          Number(req.query.west),
          Number(req.query.north),
          Number(req.query.east),
        ];
      }
      if (req.query.lat && req.query.lng) {
        filters.lat = Number(req.query.lat);
        filters.lng = Number(req.query.lng);
        if (req.query.radius_km) filters.radiusKm = Number(req.query.radius_km);
      }
      const items = await reserveService.search(filters);
      res.json({ success: true, count: items.length, items });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message || '병원 검색에 실패했습니다.' });
    }
  }

  async filters(req, res) {
    try {
      const data = await reserveService.filters();
      res.json({ success: true, ...data });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message || '검색 조건을 불러오지 못했습니다.' });
    }
  }

  async detail(req, res) {
    try {
      const data = await reserveService.detail(Number(req.params.id), mbIdOf(req));
      if (!data) return res.status(404).json({ success: false, message: '병원을 찾을 수 없습니다.' });
      res.json({ success: true, ...data });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message || '병원 정보를 불러오지 못했습니다.' });
    }
  }

  async slots(req, res) {
    try {
      const hospital = await reserveService.getPublished(Number(req.params.id));
      if (!hospital) return res.status(404).json({ success: false, message: '병원을 찾을 수 없습니다.' });
      const date = String(req.query.date || '').trim();
      const slots = await reserveService.slotOptions(hospital, date);
      res.json({ success: true, date, slots });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message || '예약 가능 시간을 불러오지 못했습니다.' });
    }
  }

  async consultOptions(req, res) {
    try {
      const items = await reserveService.consultOptions(Number(req.params.id));
      res.json({ success: true, items });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message || '진료 항목을 불러오지 못했습니다.' });
    }
  }

  async consent(req, res) {
    try {
      const consent = await reserveService.activeConsent();
      if (!consent) return res.status(404).json({ success: false, message: '동의 안내 문구가 준비되지 않았습니다.' });
      res.json({
        success: true,
        version: String(consent.ct_version || ''),
        body: String(consent.ct_body || ''),
      });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message || '동의 문구를 불러오지 못했습니다.' });
    }
  }

  async qualifyOptions(req, res) {
    res.json({ success: true, ...reserveService.qualifyOptions() });
  }

  async getQualify(req, res) {
    try {
      const mbId = mbIdOf(req);
      if (!mbId) return res.status(400).json({ success: false, message: '로그인이 필요합니다.' });
      const data = await reserveService.getQualify(mbId);
      res.json({ success: true, ...data });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message || '자격확인 정보를 불러오지 못했습니다.' });
    }
  }

  async saveQualify(req, res) {
    try {
      const mbId = mbIdOf(req);
      if (!mbId) return res.status(401).json({ success: false, message: '로그인이 필요합니다.' });
      const error = await reserveService.saveQualify(
        mbId,
        String(req.body.area || '').trim(),
        String(req.body.special || '').trim()
      );
      if (error) return res.status(400).json({ success: false, message: error });
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message || '자격확인 저장에 실패했습니다.' });
    }
  }

  async profileReady(req, res) {
    try {
      const mbId = mbIdOf(req);
      if (!mbId) return res.status(400).json({ success: false, message: '로그인이 필요합니다.' });
      const profile = await reserveService.healthProfile(mbId);
      res.json({
        success: true,
        ready: reserveService.profileReady(profile),
        profile: profile || null,
      });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message || '건강 프로필을 불러오지 못했습니다.' });
    }
  }

  async createBooking(req, res) {
    try {
      const mbId = mbIdOf(req);
      if (!mbId) return res.status(401).json({ success: false, message: '로그인이 필요합니다.' });
      const [ok, result] = await reserveService.createBooking(mbId, req.body || {});
      if (!ok) return res.status(400).json({ success: false, message: result });
      res.json({
        success: true,
        message: '희망 일정 신청이 접수되었습니다. 병원 확인 후 안내됩니다.',
        booking: {
          id: Number(result.bk_id),
          status: result.bk_status,
          date: result.bk_requested_date,
          time: result.bk_requested_time,
        },
      });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message || '예약 신청에 실패했습니다.' });
    }
  }

  async listBookings(req, res) {
    try {
      const mbId = mbIdOf(req);
      if (!mbId) return res.status(401).json({ success: false, message: '로그인이 필요합니다.' });
      const items = await reserveService.memberBookings(mbId);
      res.json({ success: true, items });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message || '예약 목록을 불러오지 못했습니다.' });
    }
  }

  async bookingCount(req, res) {
    try {
      const mbId = mbIdOf(req);
      if (!mbId) return res.status(400).json({ success: false, message: '로그인이 필요합니다.' });
      const count = await reserveService.openBookingCount(mbId);
      res.json({ success: true, count });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message || '예약 건수를 불러오지 못했습니다.' });
    }
  }

  async bookingDetail(req, res) {
    try {
      const mbId = mbIdOf(req);
      if (!mbId) return res.status(401).json({ success: false, message: '로그인이 필요합니다.' });
      const item = await reserveService.memberBooking(mbId, Number(req.params.id));
      if (!item) return res.status(404).json({ success: false, message: '예약을 찾을 수 없습니다.' });
      res.json({ success: true, booking: item });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message || '예약 상세를 불러오지 못했습니다.' });
    }
  }

  async cancelBooking(req, res) {
    try {
      const mbId = mbIdOf(req);
      if (!mbId) return res.status(401).json({ success: false, message: '로그인이 필요합니다.' });
      const [ok, result] = await reserveService.cancelBooking(
        mbId,
        Number(req.params.id),
        req.body?.cancel_reason
      );
      if (!ok) return res.status(400).json({ success: false, message: result });
      res.json({
        success: true,
        booking: { id: Number(result.bk_id), status: result.bk_status },
      });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message || '예약 취소에 실패했습니다.' });
    }
  }

  async listFavorites(req, res) {
    try {
      const mbId = mbIdOf(req);
      if (!mbId) return res.status(401).json({ success: false, message: '로그인이 필요합니다.' });
      const items = await reserveService.listFavorites(mbId);
      res.json({ success: true, count: items.length, items });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message || '찜한 병원을 불러오지 못했습니다.' });
    }
  }

  async toggleFavorite(req, res) {
    try {
      const mbId = mbIdOf(req);
      if (!mbId) return res.status(401).json({ success: false, message: '로그인이 필요합니다.' });
      const [ok, result] = await reserveService.toggleFavorite(mbId, Number(req.params.id));
      if (!ok) return res.status(400).json({ success: false, message: result });
      res.json({ success: true, ...result });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message || '찜 처리에 실패했습니다.' });
    }
  }
}

module.exports = new ReserveController();
