const qaRepository = require('../repositories/QaRepository');
const fs = require('fs');
const path = require('path');
const {
  SUBDIRS,
  isMirrorEnabled,
  mirrorImageToCafe24,
  mirrorUploadedFile,
} = require('../../../../utils/cafe24ImageMirror');

const QA_UPLOAD_DIR =
  process.env.QA_IMAGE_UPLOAD_DIR || path.join(process.cwd(), 'uploads', 'qa_images');

class QaController {
  getUploadDir() {
    return QA_UPLOAD_DIR;
  }

  /** Cafe24 data/qa_images 로 미러 (관리자 PHP에서 조회) */
  _mirrorQaImageToCafe24(filename, buf, mime) {
    return mirrorImageToCafe24({
      subdir: SUBDIRS.qa,
      filename,
      buf,
      mime,
    });
  }

  /** create body.images: [{ filename, mime, data(base64) }] → 저장 후 URL */
  _saveBase64Images(images) {
    const urls = [];
    const mirrorJobs = [];
    if (!Array.isArray(images) || images.length === 0) return { urls, mirrorJobs };
    if (!fs.existsSync(QA_UPLOAD_DIR)) {
      fs.mkdirSync(QA_UPLOAD_DIR, { recursive: true });
    }
    const mimeExt = {
      'image/jpeg': '.jpg',
      'image/jpg': '.jpg',
      'image/png': '.png',
      'image/gif': '.gif',
      'image/webp': '.webp',
    };
    for (const item of images.slice(0, 3)) {
      if (!item || typeof item !== 'object') continue;
      let raw = String(item.data || item.base64 || '').trim();
      if (!raw) continue;
      raw = raw.replace(/^data:[^;]+;base64,/i, '');
      let buf;
      try {
        buf = Buffer.from(raw, 'base64');
      } catch (_) {
        continue;
      }
      if (!buf.length || buf.length > 5 * 1024 * 1024) continue;

      const mime = String(item.mime || item.contentType || '').toLowerCase();
      let ext = mimeExt[mime] || path.extname(String(item.filename || item.name || '')).toLowerCase();
      if (!ext || ext.length > 5) ext = '.jpg';
      const filename = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}${ext}`;
      fs.writeFileSync(path.join(QA_UPLOAD_DIR, filename), buf);
      // 앱/상세는 Node 즉시 서빙 URL을 씀 (Cafe24 미러 완료를 기다리지 않음)
      const localUrl = `/api/qa/images/${filename}`;
      urls.push(localUrl);
      if (isMirrorEnabled()) {
        mirrorJobs.push(
          this._mirrorQaImageToCafe24(filename, buf, mime || 'image/jpeg').catch(() => false)
        );
      }
    }
    return { urls, mirrorJobs };
  }

  async uploadImage(req, res) {
    try {
      if (!req.file) {
        return res.status(400).json({
          success: false,
          message: '??? ????.',
        });
      }
      const filename = req.file.filename;
      const localUrl = `/api/qa/images/${filename}`;
      if (isMirrorEnabled()) {
        mirrorUploadedFile({
          subdir: SUBDIRS.qa,
          filePath: req.file.path,
          filename,
          mime: req.file.mimetype || 'application/octet-stream',
          localUrl,
        }).catch(() => false);
      }
      return res.json({
        success: true,
        filename,
        url: localUrl,
        message: '이미지가 업로드되었습니다.',
      });
    } catch (error) {
      return res.status(400).json({
        success: false,
        message: `??? ??: ${error.message}`,
      });
    }
  }

  async getImage(req, res) {
    try {
      const filePath = path.join(QA_UPLOAD_DIR, req.params.filename);
      if (!fs.existsSync(filePath)) {
        return res.status(404).end();
      }
      const ext = path.extname(filePath).toLowerCase();
      const contentTypeMap = {
        '.png': 'image/png',
        '.gif': 'image/gif',
        '.webp': 'image/webp',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
      };
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Content-Type', contentTypeMap[ext] || 'application/octet-stream');
      return fs.createReadStream(filePath).pipe(res);
    } catch (_) {
      return res.status(404).end();
    }
  }

  _asText(value) {
    if (value == null) return value;
    if (Buffer.isBuffer(value)) return value.toString('utf8');
    if (typeof value === 'object' && value.type === 'Buffer' && Array.isArray(value.data)) {
      try {
        return Buffer.from(value.data).toString('utf8');
      } catch (_) {
        return value;
      }
    }
    return value;
  }

  _asInt(value, fallback = 0) {
    if (value == null) return fallback;
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  _isClosedRow(contact) {
    if (!contact) return false;
    if (contact.is_closed != null && contact.is_closed !== undefined) {
      return Number(contact.is_closed) === 1;
    }
    const wr8 = String(contact.wr_8 ?? '').trim();
    return wr8 === '1' || wr8.toLowerCase() === 'closed' || wr8 === 'Y';
  }

  _isCloseRequest(body) {
    if (body == null) return false;
    const closed = body.is_closed;
    if (closed === 1 || closed === '1' || closed === true) return true;
    const wr8 = String(body.wr_8 ?? '').trim();
    return wr8 === '1' || wr8.toLowerCase() === 'closed' || wr8 === 'Y';
  }

  /** ????(ca_name) / ????(wr_6) ? ? ?? */
  _normalizeInquiryFields(body = {}) {
    const caName = (body.ca_name || body.primary_type || body.primaryType || '')
      .toString()
      .trim();
    const wr6 = (
      body.wr_6 ||
      body.inquiry_detail_type ||
      body.detail_type ||
      body.detailType ||
      ''
    )
      .toString()
      .trim();
    return { caName, wr6 };
  }

  _extractImageUrls(html) {
    const raw = String(html || '');
    if (!raw) return [];
    const decoded = raw
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/gi, '&');
    const urls = [];
    const re = /<img[^>]+src\s*=\s*["']([^"']+)["']/gi;
    let match;
    while ((match = re.exec(decoded))) {
      const src = String(match[1] || '').trim();
      if (src) urls.push(src);
    }
    return urls;
  }

  _mergeWrOption(existing) {
    const parts = String(existing || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!parts.includes('html1') && !parts.includes('html2')) {
      parts.push('html1');
    }
    return parts.join(',');
  }

  _answeredFlag(contact) {
    if (!contact) return 0;
    if (contact.latest_wr_is_comment != null || contact.wr_is_comment != null) {
      // 목록 SELECT 에서 wr_7 기준으로 이미 계산된 값 우선
      const fromList = this._asInt(
        contact.latest_wr_is_comment ?? contact.wr_is_comment,
        0,
      );
      if (fromList === 1) return 1;
    }
    const wr7 = this._asText(contact.wr_7) ?? '';
    return wr7.trim() !== '' ? 1 : 0;
  }

  /** 목록 카드용 — 본문 미리보기·상태만. 이미지·답변 본문은 상세에서. */
  toListMap(contact) {
    const answered = this._answeredFlag(contact);
    return {
      wr_id: this._asInt(contact.wr_id, 0),
      wr_subject: this._asText(contact.wr_subject) ?? '',
      wr_content: this._asText(contact.wr_content) ?? '',
      mb_id: this._asText(contact.mb_id) ?? '',
      wr_datetime: contact.wr_datetime,
      wr_parent: this._asInt(contact.wr_parent, 0),
      ca_name: this._asText(contact.ca_name) ?? '',
      wr_6: this._asText(contact.wr_6) ?? '',
      wr_is_comment: answered,
      is_closed: this._isClosedRow(contact) ? 1 : 0,
      followup_count: 0,
      latest_wr_id: this._asInt(contact.latest_wr_id || contact.wr_id, 0),
      latest_wr_is_comment: answered,
    };
  }

  toMap(contact) {
    const wr8 = this._asText(contact.wr_8) ?? '';
    const closed = this._isClosedRow(contact);
    const wrContent = this._asText(contact.wr_content) ?? '';
    const wr7 = this._asText(contact.wr_7) ?? '';
    const answered = wr7.trim() !== '' ? 1 : 0;
    return {
      wr_id: this._asInt(contact.wr_id, 0),
      wr_subject: this._asText(contact.wr_subject) ?? '',
      wr_content: wrContent,
      mb_id: this._asText(contact.mb_id) ?? '',
      wr_name: this._asText(contact.wr_name) ?? '',
      wr_email: this._asText(contact.wr_email) ?? '',
      wr_datetime: contact.thread_last_datetime ?? contact.wr_datetime,
      wr_last: contact.wr_last,
      wr_comment: this._asInt(contact.wr_comment, 0),
      wr_reply: wr7.trim() !== '' ? wr7 : (this._asText(contact.wr_reply) ?? ''),
      wr_7: wr7,
      wr_parent: this._asInt(contact.wr_parent, 0),
      ca_name: this._asText(contact.ca_name) ?? '',
      wr_6: this._asText(contact.wr_6) ?? '',
      wr_hit: this._asInt(contact.wr_hit, 0),
      wr_option: this._asText(contact.wr_option),
      image_urls: this._extractImageUrls(wrContent),
      wr_is_comment: answered,
      wr_8: wr8,
      is_closed: closed ? 1 : 0,
      followup_count: 0,
      thread_last_datetime: contact.thread_last_datetime ?? contact.wr_datetime ?? null,
      latest_wr_id: this._asInt(contact.latest_wr_id || contact.wr_id, 0),
      latest_wr_is_comment: answered,
    };
  }

  getClientIp(req) {
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded) return String(forwarded).split(',')[0].trim();
    return req.socket?.remoteAddress || '0.0.0.0';
  }

  async getMyList(req, res) {
    try {
      const identity = {
        mbId: req.query.mb_id || req.query.mbId,
        mbEmail: req.query.mb_email || req.query.mbEmail,
      };
      try {
        await qaRepository.autoCloseExpiredForIdentity(identity);
      } catch (err) {
        console.warn('[QA] 일괄 자동종료 스킵:', err?.message || err);
      }
      const contacts = await qaRepository.findThreadsByIdentity(identity);
      return res.json({
        success: true,
        data: contacts.map((c) => this.toListMap(c)),
      });
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: `문의내역 조회 오류: ${error.message}`,
      });
    }
  }

  /** GET /api/qa/by-order?mb_id=&od_id= — 주문번호 기준 최신 문의 */
  async getByOrder(req, res) {
    try {
      const odId = String(req.query.od_id || req.query.odId || '').trim();
      if (!odId) {
        return res.status(400).json({
          success: false,
          message: '주문번호가 필요합니다.',
        });
      }
      const identity = {
        mbId: req.query.mb_id || req.query.mbId,
        mbEmail: req.query.mb_email || req.query.mbEmail,
      };
      try {
        await qaRepository.autoCloseExpiredForIdentity(identity);
      } catch (err) {
        console.warn('[QA] 주문문의 자동종료 스킵:', err?.message || err);
      }
      const row = await qaRepository.findLatestRootByOrder({
        ...identity,
        odId,
      });
      if (!row) {
        return res.json({ success: true, data: null });
      }
      return res.json({
        success: true,
        data: this.toMap(row),
      });
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: `주문 문의 조회 오류: ${error.message}`,
      });
    }
  }

  _repliesPayload(contact) {
    if (!contact) return [];
    const wr7 = this._asText(contact.wr_7) ?? '';
    if (wr7.trim() !== '') {
      return [
        {
          wr_id: this._asInt(contact.wr_id, 0),
          wr_content: wr7,
          wr_datetime: contact.wr_last || contact.wr_datetime,
          wr_name: this._asText(contact.wr_9) || '관리자',
          wr_option: this._asText(contact.wr_option),
        },
      ];
    }
    return [];
  }

  async getDetail(req, res) {
    try {
      const wrId = Number(req.params.wrId);
      if (!Number.isFinite(wrId) || wrId <= 0) {
        return res.status(404).json({
          success: false,
          message: '문의를 찾을 수 없습니다.',
        });
      }
      const contact = await qaRepository.findById(wrId);
      if (!contact) {
        return res.status(404).json({ success: false, message: '문의를 찾을 수 없습니다.' });
      }

      const rootId = Number(contact.wr_parent || wrId) || wrId;
      const mapped = this.toMap(contact);
      const replies = this._repliesPayload(contact);

      qaRepository
        .update(wrId, { wr_hit: (contact.wr_hit || 0) + 1 })
        .catch(() => {});
      qaRepository.autoCloseThreadIfExpired(rootId).catch(() => {});

      return res.json({
        success: true,
        data: { ...mapped, replies },
        thread: [mapped],
        root_wr_id: rootId,
      });
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: `문의 상세 조회 오류: ${error.message}`,
      });
    }
  }

  async create(req, res) {
    try {
      const parentWrIdRaw = req.body.parent_wr_id ?? req.body.parentWrId ?? null;
      if (parentWrIdRaw != null && String(parentWrIdRaw).trim() !== '') {
        return res.status(400).json({
          success: false,
          message: '?? ??? ???? ????. ? ??? ??? ???.',
        });
      }

      const [maxWrId, maxWrNum] = await Promise.all([
        qaRepository.findMaxWrId(),
        qaRepository.findMaxWrNum(),
      ]);
      const nextWrId = maxWrId + 1;
      const nextWrNum = maxWrNum + 1;
      const now = new Date();
      const { caName, wr6 } = this._normalizeInquiryFields(req.body);

      let content = String(req.body.wr_content ?? '');
      const imageSaved = this._saveBase64Images(req.body.images);
      const imageUrls = imageSaved.urls || [];
      // Cafe24 미러는 백그라운드 — 문의 접수 응답을 막지 않음
      if (imageSaved.mirrorJobs && imageSaved.mirrorJobs.length) {
        Promise.all(imageSaved.mirrorJobs).catch(() => {});
      }
      if (imageUrls.length > 0) {
        const imgs = imageUrls.map((u) => `<img src="${u}">`).join('\n');
        content = `${content}\n${imgs}`;
      }

      const contact = {
        wr_id: nextWrId,
        wr_num: nextWrNum,
        wr_reply: '',
        wr_parent: nextWrId, // single Q&A root
        wr_comment: 0,
        wr_comment_reply: '',
        wr_is_comment: 0,
        ca_name: caName,
        wr_option: this._mergeWrOption(req.body.wr_option || ''),
        wr_subject: req.body.wr_subject,
        wr_content: content,
        wr_hit: 0,
        mb_id: req.body.mb_id,
        wr_password: '',
        wr_name: req.body.wr_name,
        wr_email: req.body.wr_email,
        wr_datetime: now,
        wr_file: imageUrls.length,
        wr_last: now,
        wr_ip: this.getClientIp(req),
        wr_1: req.body.wr_name || '',
        wr_2: '',
        wr_3: '',
        wr_4: '',
        wr_5: req.body.wr_5 || '',
        wr_6: wr6,
        wr_7: '',
        wr_8: '',
        wr_9: '',
        wr_10: '',
      };

      const saved = await qaRepository.create(contact);
      return res.status(201).json({
        success: true,
        message: '??? ???????.',
        data: this.toMap(saved),
      });
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: `?? ?? ??: ${error.message}`,
      });
    }
  }

  async update(req, res) {
    try {
      const wrId = Number(req.params.wrId);
      const current = await qaRepository.findById(wrId);
      if (!current) {
        return res.status(404).json({ success: false, message: '???? ?? ? ????.' });
      }

      const mbId = req.body.mb_id || req.body.mbId;

      if (this._isCloseRequest(req.body)) {
        return this._close(req, res, current, mbId);
      }

      const rootId = await qaRepository.findRootIdByWrId(wrId);
      const root = rootId ? await qaRepository.findById(rootId) : current;
      if (root && this._isClosedRow(root)) {
        return res.status(400).json({
          success: false,
          message: '??? ??? ??? ? ????.',
        });
      }

      if (mbId && String(current.mb_id).trim() !== String(mbId).trim()) {
        return res.status(403).json({ success: false, message: '?? ??? ????.' });
      }

      if (String(current.wr_7 ?? '').trim() !== '') {
        return res.status(400).json({
          success: false,
          message: '답변이 등록된 문의는 수정할 수 없습니다.',
        });
      }

      const fields = { wr_last: new Date() };
      if (req.body.wr_subject != null) fields.wr_subject = req.body.wr_subject;
      if (req.body.wr_content != null) fields.wr_content = req.body.wr_content;

      const { caName, wr6 } = this._normalizeInquiryFields(req.body);
      if (req.body.ca_name != null || req.body.primary_type != null || req.body.primaryType != null) {
        fields.ca_name = caName;
      }
      if (
        req.body.wr_6 != null ||
        req.body.inquiry_detail_type != null ||
        req.body.detail_type != null ||
        req.body.detailType != null
      ) {
        fields.wr_6 = wr6;
      }

      await qaRepository.update(wrId, fields);

      // ??? ??? ?? ??
      if (rootId && rootId !== wrId) {
        const rootFields = { wr_last: new Date() };
        if (fields.ca_name != null) rootFields.ca_name = fields.ca_name;
        if (fields.wr_6 != null) rootFields.wr_6 = fields.wr_6;
        if (Object.keys(rootFields).length > 1) {
          await qaRepository.update(rootId, rootFields);
        }
      }

      const updated = await qaRepository.findById(wrId);
      return res.json({
        success: true,
        message: '??? ???????.',
        data: this.toMap(updated),
      });
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: `?? ?? ??: ${error.message}`,
      });
    }
  }

  async _close(req, res, current, mbId) {
    const rootId = await qaRepository.findRootIdByWrId(current.wr_id);
    if (!rootId) {
      return res.status(404).json({ success: false, message: '???? ?? ? ????.' });
    }

    const root = await qaRepository.findById(rootId);
    if (!root) {
      return res.status(404).json({ success: false, message: '???? ?? ? ????.' });
    }

    if (mbId && String(root.mb_id).trim() !== String(mbId).trim()) {
      return res.status(403).json({ success: false, message: '?? ??? ????.' });
    }

    if (this._isClosedRow(root)) {
      return res.json({
        success: true,
        message: '?? ??? ?????.',
        data: this.toMap(root),
      });
    }

    const updated = await qaRepository.closeThread(rootId);
    return res.json({
      success: true,
      message: '??? ???????.',
      data: this.toMap(updated),
    });
  }

  async delete(req, res) {
    try {
      const wrId = Number(req.params.wrId);
      const mbId = req.query.mb_id || req.query.mbId;
      if (!mbId || !String(mbId).trim()) {
        return res.status(400).json({ success: false, message: '?? ??? ?????.' });
      }
      const row = await qaRepository.findById(wrId);
      if (!row) {
        return res.status(404).json({ success: false, message: '???? ?? ? ????.' });
      }
      if (String(row.mb_id).trim() !== String(mbId).trim()) {
        return res.status(403).json({ success: false, message: '?? ??? ????.' });
      }

      const rootId = await qaRepository.findRootIdByWrId(wrId);
      const root = rootId ? await qaRepository.findById(rootId) : row;
      if (root && this._isClosedRow(root)) {
        return res.status(400).json({
          success: false,
          message: '??? ??? ??? ? ????.',
        });
      }

      if (String(row.wr_7 ?? '').trim() !== '') {
        return res.status(400).json({
          success: false,
          message: '답변이 등록된 문의는 삭제할 수 없습니다.',
        });
      }

      const ok = await qaRepository.deleteByIdAndMbId(wrId, mbId);
      if (!ok) {
        return res.status(400).json({ success: false, message: '?? ??? ??????.' });
      }
      return res.json({ success: true, message: '??? ???????.' });
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: `?? ?? ??: ${error.message}`,
      });
    }
  }

  async getReplies(req, res) {
    try {
      const wrId = Number(req.params.wrId);
      const contact = await qaRepository.findById(wrId);
      if (!contact) {
        return res.json({ success: false, message: '문의를 찾을 수 없습니다.' });
      }

      return res.json({
        success: true,
        data: this._repliesPayload(contact),
      });
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: `답변 조회 오류: ${error.message}`,
      });
    }
  }
}

module.exports = new QaController();
