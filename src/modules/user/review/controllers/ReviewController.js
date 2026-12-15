const fs = require('fs');
const path = require('path');
const { SUBDIRS, mirrorUploadedFile } = require('../../../../utils/cafe24ImageMirror');
const reviewRepository = require('../repositories/ReviewRepository');
const pointRepository = require('../../point/repositories/PointRepository');
const mainReviewRepository = require('../repositories/MainReviewRepository');
const shopDefaultRepository = require('../../../common/shopdefault/repositories/ShopDefaultRepository');
const { TtlCache } = require('../../../../utils/ttlCache');
const { registerPublicCache } = require('../../../internal/cache/publicCacheRegistry');

const REVIEW_UPLOAD_DIR =
  process.env.REVIEW_IMAGE_UPLOAD_DIR || path.join(process.cwd(), 'uploads', 'review_images');
const MAX_REVIEW_IMAGES = 3;

/** 리뷰 목록 한 번에 가져올 수 있는 최대 건수 (상품상세 all=1 폭주 방지) */
const MAX_REVIEW_PAGE_SIZE = 200;
const mainReviewHomeCache = new TtlCache(90_000);
const mainReviewBestCache = new TtlCache(60_000);
const memberReviewListCache = new TtlCache(180_000);
const productReviewListCache = new TtlCache(45_000);
registerPublicCache('review', mainReviewHomeCache);
registerPublicCache('review', mainReviewBestCache);
registerPublicCache('review', productReviewListCache);

class ReviewController {
  /** 0.1 단위 만족도 (DB DECIMAL(3,1) 권장; TINYINT면 소수 잘림) */
  _normalizeTenthScore(value) {
    if (value === undefined || value === null || value === '') return null;
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    return Math.round(n * 10) / 10;
  }

  /** 처방 세부 별점. 0.1 단위를 유지하고 0~5로 맞춘다. */
  _clampTenthScore(value) {
    const n = this._normalizeTenthScore(value);
    if (n == null || n <= 0) return 0;
    return Math.min(5, n);
  }

  /** DB total_is_score — null/빈값만 미설정. 0도 유효 값으로 취급 */
  _parseStoredTotal(rowOrValue) {
    const totalRaw =
      rowOrValue != null && typeof rowOrValue === 'object'
        ? rowOrValue.total_is_score
        : rowOrValue;
    if (totalRaw === undefined || totalRaw === null || String(totalRaw).trim() === '') {
      return null;
    }
    const n = Number(totalRaw);
    return Number.isFinite(n) ? n : null;
  }

  _avgFourScores(s1, s2, s3, s4) {
    const a = Number(s1 || 0);
    const b = Number(s2 || 0);
    const c = Number(s3 || 0);
    const d = Number(s4 || 0);
    return Math.round(((a + b + c + d) / 4) * 10) / 10;
  }

  _avgFourFromRow(row) {
    return this._avgFourScores(row.is_score1, row.is_score2, row.is_score3, row.is_score4);
  }

  /**
   * total_is_score 가 null 일 때만 4항 평균으로 채움.
   * is_score1~4 는 절대 수정하지 않음.
   */
  async _backfillTotalIfNull(isId, row) {
    if (!row || this._parseStoredTotal(row) != null) return row;
    const total = this._avgFourFromRow(row);
    return reviewRepository.updateById(isId, { total_is_score: total });
  }

  getUploadDir() {
    return REVIEW_UPLOAD_DIR;
  }

  /** POST /api/user/reviews/upload-image */
  async uploadImage(req, res) {
    try {
      if (!req.file) {
        return res.status(400).json({
          success: false,
          message: '이미지 업로드 실패: 파일이 없습니다.'
        });
      }

      const localUrl = `/api/user/reviews/images/${req.file.filename}`;
      const fileUrl = await mirrorUploadedFile({
        subdir: SUBDIRS.review,
        filePath: req.file.path,
        filename: req.file.filename,
        mime: req.file.mimetype || 'application/octet-stream',
        localUrl,
      });
      return res.json({
        success: true,
        filename: req.file.filename,
        url: fileUrl,
        message: '이미지 업로드 성공'
      });
    } catch (error) {
      return res.status(400).json({
        success: false,
        message: `이미지 업로드 실패: ${error.message}`
      });
    }
  }

  /** GET /api/user/reviews/images/:filename */
  async getImage(req, res) {
    try {
      const filePath = path.join(REVIEW_UPLOAD_DIR, req.params.filename);
      if (!fs.existsSync(filePath)) {
        return res.status(404).end();
      }

      const ext = path.extname(filePath).toLowerCase();
      const contentTypeMap = {
        '.png': 'image/png',
        '.gif': 'image/gif',
        '.webp': 'image/webp',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg'
      };

      res.setHeader('Content-Type', contentTypeMap[ext] || 'image/jpeg');
      return res.sendFile(filePath);
    } catch (error) {
      return res.status(404).end();
    }
  }

  _normalizeReviewImages(images) {
    if (!Array.isArray(images)) return [];
    return images
      .map((x) => (x == null ? '' : String(x).trim()))
      .filter(Boolean)
      .slice(0, MAX_REVIEW_IMAGES);
  }

  /**
   * mysql2 가 BINARY/VARBINARY/BLOB 등을 Buffer 로 반환할 때 JSON 에는 { type, data } 로 나가
   * 앱에서 한글이 깨지므로 응답 직전 UTF-8 문자열로 통일
   */
  normalizeSqlUtf8(v) {
    if (v === undefined || v === null) return null;
    if (Buffer.isBuffer(v)) {
      const s = v.toString('utf8');
      return s.length ? s : null;
    }
    if (typeof v === 'object' && v && v.type === 'Buffer' && Array.isArray(v.data)) {
      const s = Buffer.from(v.data).toString('utf8');
      return s.length ? s : null;
    }
    return v;
  }

  trimSqlText(v) {
    const n = this.normalizeSqlUtf8(v);
    if (n === null || n === undefined) return '';
    const s = String(n).trim();
    return s;
  }

  /** bomiora_shop_item_new 조인 썸네일 → 앱 productImage */
  _isReviewAttachPath(s) {
    const t = String(s || '').toLowerCase();
    return t.includes('review_images') ||
      t.includes('itemuse') ||
      t.includes('/api/user/reviews/images/');
  }

  _firstShopItemImage(row) {
    const flutter = this.trimSqlText(row.it_flutter_image_url);
    if (flutter && !this._isReviewAttachPath(flutter)) return flutter;
    const shop = this.trimSqlText(row.shop_it_img1);
    if (shop && !this._isReviewAttachPath(shop)) return shop;
    for (let i = 1; i <= 9; i += 1) {
      const t = this.trimSqlText(row[`it_img${i}`]);
      if (t && !this._isReviewAttachPath(t)) return t;
    }
    return null;
  }

  /** 디버그 로그용: 조인으로 넘어온 상품 이미지 컬럼만 (값 있을 때만 키 생성) */
  _shopItemImageFieldsForLog(row) {
    const out = {};
    for (let i = 1; i <= 9; i += 1) {
      const raw = this.normalizeSqlUtf8(row[`it_img${i}`]);
      if (raw == null || raw === '') continue;
      const s = String(raw).trim();
      if (!s) continue;
      out[`it_img${i}`] = s.length > 160 ? `${s.slice(0, 160)}…` : s;
    }
    return out;
  }

  /** it_kind 기준으로 앱에서 카드 타입이 갈리는지 로그용 힌트 */
  _reviewUiHintFromItKind(itKind) {
    const k = String(itKind ?? '')
      .trim()
      .toLowerCase()
      .replace(/[\s_-]/g, '');
    if (!k) return 'empty_join_or_unknown';
    if (
      k.includes('prescription') ||
      k.includes('nonface') ||
      k === 'rx' ||
      k.includes('telemedicine')
    ) {
      return 'prescription_card';
    }
    if (k === 'general' || k === 'normal' || k === 'goods' || k === 'product') {
      return 'general_card';
    }
    return `other:${k}`;
  }

  _looksLikeReviewImageRef(s) {
    const t = String(s || '').trim();
    if (!t) return false;
    const lower = t.toLowerCase();
    if (lower === 'null' || lower === 'undefined' || lower === '0') return false;
    if (t.length > 400) return false;
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(t)) return false;
    if (/^https?:\/\//i.test(t) || t.startsWith('//')) return true;
    if (lower.includes('/api/user/reviews/images/') ||
        lower.includes('/data/review_images/') ||
        lower.includes('data/itemuse')) {
      return true;
    }
    if (/\.(jpe?g|png|gif|webp|bmp)(\?.*)?$/i.test(t)) return true;
    if (/^\d+\/[^/]+/.test(t)) return true;
    return false;
  }

  _storedImageToUrl(v) {
    let s = this.trimSqlText(v);
    if (!s) return '';
    if (s.includes('{type:') || s.includes('"type":"Buffer"')) return '';
    const img = /<img[^>]+src\s*=\s*["']([^"']+)["']/i.exec(s);
    if (img && img[1]) s = String(img[1]).trim();
    s = s.replace(/&amp;/gi, '&').trim();
    return this._looksLikeReviewImageRef(s) ? s : '';
  }

  _reviewAuthorName(row, rvkind) {
    const storedName = String(this.normalizeSqlUtf8(row.is_name) || '').trim();
    const memberNick = String(this.normalizeSqlUtf8(row.member_nick) || '').trim();
    if (String(rvkind || '').trim().toLowerCase() === 'supporter') {
      return memberNick || storedName || null;
    }
    const memberName = String(this.normalizeSqlUtf8(row.member_name) || '').trim();
    if (memberName) return memberName;
    if (memberNick) return memberNick;
    return storedName || null;
  }

  toReviewResponse(row) {
    const images = [
      row.is_img1, row.is_img2, row.is_img3, row.is_img4, row.is_img5,
      row.is_img6, row.is_img7, row.is_img8, row.is_img9, row.is_img10
    ]
      .map((x) => this._storedImageToUrl(x))
      .filter(Boolean);

    /** total_is_score 가 null 일 때만 효과~편리함 평균 사용 (is_score1~4 는 응답에 그대로) */
    const totalNum = this._parseStoredTotal(row);
    const avgFour = this._avgFourFromRow(row);
    const averageScore = totalNum != null ? totalNum : avgFour;

    const itKindRaw = this.normalizeSqlUtf8(row.it_kind);
    const itKind =
      itKindRaw != null && String(itKindRaw).trim() !== '' ? String(itKindRaw).trim() : null;
    const productImage = this._firstShopItemImage(row);

    const rvkind = this.trimSqlText(row.is_rvkind) || row.is_rvkind || 'general';
    // is_rvkind=general 은 "비서포터 리뷰"이지 "일반상품 리뷰"가 아님
    const isGeneralProduct = this._reviewUiHintFromItKind(itKind) === 'general_card';

    let positive = this.normalizeSqlUtf8(row.is_positive_review_text);
    let negative = this.normalizeSqlUtf8(row.is_negative_review_text);
    let more = this.normalizeSqlUtf8(row.is_more_review_text);
    positive = positive != null && String(positive).trim() !== '' ? String(positive).trim() : null;
    negative = negative != null && String(negative).trim() !== '' ? String(negative).trim() : null;
    more = more != null && String(more).trim() !== '' ? String(more).trim() : null;

    // 일반 상품 리뷰만 단일 본문 (아쉬운점/꿀팁 미노출)
    if (isGeneralProduct) {
      if (!positive && more) positive = more;
      negative = null;
      more = null;
    }

    return {
      isId: row.is_id,
      itId: this.trimSqlText(row.it_id) || String(row.it_id ?? ''),
      itName: this.normalizeSqlUtf8(row.it_name),
      itSubject: this.normalizeSqlUtf8(row.it_subject),
      itKind,
      productImage,
      mbId: this.trimSqlText(row.mb_id) || String(row.mb_id ?? ''),
      isName: this._reviewAuthorName(row, rvkind),
      isTime: row.is_time,
      isConfirm: row.is_confirm,
      isScore1: row.is_score1,
      isScore2: row.is_score2,
      isScore3: row.is_score3,
      isScore4: row.is_score4,
      totalIsScore: totalNum != null ? totalNum : averageScore,
      averageScore,
      isRvkind: rvkind,
      isRecommend: row.is_recommend,
      isGood: row.is_good,
      czDownload: row.cz_download,
      isPositiveReviewText: positive,
      isNegativeReviewText: negative,
      isMoreReviewText: more,
      images,
      isBirthday: row.is_birthday,
      isWeight: row.is_weight,
      isHeight: row.is_height,
      isPayMthod: row.is_pay_mthod,
      isOutageNum: row.is_outage_num,
      odId: row.od_id != null ? String(row.od_id) : null
    };
  }

  pagePayload(page, size, total, hasMore) {
    const safeSize = Math.max(1, size);
    const totalPages =
      hasMore === true
        ? page + 2
        : hasMore === false
          ? page + 1
          : Math.ceil(total / safeSize);
    return {
      currentPage: page,
      totalPages,
      totalElements: total,
      hasNext: hasMore != null ? !!hasMore : page + 1 < totalPages
    };
  }

  _syncAggregatesLater(itId) {
    const id = itId != null ? String(itId).trim() : '';
    if (!id) return;
    setImmediate(() => {
      reviewRepository.syncAggregatesForReviewItId(id).catch((err) => {
        console.warn('[Review] aggregate sync failed', id, err?.message);
      });
    });
  }

  /**
   * 쇼핑몰 설정 de_item_use_use
   * 0/미설정 → 즉시 출력(is_confirm=1), 1 → 관리자 승인 후 출력(is_confirm=0)
   */
  async _reviewConfirmOnCreate() {
    try {
      const shopDefault = await shopDefaultRepository.findFirst();
      const raw = shopDefault?.de_item_use_use;
      const needsApproval = Number(raw) === 1 || String(raw ?? '').trim() === '1';
      return needsApproval ? 0 : 1;
    } catch (err) {
      console.warn('[Review] shop default confirm flag failed', err?.message);
      return 1;
    }
  }

  _invalidateMemberReviewList(mbId) {
    const id = String(mbId || '').trim();
    if (!id) return;
    const prefix = `member:${id}:`;
    for (const key of memberReviewListCache.store.keys()) {
      if (key.startsWith(prefix)) memberReviewListCache.store.delete(key);
    }
  }

  _invalidateProductReviewList(itId) {
    const id = String(itId || '').trim();
    if (!id) return;
    const prefix = `product:${id}:`;
    for (const key of productReviewListCache.store.keys()) {
      if (key.startsWith(prefix)) productReviewListCache.store.delete(key);
    }
  }

  /**
   * ?all=1 | true | yes → 0페이지부터 최대 MAX_REVIEW_PAGE_SIZE건
   * 그 외 ?size= 숫자 (1 ~ MAX), 기본 20
   */
  _reviewListPagination(req) {
    const allRaw = req.query.all;
    const all =
      allRaw === '1' ||
      allRaw === 'true' ||
      allRaw === 'yes' ||
      String(allRaw || '').toLowerCase() === 'all';
    let page = Number(req.query.page);
    if (!Number.isFinite(page) || page < 0) page = 0;
    if (all) {
      return { page: 0, size: MAX_REVIEW_PAGE_SIZE };
    }
    let size = Number(req.query.size);
    if (!Number.isFinite(size) || size < 1) size = 20;
    size = Math.min(size, MAX_REVIEW_PAGE_SIZE);
    return { page, size };
  }

  async createReview(req, res) {
    try {
      const mbId = req.body.mbId != null ? String(req.body.mbId).trim() : '';
      const itId = req.body.itId != null ? String(req.body.itId).trim() : '';
      const odIdRaw = req.body.odId ?? req.body.od_id;
      const odId =
        odIdRaw != null && String(odIdRaw).trim() !== ''
          ? String(odIdRaw).trim()
          : null;

      if (!mbId) {
        return res.json({ success: false, message: '회원 ID가 필요합니다.' });
      }
      if (!itId) {
        return res.json({ success: false, message: '상품 ID가 필요합니다.' });
      }

      // 주문당 1개가 아니라 (주문+상품) 단위로 중복 체크 — 복수 상품 리뷰 허용
      if (odId) {
        const exists = await reviewRepository.existsByMbIdOdIdItId(
          mbId,
          odId,
          itId
        );
        if (exists) {
          return res.json({
            success: false,
            message: '이미 해당 상품에 대한 리뷰를 작성하셨습니다.',
          });
        }
      }

      const images = this._normalizeReviewImages(req.body.images);
      const imageOrEmpty = (index) => images[index] || '';
      const s1 = this._clampTenthScore(req.body.isScore1);
      const s2 = this._clampTenthScore(req.body.isScore2);
      const s3 = this._clampTenthScore(req.body.isScore3);
      const s4 = this._clampTenthScore(req.body.isScore4);
      const isPrescription =
        String(req.body.isRvkind || '').toLowerCase() === 'prescription';
      // 처방: 효과·가성비·향/맛·편리함 평균 → total_is_score (is_score1~4 는 그대로 저장)
      // 일반: 클라이언트의 totalIsScore 사용 (없으면 4항 평균)
      let total;
      if (isPrescription) {
        total = this._avgFourScores(s1, s2, s3, s4);
      } else {
        total = this._normalizeTenthScore(req.body.totalIsScore);
        if (total == null) {
          total = this._avgFourScores(s1, s2, s3, s4);
        }
      }

      const rvkind = String(req.body.isRvkind || 'general').trim().toLowerCase();
      const memberDisplayName = rvkind === 'supporter'
        ? ''
        : await reviewRepository.findMemberDisplayName(mbId);
      const isConfirm = await this._reviewConfirmOnCreate();
      const saved = await reviewRepository.create({
        mb_id: mbId,
        od_id: odId,
        it_id: itId,
        is_name: rvkind === 'supporter'
          ? (req.body.isName || mbId)
          : memberDisplayName,
        is_confirm: isConfirm,
        is_score1: s1,
        is_score2: s2,
        is_score3: s3,
        is_score4: s4,
        total_is_score: total,
        is_rvkind: req.body.isRvkind || 'general',
        is_recommend: req.body.isRecommend || 'y',
        is_good: 0,
        is_positive_review_text:
          req.body.isPositiveReviewText != null &&
          String(req.body.isPositiveReviewText).trim() !== ''
            ? String(req.body.isPositiveReviewText).trim()
            : '',
        // DB NOT NULL — 일반 리뷰는 아쉬운점/꿀팁이 없어도 빈 문자열로 저장
        is_negative_review_text:
          req.body.isNegativeReviewText != null &&
          String(req.body.isNegativeReviewText).trim() !== ''
            ? String(req.body.isNegativeReviewText).trim()
            : '',
        is_more_review_text:
          req.body.isMoreReviewText != null &&
          String(req.body.isMoreReviewText).trim() !== ''
            ? String(req.body.isMoreReviewText).trim()
            : '',
        is_img1: imageOrEmpty(0),
        is_img2: imageOrEmpty(1),
        is_img3: imageOrEmpty(2),
        is_img4: imageOrEmpty(3),
        is_img5: imageOrEmpty(4),
        is_img6: imageOrEmpty(5),
        is_img7: imageOrEmpty(6),
        is_img8: imageOrEmpty(7),
        is_img9: imageOrEmpty(8),
        is_img10: imageOrEmpty(9),
        // Cafe24 NOT NULL 컬럼 — 미입력이면 빈 문자열/0 (NULL 금지)
        is_birthday:
          req.body.isBirthday != null && String(req.body.isBirthday).trim() !== ''
            ? String(req.body.isBirthday).trim()
            : '',
        is_weight:
          req.body.isWeight != null && String(req.body.isWeight).trim() !== ''
            ? String(req.body.isWeight).trim()
            : '',
        is_height:
          req.body.isHeight != null && String(req.body.isHeight).trim() !== ''
            ? String(req.body.isHeight).trim()
            : '',
        is_pay_mthod: (() => {
          const raw =
            req.body.isPayMthod != null ? String(req.body.isPayMthod).trim() : '';
          return raw === 'group' || raw === 'solo' ? raw : 'solo';
        })(),
        is_outage_num:
          req.body.isOutageNum != null && String(req.body.isOutageNum).trim() !== ''
            ? String(req.body.isOutageNum).trim().slice(0, 3)
            : '0',
      });

      this._invalidateMemberReviewList(mbId);
      this._invalidateProductReviewList(itId);
      // 즉시 출력일 때만 상품 리뷰 집계 갱신 (승인 대기면 목록에도 안 나옴)
      if (Number(isConfirm) === 1) {
        this._syncAggregatesLater(itId);
      }
      return res.json({
        success: true,
        message: Number(isConfirm) === 1
          ? '리뷰가 성공적으로 작성되었습니다.'
          : '평가하신 글은 관리자가 확인한 후에 출력됩니다.',
        review: this.toReviewResponse(saved),
      });
    } catch (error) {
      console.error('[ReviewController.createReview]', error);
      return res.json({
        success: false,
        message: '리뷰 작성 중 오류가 발생했습니다.',
      });
    }
  }

  async getProductReviews(req, res) {
    try {
      const { page, size } = this._reviewListPagination(req);
      const itId = String(req.params.itId || '').trim();
      const rvkind = String(req.query.rvkind || '');
      const cacheKey = `product:${itId}:${rvkind}:${page}:${size}`;
      const payload = await productReviewListCache.getOrSet(cacheKey, async () => {
        const itIds = await reviewRepository.getReviewSourceItIds(itId);
        const result = await reviewRepository.findByProduct(itIds, req.query.rvkind, page, size);
        return {
          success: true,
          reviews: result.rows.map((r) => this.toReviewResponse(r)),
          ...this.pagePayload(page, size, result.total),
        };
      });
      const mbId = String(req.query.mbId || req.query.mb_id || '').trim();
      if (!mbId) {
        res.set('Cache-Control', 'public, max-age=30');
        return res.json(payload);
      }
      const reviews = Array.isArray(payload.reviews) ? payload.reviews : [];
      const issued = await reviewRepository.findHelpCouponIssuedReviewIds(
        mbId,
        reviews.map((review) => review.isId)
      );
      res.set('Cache-Control', 'private, no-store');
      return res.json({
        ...payload,
        reviews: reviews.map((review) => ({
          ...review,
          helpCouponIssued: issued.has(Number(review.isId)),
        })),
      });
    } catch (error) {
      return res.json({ success: false, message: `리뷰 목록 조회 중 오류가 발생했습니다: ${error.message}` });
    }
  }

  async getMemberReviews(req, res) {
    try {
      const { page, size } = this._reviewListPagination(req);
      const mbId = String(req.params.mbId || '').trim();
      const itName = String(req.query.itName || '').trim().slice(0, 100);
      const cacheKey = `member:${mbId}:${page}:${size}:${itName}`;
      const payload = await memberReviewListCache.getOrSet(cacheKey, async () => {
        const result = await reviewRepository.findByMember(mbId, page, size, itName);
        return {
          success: true,
          reviews: result.rows.map((r) => this.toReviewResponse(r)),
          ...this.pagePayload(page, size, result.total, result.hasMore),
        };
      });
      res.set('Cache-Control', 'private, max-age=30');
      return res.json(payload);
    } catch (error) {
      return res.json({ success: false, message: `리뷰 목록 조회 중 오류가 발생했습니다: ${error.message}` });
    }
  }

  async getAllReviews(req, res) {
    try {
      const { page, size } = this._reviewListPagination(req);
      const result = await reviewRepository.findAll(req.query.rvkind, page, size);
      return res.json({
        success: true,
        reviews: result.rows.map((r) => this.toReviewResponse(r)),
        ...this.pagePayload(page, size, result.total)
      });
    } catch (error) {
      return res.json({ success: false, message: `리뷰 목록 조회 중 오류가 발생했습니다: ${error.message}` });
    }
  }

  /**
   * 메인 홈 — bomiora_main_review 승인 건만 (썸네일·문구용)
   * ?size= 기본 8, 최대 50
   */
  toMainReviewRow(row) {
    const t = (x) => this.trimSqlText(x);
    const images = [
      row.mr_img1, row.mr_img2, row.mr_img3, row.mr_img4, row.mr_img5,
      row.mr_img6, row.mr_img7, row.mr_img8, row.mr_img9, row.mr_img10
    ]
      .map((x) => t(x))
      .filter(Boolean);
    const productImages = [
      row.it_img1,
      row.it_img2,
      row.it_img3,
      row.it_img4,
      row.it_img5
    ]
      .map((x) => t(x))
      .filter(Boolean);

    const s1 = Number(row.mr_score1 || 0);
    const s2 = Number(row.mr_score2 || 0);
    const s3 = Number(row.mr_score3 || 0);
    const s4 = Number(row.mr_score4 || 0);

    const title = t(row.mr_title);
    const content = t(row.mr_content);
    const summary = t(row.mr_summary);
    const link = t(row.mr_link);
    const itId = t(row.it_id);
    const mbId = t(row.mb_id);
    const infId = t(row.inf_id);
    const nick = t(row.inf_nick);
    const name = t(row.inf_name);
    // 표시명은 inf_id → bomiora_member 닉네임 (mb_id 아님)
    const displayName = nick || name || infId || '리뷰어';

    return {
      mrNo: row.mr_no,
      itId: itId || null,
      mbId: mbId || null,
      infId: infId || null,
      displayName,
      isInfluencer: Boolean(infId),
      mrScore1: s1,
      mrScore2: s2,
      mrScore3: s3,
      mrScore4: s4,
      averageScore: (s1 + s2 + s3 + s4) / 4,
      mrTitle: title || null,
      mrContent: content || null,
      mrSummary: summary || null,
      mrLink: link || null,
      mrDatetime: row.mr_datetime,
      mrOrderNum: row.mr_order_num,
      images,
      productImage: productImages[0] || null
    };
  }

  toMainReviewStats(row) {
    const n = (v) => {
      const x = Number(v);
      return Number.isFinite(x) ? x : 0;
    };
    const avg1 = n(row.avg1);
    const avg2 = n(row.avg2);
    const avg3 = n(row.avg3);
    const avg4 = n(row.avg4);
    const averageScore = n(row.avgAll);
    return {
      totalCount: n(row.cnt),
      averageScore,
      score1Percent: Math.round(avg1 * 20),
      score2Percent: Math.round(avg2 * 20),
      score3Percent: Math.round(avg3 * 20),
      score4Percent: Math.round(avg4 * 20)
    };
  }

  async getMainReviews(req, res) {
    try {
      let size = Number(req.query.size);
      if (!Number.isFinite(size) || size < 1) size = 8;
      size = Math.min(size, 50);
      const payload = await mainReviewHomeCache.getOrSet(`main:${size}`, async () => {
        const rows = await mainReviewRepository.findPublished(size);
        rows.forEach((row, index) => {
          if (row.mr_no != null) {
            mainReviewBestCache.set(`idx:${row.mr_no}`, index, 90_000);
          }
        });
        return {
          success: true,
          reviews: rows.map((r) => this.toMainReviewRow(r)),
        };
      });
      res.set('Cache-Control', 'public, max-age=30');
      return res.json(payload);
    } catch (error) {
      return res.json({
        success: false,
        message: `메인 리뷰 조회 중 오류가 발생했습니다: ${error.message}`
      });
    }
  }

  /**
   * 베스트 리뷰 목록 페이지 — 페이지네이션 + 전체 통계
   * ?page=0&size=5&mrNo= (선택: 해당 리뷰가 속한 페이지 번호 반환)
   */
  async getMainReviewsBest(req, res) {
    try {
      let size = Number(req.query.size);
      if (!Number.isFinite(size) || size < 1) size = 5;
      size = Math.min(size, 50);

      let page = Number(req.query.page);
      if (!Number.isFinite(page) || page < 0) page = 0;

      const mrNoRaw = req.query.mrNo;
      const pageGiven = req.query.page != null && String(req.query.page).trim() !== '';
      let focusPage = null;
      if (!pageGiven && mrNoRaw != null && String(mrNoRaw).trim() !== '') {
        const idx = await mainReviewBestCache.getOrSet(
          `idx:${mrNoRaw}`,
          () => mainReviewRepository.findPublishedIndex(mrNoRaw),
          180_000
        );
        if (idx >= 0) {
          focusPage = Math.floor(idx / size);
          page = focusPage;
        }
      }

      const payload = await mainReviewBestCache.getOrSet(
        `best:${page}:${size}`,
        async () => {
          const [rowsPlus, statsRow] = await Promise.all([
            mainReviewRepository.findPublishedPage({ page, size: size + 1 }),
            mainReviewBestCache.getOrSet(
              'stats:agg',
              () => mainReviewRepository.getPublishedStats(),
              300_000
            ),
          ]);
          const hasMore = rowsPlus.length > size;
          const rows = hasMore ? rowsPlus.slice(0, size) : rowsPlus;
          const stats = this.toMainReviewStats(statsRow);
          const totalElements = stats.totalCount;
          const totalPages = totalElements > 0
            ? Math.ceil(totalElements / size)
            : 0;
          return {
            success: true,
            reviews: rows.map((r) => this.toMainReviewRow(r)),
            currentPage: page,
            totalPages,
            totalElements,
            hasNext: hasMore,
            stats,
          };
        },
        180_000
      );

      res.set('Cache-Control', 'public, max-age=30');
      return res.json({
        ...payload,
        currentPage: page,
        focusPage,
        hasNext: page + 1 < (payload.totalPages || 0),
      });
    } catch (error) {
      return res.json({
        success: false,
        message: `베스트 리뷰 목록 조회 중 오류가 발생했습니다: ${error.message}`
      });
    }
  }

  async getProductReviewStats(req, res) {
    try {
      const itIds = await reviewRepository.getReviewSourceItIds(req.params.itId);
      const stats = await reviewRepository.getProductStats(itIds);
      return res.json({ success: true, stats });
    } catch (error) {
      return res.json({ success: false, message: `리뷰 통계 조회 중 오류가 발생했습니다: ${error.message}` });
    }
  }

  async getReviewById(req, res) {
    try {
      const isId = Number(req.params.isId);
      let row = await reviewRepository.findById(isId);
      if (!row) return res.json({ success: false, message: '리뷰를 찾을 수 없습니다.' });
      // total_is_score 가 null 이면 4항 평균으로만 채움 (is_score1~4 미변경)
      row = await this._backfillTotalIfNull(isId, row);
      return res.json({ success: true, review: this.toReviewResponse(row) });
    } catch (error) {
      return res.json({ success: false, message: `리뷰 조회 중 오류가 발생했습니다: ${error.message}` });
    }
  }

  /** DB/API에서 mb_id·mbId 타입이 숫자·문자열로 섞여 strict 비교 시 권한 오류가 나지 않도록 통일 */
  _isSameMember(dbRowMbId, bodyMbId) {
    if (bodyMbId === undefined || bodyMbId === null || String(bodyMbId).trim() === '') return false;
    if (dbRowMbId === undefined || dbRowMbId === null) return false;
    return String(dbRowMbId).trim() === String(bodyMbId).trim();
  }

  async updateReview(req, res) {
    try {
      const isId = Number(req.params.isId);
      const mbId = req.body.mbId != null ? String(req.body.mbId).trim() : '';
      if (!mbId) {
        return res.json({ success: false, message: '리뷰를 수정할 권한이 없습니다.' });
      }

      const images = req.body.images != null ? this._normalizeReviewImages(req.body.images) : null;
      const fields = {};
      const itKind = req.body.itKind || req.body.it_kind;
      const productKindHint = this._reviewUiHintFromItKind(itKind);
      const isGeneralProduct =
        productKindHint === 'general_card' ||
        String(req.body.isRvkind || '').toLowerCase() === 'general';

      if (!isGeneralProduct) {
        if (req.body.isScore1 != null) fields.is_score1 = this._clampTenthScore(req.body.isScore1);
        if (req.body.isScore2 != null) fields.is_score2 = this._clampTenthScore(req.body.isScore2);
        if (req.body.isScore3 != null) fields.is_score3 = this._clampTenthScore(req.body.isScore3);
        if (req.body.isScore4 != null) fields.is_score4 = this._clampTenthScore(req.body.isScore4);
        const s1 = fields.is_score1 ?? this._clampTenthScore(req.body.isScore1);
        const s2 = fields.is_score2 ?? this._clampTenthScore(req.body.isScore2);
        const s3 = fields.is_score3 ?? this._clampTenthScore(req.body.isScore3);
        const s4 = fields.is_score4 ?? this._clampTenthScore(req.body.isScore4);
        fields.total_is_score = this._avgFourScores(s1, s2, s3, s4);
      } else if (req.body.totalIsScore !== undefined && req.body.totalIsScore !== null) {
        fields.total_is_score = this._normalizeTenthScore(req.body.totalIsScore);
      }
      if (req.body.isPositiveReviewText != null) {
        fields.is_positive_review_text = String(req.body.isPositiveReviewText);
      }
      if (req.body.isNegativeReviewText != null) {
        fields.is_negative_review_text = String(req.body.isNegativeReviewText);
      } else if (isGeneralProduct) {
        fields.is_negative_review_text = '';
      }
      if (req.body.isMoreReviewText !== undefined) {
        const memo = req.body.isMoreReviewText;
        fields.is_more_review_text =
          memo != null && String(memo).trim() !== '' ? String(memo).trim() : '';
      }
      if (req.body.isRecommend != null) fields.is_recommend = req.body.isRecommend;
      if (images) {
        fields.is_img1 = images[0] || '';
        fields.is_img2 = images[1] || '';
        fields.is_img3 = images[2] || '';
        fields.is_img4 = images[3] || '';
        fields.is_img5 = images[4] || '';
        fields.is_img6 = images[5] || '';
        fields.is_img7 = images[6] || '';
        fields.is_img8 = images[7] || '';
        fields.is_img9 = images[8] || '';
        fields.is_img10 = images[9] || '';
      }
      if (
        req.body.isOutageNum !== undefined &&
        req.body.isOutageNum !== null &&
        req.body.isOutageNum !== ''
      ) {
        const kg = Number(req.body.isOutageNum);
        if (Number.isFinite(kg)) {
          fields.is_outage_num = Math.max(0, Math.round(kg));
        }
      }

      const affected = await reviewRepository.updateByIdAndMbId(isId, mbId, fields);
      if (!affected) {
        return res.json({ success: false, message: '리뷰를 찾을 수 없거나 수정 권한이 없습니다.' });
      }
      this._invalidateMemberReviewList(mbId);
      const itId = req.body.itId != null ? String(req.body.itId).trim() : '';
      if (itId) this._invalidateProductReviewList(itId);
      this._syncAggregatesLater(itId);
      const merged = {
        is_id: isId,
        mb_id: mbId,
        it_id: itId,
        it_name: req.body.itName,
        it_kind: itKind,
        is_score1: fields.is_score1 ?? req.body.isScore1,
        is_score2: fields.is_score2 ?? req.body.isScore2,
        is_score3: fields.is_score3 ?? req.body.isScore3,
        is_score4: fields.is_score4 ?? req.body.isScore4,
        total_is_score: fields.total_is_score ?? req.body.totalIsScore,
        is_rvkind: req.body.isRvkind,
        is_recommend: fields.is_recommend ?? req.body.isRecommend,
        is_positive_review_text: fields.is_positive_review_text ?? req.body.isPositiveReviewText,
        is_negative_review_text: fields.is_negative_review_text ?? req.body.isNegativeReviewText,
        is_more_review_text: fields.is_more_review_text ?? req.body.isMoreReviewText,
        is_outage_num: fields.is_outage_num ?? req.body.isOutageNum,
        is_img1: fields.is_img1,
        is_img2: fields.is_img2,
        is_img3: fields.is_img3,
        it_img1: req.body.productImage,
      };
      return res.json({
        success: true,
        message: '리뷰가 성공적으로 수정되었습니다.',
        review: this.toReviewResponse(merged),
      });
    } catch (error) {
      return res.json({ success: false, message: '리뷰 수정 중 오류가 발생했습니다.' });
    }
  }

  _findCachedReviewItId(mbId, isId) {
    const prefix = `member:${String(mbId || '').trim()}:`;
    const want = Number(isId);
    for (const [key, hit] of memberReviewListCache.store) {
      if (!key.startsWith(prefix) || !hit?.value) continue;
      const reviews = hit.value.reviews;
      if (!Array.isArray(reviews)) continue;
      const found = reviews.find((r) => Number(r.isId) === want);
      if (found?.itId) return String(found.itId);
    }
    return '';
  }

  async deleteReview(req, res) {
    try {
      const isId = Number(req.params.isId);
      const mbId = String(req.query.mbId || req.query.mb_id || '').trim();
      if (!mbId || !Number.isFinite(isId)) {
        return res.json({ success: false, message: '리뷰를 삭제할 수 없습니다.' });
      }
      let reviewItId = String(req.query.itId || req.query.it_id || '').trim();
      if (!reviewItId) reviewItId = this._findCachedReviewItId(mbId, isId);

      const wasFirstReview = await reviewRepository.isEarliestReview(mbId, isId);
      const deleted = await reviewRepository.deleteByIdAndMbId(isId, mbId);
      if (!deleted) {
        return res.json({
          success: false,
          message: '리뷰를 찾을 수 없거나 삭제 권한이 없습니다.',
        });
      }
      if (wasFirstReview) {
        try {
          await pointRepository.markFirstReviewUsed(mbId);
        } catch (pointError) {
          console.error('[Review] 첫 리뷰 사용 표시 실패:', pointError?.message || pointError);
        }
      }
      this._invalidateMemberReviewList(mbId);
      this._invalidateProductReviewList(reviewItId);
      this._syncAggregatesLater(reviewItId);
      return res.json({ success: true, message: '리뷰가 성공적으로 삭제되었습니다.' });
    } catch (error) {
      return res.json({ success: false, message: `리뷰 삭제 중 오류가 발생했습니다: ${error.message}` });
    }
  }

  async checkReviewExists(req, res) {
    try {
      const mbId = String(req.query.mbId || '').trim();
      const odId = String(req.query.odId || '').trim();
      if (!mbId || !odId) {
        return res.json({
          success: false,
          message: 'mbId, odId가 필요합니다.',
          exists: false,
          reviewedItIds: [],
        });
      }
      const reviewedItIds = await reviewRepository.findReviewedItIdsByOdId(
        mbId,
        odId
      );
      const rows = await reviewRepository.findReviewsByMbIdAndOdId(mbId, odId);
      const reviews = rows.map((row) => this.toReviewResponse(row));
      return res.json({
        success: true,
        exists: reviewedItIds.length > 0,
        reviewedItIds,
        reviews,
      });
    } catch (error) {
      return res.json({
        success: false,
        message: `확인 중 오류가 발생했습니다: ${error.message}`,
        exists: false,
        reviewedItIds: [],
      });
    }
  }

  /** 여러 주문의 리뷰 작성 완료 it_id 일괄 조회 */
  async getReviewedItemsByOrders(req, res) {
    try {
      const mbId = String(req.query.mbId || req.body?.mbId || '').trim();
      const raw =
        req.query.odIds ||
        req.body?.odIds ||
        req.query.odId ||
        req.body?.odId ||
        '';
      const odIds = Array.isArray(raw)
        ? raw.map((x) => String(x).trim()).filter(Boolean)
        : String(raw)
            .split(',')
            .map((x) => x.trim())
            .filter(Boolean);
      if (!mbId) {
        return res.json({
          success: false,
          message: 'mbId가 필요합니다.',
          byOrder: {},
        });
      }
      const byOrder = await reviewRepository.findReviewedItIdsByOdIds(
        mbId,
        odIds
      );
      return res.json({ success: true, byOrder });
    } catch (error) {
      return res.json({
        success: false,
        message: `확인 중 오류가 발생했습니다: ${error.message}`,
        byOrder: {},
      });
    }
  }
}

module.exports = new ReviewController();
