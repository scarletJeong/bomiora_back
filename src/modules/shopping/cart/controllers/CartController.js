const cartRepository = require('../repositories/CartRepository');
const shopDefaultRepository = require('../../../common/shopdefault/repositories/ShopDefaultRepository');
const healthProfileCartRepository = require('../repositories/HealthProfileCartRepository');
const cartRecommendService = require('../services/CartRecommendService');
const productController = require('../../product/controllers/ProductController');
const { TtlCache } = require('../../../../utils/ttlCache');
const { formatSqlDateOnlyForApi } = require('../../../../utils/healthDateTime');

const cartRecommendCache = new TtlCache(60_000);
const cartListCache = new TtlCache(30_000);

class CartController {
  readAnswer102(body) {
    const raw = body?.answer102 ?? body?.answer_10_2 ?? body?.answer10_2 ?? '';
    const text = String(raw).trim();
    return text || null;
  }

  pointUsageRateOf(product, kind) {
    const raw = product && (product.point_usage_rate ?? product.it_point_usage_rate);
    const itId = product && (product.it_id || product.product_it_id || '');
    let rate;
    let source;
    if (raw == null || raw === '') {
      rate = String(kind || '').trim().toLowerCase() === 'prescription' ? 100 : 10;
      source = 'fallback';
    } else {
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0) rate = 0;
      else if (n > 100) rate = 100;
      else rate = Math.floor(n);
      source = 'column';
    }
    console.log(
      `[point-rate] it=${itId} kind=${kind} raw=${raw == null ? 'null' : raw} source=${source} rate=${rate}`
    );
    return rate;
  }

  toInt(value, fallback = 0) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  normalizeCartStatus(value) {
    const normalized = this.bufferToString(value);
    if (normalized == null) return '쇼핑';
    return String(normalized).trim() === '임시' ? '임시' : '쇼핑';
  }

  // Buffer를 문자열로 변환하는 헬퍼 함수
  bufferToString(value) {
    if (Buffer.isBuffer(value)) {
      return value.toString('utf8');
    }
    if (value && typeof value === 'object' && value.type === 'Buffer' && Array.isArray(value.data)) {
      return Buffer.from(value.data).toString('utf8');
    }
    return value != null ? String(value) : null;
  }

  /** 장바구니 insert 시 인플루언서 추적·정산 필드 (inf_code, ct_mb_inf, ct_inf_price) */
  buildInfluencerCartFields(product, body = {}) {
    const infCode = String(body.inf_code || body.infcode || '').trim();
    const itMbInf = this.bufferToString(product.it_mb_inf || '').trim();
    const itInfPrice = itMbInf ? this.toInt(product.it_inf_price, 0) : 0;
    return {
      inf_code: infCode,
      ct_mb_inf: itMbInf,
      ct_inf_price: itInfPrice
    };
  }

  async generateOrderId(mbId, itId) {
    const now = new Date();
    const pad = (n, len = 2) => String(n).padStart(len, '0');
    const timestamp =
      `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
      `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const random = pad(Math.floor(Math.random() * 10000), 4);
    // 18자리 — Number로 바꾸면 JS 정밀도 손실이 나므로 문자열로 유지
    return `${timestamp}${random}`;
  }

  /** 요청/DB od_id를 안전한 숫자 문자열로 정규화 */
  normalizeOdId(value) {
    if (value == null || value === '') return null;
    const digits = String(this.bufferToString(value) ?? '')
      .replace(/[^0-9]/g, '')
      .trim();
    return digits || null;
  }

  calculateSendCost(product) {
    const type = this.toInt(product.it_sc_type);
    const method = this.toInt(product.it_sc_method);
    if (type === 1) return 2;
    if (type > 1 && method === 1) return 1;
    return 0;
  }

  isTelInquiry(product) {
    return this.toInt(product?.it_tel_inq ?? product?.product_it_tel_inq, 0) === 1;
  }

  buyMinQty(product) {
    return Math.max(0, this.toInt(product?.it_buy_min_qty ?? product?.product_it_buy_min_qty, 0));
  }

  buyMaxQty(product) {
    return Math.max(0, this.toInt(product?.it_buy_max_qty ?? product?.product_it_buy_max_qty, 0));
  }

  /**
   * 본품(io_type=0) 수량 합에 최소·최대 구매수량을 적용. 재고가 더 작으면 재고가 상한.
   * @returns {{ok:boolean, message?:string}}
   */
  checkBuyQtyLimits(product, mainQtySum, stockQty = null) {
    const name = this.bufferToString(product?.it_name) || '상품';
    const minQty = this.buyMinQty(product);
    const maxQty = this.buyMaxQty(product);
    let upper = maxQty > 0 ? maxQty : null;
    if (stockQty != null && !this.isUnlimitedStock(stockQty)) {
      const stock = this.toInt(stockQty, 0);
      if (upper == null || stock < upper) upper = stock;
    }
    if (minQty > 0 && mainQtySum < minQty) {
      return {
        ok: false,
        message: `${name}의 선택옵션 개수 총합 ${minQty.toLocaleString('ko-KR')}개 이상 주문해 주십시오.`,
      };
    }
    if (upper != null && mainQtySum > upper) {
      if (maxQty > 0 && upper === maxQty) {
        return {
          ok: false,
          message: `${name}의 선택옵션 개수 총합 ${maxQty.toLocaleString('ko-KR')}개 이하로 주문해 주십시오.`,
        };
      }
      return {
        ok: false,
        message: `${name}의 재고가 부족합니다. (현재고 ${upper}개)`,
      };
    }
    return { ok: true };
  }

  async sumMainCartQty(mbId, itId, ctStatus, exceptCtId = null) {
    const carts = await cartRepository.findByMbIdAndStatus(mbId, ctStatus);
    let sum = 0;
    for (const row of carts || []) {
      if (String(this.bufferToString(row.it_id) || '') !== String(itId)) continue;
      if (this.toInt(row.io_type, 0) !== 0) continue;
      if (exceptCtId != null && this.toInt(row.ct_id, 0) === this.toInt(exceptCtId, 0)) {
        continue;
      }
      sum += this.toInt(row.ct_qty, 0);
    }
    return sum;
  }

  /**
   * 웹 get_item_point와 동일(개당).
   * it_point_type: 0=설정금액, 1=판매가%, 2=구매가%(선택옵션가 포함)
   * io_type>0(추가옵션)은 it_supply_point.
   */
  calculatePoint(product, optionId, optionPrice, qty, ioType = 0) {
    const safeQty = Math.max(1, this.toInt(qty, 1));
    const type = this.toInt(ioType, 0);
    if (type > 0) {
      const supply = Math.max(0, this.toInt(product.it_supply_point, 0));
      return supply * safeQty;
    }

    const pointType = this.toInt(product.it_point_type, 0);
    const point = this.toInt(product.it_point, 0);
    if (pointType > 0) {
      let price = this.toInt(product.it_price, 0);
      if (pointType === 2 && optionId) {
        price += this.toInt(optionPrice, 0);
      }
      const unit = Math.floor((price * (point / 100)) / 10) * 10;
      return Math.max(0, unit) * safeQty;
    }
    return Math.max(0, point) * safeQty;
  }

  buildImageUrl(product, itId) {
    // flutter 전용 경로가 있으면 리스트 썸네일(_list.jpg) 사용
    if (product.it_flutter_image_url && String(product.it_flutter_image_url).trim()) {
      let base = String(product.it_flutter_image_url).trim();
      if (!base.endsWith('/')) base += '/';
      const id = String(itId || product.it_id || '').trim();
      if (base.startsWith('http://') || base.startsWith('https://')) {
        const normalized = base.endsWith('/') ? base.slice(0, -1) : base;
        return `${normalized}/${id}_list.jpg`;
      }
      if (!base.startsWith('/')) base = `/${base}`;
      return `${base}${id}_list.jpg`;
    }

    // 썸네일은 it_img1~it_img9 중 첫 번째 유효값 사용
    for (let i = 1; i <= 9; i += 1) {
      const key = `it_img${i}`;
      const value = product[key];
      if (value == null) continue;
      const trimmed = String(value).trim();
      if (!trimmed) continue;
      return trimmed;
    }

    return null;
  }

  /**
   * MySQL DATE → YYYY-MM-DD (KST 달력). Node TZ/mysql2 Date 변환으로 하루 빠지지 않게 한다.
   */
  formatSqlDateForApi(value) {
    return formatSqlDateOnlyForApi(value);
  }

  async convertCartToMap(cart, opts = {}) {
    const clean = (value) =>
      String(this.bufferToString(value) ?? '')
        .replace(/\u0000/g, '')
        .trim();
    const cleanNumberString = (value) =>
      clean(value).replace(/[^0-9]/g, '');
    const itId = clean(cart.it_id);
    const mbId = clean(cart.mb_id);
    const odId = cleanNumberString(cart.od_id);

    const hasJoinedProduct =
      !!(cart.it_img1 || cart.it_flutter_image_url || cart.product_it_kind);
    let product = hasJoinedProduct ? cart : null;
    if (!product && itId && opts.skipProductLookup !== true) {
      product = await cartRepository.findProductById(itId);
    }

    const imageUrl = product ? this.buildImageUrl(product, itId) : null;

    let reservation = null;
    if (opts.reservationMap instanceof Map) {
      reservation = opts.reservationMap.get(`${odId}:${itId}`) || null;
    } else if (opts.skipReservationLookup !== true) {
      reservation = await healthProfileCartRepository.findLatestByOrderAndItem({
        mbId,
        odId,
        itId
      });
    }

    const rawDate = reservation?.hp_rsvt_date;
    const hpRsvtDate = this.formatSqlDateForApi(rawDate);
    const hpDocName = reservation?.hp_doc_name
      ? String(reservation.hp_doc_name).trim()
      : null;
    const hpRsvtStime = reservation?.hp_rsvt_stime
      ? String(reservation.hp_rsvt_stime).trim()
      : null;
    const hpRsvtEtime = reservation?.hp_rsvt_etime
      ? String(reservation.hp_rsvt_etime).trim()
      : null;
    const reservationTimeRange = hpRsvtStime && hpRsvtEtime
      ? `${hpRsvtStime} ~ ${hpRsvtEtime}`
      : (hpRsvtStime || hpRsvtEtime || null);

    const cartSubject =
      this.bufferToString(cart.resolved_it_subject) ||
      this.bufferToString(cart.it_subject) ||
      '';
    const productSubject = product
      ? this.bufferToString(product.it_subject) || ''
      : '';
    const itSubject = cartSubject || productSubject || '';
    const itMaker =
      this.bufferToString(cart.product_it_maker) ||
      (product ? this.bufferToString(product.it_maker) || '' : '');
    const itBrand =
      this.bufferToString(cart.product_it_brand) ||
      this.bufferToString(cart.product_it_maker) ||
      (product
        ? this.bufferToString(product.it_brand) ||
          this.bufferToString(product.it_maker) ||
          ''
        : '');
      const productType = product
      ? this.bufferToString(product.it_type) ||
        this.bufferToString(product.product_it_type) ||
        this.bufferToString(product.product_type) ||
        this.bufferToString(product.ca_name) ||
        ''
      : '';

    const parentRaw = this.normalizeParent(
      this.bufferToString(cart.parent) ||
        this.parseLegacyParentFromCtKind(cart.ct_kind)
    );
    const ctKindRaw = this.normalizeProductKind(
      this.bufferToString(cart.ct_kind) || '',
      this.bufferToString(cart.product_it_kind) ||
        (product ? this.bufferToString(product.it_kind) : '') ||
        ''
    );
    const effectiveParent = ctKindRaw === 'general' ? '' : parentRaw;
    const itKindRaw =
      this.bufferToString(cart.product_it_kind) ||
      (product ? this.bufferToString(product.it_kind) : '') ||
      '';
    const itKind =
      String(itKindRaw).trim().toLowerCase() === 'prescription'
        ? 'prescription'
        : String(itKindRaw).trim()
          ? String(itKindRaw).trim().toLowerCase()
          : ctKindRaw;
    const kind = effectiveParent ? 'supply_add' : ctKindRaw;
    const attachReservation = ctKindRaw === 'prescription';
    const caId =
      clean(cart.product_ca_id) ||
      (product ? clean(product.ca_id) : '') ||
      '';
    const caId2 =
      clean(cart.product_ca_id2) ||
      (product ? clean(product.ca_id2) : '') ||
      '';
    const caId3 =
      clean(cart.product_ca_id3) ||
      (product ? clean(product.ca_id3) : '') ||
      '';

    return {
      ct_id: cart.ct_id,
      od_id: odId,
      mb_id: mbId,
      it_id: itId,
      it_name: this.bufferToString(cart.it_name),
      it_subject: itSubject,
      it_brand: itBrand,
      it_maker: itMaker,
      it_kind: itKind,
      product_kind: itKind,
      product_type: productType,
      ca_id: caId,
      ca_id2: caId2,
      ca_id3: caId3,
      ct_status: this.bufferToString(cart.ct_status),
      ct_price: cart.ct_price,
      ct_option: this.bufferToString(cart.ct_option) || '',
      ct_qty: cart.ct_qty,
      io_id: this.bufferToString(cart.io_id) || '',
      io_price: cart.io_price,
      io_type: this.toInt(cart.io_type, 0),
      ct_select: this.toInt(cart.ct_select, 0) ? 1 : 0,
      ct_kind: ctKindRaw,
      kind,
      parent: effectiveParent,
      parent_it_id: effectiveParent || null,
      it_supply_items: this.bufferToString(cart.product_it_supply_items) || '',
      ct_mb_inf: this.bufferToString(cart.ct_mb_inf) || '',
      it_nocoupon: this.toInt(
        cart.product_it_nocoupon ?? product?.it_nocoupon,
        0
      ),
      point_usage_rate: this.pointUsageRateOf(product, ctKindRaw),
      ct_point: this.toInt(cart.ct_point, 0),
      it_point: this.toInt(
        cart.it_point ?? product?.it_point,
        0
      ),
      it_point_type: this.toInt(
        cart.it_point_type ?? product?.it_point_type,
        0
      ),
      it_supply_point: this.toInt(
        cart.it_supply_point ?? product?.it_supply_point,
        0
      ),
      it_buy_min_qty: this.toInt(
        cart.product_it_buy_min_qty ?? product?.it_buy_min_qty,
        0
      ),
      it_buy_max_qty: this.toInt(
        cart.product_it_buy_max_qty ?? product?.it_buy_max_qty,
        0
      ),
      it_tel_inq: this.toInt(
        cart.product_it_tel_inq ?? product?.it_tel_inq,
        0
      ),
      it_stock_qty: this.toInt(
        cart.product_it_stock_qty ?? product?.it_stock_qty,
        0
      ),
      ct_time: cart.ct_time,
      image_url: imageUrl,
      it_img: imageUrl,
      it_img1: imageUrl,
      hp_rsvt_date: attachReservation ? hpRsvtDate : null,
      hp_rsvt_stime: attachReservation ? hpRsvtStime : null,
      hp_rsvt_etime: attachReservation ? hpRsvtEtime : null,
      hp_doc_name: attachReservation ? hpDocName : null,
      doctor_name: attachReservation ? hpDocName : null,
      reservation_date: attachReservation ? hpRsvtDate : null,
      reservation_time: attachReservation ? reservationTimeRange : null,
      ...this.buildAvailabilityFields(cart, product),
    };
  }

  buildAvailabilityFields(cart, product) {
    const soldout = this.bufferToString(
      cart.product_it_soldout ?? product?.it_soldout
    );
    const use = this.bufferToString(cart.product_it_use ?? product?.it_use);
    if (soldout === '1') {
      return { is_available: false, unavailable_reason: '품절' };
    }
    if (use && use !== '1') {
      return { is_available: false, unavailable_reason: '판매중지' };
    }
    const stockRaw = cart.product_it_stock_qty ?? product?.it_stock_qty;
    if (stockRaw != null && String(stockRaw).trim() !== '') {
      const stock = this.toInt(stockRaw, 0);
      if (!this.isUnlimitedStock(stock) && stock <= 0) {
        return { is_available: false, unavailable_reason: '품절' };
      }
    }
    if (!cart.it_id && !product) {
      return { is_available: false, unavailable_reason: '판매중지' };
    }
    return { is_available: true, unavailable_reason: null };
  }

  normalizeParent(value) {
    const s = String(this.bufferToString(value) || '').trim();
    if (!s) return '';
    if (s.toLowerCase().startsWith('supply_add|')) {
      return s.slice('supply_add|'.length).trim();
    }
    return s;
  }

  parseLegacyParentFromCtKind(ctKind) {
    const s = String(this.bufferToString(ctKind) || '').trim();
    if (s.toLowerCase().startsWith('supply_add|')) {
      return s.slice('supply_add|'.length).trim();
    }
    return '';
  }

  /** ct_kind / it_kind → prescription | general */
  normalizeProductKind(ctKind, itKindFallback = '') {
    const ck = String(this.bufferToString(ctKind) || '').trim().toLowerCase();
    if (ck === 'prescription' || ck === 'general') return ck;
    if (ck.startsWith('supply_add|')) {
      const ik = String(this.bufferToString(itKindFallback) || '')
        .trim()
        .toLowerCase();
      return ik === 'prescription' ? 'prescription' : 'general';
    }
    const ik = String(this.bufferToString(itKindFallback) || '')
      .trim()
      .toLowerCase();
    return ik === 'prescription' ? 'prescription' : 'general';
  }

  /** FIND_IN_SET 스타일: CSV에 itId 포함 여부 */
  isInSupplyItems(csv, itId) {
    const id = String(itId || '').trim();
    if (!id) return false;
    return String(csv || '')
      .split(',')
      .map((x) => x.replace(/[^0-9]/g, '').trim())
      .includes(id);
  }

  /**
   * 담기 시 부모 it_id 결정 (본품이면 '')
   * - body.parent / parent_it_id / legacy ct_kind=supply_add|…
   * - 본품 명시(prescription|general)면 복원 안 함
   * - kind 미지정 시에만 it_supply_items 복원
   */
  async resolveParent({ reqBody, mbId, itId, ctStatus }) {
    const bodyParent = this.normalizeParent(
      reqBody.parent ?? reqBody.parent_it_id ?? reqBody.parentItId ?? ''
    );
    if (bodyParent) return bodyParent;

    const bodyKind = String(
      this.bufferToString(reqBody.ct_kind || reqBody.ctKind || '') || ''
    )
      .trim()
      .toLowerCase();
    if (bodyKind.startsWith('supply_add|')) {
      return bodyKind.slice('supply_add|'.length).trim();
    }

    // 본품으로 명시 담기 — supply 복원 금지
    if (bodyKind === 'prescription' || bodyKind === 'general') {
      return '';
    }

    const ioType = this.toInt(reqBody.io_type ?? reqBody.ioType, 0);
    // 본품 옵션(io_type 0)은 ct_kind 미전달 레거시만 supply 복원 (신규 담기는 ct_kind=general|prescription)
    if (ioType === 0) {
      return '';
    }

    try {
      const parents = await cartRepository.findParentCandidates(mbId, ctStatus);
      for (const p of parents) {
        const parentId = this.bufferToString(p.it_id);
        if (!parentId || parentId === String(itId)) continue;
        const supply = this.bufferToString(p.it_supply_items) || '';
        if (this.isInSupplyItems(supply, itId)) {
          return parentId;
        }
      }
    } catch (_) {}

    return '';
  }

  /** 상품 종류 ct_kind (prescription|general) — 관계와 분리.
   *  인플루언서 상품이어도 화면이 아니라 상품 마스터 it_kind를 따른다.
   */
  resolveProductKind({ reqBody, product }) {
    const productKind = String(
      this.bufferToString(product && product.it_kind) || ''
    )
      .trim()
      .toLowerCase();
    if (productKind === 'prescription' || productKind === 'general') {
      return productKind;
    }
    const bodyKind = String(
      this.bufferToString(reqBody.ct_kind || reqBody.ctKind || '') || ''
    )
      .trim()
      .toLowerCase();
    if (bodyKind === 'prescription' || bodyKind === 'general') return bodyKind;
    return 'general';
  }

  /**
   * 장바구니 라인 결제금액 — 운영 PHP `bomiora_cart_line_price_sql` 과 동일.
   * - io_type 1: io_price × ct_qty
   * - io_type 0/2/3: (ct_price + io_price) × ct_qty
   * ct_price / io_price 는 단가.
   */
  cartLineAmount(cart) {
    const ioType = this.toInt(cart.io_type);
    const ioPrice = this.toInt(cart.io_price);
    const ctPrice = this.toInt(cart.ct_price);
    const ctQty = Math.max(this.toInt(cart.ct_qty, 1), 1);
    if (ioType === 1) {
      return ioPrice * ctQty;
    }
    return (ctPrice + ioPrice) * ctQty;
  }

  /** PHP cartupdate 와 같이 ct_price 에 넣을 본품 단가. */
  resolveUnitCtPrice(productBasePrice, fallback = 0) {
    const base = Math.max(this.toInt(productBasePrice, 0), 0);
    if (base > 0) return base;
    return Math.max(this.toInt(fallback, 0), 0);
  }

  /**
   * 열린 장바구니 ct_price 를 본품 단가(it_price)로 맞춘다.
   * (예전에 라인 총액으로 저장된 앱 행 보정)
   */
  async repairIoType0CtPriceIfNeeded(cart, optionPriceOverride = null) {
    const optionPrice = optionPriceOverride != null
      ? this.toInt(optionPriceOverride, 0)
      : this.toInt(cart.io_price, 0);
    const productBase = this.toInt(cart.it_price, 0);
    if (productBase <= 0) return this.toInt(cart.ct_price, 0);

    const current = this.toInt(cart.ct_price, 0);
    if (current === productBase && this.toInt(cart.io_price, 0) === optionPrice) {
      return current;
    }
    if (cart.ct_id) {
      await cartRepository.updateCart(cart.ct_id, {
        ct_price: productBase,
        io_price: optionPrice,
      });
    }
    cart.ct_price = productBase;
    cart.io_price = optionPrice;
    return productBase;
  }

  calculateItemShippingCost(price, qty, cart) {
    const type = this.toInt(cart.it_sc_type);
    const shipPrice = this.toInt(cart.it_sc_price);
    const minimum = this.toInt(cart.it_sc_minimum);
    const scQty = this.toInt(cart.it_sc_qty);
    if (type === 0) return -1;
    if (type === 1) return 0;
    if (type === 2) return price >= minimum ? 0 : shipPrice;
    if (type === 3) return shipPrice;
    if (type === 4) {
      const unit = scQty > 0 ? scQty : 1;
      return shipPrice * Math.ceil(qty / unit);
    }
    return 0;
  }

  splitSendCostNumbers(raw) {
    return String(this.bufferToString(raw) || '')
      .split(';')
      .map((s) => String(s).trim())
      .filter((s) => s !== '')
      .map((s) => Number(String(s).replace(/[^0-9]/g, '')))
      .map((n) => (Number.isFinite(n) ? n : 0));
  }

  /** it_sc_type=0 금액 합에 쇼핑몰 기본 구간 배송비를 한 번만 더한다. */
  defaultTierShippingFee(priceSum, shopDefault) {
    if (!shopDefault) return 0;
    const caseStr = String(this.bufferToString(shopDefault.de_send_cost_case) || '').trim();
    if (caseStr === '무료') return 0;
    const limits = this.splitSendCostNumbers(shopDefault.de_send_cost_limit);
    const fees = this.splitSendCostNumbers(shopDefault.de_send_cost_list);
    for (let i = 0; i < limits.length; i += 1) {
      if (limits[i] > 0 && priceSum < limits[i]) {
        return fees[i] || 0;
      }
    }
    return 0;
  }

  /**
   * get_sendcost 와 같다.
   * ct_send_cost=0(선불)만 보고, 상품별 배송비와 기본 구간 배송비를 따로 더한 뒤 한 값으로 반환한다.
   */
  calculateShippingCost(carts, shopDefault = null) {
    if (!carts.length) return 0;
    const group = {};
    carts.forEach((c) => {
      if (this.toInt(c.ct_send_cost) !== 0) return;
      const key = String(c.it_id || '');
      if (!group[key]) group[key] = [];
      group[key].push(c);
    });

    let totalShipping = 0;
    let defaultPriceSum = 0;
    let hasDefaultType = false;

    Object.keys(group).forEach((itId) => {
      const productCarts = group[itId];
      if (!productCarts.length) return;
      let productTotalPrice = 0;
      let productTotalQty = 0;
      productCarts.forEach((c) => {
        productTotalPrice += this.cartLineAmount(c);
        productTotalQty += this.toInt(c.ct_qty, 1);
      });

      const shipping = this.calculateItemShippingCost(
        productTotalPrice,
        productTotalQty,
        productCarts[0]
      );
      if (shipping === -1) {
        defaultPriceSum += productTotalPrice;
        hasDefaultType = true;
      } else if (shipping > 0) {
        totalShipping += shipping;
      }
    });

    if (hasDefaultType) {
      totalShipping += this.defaultTierShippingFee(defaultPriceSum, shopDefault);
    }
    return totalShipping;
  }

  /**
   * 착불은 견적에서 빠지고, 사용자선택(it_sc_method=2)은 현재 ct_send_cost를 알려 준다.
   */
  buildSendCostGuide(carts) {
    const group = {};
    (carts || []).forEach((c) => {
      const key = String(c.it_id || '');
      if (!group[key]) group[key] = [];
      group[key].push(c);
    });

    const collect = [];
    const choices = [];
    Object.keys(group).forEach((itId) => {
      const lines = group[itId];
      if (!lines.length) return;
      const head = lines[0];
      const type = this.toInt(head.it_sc_type);
      const method = this.toInt(head.it_sc_method);
      if (type <= 1) return;

      let price = 0;
      let qty = 0;
      const ctIds = [];
      lines.forEach((c) => {
        price += this.cartLineAmount(c);
        qty += this.toInt(c.ct_qty, 1);
        const id = Number(c.ct_id);
        if (Number.isFinite(id) && id > 0) ctIds.push(id);
      });
      let fee = this.calculateItemShippingCost(price, qty, head);
      if (fee < 0) fee = 0;
      if (fee <= 0) return;

      const name = String(this.bufferToString(head.it_name) || '').trim();
      const sendCost = this.toInt(head.ct_send_cost) === 1 ? 1 : 0;
      if (method === 1) {
        collect.push({ it_id: itId, name, fee, ct_ids: ctIds });
        return;
      }
      if (method === 2) {
        choices.push({
          it_id: itId,
          name,
          fee,
          ct_ids: ctIds,
          ct_send_cost: sendCost,
        });
      }
    });
    return { collect, choices };
  }

  async ensureShopDefault() {
    const now = Date.now();
    if (this._shopDefault && now - (this._shopDefaultAt || 0) < 60_000) {
      return this._shopDefault;
    }
    this._shopDefault = await shopDefaultRepository.findFirst();
    this._shopDefaultAt = now;
    return this._shopDefault;
  }

  /**
   * 상품구입 권한 (웹 `$member['mb_level'] < $default['de_level_sell']` 와 동일).
   * 회원이 없으면 다른 검증에 맡기고 막지 않는다.
   */
  async checkPurchasePermission(mbId) {
    const shopDefault = await this.ensureShopDefault();
    const sellRaw = Number(this.bufferToString(shopDefault?.de_level_sell));
    const levelSell = Number.isFinite(sellRaw) ? sellRaw : 1;
    const memberLevel = await cartRepository.findMemberLevel(mbId);
    const allowed = memberLevel == null || memberLevel >= levelSell;
    return {
      allowed,
      level_sell: levelSell,
      mb_level: memberLevel,
      message: allowed ? '' : '상품을 구입할 수 있는 권한이 없습니다.',
    };
  }

  async getPurchasePermission(req, res) {
    try {
      const mbId = String(req.query.mb_id || '').trim();
      if (!mbId) {
        return res.status(400).json({ success: false, message: 'mb_id가 필요합니다.' });
      }
      const perm = await this.checkPurchasePermission(mbId);
      return res.json({ success: true, ...perm });
    } catch (error) {
      console.error('[getPurchasePermission]', error);
      return res.status(500).json({
        success: false,
        message: '구매 권한 확인 중 오류가 발생했습니다.',
      });
    }
  }

  respondPurchaseForbidden(res, perm) {
    return res.status(403).json({
      success: false,
      error_code: 'PURCHASE_FORBIDDEN',
      message: perm.message,
      level_sell: perm.level_sell,
      mb_level: perm.mb_level,
    });
  }

  zipDigits(raw) {
    return String(raw || '').replace(/\D/g, '');
  }

  async lookupExtraShipping(zipRaw) {
    const zip = this.zipDigits(zipRaw);
    if (!zip) return 0;
    const row = await cartRepository.findSendcostByZip(zip);
    return row ? this.toInt(row.sc_price) : 0;
  }

  async quoteShipping(carts, zipRaw = '') {
    const shopDefault = await this.ensureShopDefault();
    const base = this.calculateShippingCost(carts, shopDefault);
    const extra = await this.lookupExtraShipping(zipRaw);
    const rateRaw = Number(this.bufferToString(shopDefault?.de_point_rate));
    const pointRate = Number.isFinite(rateRaw) && rateRaw > 0 ? rateRaw : 1;
    return { base, extra, pointRate };
  }

  async addToCart(req, res) {
    try {
      const mbId = req.body.mb_id;
      const itId = req.body.it_id;
      const ctStatus = this.normalizeCartStatus(req.body.ct_status);
      const quantity = this.toInt(req.body.quantity, 1);
      let price = this.toInt(req.body.price, 0);
      const optionId = req.body.option_id || '';
      const optionText = req.body.option_text || '';
      const optionPrice = req.body.option_price != null ? this.toInt(req.body.option_price, 0) : 0;
      let ioType = this.toInt(req.body.io_type ?? req.body.ioType, 0);
      if (ioType < 0 || ioType > 3) ioType = 0;
      let odId = this.normalizeOdId(req.body.od_id ?? req.body.odId);

      if (!mbId || !itId) return res.status(400).json({ success: false, message: 'mb_id와 it_id가 필요합니다.' });
      const perm = await this.checkPurchasePermission(mbId);
      if (!perm.allowed) return this.respondPurchaseForbidden(res, perm);
      const product = await cartRepository.findProductById(itId);
      if (!product) return res.status(404).json({ success: false, message: '제품을 찾을 수 없습니다.' });
      if (this.isTelInquiry(product)) {
        return res.status(400).json({
          success: false,
          message: '전화문의 상품입니다. 고객센터로 문의해 주세요.',
        });
      }

      const productBasePrice = this.toInt(product.it_price, 0);
      const resolvedParent = await this.resolveParent({
        reqBody: req.body,
        mbId,
        itId,
        ctStatus,
      });
      const resolvedKind = this.resolveProductKind({
        reqBody: req.body,
        product,
      });
      const effectiveParent =
        resolvedKind === 'general' ? '' : resolvedParent;

      // PHP cartupdate: ct_price = it_price(단가), io_price = 옵션 단가
      const unitCtPrice = this.resolveUnitCtPrice(productBasePrice, price);

      const itKindStr = this.bufferToString(product.it_kind);
      const ioIdForSearch = optionId || '';
      const existing = await cartRepository.findSameItemOption(
        mbId,
        itId,
        ioIdForSearch,
        ctStatus,
        effectiveParent
      );
      if (existing) {
        const newQty = this.toInt(existing.ct_qty, 0) + quantity;
        const existingIoType = this.toInt(existing.io_type, ioType);
        const existingIoPrice = this.toInt(existing.io_price, optionPrice);
        if (existingIoType === 0) {
          const otherSum = await this.sumMainCartQty(
            mbId,
            itId,
            ctStatus,
            existing.ct_id
          );
          const limit = this.checkBuyQtyLimits(
            product,
            otherSum + newQty,
            product.it_stock_qty
          );
          if (!limit.ok) {
            return res.status(400).json({ success: false, message: limit.message });
          }
        }
        const updateFields = {
          ct_qty: newQty,
          ct_price: unitCtPrice,
          ct_kind: resolvedKind,
          parent: effectiveParent,
          io_type: existingIoType,
          io_price: existingIoPrice,
          ct_time: new Date(),
          ct_point: this.calculatePoint(
            product,
            optionId,
            existingIoPrice,
            newQty,
            existingIoType
          ),
          ct_select: 1,
          ct_select_time: new Date()
        };
        if (odId) updateFields.od_id = odId;
        const updated = await cartRepository.updateCart(existing.ct_id, updateFields);
        const updatedData = await this.convertCartToMap(updated);

        this.invalidateCartListCache(mbId, ctStatus);
        this.warmCartListCache(mbId, ctStatus);
        return res.json({
          success: true,
          message: '장바구니에 추가되었습니다.',
          data: updatedData,
          it_kind: itKindStr,
          ct_kind: this.bufferToString(updatedData.ct_kind),
          parent: this.bufferToString(updatedData.parent) || '',
        });
      }

      if (ioType === 0) {
        const otherSum = await this.sumMainCartQty(mbId, itId, ctStatus);
        const limit = this.checkBuyQtyLimits(
          product,
          otherSum + quantity,
          product.it_stock_qty
        );
        if (!limit.ok) {
          return res.status(400).json({ success: false, message: limit.message });
        }
      }

      if (!odId) odId = await this.generateOrderId(mbId, itId);
      const influencerFields = this.buildInfluencerCartFields(product, req.body);
      const payload = {
        od_id: odId,
        mb_id: mbId,
        it_id: itId,
        it_name: product.it_name || '',
        it_subject: this.bufferToString(product.it_subject) || '',
        it_sc_type: this.toInt(product.it_sc_type, 0),
        it_sc_method: this.toInt(product.it_sc_method, 0),
        it_sc_price: this.toInt(product.it_sc_price, 0),
        it_sc_minimum: this.toInt(product.it_sc_minimum, 0),
        it_sc_qty: this.toInt(product.it_sc_qty, 0),
        ct_status: ctStatus,
        ct_history: '',
        ct_price: unitCtPrice,
        ct_point: this.calculatePoint(
          product,
          optionId,
          optionPrice,
          quantity,
          ioType
        ),
        cp_price: 0,
        ct_point_use: 0,
        ct_stock_use: 0,
        ct_option: optionText,
        ct_qty: quantity,
        ct_notax: 0,
        io_id: optionId,
        io_type: ioType,
        io_price: optionPrice,
        ct_ip: '127.0.0.1',
        ct_send_cost: this.calculateSendCost(product),
        ct_direct: 0,
        ct_select: 1,
        inf_code: influencerFields.inf_code,
        ct_output: 'Y',
        ct_kind: resolvedKind,
        parent: effectiveParent,
        ct_mb_inf: influencerFields.ct_mb_inf,
        ct_inf_price: influencerFields.ct_inf_price,
        ct_settlement_status: 'N'
      };
      const cart = await cartRepository.insertCart(payload);

      const cartData = await this.convertCartToMap(cart);

      this.invalidateCartListCache(mbId, ctStatus);
      this.warmCartListCache(mbId, ctStatus);
      return res.json({
        success: true,
        message: '장바구니에 추가되었습니다.',
        data: cartData,
        it_kind: itKindStr,
        ct_kind: this.bufferToString(cartData.ct_kind),
        parent: this.bufferToString(cartData.parent) || '',
        ct_status: ctStatus
      });
    } catch (error) {
      return res.status(500).json({ success: false, message: '장바구니 추가 중 오류가 발생했습니다.', error: error.message });
    }
  }

  async loadCartPayload(mbId, ctStatus) {
    const [carts, reservationMap] = await Promise.all([
      cartRepository.findByMbIdAndStatus(mbId, ctStatus),
      healthProfileCartRepository.findLatestMapByMbId(mbId).catch((e) => {
        console.warn('[getCart] 예약정보 스킵:', e?.message || e);
        return new Map();
      }),
    ]);
    const data = [];
    for (const c of carts) {
      try {
        await this.repairIoType0CtPriceIfNeeded(c);
        data.push(
          await this.convertCartToMap(c, {
            reservationMap,
            skipProductLookup: true,
            skipReservationLookup: true,
          })
        );
      } catch (rowErr) {
        console.warn('[getCart] 행 스킵', c?.ct_id, rowErr?.message || rowErr);
      }
    }
    const quote = await this.quoteShipping(carts);
    return {
      success: true,
      data,
      total: data.length,
      shipping_cost: quote.base,
      base_shipping_cost: quote.base,
      extra_shipping_cost: 0,
      point_rate: quote.pointRate,
      total_price: carts.reduce((sum, c) => sum + this.cartLineAmount(c), 0),
    };
  }

  warmCartListCache(mbId, ctStatus = '쇼핑') {
    const status = this.normalizeCartStatus(ctStatus);
    const id = String(mbId || '').trim();
    if (!id) return;
    const key = `${id}:${status}`;
    cartListCache
      .getOrSet(key, () => this.loadCartPayload(id, status), 30_000)
      .catch(() => {});
  }

  async getCart(req, res) {
    try {
      const mbId = String(req.query.mb_id || '').trim();
      const ctStatus = this.normalizeCartStatus(req.query.ct_status);
      if (!mbId) {
        return res.status(400).json({ success: false, message: 'mb_id가 필요합니다.' });
      }

      const cacheKey = `${mbId}:${ctStatus}`;
      const forceRefresh = String(req.query.refresh || '').trim() === '1';
      if (forceRefresh) {
        cartListCache.remove(cacheKey);
      }

      const payload = await cartListCache.getOrSet(
        cacheKey,
        () => this.loadCartPayload(mbId, ctStatus),
        30_000
      );

      return res.json(payload);
    } catch (error) {
      console.error('[getCart]', error);
      return res.status(500).json({ success: false, message: '장바구니 조회 중 오류가 발생했습니다.', error: error.message });
    }
  }

  parseCtIds(raw) {
    const source = Array.isArray(raw) ? raw : String(raw || '').split(',');
    return [...new Set(
      source
        .map((id) => Number(String(id).trim()))
        .filter((id) => Number.isFinite(id) && id > 0)
    )];
  }

  async updateSendCost(req, res) {
    try {
      const mbId = String(req.body?.mb_id || '').trim();
      const sendCost = this.toInt(req.body?.ct_send_cost, 0) === 1 ? 1 : 0;
      const ctIds = this.parseCtIds(req.body?.ct_ids);
      if (!mbId || !ctIds.length) {
        return res.status(400).json({ success: false, message: 'mb_id와 ct_ids가 필요합니다.' });
      }

      const carts = await cartRepository.findByMbIdAndStatus(mbId, '쇼핑');
      const targets = carts.filter((c) => {
        if (!ctIds.includes(Number(c.ct_id))) return false;
        return this.toInt(c.it_sc_type) > 1 && this.toInt(c.it_sc_method) === 2;
      });
      if (!targets.length) {
        return res.status(400).json({ success: false, message: '배송비 결제 방식을 바꿀 수 없는 상품입니다.' });
      }

      for (const cart of targets) {
        await cartRepository.updateCart(cart.ct_id, { ct_send_cost: sendCost });
      }
      this.invalidateCartListCache(mbId, '쇼핑');
      return res.json({ success: true, ct_send_cost: sendCost });
    } catch (error) {
      console.error('[updateSendCost]', error);
      return res.status(500).json({ success: false, message: '배송비 결제 방식을 바꾸지 못했습니다.' });
    }
  }

  async getShippingCost(req, res) {
    try {
      const mbId = String(req.query.mb_id || req.body?.mb_id || '').trim();
      if (!mbId) {
        return res.status(400).json({ success: false, message: 'mb_id가 필요합니다.' });
      }
      const ctStatus = this.normalizeCartStatus(
        req.query.ct_status || req.body?.ct_status
      );
      const ctIds = this.parseCtIds(req.query.ct_ids || req.body?.ct_ids);
      const zip = req.query.zip || req.body?.zip || req.query.ad_zip1 || req.body?.ad_zip1 || '';
      if (!ctIds.length) {
        return res.json({
          success: true,
          shipping_cost: 0,
          base_shipping_cost: 0,
          extra_shipping_cost: 0,
          point_rate: 1,
        });
      }

      const carts = await cartRepository.findByMbIdAndStatus(mbId, ctStatus);
      const selected = carts.filter((c) => ctIds.includes(Number(c.ct_id)));
      const quote = await this.quoteShipping(selected, zip);
      const guide = this.buildSendCostGuide(selected);
      return res.json({
        success: true,
        shipping_cost: quote.base,
        base_shipping_cost: quote.base,
        extra_shipping_cost: quote.extra,
        point_rate: quote.pointRate,
        collect_shipping: guide.collect,
        choice_shipping: guide.choices,
      });
    } catch (error) {
      console.error('[getShippingCost]', error);
      return res.status(500).json({
        success: false,
        message: '배송비 계산 중 오류가 발생했습니다.',
        error: error.message,
      });
    }
  }

  invalidateCartListCache(mbId, ctStatus = '쇼핑') {
    const status = this.normalizeCartStatus(ctStatus);
    cartListCache.remove(`${String(mbId || '').trim()}:${status}`);
  }

  async generateOrderIdEndpoint(req, res) {
    try {
      const mbId = req.body.mb_id;
      const itId = req.body.it_id;
      if (!mbId || !itId) return res.status(400).json({ success: false, message: 'mb_id와 it_id가 필요합니다.' });
      const odId = await this.generateOrderId(mbId, itId);
      return res.json({ success: true, od_id: odId, message: '주문 ID가 생성되었습니다.' });
    } catch (error) {
      return res.status(500).json({ success: false, message: '주문 ID 생성 중 오류가 발생했습니다.', error: error.message });
    }
  }

  async saveHealthProfileCart(req, res) {
    try {
      if (req.body.mb_id) {
        const perm = await this.checkPurchasePermission(req.body.mb_id);
        if (!perm.allowed) return this.respondPurchaseForbidden(res, perm);
      }
      const odIdRaw = req.body.od_id;
      if (odIdRaw == null) throw new Error('od_id는 필수입니다.');
      const odId = this.normalizeOdId(odIdRaw);
      if (!odId) throw new Error('od_id는 필수입니다.');
      const reservationTime = req.body.reservationTime || '';
      let reservationEndTime = reservationTime;
      if (reservationTime && reservationTime.includes(':')) {
        const [h, m] = reservationTime.split(':').map((v) => Number(v));
        const d = new Date();
        d.setHours(h, m + 30, 0, 0);
        reservationEndTime = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      }
      const reservationDate = req.body.reservationDate ? String(req.body.reservationDate).substring(0, 10) : null;

      await healthProfileCartRepository.upsertByOdIdAndItId({
        mb_id: req.body.mb_id,
        it_id: req.body.it_id,
        od_id: odId,
        answer1: req.body.answer1,
        answer2: req.body.answer2,
        answer3: req.body.answer3,
        answer4: req.body.answer4,
        answer5: req.body.answer5,
        answer6: req.body.answer6,
        answer7: req.body.answer7,
        answer8: req.body.answer8,
        answer9: req.body.answer9,
        answer10: req.body.answer10,
        answer102: this.readAnswer102(req.body),
        answer11: req.body.answer11,
        answer12: req.body.answer12,
        answer13: req.body.answer13,
        answer13Period: req.body.answer13Period,
        answer13Dosage: req.body.answer13Dosage,
        answer13Medicine: req.body.answer13Medicine,
        answer71: req.body.answer71,
        answer13Sideeffect: req.body.answer13Sideeffect,
        reservationDate,
        reservationTime,
        reservationEndTime,
        reservationName: req.body.reservationName,
        reservationTel: req.body.reservationTel,
        doctorName: req.body.doctorName,
        hpMemo: req.body.pfMemo || '',
        hp_ip: '127.0.0.1'
      });

      return res.json({ success: true, message: 'HealthProfileCart 저장 완료' });
    } catch (error) {
      return res.status(500).json({ success: false, message: 'HealthProfileCart 저장 중 오류가 발생했습니다.', error: error.message });
    }
  }

  async saveHealthProfileForPrescription(req, res) {
    try {
      const mbId = req.body.mb_id;
      if (!mbId) {
        return res.status(400).json({ success: false, message: 'mb_id는 필수입니다.' });
      }
      const perm = await this.checkPurchasePermission(mbId);
      if (!perm.allowed) return this.respondPurchaseForbidden(res, perm);

      const ctStatus = this.normalizeCartStatus(req.body.ct_status);
      const odIdRaw = req.body.od_id;
      if (odIdRaw == null) throw new Error('od_id는 필수입니다.');
      const odId = this.normalizeOdId(odIdRaw);
      if (!odId) throw new Error('od_id는 필수입니다.');
      const reservationTime = req.body.reservationTime || '';
      let reservationEndTime = reservationTime;
      if (reservationTime && reservationTime.includes(':')) {
        const [h, m] = reservationTime.split(':').map((v) => Number(v));
        const d = new Date();
        d.setHours(h, m + 30, 0, 0);
        reservationEndTime = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      }
      const reservationDate = req.body.reservationDate ? String(req.body.reservationDate).substring(0, 10) : null;
      const cartCtIds = (Array.isArray(req.body.cart_ct_ids) ? req.body.cart_ct_ids : [])
        .map((id) => Number(id))
        .filter((id) => id > 0);

      if (cartCtIds.length > 0) {
        const cartIds = [];
        const failedItems = [];
        let firstItKind = null;
        let firstCtKind = null;

        const cartRows = await cartRepository.findByIds(cartCtIds);
        const cartById = new Map(cartRows.map((row) => [Number(row.ct_id), row]));

        const profilePayload = {
          mb_id: mbId,
          od_id: odId,
          answer1: req.body.answer1,
          answer2: req.body.answer2,
          answer3: req.body.answer3,
          answer4: req.body.answer4,
          answer5: req.body.answer5,
          answer6: req.body.answer6,
          answer7: req.body.answer7,
          answer8: req.body.answer8,
          answer9: req.body.answer9,
          answer10: req.body.answer10,
          answer102: this.readAnswer102(req.body),
          answer11: req.body.answer11,
          answer12: req.body.answer12,
          answer13: req.body.answer13,
          answer13Period: req.body.answer13Period,
          answer13Dosage: req.body.answer13Dosage,
          answer13Medicine: req.body.answer13Medicine,
          answer71: req.body.answer71,
          answer13Sideeffect: req.body.answer13Sideeffect,
          reservationDate,
          reservationTime,
          reservationEndTime,
          reservationName: req.body.reservationName,
          reservationTel: req.body.reservationTel,
          doctorName: req.body.doctorName,
          hpMemo: req.body.pfMemo || '',
          hp_ip: '127.0.0.1',
        };

        const now = new Date();
        for (const ctId of cartCtIds) {
          const cart = cartById.get(Number(ctId));
          if (!cart) {
            failedItems.push({ ct_id: ctId, message: '장바구니 항목을 찾을 수 없습니다.' });
            continue;
          }
          if (this.bufferToString(cart.mb_id) !== String(mbId)) {
            failedItems.push({ ct_id: ctId, message: '권한이 없습니다.' });
            continue;
          }
          if (!this.bufferToString(cart.product_it_kind || '').trim()) {
            failedItems.push({ ct_id: ctId, message: '제품을 찾을 수 없습니다.' });
            continue;
          }
          cartIds.push(ctId);
          if (firstItKind == null) {
            firstItKind = this.bufferToString(cart.product_it_kind);
          }
          if (firstCtKind == null) firstCtKind = this.bufferToString(cart.ct_kind);
        }

        const profileItIds = [...new Set(
          cartIds
            .map((ctId) => String(this.bufferToString(cartById.get(ctId)?.it_id) || '').trim())
            .filter(Boolean)
        )];
        await Promise.all([
          Promise.all(
            profileItIds.map((itId) =>
              healthProfileCartRepository.upsertByOdIdAndItId({
                ...profilePayload,
                it_id: itId,
              })
            )
          ),
          cartRepository.markReservedByIds(cartIds, mbId, odId, now),
        ]);

        this.invalidateCartListCache(mbId, ctStatus);
        this.warmCartListCache(mbId, ctStatus);
        if (!cartIds.length) {
          return res.status(404).json({
            success: false,
            message: '예약 가능한 장바구니 항목을 찾지 못했습니다.',
            failed_items: failedItems
          });
        }

        const partial = failedItems.length > 0;
        return res.json({
          success: true,
          message: partial ? '일부 상품 예약이 완료되었습니다.' : '처방 예약이 완료되었습니다.',
          cart_id: cartIds[0],
          cart_ids: cartIds,
          od_id: odId,
          it_kind: firstItKind,
          ct_kind: firstCtKind,
          ct_status: ctStatus,
          failed_items: failedItems
        });
      }

      const incomingItems = Array.isArray(req.body.items) && req.body.items.length
        ? req.body.items
        : [
            {
              it_id: req.body.it_id,
              quantity: req.body.quantity,
              price: req.body.price,
              option_id: req.body.option_id,
              option_text: req.body.option_text,
              option_price: req.body.option_price,
              ct_kind: req.body.ct_kind
            }
          ];

      const normalizedItems = incomingItems
        .map((item) => ({
          itId: item?.it_id != null ? String(item.it_id).trim() : '',
          quantity: this.toInt(item?.quantity, 1),
          price: this.toInt(item?.price, 0),
          optionId: item?.option_id != null ? String(item.option_id) : '',
          optionText: item?.option_text != null ? String(item.option_text) : '',
          optionPrice: item?.option_price != null ? this.toInt(item.option_price, 0) : 0,
          ctKind: item?.ct_kind != null ? String(item.ct_kind).trim() : ''
        }))
        .filter((item) => item.itId);

      if (!normalizedItems.length) {
        return res.status(400).json({ success: false, message: 'it_id 또는 items[].it_id가 필요합니다.' });
      }

      const cartIds = [];
      const failedItems = [];
      const profileItIdsDone = new Set();
      let firstItKind = null;
      let firstCtKind = null;

      for (const item of normalizedItems) {
        const product = await cartRepository.findProductById(item.itId);
        if (!product) {
          failedItems.push({ it_id: item.itId, message: '제품을 찾을 수 없습니다.' });
          continue;
        }

        const productBasePrice = this.toInt(product.it_price, 0);
        const finalPrice = this.resolveUnitCtPrice(productBasePrice, item.price);
        const finalCtKind =
          item.ctKind || (this.bufferToString(product.it_kind) === 'prescription' ? 'prescription' : 'general');

        if (!profileItIdsDone.has(item.itId)) {
          await healthProfileCartRepository.upsertByOdIdAndItId({
            mb_id: mbId,
            it_id: item.itId,
            od_id: odId,
            answer1: req.body.answer1,
            answer2: req.body.answer2,
            answer3: req.body.answer3,
            answer4: req.body.answer4,
            answer5: req.body.answer5,
            answer6: req.body.answer6,
            answer7: req.body.answer7,
            answer8: req.body.answer8,
            answer9: req.body.answer9,
            answer10: req.body.answer10,
            answer102: this.readAnswer102(req.body),
            answer11: req.body.answer11,
            answer12: req.body.answer12,
            answer13: req.body.answer13,
            answer13Period: req.body.answer13Period,
            answer13Dosage: req.body.answer13Dosage,
            answer13Medicine: req.body.answer13Medicine,
            answer71: req.body.answer71,
            answer13Sideeffect: req.body.answer13Sideeffect,
            reservationDate,
            reservationTime,
            reservationEndTime,
            reservationName: req.body.reservationName,
            reservationTel: req.body.reservationTel,
            doctorName: req.body.doctorName,
            hpMemo: req.body.pfMemo || '',
            hp_ip: '127.0.0.1'
          });
          profileItIdsDone.add(item.itId);
        }

        const cart = await cartRepository.insertCart({
          od_id: odId,
          mb_id: mbId,
          it_id: item.itId,
          it_name: product.it_name || '',
          it_subject: this.bufferToString(product.it_subject) || '',
          it_sc_type: this.toInt(product.it_sc_type, 0),
          it_sc_method: this.toInt(product.it_sc_method, 0),
          it_sc_price: this.toInt(product.it_sc_price, 0),
          it_sc_minimum: this.toInt(product.it_sc_minimum, 0),
          it_sc_qty: this.toInt(product.it_sc_qty, 0),
          ct_status: ctStatus,
          ct_history: '',
          ct_price: finalPrice,
          ct_point: this.calculatePoint(
            product,
            item.optionId,
            item.optionPrice,
            item.quantity,
            0
          ),
          cp_price: 0,
          ct_point_use: 0,
          ct_stock_use: 0,
          ct_option: item.optionText,
          ct_qty: item.quantity,
          ct_notax: 0,
          io_id: item.optionId,
          io_type: 0,
          io_price: item.optionPrice,
          ct_ip: '127.0.0.1',
          ct_send_cost: this.calculateSendCost(product),
          ct_direct: 0,
          ct_select: 1,
          ...this.buildInfluencerCartFields(product, req.body),
          ct_output: 'Y',
          ct_kind: finalCtKind,
          ct_settlement_status: 'N'
        });

        cartIds.push(cart.ct_id);
        if (firstItKind == null) firstItKind = this.bufferToString(product.it_kind);
        if (firstCtKind == null) firstCtKind = this.bufferToString(cart.ct_kind);
      }

      if (!cartIds.length) {
        return res.status(404).json({
          success: false,
          message: '예약 가능한 상품을 찾지 못했습니다.',
          failed_items: failedItems
        });
      }

      const partial = failedItems.length > 0;
      return res.json({
        success: true,
        message: partial ? '일부 상품 예약이 완료되었습니다.' : '처방 예약이 완료되었습니다.',
        cart_id: cartIds[0],
        cart_ids: cartIds,
        od_id: odId,
        it_kind: firstItKind,
        ct_kind: firstCtKind,
        ct_status: ctStatus,
        failed_items: failedItems
      });
    } catch (error) {
      return res.status(500).json({ success: false, message: '처방 예약 중 오류가 발생했습니다.', error: error.message });
    }
  }

  async updateCartQuantity(req, res) {
    try {
      const ctId = Number(req.params.ctId);
      const quantity = this.toInt(req.body.quantity, 0);
      if (quantity < 1) return res.status(400).json({ success: false, message: '수량은 1개 이상이어야 합니다.' });

      const cart = await cartRepository.findById(ctId);
      if (!cart) return res.status(404).json({ success: false, message: '장바구니 항목을 찾을 수 없습니다.' });
      const product = await cartRepository.findProductById(cart.it_id);
      if (product && this.isTelInquiry(product)) {
        return res.status(400).json({
          success: false,
          message: '전화문의 상품입니다. 고객센터로 문의해 주세요.',
        });
      }
      const ioType = this.toInt(cart.io_type, 0);
      if (product && ioType === 0) {
        const mbId = this.bufferToString(cart.mb_id);
        const ctStatus = this.normalizeCartStatus(cart.ct_status);
        const otherSum = await this.sumMainCartQty(mbId, cart.it_id, ctStatus, ctId);
        const limit = this.checkBuyQtyLimits(
          product,
          otherSum + quantity,
          product.it_stock_qty
        );
        if (!limit.ok) {
          return res.status(400).json({ success: false, message: limit.message });
        }
      }
      const ioPrice = this.toInt(cart.io_price, 0);
      // PHP처럼 ct_price는 단가 유지, 수량만 변경
      const unitPrice = this.resolveUnitCtPrice(
        this.toInt(product?.it_price, 0),
        this.toInt(cart.ct_price, 0)
      );
      const updated = await cartRepository.updateCart(ctId, {
        ct_qty: quantity,
        ct_price: unitPrice,
        ct_time: new Date(),
        ct_point: this.calculatePoint(
          product || {},
          cart.io_id,
          ioPrice,
          quantity,
          ioType
        )
      });
      const mbId = this.bufferToString(cart.mb_id);
      const ctStatus = this.normalizeCartStatus(cart.ct_status);
      this.invalidateCartListCache(mbId, ctStatus);
      return res.json({ success: true, message: '수량이 변경되었습니다.', data: await this.convertCartToMap(updated) });
    } catch (error) {
      return res.status(500).json({ success: false, message: '장바구니 수량 업데이트 중 오류가 발생했습니다.', error: error.message });
    }
  }

  async removeCartItem(req, res) {
    try {
      const ctId = Number(req.params.ctId);
      const mbIdHint = String(req.query.mb_id || req.body?.mb_id || '').trim();
      const cart = await cartRepository.findById(ctId);
      if (!cart) {
        if (mbIdHint) this.invalidateCartListCache(mbIdHint);
        return res.json({ success: true, message: '이미 삭제된 항목입니다.' });
      }

      const mbId = this.bufferToString(cart.mb_id);
      const itId = this.bufferToString(cart.it_id);
      const ctStatus = this.normalizeCartStatus(cart.ct_status);
      const parentOfRow = this.normalizeParent(cart.parent);

      const deleted = await cartRepository.deleteById(ctId);
      if (!deleted) {
        this.invalidateCartListCache(mbId, ctStatus);
        return res.json({ success: true, message: '이미 삭제된 항목입니다.' });
      }

      // 본품 삭제 시 parent=본품it_id 인 추가상품도 삭제
      if (!parentOfRow && itId) {
        await cartRepository.deleteSupplyChildren(mbId, itId, ctStatus);
      }

      this.invalidateCartListCache(mbId, ctStatus);
      return res.json({ success: true, message: '장바구니에서 삭제되었습니다.' });
    } catch (error) {
      return res.status(500).json({ success: false, message: '장바구니 삭제 중 오류가 발생했습니다.', error: error.message });
    }
  }

  async removeCartItems(req, res) {
    try {
      const mbId = String(req.body?.mb_id || req.body?.mbId || '').trim();
      const ctIds = this.parseCtIds(req.body?.ct_ids || req.body?.ctIds);
      if (!mbId) {
        return res.status(400).json({ success: false, message: 'mb_id가 필요합니다.' });
      }
      if (!ctIds.length) {
        return res.json({ success: true, deleted: 0, message: '삭제할 상품이 없습니다.' });
      }

      const rows = await cartRepository.findByIds(ctIds);
      const owned = rows.filter(
        (row) => String(this.bufferToString(row.mb_id) || '').trim() === mbId
      );
      const parentItIds = [];
      let ctStatus = '쇼핑';
      for (const row of owned) {
        ctStatus = this.normalizeCartStatus(row.ct_status);
        const parent = this.normalizeParent(row.parent)
          || this.parseLegacyParentFromCtKind(row.ct_kind);
        if (parent) continue;
        const itId = String(this.bufferToString(row.it_id) || '').trim();
        if (itId) parentItIds.push(itId);
      }

      const deleted = await cartRepository.deleteManyForMember({
        mbId,
        ctIds,
        parentItIds,
        ctStatus,
      });
      this.invalidateCartListCache(mbId, ctStatus);
      return res.json({
        success: true,
        deleted,
        message: '장바구니에서 삭제되었습니다.',
      });
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: '장바구니 삭제 중 오류가 발생했습니다.',
        error: error.message,
      });
    }
  }

  normalizeCartKind(value) {
    const normalized = this.bufferToString(value);
    if (normalized == null) return null;
    const kind = String(normalized).trim();
    const lower = kind.toLowerCase();
    if (lower === 'prescription' || lower === 'general') return lower;
    if (lower.startsWith('supply_add|')) return kind;
    return null;
  }

  async syncCartSelection(req, res) {
    try {
      const mbId = req.body.mb_id || req.body.mbId;
      if (!mbId) {
        return res.status(400).json({ success: false, message: 'mb_id가 필요합니다.' });
      }

      const ctStatus = this.normalizeCartStatus(req.body.ct_status || req.body.ctStatus);
      const ctKind = this.normalizeCartKind(req.body.ct_kind || req.body.ctKind);
      const rawIds = req.body.ct_ids || req.body.ctIds || [];
      const selectedCtIds = Array.isArray(rawIds) ? rawIds : [];

      await cartRepository.syncSelection({
        mbId,
        ctStatus,
        ctKind,
        selectedCtIds
      });
      this.invalidateCartListCache(mbId, ctStatus);

      const carts = await cartRepository.findByMbIdAndStatus(mbId, ctStatus);
      const scoped = ctKind
        ? carts.filter((c) => this.normalizeCartKind(c.ct_kind) === ctKind)
        : carts;
      let reservationMap = new Map();
      try {
        reservationMap = await healthProfileCartRepository.findLatestMapByMbId(mbId);
      } catch (_) {}
      const data = [];
      for (const c of scoped) {
        try {
          data.push(
            await this.convertCartToMap(c, {
              reservationMap,
              skipProductLookup: true,
              skipReservationLookup: true,
            })
          );
        } catch (_) {}
      }

      return res.json({
        success: true,
        message: '장바구니 선택이 저장되었습니다.',
        data,
        selected_count: selectedCtIds.length
      });
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: '장바구니 선택 저장 중 오류가 발생했습니다.',
        error: error.message
      });
    }
  }

  async getRecommendProducts(req, res) {
    try {
      const itId = String(req.query.it_id || '').trim();
      const mbId = String(req.query.mb_id || '').trim();
      const ctStatus = this.normalizeCartStatus(req.query.ct_status);
      const cacheKey = `rec:${itId || '-'}:${mbId || '-'}:${ctStatus}`;

      const payload = await cartRecommendCache.getOrSet(cacheKey, async () => {
        let cartList = [];

        if (itId) {
          let cartItIds = [];
          if (mbId) {
            const carts = await cartRepository.findByMbIdAndStatusAsc(mbId, ctStatus);
            cartItIds = carts.map((cart) => this.bufferToString(cart.it_id));
          }

          const rows = await cartRecommendService.getProductDetailRecommendProducts(
            itId,
            cartItIds
          );
          const data = await productController.mapProductSearchDtos(rows);
          return { success: true, data, count: data.length };
        }

        if (!mbId) {
          return { success: false, status: 400, message: 'mb_id 또는 it_id가 필요합니다.', data: [], count: 0 };
        }
        const carts = await cartRepository.findByMbIdAndStatusAsc(mbId, ctStatus);
        if (!carts.length) {
          return { success: true, data: [], count: 0 };
        }
        cartList = carts.map((cart) => ({
          it_id: this.bufferToString(cart.it_id),
          it_name: this.bufferToString(cart.it_name)
        }));

        const rows = await cartRecommendService.getRecommendProducts(cartList);
        const data = await productController.mapProductSearchDtos(rows);
        return { success: true, data, count: data.length };
      });

      if (payload.status === 400) {
        return res.status(400).json({
          success: false,
          message: payload.message,
          data: [],
        });
      }
      res.set('Cache-Control', 'private, max-age=30');
      return res.json(payload);
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: '장바구니 추천 상품 조회 중 오류가 발생했습니다.',
        error: error.message,
        data: []
      });
    }
  }

  isUnlimitedStock(qty) {
    return qty >= 99999;
  }

  expectedCheckoutLineAmount(cart, option) {
    const qty = Math.max(this.toInt(cart.ct_qty, 1), 1);
    const productPrice = this.toInt(cart.it_price, 0);
    const ioPrice = option != null
      ? this.toInt(option.io_price, this.toInt(cart.io_price, 0))
      : this.toInt(cart.io_price, 0);
    const ioType = this.toInt(cart.io_type, 0);
    // PHP bomiora_cart_line_price_sql
    if (ioType === 1) return ioPrice * qty;
    return (productPrice + ioPrice) * qty;
  }

  async validateCheckoutItems(mbId, ctIds = []) {
    const id = String(mbId || '').trim();
    const ids = this.parseCtIds(ctIds);
    if (!id) {
      return { ok: false, message: 'mb_id가 필요합니다.', issues: [], goods_amount: 0 };
    }
    if (!ids.length) {
      return { ok: false, message: '결제할 상품이 없습니다.', issues: [], goods_amount: 0 };
    }
    const perm = await this.checkPurchasePermission(id);
    if (!perm.allowed) {
      return {
        ok: false,
        message: perm.message,
        error_code: 'PURCHASE_FORBIDDEN',
        issues: [],
        goods_amount: 0,
      };
    }

    const carts = await cartRepository.findCheckoutCarts(id, ids);
    if (carts.length !== ids.length) {
      return {
        ok: false,
        message: '장바구니에 없는 상품이 포함되어 있습니다. 다시 확인해 주세요.',
        issues: [],
        goods_amount: 0,
      };
    }

    const optionKeys = carts
      .map((c) => ({
        itId: this.bufferToString(c.it_id),
        ioId: this.bufferToString(c.io_id),
      }))
      .filter((p) => p.itId && p.ioId);
    const optionMap = await cartRepository.findOptionsByKeys(optionKeys);

    const qtyByStockKey = new Map();
    for (const cart of carts) {
      const itId = String(this.bufferToString(cart.it_id) || '').trim();
      const ioId = String(this.bufferToString(cart.io_id) || '').trim();
      const key = `${itId}\t${ioId}`;
      qtyByStockKey.set(key, (qtyByStockKey.get(key) || 0) + this.toInt(cart.ct_qty, 1));
    }

    const issues = [];
    let goodsAmount = 0;

    for (const cart of carts) {
      const itId = String(this.bufferToString(cart.it_id) || '').trim();
      const ioId = String(this.bufferToString(cart.io_id) || '').trim();
      const name = String(
        this.bufferToString(cart.it_name) ||
          this.bufferToString(cart.product_name) ||
          '상품'
      ).trim();
      const option = ioId ? optionMap.get(`${itId}\t${ioId}`) || null : null;
      const soldout = String(this.bufferToString(cart.it_soldout) || '').trim();
      const use = String(this.bufferToString(cart.it_use) || '').trim();

      if (!itId || cart.it_price == null) {
        issues.push({ ct_id: cart.ct_id, it_id: itId, reason: 'unavailable', message: `${name}은(는) 판매할 수 없습니다.` });
        continue;
      }
      if (soldout === '1') {
        issues.push({ ct_id: cart.ct_id, it_id: itId, reason: 'soldout', message: `${name}은(는) 품절되었습니다.` });
        continue;
      }
      if (this.toInt(cart.it_tel_inq ?? cart.product_it_tel_inq, 0) === 1) {
        issues.push({
          ct_id: cart.ct_id,
          it_id: itId,
          reason: 'tel_inq',
          message: `${name}은(는) 전화문의 상품입니다.`,
        });
        continue;
      }
      if (use && use !== '1') {
        issues.push({ ct_id: cart.ct_id, it_id: itId, reason: 'unavailable', message: `${name}은(는) 판매중지되었습니다.` });
        continue;
      }
      if (ioId && (!option || String(option.io_use) === '0')) {
        issues.push({ ct_id: cart.ct_id, it_id: itId, reason: 'soldout', message: `${name} 옵션은 구매할 수 없습니다.` });
        continue;
      }

      const needQty = qtyByStockKey.get(`${itId}\t${ioId}`) || this.toInt(cart.ct_qty, 1);
      const rawStock = ioId ? option?.io_stock_qty : cart.it_stock_qty;
      if (rawStock != null && String(rawStock).trim() !== '') {
        const stock = this.toInt(rawStock, 0);
        if (!this.isUnlimitedStock(stock) && needQty > stock) {
          issues.push({
            ct_id: cart.ct_id,
            it_id: itId,
            reason: 'stock',
            message: `${name}의 재고가 부족합니다. (현재고 ${stock}개)`,
          });
          continue;
        }
      }

      const optionUnit = option != null
        ? this.toInt(option.io_price, this.toInt(cart.io_price, 0))
        : this.toInt(cart.io_price, 0);
      await this.repairIoType0CtPriceIfNeeded(cart, optionUnit);

      const expected = this.expectedCheckoutLineAmount(cart, option);
      const stored = this.cartLineAmount(cart);
      if (expected !== stored) {
        issues.push({
          ct_id: cart.ct_id,
          it_id: itId,
          reason: 'price',
          message: `${name}의 가격이 변경되었습니다. 장바구니를 다시 확인해 주세요.`,
          expected,
          stored,
        });
        continue;
      }
      goodsAmount += stored;
    }

    const mainQtyByIt = new Map();
    const productByIt = new Map();
    for (const cart of carts) {
      if (this.toInt(cart.io_type, 0) !== 0) continue;
      const itId = String(this.bufferToString(cart.it_id) || '').trim();
      if (!itId) continue;
      mainQtyByIt.set(itId, (mainQtyByIt.get(itId) || 0) + this.toInt(cart.ct_qty, 0));
      if (!productByIt.has(itId)) productByIt.set(itId, cart);
    }
    for (const [itId, sum] of mainQtyByIt.entries()) {
      const row = productByIt.get(itId);
      if (!row) continue;
      const limit = this.checkBuyQtyLimits(row, sum, row.it_stock_qty);
      if (!limit.ok) {
        issues.push({
          ct_id: row.ct_id,
          it_id: itId,
          reason: 'buy_qty',
          message: limit.message,
        });
      }
    }

    if (issues.length) {
      return {
        ok: false,
        message: issues[0].message,
        issues,
        goods_amount: goodsAmount,
      };
    }

    return { ok: true, message: 'ok', issues: [], goods_amount: goodsAmount };
  }

  async validateCheckout(req, res) {
    try {
      const mbId = String(req.body?.mb_id || req.query?.mb_id || '').trim();
      const ctIds = this.parseCtIds(req.body?.ct_ids || req.body?.cart_ids || req.query?.ct_ids);
      const expectedGoods = req.body?.expected_goods_amount;
      const result = await this.validateCheckoutItems(mbId, ctIds);

      if (result.ok && expectedGoods != null && expectedGoods !== '') {
        const clientAmount = this.toInt(expectedGoods, -1);
        if (clientAmount !== result.goods_amount) {
          return res.status(400).json({
            success: false,
            message: '상품 금액이 변경되었습니다. 장바구니를 다시 확인해 주세요.',
            issues: [{
              reason: 'price',
              message: '상품 금액이 변경되었습니다. 장바구니를 다시 확인해 주세요.',
              expected: result.goods_amount,
              stored: clientAmount,
            }],
            goods_amount: result.goods_amount,
          });
        }
      }

      if (!result.ok) {
        return res.status(result.error_code === 'PURCHASE_FORBIDDEN' ? 403 : 400).json({
          success: false,
          error_code: result.error_code,
          message: result.message,
          issues: result.issues,
          goods_amount: result.goods_amount,
        });
      }

      return res.json({
        success: true,
        message: '결제 가능한 상품입니다.',
        goods_amount: result.goods_amount,
      });
    } catch (error) {
      console.error('[validateCheckout]', error);
      return res.status(500).json({
        success: false,
        message: '결제 전 상품 확인 중 오류가 발생했습니다.',
        error: error.message,
      });
    }
  }
}

module.exports = new CartController();
