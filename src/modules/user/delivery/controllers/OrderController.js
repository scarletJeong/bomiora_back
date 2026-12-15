const orderRepository = require('../repositories/OrderRepository');
const couponController = require('../../coupon/controllers/CouponController');
const orderCartRepository = require('../repositories/OrderCartRepository');
const reviewRepository = require('../../review/repositories/ReviewRepository');
const userRepository = require('../../../auth/repositories/UserRepository');
const cartController = require('../../../shopping/cart/controllers/CartController');
const kcpApprovalService = require('../../../shopping/kcp_pay/services/kcpApprovalService');
const { logKcpPayProblem } = require('../../../shopping/kcp_pay/services/kcpPayLogger');
const { TtlCache } = require('../../../../utils/ttlCache');
const {
  formatSqlDateOnlyForApi,
  formatSqlDateTimeForApi,
  formatKstStamp
} = require('../../../../utils/healthDateTime');

const orderDetailCache = new TtlCache(60_000);
const orderListCache = new TtlCache(120_000);

class OrderController {
  invalidateOrderDetailCache(mbId, odId) {
    if (mbId && odId) {
      orderDetailCache.store.delete(`detail:${mbId}:${odId}`);
    }
    this.invalidateOrderListCache(mbId);
  }

  invalidateOrderListCache(mbId) {
    const id = String(mbId || '').trim();
    if (!id) return;
    for (const key of orderListCache.store.keys()) {
      if (key.startsWith(`list:${id}:`) || key === `counts:${id}`) {
        orderListCache.store.delete(key);
      }
    }
  }
  bufferToString(value) {
    if (value == null) return null;
    if (typeof value === 'string') return value;
    if (Buffer.isBuffer(value)) return value.toString('utf8');
    if (value && value.type === 'Buffer' && Array.isArray(value.data)) {
      return Buffer.from(value.data).toString('utf8');
    }
    return String(value);
  }

  toInt(value) {
    return value == null ? 0 : Number(value);
  }

  toOdId(value) {
    return value == null ? '' : String(value).trim();
  }

  formatDate(dateValue, withTime) {
    return formatSqlDateTimeForApi(dateValue, withTime);
  }

  /**
   * MySQL DATE → YYYY-MM-DD (KST 달력). Node TZ/mysql2 Date 변환으로 하루 빠지지 않게 한다.
   */
  formatSqlDateForApi(value) {
    return formatSqlDateOnlyForApi(value);
  }

  /** 라인아이템 상품유형 (`prescription` | `general` | '') — ct_kind 우선 */
  getItemProductKind(item) {
    const ck = String(item?.ctKind || item?.ct_kind || '').toLowerCase().trim();
    if (ck === 'prescription' || ck === 'general') return ck;
    const ik = String(item?.itKind || item?.it_kind || '').toLowerCase().trim();
    if (ik === 'prescription' || ik === 'general') return ik;
    return '';
  }

  /**
   * 주문 비대면 여부.
   * kind가 있으면 우선. 전부 비어 있을 때만 health_profiles_cart 플래그 사용.
   */
  resolveIsPrescriptionOrder(items = [], healthProfileFlag = false) {
    const list = Array.isArray(items) ? items : [];
    if (list.length === 0) return healthProfileFlag === true;
    const mains = list.filter((i) => !String(i?.parent || i?.parent_it_id || '').trim());
    const check = mains.length > 0 ? mains : list;
    const kinds = check.map((i) => this.getItemProductKind(i));
    if (kinds.some((k) => k === 'prescription')) return true;
    if (kinds.some((k) => k === 'general')) return false;
    return healthProfileFlag === true;
  }

  getDisplayStatus(odStatus, deliveryCompleted, adminCompleted, autoConfirmAt, isConsultationDone = false) {
    const status = this.bufferToString(odStatus || '').trim();
    if (Number(deliveryCompleted || 0) === 1) return '배송완료';
    if (Number(adminCompleted || 0) === 1 && autoConfirmAt && new Date(autoConfirmAt) < new Date()) return '배송완료';
    if (Number(adminCompleted || 0) === 1 && (status === '배송' || status === '완료')) return '배송중';

    // 처방 완료 후·배송 전 → 상담완료
    if (isConsultationDone && (status === '입금' || status === '준비')) {
      return '상담완료';
    }

    switch (status) {
      case '주문':
        return '결제대기중';
      case '입금':
        return '결제완료';
      case '준비':
        return '배송준비중';
      case '배송':
      case '완료':
        return '배송중';
      case '취소':
      case '반품':
        return '취소/반품';
      default:
        return status;
    }
  }

  /**
   * KCP 매출전표(구매 영수증) URL — NHN KCP 매출전표 연동(cmd=card_bill).
   * @see https://developer.kcp.co.kr/page/document/bill
   */
  buildKcpCardReceiptUrl(row) {
    const odPg = this.bufferToString(row.od_pg || '').toLowerCase();
    if (odPg !== 'kcp') return null;

    const tno = this.bufferToString(row.od_tno || '').trim();
    if (!tno || tno.startsWith('PENDING-')) return null;

    const settleRaw = this.bufferToString(row.od_settle_case || '');
    const blockSubstrings = ['가상', '무통장', '계좌이체', '휴대폰'];
    for (const s of blockSubstrings) {
      if (settleRaw.includes(s)) return null;
    }

    const tradeMony = this.toInt(row.od_receipt_price) > 0
      ? this.toInt(row.od_receipt_price)
      : this.computeOrderTotal(row);
    if (!Number.isFinite(tradeMony) || tradeMony <= 0) return null;

    const orderNo = this.toOdId(row.od_id);
    if (!orderNo) return null;

    const isTest = Number(row.od_test || 0) === 1;
    const defaultBase = isTest
      ? 'https://testadmin8.kcp.co.kr/assist/bill.BillActionNew.do'
      : 'https://admin8.kcp.co.kr/assist/bill.BillActionNew.do';
    const base = String(process.env.KCP_BILL_BASE_URL || defaultBase).trim() || defaultBase;

    const qs = new URLSearchParams({
      cmd: 'card_bill',
      tno,
      order_no: orderNo,
      trade_mony: String(tradeMony),
    });
    return `${base}?${qs.toString()}`;
  }

  /**
   * 주문 취소 시 KCP 망취소 대상 여부 (신용카드 승인 건, 가상계좌·휴대폰 등 제외).
   * buildKcpCardReceiptUrl 과 동일한 PG/결제수단 판별을 사용한다.
   */
  isKcpCardNetworkCancelTarget(row) {
    if (this.bufferToString(row.od_pg || '').toLowerCase() !== 'kcp') return false;
    const tno = this.bufferToString(row.od_tno || '').trim();
    if (!tno || tno.startsWith('PENDING-')) return false;
    const settleRaw = this.bufferToString(row.od_settle_case || '');
    const blockSubstrings = ['가상', '무통장', '계좌이체', '휴대폰'];
    for (const s of blockSubstrings) {
      if (settleRaw.includes(s)) return false;
    }
    return true;
  }

  /** KCP Pay 취소 mod_type — 에스크로는 STE2, 일반 카드는 STSC (KcpPayController.resolveCancelModType 와 정합). */
  resolveKcpCancelModTypeForOrder(row) {
    const isEscrow = this.toInt(row.od_escrow) === 1;
    if (isEscrow) return 'STE2';
    return 'STSC';
  }

  resolveClientIp(req) {
    const xff = String(req.headers['x-forwarded-for'] || '')
      .split(',')[0]
      .trim();
    const raw = xff || String(req.ip || req.connection?.remoteAddress || '127.0.0.1');
    return raw.replace(/^::ffff:/, '').trim();
  }

  /**
   * KCP 취소(mod_ip)는 "파트너관리자에 등록된 결제서버 IP"가 들어가야 하는 케이스가 있다.
   * 프록시 환경에서는 req.ip가 ::1/127.0.0.1 로 잡히므로 환경변수로 고정 IP를 우선 사용한다.
   */
  /** KCP가 이미 취소된 거래를 다시 취소할 때 주는 코드 — 우리 DB만 맞추면 됨 */
  isKcpAlreadyCancelled(resCd, resMsg = '') {
    const code = String(resCd || '').trim();
    if (code === '8133') return true;
    const msg = String(resMsg || '');
    return msg.includes('기취소');
  }

  resolveKcpModIp(req) {
    const fromEnv = String(
      process.env.KCP_PAY_MOD_IP ||
      process.env.KCP_MOD_IP ||
      process.env.KCP_CANCEL_MOD_IP ||
      ''
    ).trim();
    if (fromEnv) return fromEnv.replace(/^::ffff:/, '').trim();
    return this.resolveClientIp(req);
  }

  computeOrderTotal(row) {
    const receipt = this.toInt(row.od_receipt_price);
    if (receipt > 0) return receipt;
    return (
      this.toInt(row.od_cart_price) +
      this.toInt(row.od_send_cost) +
      this.toInt(row.od_send_cost2) -
      this.toInt(row.od_send_coupon) -
      this.toInt(row.od_cart_coupon) -
      this.toInt(row.od_coupon) -
      this.toInt(row.od_receipt_point)
    );
  }

  /**
   * 주문 줄 표시 금액.
   * 지금 줄은 ct_price가 단가라 (단가+옵션)×수량이다.
   * 예전 줄은 ct_price에 이미 줄 합계가 있다. 결제 당시 상품금액(od_cart_price)과
   * 맞는 계산만 고른다. 수량을 뺀 값, 옵션까지 뺀 저장값 순서로 본다.
   * 맞는 계산이 없으면 단가 계산을 유지한다.
   */
  lineAmountChoices(cart) {
    const ioType = this.toInt(cart.io_type);
    const ioPrice = this.toInt(cart.io_price);
    const ctPrice = this.toInt(cart.ct_price);
    const qty = Math.max(this.toInt(cart.ct_qty, 1), 1);
    const itPrice = this.toInt(cart.it_price, 0);
    const multiplied = ioType === 1 ? ioPrice * qty : (ctPrice + ioPrice) * qty;
    const raw = ioType === 1 ? ioPrice : ctPrice + ioPrice;
    const stored = ioType === 1 ? ioPrice : ctPrice;
    let settled = multiplied;
    if (ioType !== 1 && qty > 1 && itPrice > 0) {
      if (ctPrice === (itPrice + ioPrice) * qty) settled = ctPrice;
      else if (ctPrice === itPrice * qty) settled = ctPrice + ioPrice * qty;
    }
    return { multiplied, raw, settled, stored };
  }

  orderLineAmounts(carts, odCartPrice) {
    const choices = (carts || []).map((cart) => this.lineAmountChoices(cart));
    const sumOf = (key) => choices.reduce((sum, row) => sum + row[key], 0);
    const target = this.toInt(odCartPrice);
    let key = 'multiplied';
    if (target > 0 && sumOf('multiplied') !== target) {
      if (sumOf('settled') === target) key = 'settled';
      else if (sumOf('raw') === target) key = 'raw';
      else if (sumOf('stored') === target) key = 'stored';
    }
    return choices.map((row) => row[key]);
  }

  toOrderItem(cart, imageUrlMap, lineAmount) {
    const ctPrice = this.toInt(cart.ct_price);
    const ioPrice = this.toInt(cart.io_price);
    const ctQty = this.toInt(cart.ct_qty);
    const itId = this.bufferToString(cart.it_id) || '';
    const itName = this.bufferToString(cart.item_name || cart.it_name) || '';
    const itSubject = this.bufferToString(cart.it_subject) || '';
    const itKind = this.bufferToString(cart.it_kind);
    const ctOption = this.bufferToString(cart.ct_option);
    const ctStatus = this.bufferToString(cart.ct_status);
    const ioId = this.bufferToString(cart.io_id) || '';
    const ctKindRaw = this.bufferToString(cart.ct_kind) || '';
    let parent = String(this.bufferToString(cart.parent) || '').trim();
    if (!parent && ctKindRaw.toLowerCase().startsWith('supply_add|')) {
      parent = ctKindRaw.slice('supply_add|'.length).trim();
    }
    const ctKind = ctKindRaw.toLowerCase().startsWith('supply_add|')
      ? (String(itKind || '').toLowerCase() === 'prescription'
          ? 'prescription'
          : 'general')
      : ctKindRaw;
    const ioType = this.toInt(cart.io_type);
    const listImage = this.buildOrderItemListImageUrl(cart, itId);
    return {
      ctId: cart.ct_id,
      itId,
      itName,
      itKind,
      itSubject,
      ctOption,
      ctQty,
      ctPrice,
      ioPrice,
      ioId,
      io_id: ioId,
      ctKind,
      ct_kind: ctKind,
      parent,
      parent_it_id: parent || null,
      ioType,
      io_type: ioType,
      totalPrice: lineAmount != null
        ? this.toInt(lineAmount)
        : cartController.cartLineAmount(cart),
      ctStatus,
      ctPoint: this.toInt(cart.ct_point, 0),
      ct_point: this.toInt(cart.ct_point, 0),
      imageUrl: listImage || imageUrlMap[itId] || cart.it_img1 || ''
    };
  }

  /** 주문 목록/상세 카드용 — flutter 경로면 `{id}_list.jpg` */
  buildOrderItemListImageUrl(cart, itId) {
    const id = String(itId || '').trim();
    const folderRaw = this.bufferToString(cart.it_flutter_image_url);
    if (folderRaw && id) {
      let base = String(folderRaw).trim();
      if (base.startsWith('http://') || base.startsWith('https://')) {
        const normalized = base.endsWith('/') ? base.slice(0, -1) : base;
        return `${normalized}/${id}_list.jpg`;
      }
      if (!base.endsWith('/')) base += '/';
      if (!base.startsWith('/')) base = `/${base}`;
      return `${base}${id}_list.jpg`;
    }
    const img1 = this.bufferToString(cart.it_img1);
    return img1 && String(img1).trim() ? String(img1).trim() : '';
  }

  extractCancelDate(...texts) {
    for (const text of texts) {
      const src = this.bufferToString(text || '') || '';
      if (!src) continue;
      // 취소 관련 줄의 시각 우선
      const lines = src.split(/\r?\n/);
      for (const line of lines) {
        if (
          line.includes('시스템 자동 취소') ||
          line.includes('주문자 본인 직접 취소') ||
          line.includes('고객 직접 취소') ||
          line.includes('주문취소 처리') ||
          /주문\s*취소\s*처리/.test(line) ||
          line.includes('입금기한')
        ) {
          const m = line.match(/(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2})/);
          if (m) return m[1];
        }
      }
      const any = src.match(/(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2})/);
      if (any) return any[1];
    }
    return null;
  }

  parseCancelInfo(detail, odShopMemo, odModHistory) {
    const memo = this.bufferToString(odShopMemo || '') || '';
    const modHistory = this.bufferToString(odModHistory || '') || '';
    const memoTrim = memo.trim();
    const modTrim = modHistory.trim();

    // 1) 시스템 자동 취소 → 입금기한만료 (od_shop_memo 기준)
    if (
      memoTrim.includes('시스템 자동 취소') ||
      memoTrim.includes('가상계좌 입금기한') ||
      (memoTrim.includes('입금기한') && memoTrim.includes('초과'))
    ) {
      detail.cancelType = '시스템자동';
      detail.cancelReasonLabel = '입금기한만료';
      detail.cancelReason = '가상계좌 입금기한 초과';
      detail.cancelDate = this.extractCancelDate(memo, modHistory);
      return;
    }

    // 2) 고객 직접 취소 → 고객요청 (od_shop_memo 기준)
    if (
      memoTrim.includes('주문자 본인 직접 취소') ||
      memoTrim.includes('고객 직접 취소') ||
      memoTrim.includes('고객직접취소') ||
      memoTrim.includes('USER_ORDER_CANCEL')
    ) {
      detail.cancelType = '고객직접';
      detail.cancelReasonLabel = '고객요청';
      detail.cancelReason = '고객직접취소';
      detail.cancelDate = this.extractCancelDate(memo, modHistory);
      return;
    }

    // 3) od_shop_memo에 취소사유 없고 od_mod_history에 관리자 취소 흔적
    //    예: "2026-07-30 11:00:03 skcompany 주문취소 처리"
    const memoHasCancelReason =
      memoTrim.includes('시스템 자동') ||
      memoTrim.includes('본인 직접') ||
      memoTrim.includes('고객직접') ||
      memoTrim.includes('입금기한') ||
      memoTrim.includes('USER_ORDER_CANCEL');
    const modHasAdminCancel =
      /주문\s*취소\s*처리/.test(modTrim) ||
      modTrim.includes('주문취소 처리') ||
      modTrim.includes('주문취소처리') ||
      (modTrim.includes('취소') &&
        /\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}/.test(modTrim));

    if (!memoHasCancelReason && modTrim && modHasAdminCancel) {
      detail.cancelType = '관리자';
      detail.cancelReasonLabel = '고객요청(관리자)';
      detail.cancelReason = '관리자 주문취소 처리';
      detail.cancelDate = this.extractCancelDate(modHistory, memo);
      return;
    }

    // 4) 그 외 → 기타
    detail.cancelType = '기타';
    detail.cancelReasonLabel = '기타';
    detail.cancelReason = '기타';
    detail.cancelDate = this.extractCancelDate(memo, modHistory);
  }

  /** 주문 취소 메모 (parseCancelInfo가 고객 요청으로 인식). 가상계좌는 환불계좌 한 줄 추가 */
  buildCustomerCancelMemo(existingMemo = '', refund) {
    const stamp = formatKstStamp(new Date());
    let line = `(${stamp}) 주문자 본인 직접 취소`;
    if (refund && refund.bank && refund.account && refund.holder) {
      line += `\n[환불계좌] ${refund.bank} / ${refund.account} / ${refund.holder}`;
    }
    const prev = this.bufferToString(existingMemo || '').trim();
    return prev ? `${prev}\n${line}` : line;
  }

  /** 앱 은행명 → 토스/주문폼 institution numeric_code */
  toTossBankCode(bankName) {
    const n = String(bankName || '').replace(/\s+/g, '');
    const pairs = [
      ['국민', '04'],
      ['신한', '88'],
      ['우리', '20'],
      ['하나', '81'],
      ['농협', '11'],
      ['기업', '03'],
      ['카카오', '90'],
      ['케이뱅크', '89'],
      ['토스', '92'],
      ['부산', '32'],
      ['대구', '31'],
      ['광주', '34'],
      ['경남', '39'],
      ['전북', '37'],
      ['제주', '35'],
      ['수협', '07'],
      ['우체국', '71'],
      ['SC', '23'],
      ['씨티', '27'],
    ];
    for (const [key, code] of pairs) {
      if (n.includes(key)) return code;
    }
    return '';
  }

  parseRefundAccountFromRequest(body = {}) {
    const bank = String(body.refundBank || body.refund_bank || '').trim();
    const account = String(body.refundAccount || body.refund_account || '').replace(/[^0-9]/g, '');
    const holder = String(body.refundHolder || body.refund_holder || '').trim();
    return { bank, account, holder };
  }

  isVirtualAccountSettle(order) {
    return this.bufferToString(order?.od_settle_case || '').includes('가상');
  }

  async saveOrderRefundAccount(odId, refund) {
    if (!refund || !refund.account) return;
    const fields = {
      refund_account: refund.account,
      refund_name: refund.holder || '',
    };
    const bankcode = this.toTossBankCode(refund.bank);
    if (bankcode) fields.refund_bankcode = bankcode;
    try {
      await orderRepository.updateOrder(odId, fields);
    } catch (err) {
      if (err && err.code === 'ER_BAD_FIELD_ERROR') {
        console.warn('[OrderController] shop_order 환불계좌 컬럼 없음 — 메모만 저장', odId);
        return;
      }
      throw err;
    }
  }

  async getOrderList(req, res) {
    try {
      const mbId = req.query.mbId || req.query.mb_id;
      const period = Number(req.query.period || 0);
      const status = req.query.status || 'all';
      const page = Number(req.query.page || 0);
      const size = Number(req.query.size || 10);
      const lite =
        String(req.query.lite || '') === '1' ||
        String(req.query.lite || '') === 'true';
      const countsOnly =
        String(req.query.countsOnly || req.query.counts_only || '') === '1' ||
        String(req.query.countsOnly || req.query.counts_only || '') === 'true';
      const cacheKey = countsOnly
        ? `counts:${String(mbId || '').trim()}`
        : `list:${mbId}:${period}:${status}:${page}:${size}:${lite ? 'lite' : 'full'}`;

      if (mbId) {
        const expired = await orderRepository.cancelExpiredUnpaidDeposits({ mbId });
        if (expired.length) {
          this.invalidateOrderListCache(mbId);
          couponController.invalidateForMember(mbId);
        }
      }

      if (countsOnly) {
        const payload = await orderListCache.getOrSet(cacheKey, async () => {
          const statusCounts = await orderRepository.countOrderStatuses(mbId);
          return {
            orders: [],
            reviewedByOrder: {},
            currentPage: 0,
            totalPages: 0,
            totalElements: 0,
            totalItems: 0,
            hasNext: false,
            statusCounts,
          };
        });
        res.set('Cache-Control', 'private, max-age=20');
        return res.json(payload);
      }

      const payload = await orderListCache.getOrSet(cacheKey, async () => {
        const { rows, total, hasMore } = await orderRepository.getOrders(
          mbId,
          period,
          status,
          page,
          size
        );
        const odIds = rows.map((r) => this.toOdId(r.od_id)).filter(Boolean);

        // size=1(마이페이지 미리보기)은 헬스플래그 생략 → RTT 1회 절약
        // 리뷰 버튼은 배송완료(delivery_completed)뿐 아니라 od_status=완료·자동확정 배송완료에도 붙는다.
        const [allCarts, healthFlags, reviewedByOrder] = await Promise.all([
          orderCartRepository.findByOdIds(odIds),
          lite || size <= 1
            ? Promise.resolve({})
            : orderRepository.getHealthProfileFlagsByOdIds(mbId, odIds),
          !lite && odIds.length
            ? reviewRepository
                .findReviewedItIdsByOdIds(mbId, odIds)
                .catch((err) => {
                  console.warn(
                    '[OrderController] reviewedByOrder 생략:',
                    err?.message || err
                  );
                  return {};
                })
            : Promise.resolve({}),
        ]);

        const cartsByOrder = {};
        allCarts.forEach((c) => {
          const key = this.toOdId(c.od_id);
          if (!cartsByOrder[key]) cartsByOrder[key] = [];
          cartsByOrder[key].push(c);
        });

        if (!lite && size > 1) {
          const orderTimesByOdId = {};
          rows.forEach((row) => {
            const status = this.bufferToString(row.od_status) || '';
            if (status === '취소' || status === '반품') return;
            orderTimesByOdId[this.toOdId(row.od_id)] = row.od_time;
          });
          await orderRepository.fillMissingReservationFlags(
            mbId,
            healthFlags,
            cartsByOrder,
            orderTimesByOdId
          );
        }

        const imageUrlMap = {};
        allCarts.forEach((row) => {
          if (row.it_id && row.it_img1) imageUrlMap[row.it_id] = row.it_img1;
        });

        const orders = rows.map((row) => {
          const odId = this.toOdId(row.od_id);
          const orderCarts = cartsByOrder[odId] || [];
          const lineAmounts = this.orderLineAmounts(orderCarts, row.od_cart_price);
          const items = orderCarts.map((c, index) => this.toOrderItem(c, imageUrlMap, lineAmounts[index]));
          const flags = healthFlags[odId] || {};
          const isPrescriptionOrder = this.resolveIsPrescriptionOrder(
            items,
            flags.isPrescriptionOrder === true
          );
          const isConsultationDone =
            isPrescriptionOrder && flags.isConsultationDone === true;
          const odStatus = this.bufferToString(row.od_status) || '';
          const displayStatus = this.getDisplayStatus(
            row.od_status,
            row.delivery_completed,
            row.admin_completed,
            row.auto_confirm_at,
            isConsultationDone
          );
          const settleCase = this.bufferToString(row.od_settle_case) || '';
          const bankAccount = this.bufferToString(row.od_bank_account) || '';
          const paymentMethod = settleCase || (
            this.toInt(row.od_misu) > 0 && bankAccount.includes('/') ? '가상계좌' : ''
          );
          return {
            odId,
            orderDate: this.formatDate(row.od_time, false),
            orderDateTime: this.formatDate(row.od_time, true),
            displayStatus,
            odStatus,
            paymentMethod,
            awaitingDeposit: displayStatus === '결제대기중' || odStatus === '주문',
            totalPrice: this.computeOrderTotal(row),
            deliveryFee: this.toInt(row.od_send_cost) + this.toInt(row.od_send_cost2),
            recipientName: this.bufferToString(row.od_name) || '',
            recipientPhone: this.bufferToString(row.od_hp) || '',
            recipientAddress: this.bufferToString(row.od_addr1) || '',
            recipientAddressDetail: `${this.bufferToString(row.od_addr2) || ''} ${this.bufferToString(row.od_addr3) || ''}`.trim(),
            odCartCount: this.toInt(row.od_cart_count),
            isPrescriptionOrder,
            isConsultationDone,
            canConfirmReceipt: this.canConfirmReceipt(row.od_status, row.delivery_completed),
            odBankAccount: this.bufferToString(row.od_bank_account) || null,
            reservationDate: this.formatSqlDateForApi(flags.hp_rsvt_date),
            reservationTime: this.bufferToString(flags.hp_rsvt_stime) || null,
            reservationEndTime: this.bufferToString(flags.hp_rsvt_etime) || null,
            items,
            firstProductName: items[0]?.itName || null,
            firstProductOption: items[0]?.ctOption || null,
            firstProductQty: items[0]?.ctQty || null,
            firstProductPrice: items[0]?.totalPrice || null,
            reviewedItIds: reviewedByOrder[odId] || [],
          };
        });

        const totalPages = hasMore ? page + 2 : page + 1;
        const statusCounts = await orderRepository.countOrderStatuses(mbId);
        return {
          orders,
          reviewedByOrder,
          currentPage: page,
          totalPages,
          totalElements: total,
          totalItems: total,
          hasNext: !!hasMore,
          statusCounts,
        };
      });

      res.set('Cache-Control', 'private, max-age=20');
      return res.json(payload);
    } catch (error) {
      console.error('[OrderController] getOrderList:', error?.message || error);
      return res.status(500).json({
        success: false,
        error: error?.message || '주문 목록 조회 실패',
        orders: [],
        currentPage: Number(req.query.page || 0),
        totalPages: 0,
        totalElements: 0,
        totalItems: 0,
        hasNext: false,
      });
    }
  }

  async hasPrescriptionHistory(req, res) {
    try {
      const mbId = String(req.query.mb_id || req.query.mbId || '').trim();
      if (!mbId) {
        return res.status(400).json({
          success: false,
          message: 'mb_id가 필요합니다.',
        });
      }
      const payload = await orderListCache.getOrSet(
        `prescription-history:${mbId}`,
        async () => ({
          success: true,
          hasHistory:
            await orderRepository.hasPrescriptionShippedOrCompleted(mbId),
        }),
        300_000
      );
      return res.json(payload);
    } catch (error) {
      return res.status(500).json({
        success: false,
        hasHistory: false,
      });
    }
  }

  async getOrderDetail(req, res) {
    try {
      const odId = this.toOdId(req.params.odId);
      if (!odId) return res.status(400).json({ error: '주문번호가 필요합니다.' });
      const mbId = req.query.mbId;
      if (mbId && odId) {
        const expired = await orderRepository.cancelExpiredUnpaidDeposits({ mbId, odId });
        if (expired.length) {
          this.invalidateOrderDetailCache(mbId, odId);
          couponController.invalidateForMember(mbId);
        }
      }
      const cacheKey = `detail:${mbId}:${odId}`;
      const cached = orderDetailCache.get(cacheKey);
      if (cached) {
        res.set('Cache-Control', 'private, max-age=5');
        return res.json(cached);
      }

      const row = await orderRepository.getOrderDetail(odId, mbId);
      if (!row) return res.status(404).json({ error: '주문을 찾을 수 없습니다.' });

      const [carts, healthBundle] = await Promise.all([
        orderCartRepository.findByOdIdAndMbId(odId, mbId),
        orderRepository.getHealthAndReservation(mbId, odId),
      ]);

      const imageUrlMap = {};
      carts.forEach((c) => {
        if (c.it_id && c.it_img1) imageUrlMap[c.it_id] = c.it_img1;
      });
      const lineAmounts = this.orderLineAmounts(carts, row.od_cart_price);
      const products = carts.map((c, index) => this.toOrderItem(c, imageUrlMap, lineAmounts[index]));
      const settleCase = this.bufferToString(row.od_settle_case) || '';
      const bankAccount = this.bufferToString(row.od_bank_account) || '';
      const depositName = this.bufferToString(row.od_deposit_name || '').trim() || null;
      const odTno = this.bufferToString(row.od_tno || '').trim() || null;
      const odAppNo = this.bufferToString(row.od_app_no || '').trim() || null;
      const couponDiscount =
        this.toInt(row.od_cart_coupon) + this.toInt(row.od_send_coupon) + this.toInt(row.od_coupon);
      const pointDiscount = this.toInt(row.od_receipt_point);

      const isPrescriptionOrder = this.resolveIsPrescriptionOrder(
        products,
        healthBundle.isPrescriptionOrder === true
      );
      const isConsultationDone =
        isPrescriptionOrder && healthBundle.isConsultationDone === true;

      const t = (v) => this.bufferToString(v) || '';
      const detail = {
        odId: String(row.od_id),
        orderDate: this.formatDate(row.od_time, true),
        displayStatus: this.getDisplayStatus(
          row.od_status,
          row.delivery_completed,
          row.admin_completed,
          row.auto_confirm_at,
          isConsultationDone
        ),
        odStatus: t(row.od_status),
        recipientName: t(row.od_name),
        recipientPhone: t(row.od_hp),
        recipientAddress: t(row.od_addr1),
        recipientAddressDetail: `${t(row.od_addr2)} ${t(row.od_addr3)}`.trim(),
        deliveryMessage: t(row.od_memo) || null,
        deliveryCompany: t(row.od_delivery_company) || null,
        trackingNumber: t(row.od_invoice) || null,
        products,
        productPrice: this.toInt(row.od_cart_price),
        deliveryFee: this.toInt(row.od_send_cost) + this.toInt(row.od_send_cost2),
        sendCoupon: this.toInt(row.od_send_coupon),
        discountAmount: couponDiscount + pointDiscount,
        couponDiscount,
        pointDiscount,
        totalPrice: this.computeOrderTotal(row),
        cancelPrice: this.toInt(row.od_cancel_price),
        isPrescriptionOrder,
        isConsultationDone,
        canConfirmReceipt: this.canConfirmReceipt(row.od_status, row.delivery_completed),
        paymentMethod: settleCase || ((this.toInt(row.od_misu) > 0 && bankAccount.includes('/')) ? '가상계좌' : ''),
        paymentMethodDetail: null,
        odTno,
        od_tno: odTno,
        odAppNo,
        od_app_no: odAppNo,
        odBankAccount: bankAccount || null,
        odDepositName: depositName,
        od_deposit_name: depositName,
        ordererName: t(row.od_b_name),
        ordererPhone: t(row.od_b_hp),
        ordererEmail: t(row.od_email),
        cancelReason: null,
        cancelType: null,
        cancelDate: null,
        cancelReasonLabel: null,
        reservationDate: null,
        reservationTime: null,
        reservationEndTime: null
      };

      if (bankAccount && (settleCase.includes('가상계좌') || settleCase.includes('무통장'))) {
        detail.paymentMethodDetail = bankAccount;
      } else if (bankAccount && (settleCase.includes('간편결제') || settleCase.includes('신용카드'))) {
        if (bankAccount.includes('카카오')) detail.paymentMethodDetail = ' (카카오페이)';
        else if (bankAccount.includes('네이버')) detail.paymentMethodDetail = ' (네이버페이)';
        else if (bankAccount.includes('토스')) detail.paymentMethodDetail = ' (토스페이)';
        else if (bankAccount !== '0') detail.paymentMethodDetail = ` (${bankAccount})`;
      }

      const odStatusText = t(row.od_status).trim();
      if (odStatusText === '취소' || odStatusText === '반품') {
        this.parseCancelInfo(detail, row.od_shop_memo, row.od_mod_history);
      }

      const reservation = healthBundle.reservation;
      if (reservation) {
        let rawDate = reservation.hp_rsvt_date;
        if (rawDate != null && !(rawDate instanceof Date)) {
          rawDate = this.bufferToString(rawDate) || rawDate;
        }
        detail.reservationDate = this.formatSqlDateForApi(rawDate);
        const stime = reservation.hp_rsvt_stime
          ? String(this.bufferToString(reservation.hp_rsvt_stime) || reservation.hp_rsvt_stime).trim()
          : null;
        const etime = reservation.hp_rsvt_etime
          ? String(this.bufferToString(reservation.hp_rsvt_etime) || reservation.hp_rsvt_etime).trim()
          : null;
        detail.reservationTime = stime;
        detail.reservationEndTime = etime;
      }
      const cardReceiptUrl = this.buildKcpCardReceiptUrl(row);
      if (cardReceiptUrl) {
        detail.cardReceiptUrl = cardReceiptUrl;
      }

      orderDetailCache.set(cacheKey, detail);
      res.set('Cache-Control', 'private, no-store, no-cache, must-revalidate');
      return res.json(detail);
    } catch (error) {
      return res.status(404).json({ error: '주문 정보를 불러올 수 없습니다.' });
    }
  }

  async cancelOrder(req, res) {
    try {
      const odId = this.toOdId(req.params.odId);
      if (!odId) return res.status(400).json({ error: '주문번호가 필요합니다.' });
      const mbId = req.body.mbId;
      if (!mbId || !String(mbId).trim()) return res.status(400).json({ error: '회원 ID가 필요합니다.' });

      const order = await orderRepository.findById(odId);
      if (!order) throw new Error('주문을 찾을 수 없습니다.');
      if (this.bufferToString(order.mb_id || '').trim() !== String(mbId || '').trim()) {
        throw new Error('주문 정보가 일치하지 않습니다.');
      }
      const odStatus = this.bufferToString(order.od_status || '').trim();
      if (!['주문', '입금', '준비'].includes(odStatus)) {
        throw new Error(`취소할 수 없는 상태입니다. (현재상태: ${odStatus || 'UNKNOWN'})`);
      }
      if (this.toInt(order.od_cancel_price) > 0) throw new Error('이미 취소된 주문입니다.');

      const refund = this.parseRefundAccountFromRequest(req.body);
      const isVbank = this.isVirtualAccountSettle(order);
      const receiptPrice = this.toInt(order.od_receipt_price);
      const needsRefundAccount = isVbank && receiptPrice > 0;

      if (needsRefundAccount) {
        if (!refund.bank || refund.account.length < 10 || !refund.holder) {
          throw new Error('가상계좌 환불을 위해 환불계좌(은행·계좌번호·예금주)를 입력해 주세요.');
        }
      }

      const hasRefund = Boolean(refund.bank && refund.account.length >= 10 && refund.holder);
      if (hasRefund) {
        try {
          await userRepository.updateRefundAccountByMbId(String(mbId).trim(), refund);
        } catch (saveErr) {
          console.warn('[OrderController] 회원 환불계좌 저장 실패', { odId, message: saveErr.message });
        }
      }

      if (this.isKcpCardNetworkCancelTarget(order)) {
        const tno = this.bufferToString(order.od_tno || '').trim();
        const modType = this.resolveKcpCancelModTypeForOrder(order);
        const clientIp = this.resolveKcpModIp(req);
        let kcpResult;
        try {
          kcpResult = await kcpApprovalService.cancel({
            orderId: odId,
            tno,
            modType,
            modDesc: 'USER_ORDER_CANCEL',
            clientIp,
          });
        } catch (kcpErr) {
          console.error('[OrderController] KCP 망취소(브리지) 실패', { odId, message: kcpErr.message });
          logKcpPayProblem({
            level: 'error',
            action: '결제취소',
            who: mbId,
            what: {
              odId,
              tno,
              amount: receiptPrice,
              settleCase: this.bufferToString(order.od_settle_case || ''),
              status: odStatus,
            },
            how: {
              action: '사용자가 주문 취소 요청 → KCP 망취소(PHP 브리지)',
              modType,
              modDesc: 'USER_ORDER_CANCEL',
              ip: clientIp,
            },
            why: kcpErr.message || 'KCP 승인 취소 브리지 실행 실패',
            detail: { stage: 'bridge', message: kcpErr.message },
          });
          return res.status(400).json({
            error: kcpErr.message || '카드 승인 취소(망취소) 처리에 실패했습니다.',
            kcp: { code: 'BRIDGE', message: kcpErr.message },
          });
        }
        if (!kcpResult.success) {
          const resCd = String(kcpResult.res_cd || '');
          const resMsg = String(kcpResult.res_msg || '승인 취소에 실패했습니다.');
          if (this.isKcpAlreadyCancelled(resCd, resMsg)) {
            console.warn('[OrderController] KCP 이미 취소된 거래 — 주문만 취소 처리', {
              odId,
              res_cd: resCd,
              res_msg: resMsg,
            });
            logKcpPayProblem({
              level: 'warn',
              action: '결제취소',
              who: mbId,
              what: {
                odId,
                tno,
                amount: receiptPrice,
                settleCase: this.bufferToString(order.od_settle_case || ''),
                status: odStatus,
              },
              how: {
                action: '사용자가 주문 취소 요청 → KCP는 이미 취소된 거래',
                modType,
                modDesc: 'USER_ORDER_CANCEL',
                ip: clientIp,
              },
              why: `(${resCd}) ${resMsg} — KCP는 이미 취소됨. 우리 주문만 취소 처리함`,
              detail: { stage: 'already_cancelled', res_cd: resCd, res_msg: resMsg },
            });
          } else {
            console.error('[OrderController] KCP 망취소 거절', { odId, res_cd: resCd, res_msg: resMsg, modType });
            logKcpPayProblem({
              level: 'error',
              action: '결제취소',
              who: mbId,
              what: {
                odId,
                tno,
                amount: receiptPrice,
                settleCase: this.bufferToString(order.od_settle_case || ''),
                status: odStatus,
              },
              how: {
                action: '사용자가 주문 취소 요청 → KCP 망취소 거절',
                modType,
                modDesc: 'USER_ORDER_CANCEL',
                ip: clientIp,
              },
              why: `(${resCd}) ${resMsg}`,
              detail: { stage: 'kcp_reject', res_cd: resCd, res_msg: resMsg, modType },
            });
            return res.status(400).json({
              error: `결제 취소에 실패했습니다. (${resCd}) ${resMsg}`,
              kcp: { code: resCd, message: resMsg, modType },
            });
          }
        }
      }

      const cancelMemo = this.buildCustomerCancelMemo(order.od_shop_memo, hasRefund ? refund : null);
      const cancelPrice = Math.max(receiptPrice, this.computeOrderTotal(order));
      await orderRepository.cancelOrderReleasingCoupons(odId, mbId, {
        od_status: '취소',
        od_cancel_price: cancelPrice,
        status_changed_at: new Date(),
        od_shop_memo: cancelMemo,
      });
      couponController.invalidateForMember(mbId);
      try {
        await orderCartRepository.markCancelledByOdId(odId);
      } catch (cartErr) {
        console.warn('[OrderController] 장바구니 취소 상태 갱신 실패', { odId, message: cartErr.message });
      }
      if (hasRefund) {
        await this.saveOrderRefundAccount(odId, refund);
      }
      this.invalidateOrderDetailCache(mbId, odId);

      if (needsRefundAccount) {
        return res.json({
          success: true,
          cancelRequested: true,
          message: '취소 요청이 접수되었습니다. 환불은 관리자 확인 후 처리됩니다.',
        });
      }
      return res.json({ success: true, cancelRequested: false, message: '주문이 취소되었습니다.' });
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
  }

  async confirmPurchase(req, res) {
    try {
      const odId = this.toOdId(req.params.odId);
      if (!odId) return res.status(400).json({ error: '주문번호가 필요합니다.', message: '주문번호가 필요합니다.' });

      const mbIdRaw = req.body?.mbId ?? req.body?.mb_id;
      const mbId = mbIdRaw != null ? String(mbIdRaw).trim() : '';
      if (!mbId) {
        return res.status(400).json({ error: '회원 ID가 필요합니다.', message: '회원 ID가 필요합니다.' });
      }

      // 토큰 회원이 있으면 body mbId와 반드시 일치
      const tokenMbId = this.bufferToString(
        req.user?.mb_id || req.user?.mbId || req.auth?.mb_id || req.auth?.mbId || ''
      )?.trim();
      if (tokenMbId && tokenMbId !== mbId) {
        return res.status(403).json({ error: '권한이 없습니다.', message: '권한이 없습니다.' });
      }

      const order = await orderRepository.findById(odId);
      if (!order) {
        return res.status(404).json({ error: '주문을 찾을 수 없습니다.', message: '주문을 찾을 수 없습니다.' });
      }

      const orderMbId = this.bufferToString(order.mb_id || '').trim();
      if (orderMbId !== mbId) {
        return res.status(403).json({ error: '권한이 없습니다.', message: '권한이 없습니다.' });
      }

      const clientIp =
        (req.headers['x-forwarded-for'] && String(req.headers['x-forwarded-for']).split(',')[0].trim()) ||
        req.ip ||
        '';

      const result = await orderRepository.confirmOrderReceipt(odId, mbId, {
        actorId: mbId,
        clientIp,
      });

      const earnedPoint =
        result.point?.granted && Number(result.point.poPoint) > 0
          ? Number(result.point.poPoint)
          : 0;

      if (result.already) {
        this.invalidateOrderDetailCache(mbId, odId);
        return res.json({
          success: true,
          already: true,
          message: '이미 수령확인이 완료된 주문입니다.',
          odId: String(odId),
          odStatus: '완료',
          deliveryCompleted: 1,
          displayStatus: '배송완료',
          autoConfirmed: false,
          earnedPoint: 0,
        });
      }

      if (result.auto) {
        // 웹: alert 후 중단 — 앱은 상태 갱신을 위해 200 + 안내 메시지
        this.invalidateOrderDetailCache(mbId, odId);
        return res.json({
          success: true,
          message: '수령 확인 기한이 지나 자동으로 수령 완료 처리되었습니다.',
          odId: String(odId),
          odStatus: '완료',
          deliveryCompleted: 1,
          displayStatus: '배송완료',
          autoConfirmed: true,
          earnedPoint,
        });
      }

      this.invalidateOrderDetailCache(mbId, odId);
      return res.json({
        success: true,
        message: '수령 확인되었습니다.',
        odId: String(odId),
        odStatus: '완료',
        deliveryCompleted: 1,
        displayStatus: '배송완료',
        autoConfirmed: false,
        earnedPoint,
      });
    } catch (error) {
      const status = Number(error.statusCode) || 400;
      const message = error.message || '수령확인에 실패했습니다.';
      return res.status(status).json({ error: message, message });
    }
  }

  async processAutoConfirm(req, res) {
    try {
      const limit = Number(req.body?.limit || req.query?.limit || 100);
      const result = await orderRepository.processDueAutoConfirms(limit);
      return res.json({
        success: true,
        message: '자동 확정 처리가 완료되었습니다.',
        processed: result.processed,
        failed: result.failed,
        odIds: result.odIds,
      });
    } catch (error) {
      return res.status(400).json({ error: error.message, message: error.message });
    }
  }

  canConfirmReceipt(odStatus, deliveryCompleted) {
    if (Number(deliveryCompleted || 0) === 1) return false;
    const status = String(odStatus || '').trim();
    return status === '배송' || status === '완료';
  }

  async changeReservationTime(req, res) {
    try {
      const odId = this.toOdId(req.params.odId);
      if (!odId) return res.status(400).json({ error: '주문번호가 필요합니다.' });
      const { mbId, reservationDate, reservationTime, reservationEndTime } = req.body;
      if (!mbId || !String(mbId).trim()) return res.status(400).json({ error: '회원 ID가 필요합니다.' });
      if (!reservationDate || !String(reservationDate).trim()) return res.status(400).json({ error: '예약 날짜가 필요합니다.' });
      if (!reservationTime || !String(reservationTime).trim()) return res.status(400).json({ error: '예약 시간이 필요합니다.' });

      const order = await orderRepository.findById(odId);
      if (!order) throw new Error('주문을 찾을 수 없습니다.');
      if (this.bufferToString(order.mb_id || '').trim() !== String(mbId || '').trim()) {
        throw new Error('주문 정보가 일치하지 않습니다.');
      }
      const odStatus = this.bufferToString(order.od_status || '').trim();
      if (!['주문', '입금', '준비'].includes(odStatus)) {
        throw new Error('예약 시간은 결제 완료·배송준비 단계에서만 변경할 수 있습니다.');
      }
      if (await orderRepository.isConsultationDone(mbId, odId)) {
        throw new Error('처방 주문은 예약 시간 변경이 불가능합니다.');
      }

      const date = String(reservationDate).includes('T')
        ? String(reservationDate).substring(0, String(reservationDate).indexOf('T'))
        : String(reservationDate);
      const changed = await orderRepository.updateReservation(
        mbId,
        odId,
        date,
        reservationTime,
        reservationEndTime
      );
      if (!changed) throw new Error('예약 정보를 찾을 수 없습니다.');

      this.invalidateOrderDetailCache(mbId, odId);
      return res.json({ success: true, message: '예약 시간이 변경되었습니다.' });
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
  }

  /** bomiora_shop_order_address 한 행 — mysql2 Buffer 필드를 문자열로 정규화 */
  normalizeAddressRowForOrder(row) {
    if (!row) return null;
    return {
      ad_name: this.bufferToString(row.ad_name) || '',
      ad_tel: this.bufferToString(row.ad_tel) || '',
      ad_hp: this.bufferToString(row.ad_hp) || '',
      ad_zip1: this.bufferToString(row.ad_zip1) || '',
      ad_zip2: this.bufferToString(row.ad_zip2) || '',
      ad_addr1: this.bufferToString(row.ad_addr1) || '',
      ad_addr2: this.bufferToString(row.ad_addr2) || '',
      ad_addr3: this.bufferToString(row.ad_addr3) || '',
      ad_jibeon: this.bufferToString(row.ad_jibeon) || '',
    };
  }

  async changeDeliveryAddress(req, res) {
    try {
      const odId = this.toOdId(req.params.odId);
      if (!odId) return res.status(400).json({ error: '주문번호가 필요합니다.' });
      const mbIdRaw = req.body.mbId ?? req.body.mb_id;
      const mbId = mbIdRaw != null ? String(mbIdRaw).trim() : '';
      const addressId = Number(req.body.addressId ?? req.body.adId);

      if (!mbId) return res.status(400).json({ error: '회원 ID가 필요합니다.' });
      if (!addressId || Number.isNaN(addressId)) return res.status(400).json({ error: '배송지 ID가 필요합니다.' });

      // 최적화: 유효성 검사와 업데이트를 통합된 단일 트랜잭션으로 처리
      const result = await orderRepository.validateAndChangeAddress(odId, mbId, addressId);

      if (!result.success) {
        return res.status(400).json({ error: result.error });
      }

      this.invalidateOrderDetailCache(mbId, odId);
      return res.json({ success: true, message: '배송지가 변경되었습니다.' });
    } catch (error) {
      console.error('[OrderController.changeDeliveryAddress] Error:', error.message);
      return res.status(500).json({ error: '배송지 변경 처리 중 서버 오류가 발생했습니다.' });
    }
  }

  /** 배송요청사항(od_memo) 변경 */
  async updateDeliveryMemo(req, res) {
    try {
      const odId = this.toOdId(req.params.odId);
      if (!odId) return res.status(400).json({ error: '주문번호가 필요합니다.' });

      const mbIdRaw = req.body.mbId ?? req.body.mb_id;
      const mbId = mbIdRaw != null ? String(mbIdRaw).trim() : '';
      if (!mbId) return res.status(400).json({ error: '회원 ID가 필요합니다.' });

      const memo = String(
        req.body.od_memo ?? req.body.memo ?? req.body.deliveryMessage ?? ''
      ).trim();

      // 최적화: 유효성 검사와 업데이트 통합 처리
      const result = await orderRepository.validateAndUpdateOrderMemo(odId, mbId, memo);

      if (!result.success) {
        return res.status(400).json({ error: result.error });
      }

      this.invalidateOrderDetailCache(mbId, odId);
      return res.json({
        success: true,
        message: '배송요청사항이 변경되었습니다.',
        od_memo: memo,
      });
    } catch (error) {
      console.error('[OrderController.updateDeliveryMemo] Error:', error.message);
      return res.status(500).json({ error: '배송요청사항 변경 중 서버 오류가 발생했습니다.' });
    }
  }
}

module.exports = new OrderController();
