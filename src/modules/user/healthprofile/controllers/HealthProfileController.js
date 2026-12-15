const healthProfileRepository = require('../repositories/HealthProfileRepository');
const { TtlCache } = require('../../../../utils/ttlCache');

const healthProfileCache = new TtlCache(120_000);

class HealthProfileController {
  normalizeAnswer102(body) {
    const raw =
      body?.answer102 ??
      body?.answer_10_2 ??
      body?.answer10_2 ??
      '';
    const s = String(raw).trim();
    return s || null;
  }

  formatMultipleChoice(value) {
    if (!value || !String(value).trim()) return '';
    const unique = [];
    String(value)
      .split(/[,|]/)
      .map((x) => x.trim())
      .filter(Boolean)
      .forEach((item) => {
        if (!unique.includes(item)) unique.push(item);
      });
    return unique.join('|');
  }

  /** Cafe24 바이너리/latin1 varchar → mysql2 Buffer JSON 방지 */
  asText(value) {
    if (value == null) return '';
    if (Buffer.isBuffer(value)) return value.toString('utf8');
    if (typeof value === 'object' && value.type === 'Buffer' && Array.isArray(value.data)) {
      return Buffer.from(value.data).toString('utf8');
    }
    return String(value);
  }

  toResponse(row) {
    if (!row) return null;
    const t = (v) => this.asText(v);
    return {
      pfNo: row.pf_no,
      mbId: t(row.mb_id),
      answer1: t(row.answer_1),
      answer2: t(row.answer_2),
      answer3: t(row.answer_3),
      answer4: t(row.answer_4),
      answer5: t(row.answer_5),
      answer6: t(row.answer_6),
      answer7: t(row.answer_7),
      answer8: t(row.answer_8),
      answer9: t(row.answer_9),
      answer10: t(row.answer_10),
      answer102: t(row.answer_10_2),
      answer11: t(row.answer_11),
      answer12: t(row.answer_12),
      answer13: t(row.answer_13),
      answer13Period: t(row.answer_13_period),
      answer13Dosage: t(row.answer_13_dosage),
      answer13Medicine: t(row.answer_13_medicine),
      answer71: t(row.answer_7_1),
      answer13Sideeffect: t(row.answer_13_sideeffect),
      pfWdatetime: row.pf_wdatetime,
      pfMdatetime: row.pf_mdatetime,
      pfIp: t(row.pf_ip),
      pfMemo: t(row.pf_memo),
    };
  }

  bodyToFields(body) {
    return {
      mb_id: body.mbId,
      answer_1: body.answer1,
      answer_2: body.answer2,
      answer_3: body.answer3,
      answer_4: body.answer4,
      answer_5: body.answer5,
      answer_6: body.answer6,
      answer_7: body.answer7,
      answer_8: this.formatMultipleChoice(body.answer8),
      answer_9: this.formatMultipleChoice(body.answer9),
      answer_10: body.answer10,
      answer_10_2: this.normalizeAnswer102(body),
      answer_11: this.formatMultipleChoice(body.answer11),
      answer_12: this.formatMultipleChoice(body.answer12),
      answer_13: body.answer13,
      answer_13_period: body.answer13Period,
      answer_13_dosage: body.answer13Dosage,
      answer_13_medicine: body.answer13Medicine,
      answer_7_1: body.answer71,
      answer_13_sideeffect: body.answer13Sideeffect,
      pf_ip: '127.0.0.1',
      pf_memo: body.pfMemo
    };
  }

  invalidate(mbId) {
    const id = String(mbId || '').trim();
    if (id) healthProfileCache.store.delete(`hp:${id}`);
  }

  async getHealthProfile(req, res) {
    try {
      const userId = req.params.userId;
      const payload = await healthProfileCache.getOrSet(`hp:${userId}`, async () => {
        const row = await healthProfileRepository.findByMbId(userId);
        if (!row) return { success: true, message: '문진표가 없습니다', data: null };
        return { success: true, message: '문진표 조회 성공', data: this.toResponse(row) };
      });
      res.set('Cache-Control', 'private, max-age=60');
      return res.json(payload);
    } catch (error) {
      return res.status(500).json({ success: false, message: '문진표 조회 중 오류가 발생했습니다', error: error.message });
    }
  }

  async saveHealthProfile(req, res) {
    try {
      const fields = this.bodyToFields(req.body);
      const requestedPfNo = Number(req.body.pfNo ?? req.body.pf_no);
      let saved;
      if (Number.isFinite(requestedPfNo) && requestedPfNo > 0) {
        saved = await healthProfileRepository.update(
          requestedPfNo,
          fields.mb_id,
          fields
        );
      } else {
        const exists = await healthProfileRepository.findByMbId(fields.mb_id);
        saved = exists
          ? await healthProfileRepository.update(exists.pf_no, fields.mb_id, fields)
          : await healthProfileRepository.create(fields);
      }
      if (!saved) {
        return res.status(404).json({
          success: false,
          message: '수정할 문진표를 찾을 수 없습니다',
        });
      }
      this.invalidate(fields.mb_id);

      return res.status(201).json({ success: true, message: '문진표가 저장되었습니다', data: this.toResponse(saved) });
    } catch (error) {
      return res.status(500).json({ success: false, message: '문진표 저장 중 오류가 발생했습니다', error: error.message });
    }
  }

  async updateHealthProfile(req, res) {
    try {
      const pfNo = Number(req.params.pfNo);
      const mbId = req.body.mbId;
      const updated = await healthProfileRepository.update(
        pfNo,
        mbId,
        this.bodyToFields(req.body)
      );
      if (!updated) {
        return res.status(404).json({ success: false, message: `문진표를 찾을 수 없습니다. 문진표 번호: ${pfNo}, 사용자 ID: ${mbId}`, error: `문진표를 찾을 수 없습니다. 문진표 번호: ${pfNo}, 사용자 ID: ${mbId}` });
      }
      this.invalidate(mbId);
      return res.json({ success: true, message: '문진표가 수정되었습니다', data: this.toResponse(updated) });
    } catch (error) {
      return res.status(500).json({ success: false, message: '문진표 수정 중 오류가 발생했습니다', error: error.message });
    }
  }

  async deleteHealthProfile(req, res) {
    try {
      const pfNo = Number(req.params.pfNo);
      const mbId = req.query.mbId;
      const deleted = await healthProfileRepository.delete(pfNo, mbId);
      if (!deleted) {
        return res.status(404).json({ success: false, message: `문진표를 찾을 수 없습니다. 문진표 번호: ${pfNo}, 사용자 ID: ${mbId}`, error: `문진표를 찾을 수 없습니다. 문진표 번호: ${pfNo}, 사용자 ID: ${mbId}` });
      }
      this.invalidate(mbId);
      return res.json({ success: true, message: '문진표가 삭제되었습니다', data: null });
    } catch (error) {
      return res.status(500).json({ success: false, message: '문진표 삭제 중 오류가 발생했습니다', error: error.message });
    }
  }

  async hasHealthProfile(req, res) {
    try {
      const exists = await healthProfileRepository.existsByMbId(req.params.userId);
      return res.json({ success: true, message: '조회 완료', data: exists });
    } catch (error) {
      return res.status(500).json({ success: false, message: '문진표 존재 여부 확인 중 오류가 발생했습니다', error: error.message });
    }
  }

  async analyzeHealthProfile(req, res) {
    try {
      const row = await healthProfileRepository.findByMbId(req.params.userId);
      if (!row) {
        return res.status(404).json({ success: false, message: '문진표를 찾을 수 없습니다', error: '문진표를 찾을 수 없습니다' });
      }
      return res.json({ success: true, message: '건강 상태 분석 완료', data: null });
    } catch (error) {
      return res.status(500).json({ success: false, message: '건강 상태 분석 중 오류가 발생했습니다', error: error.message });
    }
  }
}

module.exports = new HealthProfileController();
