const kcpPayService = require('../services/kcpPayService');
const kcpPayStore = require('../services/kcpPayStore');
const kcpPayRepository = require('../repositories/KcpPayRepository');
const kcpApprovalService = require('../services/kcpApprovalService');
const { logKcpPayProblem } = require('../services/kcpPayLogger');
const cartController = require('../../cart/controllers/CartController');
const couponRepository = require('../../../user/coupon/repositories/CouponRepository');
const pointRepository = require('../../../user/point/repositories/PointRepository');
const shopDefaultRepository = require('../../../common/shopdefault/repositories/ShopDefaultRepository');

const KCP_ERROR_MESSAGE_MAP = {
  '3001': '결제 요청 정보가 올바르지 않습니다.',
  '3002': '유효하지 않은 거래 요청입니다.',
  '3003': '결제 인증이 올바르지 않습니다.',
  '3004': '결제 세션이 만료되었습니다. 다시 시도해 주세요.',
  '3005': '결제 진행 중 통신 오류가 발생했습니다.',
  '3011': '결제가 중단되었습니다. 다시 시도해 주세요.',
  '3014': '미등록 또는 사용불가 사이트 코드입니다. KCP 등록 정보를 확인해 주세요.',
  '9562': 'KCP 연동 모듈 설정이 올바르지 않습니다.',
  '9002': '서버 KCP 환경변수(SITE_CD/SITE_KEY) 설정이 누락되었습니다.',
  '9003': '서버 KCP 라이브러리 경로를 찾을 수 없습니다.',
  '9004': 'KCP 승인 필수 파라미터가 누락되었습니다.',
  '9005': 'KCP 자동취소 필수 파라미터가 누락되었습니다.',
};

class KcpPayController {
  applyKcpHtmlCsp(res) {
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self' https: data: blob:",
        "script-src 'self' 'unsafe-inline' https://pay.kcp.co.kr https://*.kcp.co.kr",
        "script-src-elem 'self' 'unsafe-inline' https://pay.kcp.co.kr https://*.kcp.co.kr",
        "script-src-attr 'unsafe-inline'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob: https:",
        "connect-src 'self' https:",
        "frame-src 'self' https://pay.kcp.co.kr https://smpay.kcp.co.kr https://rsmpay.kcp.co.kr https://testsmpay.kcp.co.kr https://*.kcp.co.kr",
        "form-action 'self' https://pay.kcp.co.kr https://smpay.kcp.co.kr https://rsmpay.kcp.co.kr https://testsmpay.kcp.co.kr https://*.kcp.co.kr",
        "base-uri 'self'",
      ].join('; ')
    );
  }

  async request(req, res) {
    let problemOrderId = '';
    let problemCartIds = [];
    try {
      const {
        mb_id: mbId,
        cart_ids: rawCartIds,
        payment_method: paymentMethod,
        pay_method: clientPayMethodBits,
        escrow_use: escrowUse,
        shipping_cost: shippingCost,
        coupon_discount: couponDiscount,
        used_point: usedPoint,
        final_amount: finalAmount,
        goods_name: goodsName,
        orderer,
        receiver,
        od_memo: odMemo,
        memo: topLevelMemo,
        od_hope_date: rawHopeDate,
        hope_date: rawHopeDateAlt,
      } = req.body || {};

      if (!mbId) {
        return res.status(400).json({ success: false, message: 'mb_id가 필요합니다.' });
      }

      const cartIds = (Array.isArray(rawCartIds) ? rawCartIds : [])
        .map((v) => Number(v))
        .filter((v) => Number.isFinite(v) && v > 0);
      problemCartIds = cartIds;

      if (!cartIds.length) {
        return res.status(400).json({ success: false, message: 'cart_ids가 비어 있습니다.' });
      }

      const parsedCoupons = couponRepository.parseCheckoutCoupons(req.body || {});
      const claimedCouponDiscount = Math.max(0, Number(couponDiscount || 0) || 0);
      // 검증 중 io_type0 ct_price 보정이 있을 수 있어, 통과 후 장바구니를 다시 읽는다.
      const stockCheck = await cartController.validateCheckoutItems(mbId, cartIds);

      if (!stockCheck.ok) {
        const forbidden = stockCheck.error_code === 'PURCHASE_FORBIDDEN';
        return res.status(forbidden ? 403 : 400).json({
          success: false,
          error_code: forbidden ? 'PURCHASE_FORBIDDEN' : 'STOCK',
          message: stockCheck.message,
          issues: stockCheck.issues,
        });
      }

      const carts = await kcpPayRepository.getCartItemsByIds(mbId, cartIds);
      if (carts.length !== cartIds.length) {
        return res.status(400).json({
          success: false,
          message: '유효하지 않은 장바구니 항목이 포함되어 있습니다.',
        });
      }

      const cartPrice = carts.reduce(
        (sum, row) => sum + cartController.cartLineAmount(row),
        0
      );
      const safeUsedPoint = Number(usedPoint || 0);
      const hasShippingSplit = Object.prototype.hasOwnProperty.call(
        req.body || {},
        'base_shipping_cost'
      );
      let baseShip = 0;
      let extraShip = 0;
      if (hasShippingSplit) {
        const postedZip = String(receiver?.zip || '').replace(/\D/g, '');
        const splitZip = `${String(receiver?.zip1 || '').replace(/\D/g, '')}${String(receiver?.zip2 || '').replace(/\D/g, '')}`;
        const zipForQuote = postedZip.length >= 5 ? postedZip : (splitZip || postedZip);
        const quote = await cartController.quoteShipping(carts, zipForQuote);
        const clientBase = Math.max(0, Number(req.body.base_shipping_cost || 0) || 0);
        const clientExtra = Math.max(0, Number(req.body.extra_shipping_cost || 0) || 0);
        if (clientBase !== quote.base || clientExtra !== quote.extra) {
          return res.status(400).json({
            success: false,
            message: '배송비가 변경되었습니다. 다시 확인해 주세요.',
            base_shipping_cost: quote.base,
            extra_shipping_cost: quote.extra,
          });
        }
        baseShip = quote.base;
        extraShip = quote.extra;
      } else {
        baseShip = Math.max(0, Number(shippingCost || 0) || 0);
        extraShip = 0;
      }

      let checkoutCoupons = [];
      try {
        checkoutCoupons = await couponRepository.assertUsableCheckoutCoupons(
          mbId,
          parsedCoupons,
          claimedCouponDiscount,
          {
            carts,
            lineAmountOf: (row) => cartController.cartLineAmount(row),
            baseShipping: baseShip,
          }
        );
      } catch (couponErr) {
        const payload = {
          success: false,
          message: couponErr.message || '쿠폰 검증에 실패했습니다.',
        };
        if (couponErr.code) payload.error_code = couponErr.code;
        if (couponErr.expected) payload.expected = couponErr.expected;
        return res.status(400).json(payload);
      }

      const safeCouponDiscount = checkoutCoupons.reduce(
        (sum, c) => sum + Math.max(0, Number(c.discount || 0) || 0),
        0
      );
      const splitCoupons = this.splitCouponAmounts(checkoutCoupons);
      if (splitCoupons.sendCoupon > baseShip) {
        return res.status(400).json({
          success: false,
          message: '배송비 쿠폰은 기본 배송비 안에서만 사용할 수 있습니다.',
        });
      }
      const grossShipping = baseShip + extraShip;
      const productCouponDiscount =
        Math.max(0, Number(splitCoupons.cartCoupon || 0) || 0) +
        Math.max(0, Number(splitCoupons.orderCoupon || 0) || 0);
      const memberPoint = await pointRepository.findLatestMbPointByUserId(mbId);
      const maxUsablePoint = couponRepository.computeMaxCheckoutUsedPoint({
        carts,
        lineAmountOf: (row) => cartController.cartLineAmount(row),
        productCouponDiscount,
        cartPrice,
        grossShipping,
        totalCouponDiscount: safeCouponDiscount,
        memberPoint,
        minPayableAmount: 3000,
        maxPerOrder: 50000,
      });
      let validatedUsedPoint = 0;
      try {
        validatedUsedPoint = couponRepository.assertUsableCheckoutPoints(
          safeUsedPoint,
          maxUsablePoint
        );
      } catch (pointErr) {
        const payload = {
          success: false,
          message: pointErr.message || '포인트 검증에 실패했습니다.',
        };
        if (pointErr.code) payload.error_code = pointErr.code;
        if (pointErr.expected) payload.expected = pointErr.expected;
        return res.status(400).json(payload);
      }

      const minPayableAmount = 3000;
      const computedFinalAmount = Math.max(
        0,
        cartPrice + grossShipping - safeCouponDiscount - validatedUsedPoint
      );
      if (computedFinalAmount < minPayableAmount) {
        return res.status(400).json({
          success: false,
          error_code: 'MIN_PAYABLE',
          message: `최종 결제금액은 ${minPayableAmount.toLocaleString('ko-KR')}원 이상이어야 합니다.`,
          expected: {
            min_payable: minPayableAmount,
            final_amount: computedFinalAmount,
          },
        });
      }
      const requestFinalAmount = Number(finalAmount || 0);

      if (requestFinalAmount !== computedFinalAmount) {
        return res.status(400).json({
          success: false,
          error_code: 'AMOUNT_MISMATCH',
          message: '결제 금액 검증에 실패했습니다.',
          expected: {
            cart_price: cartPrice,
            base_shipping_cost: baseShip,
            extra_shipping_cost: extraShip,
            coupon_discount: productCouponDiscount,
            shipping_coupon_discount: Math.max(
              0,
              Number(splitCoupons.sendCoupon || 0) || 0
            ),
            used_point: validatedUsedPoint,
            final_amount: computedFinalAmount,
          },
          received: requestFinalAmount,
        });
      }

      const config = kcpPayService.getConfig();
      const mapped = kcpPayService.mapMethod(paymentMethod, clientPayMethodBits);
      const orderId = this.generateOrderId();
      problemOrderId = orderId;
      const orderedCarts = cartIds
        .map((id) => carts.find((c) => Number(c.ct_id) === id))
        .filter(Boolean);
      const cartRowsForKcp = orderedCarts.length ? orderedCarts : [...carts];
      const goodInfo = kcpPayService.buildGoodInfo(orderId, cartRowsForKcp);
      const basketLineCount = Math.max(1, cartRowsForKcp.length);

      // 배송요청사항: receiver.memo 우선, 없으면 body.od_memo / memo
      const deliveryMemo = String(
        receiver?.memo ?? odMemo ?? topLevelMemo ?? ''
      ).trim();
      const hopeResolved = await this.resolveHopeDate(
        rawHopeDate ?? rawHopeDateAlt
      );
      if (hopeResolved.error) {
        return res.status(400).json({
          success: false,
          message: hopeResolved.error,
          error_code: 'HOPE_DATE_REQUIRED',
        });
      }
      const pending = kcpPayStore.createPending({
        mbId,
        orderId,
        cartIds,
        paymentMethod: mapped,
        escrowUse: escrowUse === true,
        amount: computedFinalAmount,
        goodsName: String(goodsName || '').trim() || this.buildGoodsName(carts),
        orderer: this.normalizeOrderer(orderer),
        receiver: this.normalizeReceiver({
          ...(receiver || {}),
          memo: deliveryMemo,
        }),
        hopeDate: hopeResolved.hopeDate,
        shippingCost: grossShipping,
        baseShipping: baseShip,
        extraShipping: extraShip,
        sendCoupon: hasShippingSplit ? splitCoupons.sendCoupon : 0,
        cartCoupon: hasShippingSplit ? splitCoupons.cartCoupon : safeCouponDiscount,
        orderCoupon: hasShippingSplit ? splitCoupons.orderCoupon : 0,
        couponDiscount: safeCouponDiscount,
        usedPoint: validatedUsedPoint,
        coupons: checkoutCoupons,
        returnUrl: this.resolveShopReturnUrl(req, req.body?.return_url),
      });

      const callbackUrl = this.resolveCallbackUrl(req, config.callbackUrl);
      const uaRaw = String(
        req.body?.user_agent ||
          req.body?.userAgent ||
          req.get('user-agent') ||
          ''
      );
      const userAgent = /iphone|ipad|ios/i.test(uaRaw)
        ? 'iPhone'
        : 'Android';

      // 앱(모바일): trade/register.do → PayUrl (SmartPay). PC payplus_web 사용 금지.
      // 웹 데스크톱: 기존 payplus_web.jsp + KCP_Pay_Execute
      // 클라이언트가 is_mobile 을 명시하면 UA 헤더보다 우선 (웹에서 모바일 UA 헤더를 쓰는 경우 대비)
      const hasMobileFlag = Object.prototype.hasOwnProperty.call(req.body || {}, 'is_mobile');
      const isMobileFlag = req.body?.is_mobile === true
        || req.body?.is_mobile === 1
        || String(req.body?.is_mobile || '').toLowerCase() === 'true';
      const wantsMobile = hasMobileFlag
        ? isMobileFlag
        : /android|iphone|ipad|ipod|mobile/i.test(uaRaw);

      let html;
      let paymentChannel = 'pc_payplus';

      if (wantsMobile) {
        const mobileCodes = kcpPayService.toMobilePayCodes(mapped.payMethod);
        const retUrl = (() => {
          const base = String(callbackUrl || '').trim();
          const sep = base.includes('?') ? '&' : '?';
          return `${base}${sep}token=${encodeURIComponent(pending.token)}`;
        })();

        const trade = await kcpPayService.registerMobileTrade({
          siteCd: config.siteCd,
          orderId,
          amount: computedFinalAmount,
          goodsName: pending.request.goodsName,
          payMethodCode: mobileCodes.payMethod,
          retUrl,
          escrowUse: escrowUse === true,
        });

        html = kcpPayService.buildMobileRequestHtml({
          callbackUrl,
          token: pending.token,
          siteCd: config.siteCd,
          siteName: config.siteName,
          orderId,
          goodsName: pending.request.goodsName,
          amount: computedFinalAmount,
          buyer: pending.request.orderer,
          receiver: pending.request.receiver,
          payMethodBits: mapped.payMethod,
          escrowUse: escrowUse === true,
          shopUserId: mbId,
          approvalKey: trade.approvalKey,
          payUrl: trade.payUrl,
          returnUrl: pending.request.returnUrl,
          basketLineCount,
          goodInfo,
        });
        paymentChannel = 'mobile_smartpay';
        console.log('📱 [KcpPay] mobile trade registered', {
          orderId,
          payMethod: mobileCodes.payMethod,
          payUrl: trade.payUrl,
          retUrl,
        });
      } else {
        let cardNointUse = false;
        try {
          const shop = await shopDefaultRepository.findFirst();
          cardNointUse = Number(shop?.de_card_noint_use) === 1;
        } catch (_) {}
        html = kcpPayService.buildRequestHtml({
          jsUrl: config.jsUrl,
          callbackUrl,
          token: pending.token,
          siteCd: config.siteCd,
          siteName: config.siteName,
          orderId,
          goodsName: pending.request.goodsName,
          amount: computedFinalAmount,
          buyer: pending.request.orderer,
          receiver: pending.request.receiver,
          payMethod: mapped.payMethod,
          escrowUse: escrowUse === true,
          cardNointUse,
          basketLineCount,
          goodInfo,
          shopUserId: mbId,
          userAgent,
        });
      }

      kcpPayStore.saveResult(pending.token, {
        request_html: html,
        payment_channel: paymentChannel,
      });

      return res.json({
        success: true,
        token: pending.token,
        order_id: orderId,
        amount: computedFinalAmount,
        settle_case: mapped.settleCase,
        payment_channel: paymentChannel,
        html,
      });
    } catch (error) {
      console.error('❌ [KcpPayController] request 오류:', error);
      logKcpPayProblem({
        level: 'error',
        action: '결제요청',
        who: String(req.body?.mb_id || req.body?.mbId || '').trim() || '알 수 없음',
        what: {
          odId: problemOrderId,
          cartIds: problemCartIds,
          amount: req.body?.final_amount,
        },
        how: {
          action: '앱에서 KCP 결제 요청 생성',
          ip: this.resolveClientIp(req),
          payMethod: String(req.body?.payment_method || req.body?.pay_method || ''),
        },
        why: error.message || 'KCP 결제 요청 생성 중 오류',
        detail: { stage: 'request', message: error.message },
      });
      return res.status(500).json({
        success: false,
        message: error.message || 'KCP 결제 요청 생성 중 오류가 발생했습니다.',
      });
    }
  }

  async launch(req, res) {
    const token = String(req.params.token || '').trim();
    const row = kcpPayStore.get(token);
    if (!row || !row.request_html) {
      return res
        .status(404)
        .type('html')
        .send('<html><body><h3>결제 세션을 찾을 수 없습니다.</h3></body></html>');
    }

    this.applyKcpHtmlCsp(res);
    // 네이버 인앱은 attachment/데이터 주소를 다운로드 확인창으로 연다.
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');

    return res.status(200).type('html').send(String(row.request_html));
  }

  async callback(req, res) {
    this.applyKcpHtmlCsp(res);
    const token = String(
      req.body.kcp_token ||
        req.body.param_opt_1 ||
        req.query.token ||
        req.query.kcp_token ||
        ''
    ).trim();
    const pending = kcpPayStore.get(token);

    console.log('🧾 [KCP callback] inbound', {
      token,
      res_cd: String(req.body.res_cd || '').trim(),
      tno: String(req.body.tno || '').trim(),
      use_pay_method: String(req.body.use_pay_method || req.body.pay_method || '').trim(),
      order_no: String(req.body.order_no || req.body.ordr_idxx || '').trim(),
    });

    if (!pending) {
      console.warn('⚠️ [KCP callback] pending not found', {
        token,
        order_no: String(req.body.order_no || req.body.ordr_idxx || '').trim(),
      });
      logKcpPayProblem({
        level: 'warn',
        action: '결제',
        who: '알 수 없음',
        what: {
          odId: String(req.body.order_no || req.body.ordr_idxx || '').trim(),
          tno: String(req.body.tno || '').trim(),
          token,
        },
        how: {
          action: 'KCP 결제 콜백 수신 — 결제 세션 없음/만료',
          ip: this.resolveClientIp(req),
          payMethod: String(req.body.use_pay_method || req.body.pay_method || ''),
        },
        why: '결제 세션이 만료되었거나 토큰을 찾을 수 없음',
        detail: {
          stage: 'callback_expired',
          res_cd: String(req.body.res_cd || '').trim(),
          res_msg: String(req.body.res_msg || '').trim(),
        },
      });
      return res
        .status(200)
        .type('html')
        .send(kcpPayService.buildCallbackHtml({
          token,
          success: false,
          message: '결제 세션이 만료되었습니다. 다시 시도해 주세요.',
          errorCode: 'EXPIRED',
          returnUrl: this.resolveShopReturnUrl(req),
        }));
    }

    try {
      const resCd = String(req.body.res_cd || '').trim();
      const resMsg = String(req.body.res_msg || '').trim();

      if (resCd !== '0000') {
        const mappedMessage = this.mapKcpErrorMessage(resCd, resMsg || '결제가 취소되었거나 실패했습니다.');
        logKcpPayProblem({
          level: resCd === '3011' ? 'warn' : 'error',
          action: '결제',
          who: pending.request?.mbId || '알 수 없음',
          what: {
            odId: pending.request?.orderId,
            cartIds: pending.request?.cartIds,
            amount: pending.request?.amount,
            token,
            settleCase: pending.request?.paymentMethod,
          },
          how: {
            action: 'KCP 창에서 결제 인증 후 콜백 — KCP가 실패/중단 코드 반환',
            ip: this.resolveClientIp(req),
            payMethod: String(req.body.use_pay_method || req.body.pay_method || ''),
          },
          why: `(${resCd}) ${mappedMessage}${resMsg && resMsg !== mappedMessage ? ` / KCP원문=${resMsg}` : ''}`,
          detail: { stage: 'callback_res_cd', res_cd: resCd, res_msg: resMsg },
        });
        const failed = kcpPayStore.saveResult(token, {
          status: 'failed',
          success: false,
          message: mappedMessage,
          error_code: resCd || null,
          raw: req.body,
        });
        return res
          .status(200)
          .type('html')
          .send(kcpPayService.buildCallbackHtml({
            token,
            success: false,
            message: failed.message,
            errorCode: resCd || '3001',
            returnUrl: pending.request?.returnUrl || this.resolveShopReturnUrl(req),
          }));
      }

      const tranCd = this.pickFirstValue(req.body, [
        'tran_cd',
        'tr_cd',
        'tx_cd',
        'tranCd',
      ]) || '00100000';
      const encData = this.pickFirstValue(req.body, [
        'enc_data',
        'encData',
        'ENC_DATA',
      ]);
      const encInfo = this.pickFirstValue(req.body, [
        'enc_info',
        'encInfo',
        'ENC_INFO',
      ]);

      if (!encData || !encInfo) {
        console.warn('⚠️ [KCP callback] enc payload missing', {
          token,
          has_enc_data: Boolean(encData),
          has_enc_info: Boolean(encInfo),
          keys: Object.keys(req.body || {}),
        });
      }

      const approval = await kcpApprovalService.approve({
        orderId: pending.request.orderId,
        amount: pending.request.amount,
        tranCd,
        encData,
        encInfo,
        clientIp: this.resolveClientIp(req),
      });

      if (!approval.success) {
        throw this.buildHandledError({
          code: String(approval.res_cd || 'NO_CODE'),
          defaultMessage: String(approval.res_msg || 'KCP 서버 승인에 실패했습니다.'),
          raw: { approval },
        });
      }

      const settleInfo = this.resolveSettleInfo(approval, pending.request);
      const isVirtualAccount = settleInfo.settleCase === '가상계좌';
      const tno = String(approval.tno || '').trim();
      const appNo = settleInfo.appNo;
      const bankAccount = settleInfo.bankAccount;
      // 가상계좌 예금주는 항상 (주)보미오라 (비대면/일반 공통)
      const depositName = isVirtualAccount
        ? '(주)보미오라'
        : (settleInfo.depositName || pending.request.orderer.name);

      if (!tno) {
        throw this.buildHandledError({
          code: 'KCP_TNO_EMPTY',
          defaultMessage: 'KCP 승인번호(tno)를 확인할 수 없습니다. 서버 승인 연동을 점검해 주세요.',
          raw: { approval },
        });
      }

      const approvedAmount = Number(approval.amount || 0);
      const expectedAmount = Number(pending.request.amount || 0);
      if (!Number.isFinite(approvedAmount) || approvedAmount !== expectedAmount) {
        const cancel = await this.tryAutoCancel({
          orderId: pending.request.orderId,
          tno,
          pendingRequest: pending.request,
          approval,
          clientIp: this.resolveClientIp(req),
          reason: `AMOUNT_MISMATCH:${expectedAmount}->${approvedAmount}`,
        });
        throw this.buildHandledError({
          code: 'KCP_AMOUNT_MISMATCH',
          defaultMessage: '결제 금액 검증에 실패하여 자동으로 승인취소 처리했습니다.',
          raw: { approval, expectedAmount, approvedAmount, cancel },
          cancel,
        });
      }

      let orderResult;
      try {
        orderResult = await kcpPayRepository.createPaidOrder({
          orderId: pending.request.orderId,
          mbId: pending.request.mbId,
          cartIds: pending.request.cartIds,
          ordererName: pending.request.orderer.name,
          ordererEmail: pending.request.orderer.email,
          ordererTel: pending.request.orderer.tel,
          ordererHp: pending.request.orderer.hp,
          receiverName: pending.request.receiver.name,
          receiverTel: pending.request.receiver.tel,
          receiverHp: pending.request.receiver.hp,
          receiverZip1: pending.request.receiver.zip1,
          receiverZip2: pending.request.receiver.zip2,
          receiverAddr1: pending.request.receiver.addr1,
          receiverAddr2: pending.request.receiver.addr2,
          receiverAddr3: pending.request.receiver.addr3,
          receiverAddrJibeon: pending.request.receiver.jibeon || '',
          depositName,
          memo: pending.request.receiver.memo,
          hopeDate: pending.request.hopeDate || '',
          cartCount: pending.request.cartIds.length,
          cartPrice: pending.request.amount - pending.request.shippingCost + pending.request.couponDiscount + pending.request.usedPoint,
          sendCost: pending.request.baseShipping != null
            ? pending.request.baseShipping
            : pending.request.shippingCost,
          sendCost2: pending.request.extraShipping || 0,
          sendCoupon: pending.request.sendCoupon || 0,
          cartCoupon: pending.request.cartCoupon != null
            ? pending.request.cartCoupon
            : pending.request.couponDiscount,
          orderCoupon: pending.request.orderCoupon || 0,
          totalAmount: pending.request.amount,
          usedPoint: pending.request.usedPoint,
          bankAccount,
          tno,
          appNo,
          appTime: settleInfo.appTime,
          escrow: pending.request.escrowUse,
          ipAddress: req.ip,
          settleCase: settleInfo.settleCase,
          otherPayType: settleInfo.otherPayType,
          coupons: pending.request.coupons || [],
        });
      } catch (dbError) {
        const cancel = await this.tryAutoCancel({
          orderId: pending.request.orderId,
          tno,
          pendingRequest: pending.request,
          approval,
          clientIp: this.resolveClientIp(req),
          reason: 'DB_SAVE_FAILED',
        });
        throw this.buildHandledError({
          code: 'KCP_DB_SAVE_FAILED',
          defaultMessage: '주문 저장 중 오류가 발생하여 자동으로 승인취소 처리했습니다.',
          raw: { dbError: dbError.message, approval, cancel },
          cancel,
        });
      }

      const doneMessage = isVirtualAccount
        ? '가상계좌가 발급되었습니다. 입금 완료 후 주문이 확정됩니다.'
        : '결제가 완료되었습니다.';
      const done = kcpPayStore.saveResult(token, {
        status: 'success',
        success: true,
        message: doneMessage,
        order_id: String(pending.request.orderId),
        tno,
        app_no: appNo || null,
        settle_case: settleInfo.settleCase,
        order_status: isVirtualAccount ? '주문' : '입금',
        duplicated: orderResult?.duplicated === true,
        raw: {
          callback: req.body,
          approval,
        },
      });

      console.log('✅ [KCP callback] processed', {
        token,
        order_id: String(pending.request.orderId),
        settle_case: settleInfo.settleCase,
        res_cd: resCd,
        tno,
      });

      return res
        .status(200)
        .type('html')
        .send(kcpPayService.buildCallbackHtml({
          token,
          success: true,
          message: done.message,
          orderId: String(pending.request.orderId),
          returnUrl: pending.request?.returnUrl || this.resolveShopReturnUrl(req),
        }));
    } catch (error) {
      console.error('❌ [KcpPayController] callback 오류:', error);
      console.error('❌ [KCP callback] payload snapshot', {
        token,
        res_cd: String(req.body.res_cd || '').trim(),
        tno: String(req.body.tno || '').trim(),
        use_pay_method: String(req.body.use_pay_method || req.body.pay_method || '').trim(),
        order_no: String(req.body.order_no || req.body.ordr_idxx || '').trim(),
      });
      logKcpPayProblem({
        level: 'error',
        action: '결제',
        who: pending.request?.mbId || '알 수 없음',
        what: {
          odId: pending.request?.orderId || String(req.body.order_no || req.body.ordr_idxx || '').trim(),
          cartIds: pending.request?.cartIds,
          tno: String(error?.raw?.approval?.tno || req.body.tno || '').trim(),
          amount: pending.request?.amount,
          token,
        },
        how: {
          action: 'KCP 결제 콜백 처리(서버 승인/주문저장)',
          ip: this.resolveClientIp(req),
          payMethod: String(req.body.use_pay_method || req.body.pay_method || ''),
        },
        why: this.resolveClientErrorMessage(error),
        detail: {
          stage: 'callback',
          error_code: this.resolveClientErrorCode(error),
          res_cd: String(req.body.res_cd || error?.raw?.approval?.res_cd || '').trim(),
          cancel: error?.cancel || null,
          message: error?.message,
        },
      });
      kcpPayStore.saveResult(token, {
        status: 'failed',
        success: false,
        message: this.resolveClientErrorMessage(error),
        error_code: this.resolveClientErrorCode(error),
        raw: {
          callback: req.body,
          detail: error?.raw || null,
          cancel: error?.cancel || null,
        },
      });
      return res
        .status(200)
        .type('html')
        .send(kcpPayService.buildCallbackHtml({
          token,
          success: false,
          message: this.resolveClientErrorMessage(error),
          errorCode: this.resolveClientErrorCode(error),
          returnUrl: pending?.request?.returnUrl || this.resolveShopReturnUrl(req),
        }));
    }
  }

  async getResult(req, res) {
    const row = kcpPayStore.get(req.params.token);
    if (!row) {
      return res.status(404).json({
        success: false,
        status: 'expired',
        message: '결제 결과를 찾을 수 없거나 만료되었습니다.',
      });
    }

    return res.json({
      success: row.success === true,
      status: row.status,
      message: row.message || '',
      error_code: row.error_code || null,
      res_cd: row.raw?.callback?.res_cd || row.raw?.approval?.res_cd || null,
      order_id: row.order_id ? String(row.order_id) : null,
      tno: row.tno || null,
      app_no: row.app_no || null,
      settle_case: row.settle_case || null,
      order_status: row.order_status || null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      expiresAt: row.expiresAt,
    });
  }

  async common(req, res) {
    try {
      const txCd = String(req.body.tx_cd || '').trim();
      console.log('🧾 [KCP common] inbound', {
        tx_cd: txCd,
        res_cd: String(req.body.res_cd || '').trim(),
        tno: String(req.body.tno || '').trim(),
        use_pay_method: String(req.body.use_pay_method || req.body.pay_method || '').trim(),
        order_no: String(req.body.order_no || req.body.ordr_idxx || '').trim(),
      });
      if (txCd !== 'TX00') {
        return res.status(200).type('text/plain').send('0000');
      }

      const orderId = String(req.body.order_no || '').trim();
      const tno = String(req.body.tno || '').trim();
      const amount = Number(req.body.ipgm_mnyx || 0);
      const txTime = String(req.body.tx_tm || '').trim();

      if (!orderId) {
        return res.status(200).type('text/plain').send('9999');
      }

      const updated = await kcpPayRepository.markVirtualAccountDeposit({
        orderId,
        tno,
        amount,
        txTime,
      });

      if (updated.success) {
        console.log('✅ [KCP common] TX00 applied', {
          order_no: orderId,
          tno,
          amount,
          status: updated.status,
          misu: updated.misu,
        });
        return res.status(200).type('text/plain').send('0000');
      }

      console.warn('⚠️ [KCP common] TX00 not applied', {
        order_no: orderId,
        tno,
        amount,
        message: updated.message || '',
      });
      logKcpPayProblem({
        level: 'error',
        action: '입금통보',
        who: 'KCP',
        what: { odId: orderId, tno, amount },
        how: {
          action: 'KCP 가상계좌 입금통보(TX00) 반영 실패',
          ip: this.resolveClientIp(req),
        },
        why: updated.message || '가상계좌 입금 반영에 실패했습니다.',
        detail: { stage: 'tx00_not_applied', tx_cd: txCd, tx_time: txTime },
      });
      return res.status(200).type('text/plain').send('9999');
    } catch (error) {
      console.error('❌ [KcpPayController] common 오류:', error);
      logKcpPayProblem({
        level: 'error',
        action: '입금통보',
        who: 'KCP',
        what: {
          odId: String(req.body?.order_no || '').trim(),
          tno: String(req.body?.tno || '').trim(),
          amount: req.body?.ipgm_mnyx,
        },
        how: {
          action: 'KCP 가상계좌 입금통보(TX00) 처리 중 예외',
          ip: this.resolveClientIp(req),
        },
        why: error.message || '입금통보 처리 중 오류',
        detail: { stage: 'common', message: error.message, tx_cd: String(req.body?.tx_cd || '') },
      });
      return res.status(200).type('text/plain').send('9999');
    }
  }

  normalizeOrderer(source) {
    const row = source || {};
    return {
      name: String(row.name || '').trim(),
      email: String(row.email || '').trim(),
      tel: String(row.tel || '').trim(),
      hp: String(row.hp || row.tel || '').trim(),
    };
  }

  normalizeReceiver(source) {
    const row = source || {};
    // char(3)+char(3) 컬럼: 5자리는 반드시 3+2. zip1에 03955 통째로 오면 039로 잘림.
    let zip = String(row.zip || '').trim().replace(/[^0-9]/g, '');
    const z1 = String(row.zip1 || '').trim().replace(/[^0-9]/g, '');
    const z2 = String(row.zip2 || '').trim().replace(/[^0-9]/g, '');
    if (z1.length >= 5 && !z2) {
      zip = z1;
    } else if (zip.length < 5) {
      const joined = `${z1}${z2}`;
      if (joined.length >= zip.length) zip = joined;
    }
    let jibeon = String(row.jibeon || row.addr_jibeon || row.addrJibeon || '')
      .trim()
      .toUpperCase();
    if (jibeon === 'J') jibeon = 'N';
    if (jibeon !== 'N' && jibeon !== 'R') {
      const jibeonDigits = jibeon.replace(/[^0-9]/g, '');
      if (jibeonDigits.length >= 5 && zip.length < 5) {
        zip = jibeonDigits.slice(0, 5);
      }
      jibeon = '';
    }
    return {
      name: String(row.name || '').trim(),
      tel: String(row.tel || '').trim(),
      hp: String(row.hp || row.tel || '').trim(),
      zip1: zip.slice(0, 3),
      zip2: zip.length > 3 ? zip.slice(3, 6) : '',
      addr1: String(row.addr1 || '').trim(),
      addr2: String(row.addr2 || '').trim(),
      addr3: String(row.addr3 || '').trim(),
      jibeon,
      memo: String(row.memo || '').trim(),
    };
  }

  normalizeHopeDate(value) {
    const s = String(value || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return '';
    const picked = new Date(`${s}T00:00:00`);
    if (Number.isNaN(picked.getTime())) return '';
    const y = picked.getFullYear();
    const m = String(picked.getMonth() + 1).padStart(2, '0');
    const d = String(picked.getDate()).padStart(2, '0');
    if (`${y}-${m}-${d}` !== s) return '';
    return s;
  }

  /** 웹 주문서와 동일: de_hope_date_use 시 after~after+6일 창. */
  async resolveHopeDate(rawValue) {
    let use = false;
    let after = 3;
    try {
      const shop = await shopDefaultRepository.findFirst();
      if (shop) {
        use = Number(shop.de_hope_date_use) === 1;
        const afterRaw = Number(shop.de_hope_date_after);
        after = Number.isFinite(afterRaw) ? Math.max(0, Math.trunc(afterRaw)) : 3;
      }
    } catch (_) {}
    if (!use) return { hopeDate: '' };
    const hopeDate = this.normalizeHopeDate(rawValue);
    if (!hopeDate) {
      return { hopeDate: '', error: '희망배송일을 선택하여 주십시오.' };
    }
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const min = new Date(today);
    min.setDate(min.getDate() + after);
    const max = new Date(min);
    max.setDate(max.getDate() + 6);
    const picked = new Date(`${hopeDate}T00:00:00`);
    if (picked < min || picked > max) {
      return { hopeDate: '', error: '희망배송일이 허용 범위를 벗어났습니다.' };
    }
    return { hopeDate };
  }

  splitCouponAmounts(coupons) {
    let sendCoupon = 0;
    let orderCoupon = 0;
    let cartCoupon = 0;
    for (const coupon of coupons || []) {
      const discount = Math.max(0, Number(coupon.discount || 0) || 0);
      const method = Number(coupon.cp_method);
      if (method === 3) sendCoupon += discount;
      else if (method === 2) orderCoupon += discount;
      else cartCoupon += discount;
    }
    return { sendCoupon, orderCoupon, cartCoupon };
  }

  generateOrderId() {
    const now = new Date();
    const pad = (n, len = 2) => String(n).padStart(len, '0');
    return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}${pad(Math.floor(Math.random() * 10000), 4)}`;
  }

  buildGoodsName(carts) {
    if (!Array.isArray(carts) || !carts.length) return '주문 상품';
    const first = String(carts[0].it_name || '').trim() || '주문 상품';
    if (carts.length === 1) return first;
    return `${first} 외 ${carts.length - 1}건`;
  }

  resolveSettleInfo(body, pendingRequest) {
    const usePayMethod = String(body.use_pay_method || body.pay_method || '').trim();
    const requested = String(pendingRequest?.paymentMethod?.settleCase || '').trim();

    let settleCase = requested || '신용카드';
    if (usePayMethod === '001000000000') {
      settleCase = '가상계좌';
    } else if (usePayMethod === '010000000000') {
      settleCase = '계좌이체';
    } else if (usePayMethod === '000010000000') {
      settleCase = '휴대폰';
    } else if (usePayMethod === '100000000000') {
      settleCase = requested || '신용카드';
    }

    let bankAccount = '';
    let depositName = String(pendingRequest?.orderer?.name || '').trim();
    if (settleCase === '가상계좌') {
      const bankName = String(body.bankname || body.bank_name || body.bank_nm || '').trim();
      const account = String(body.account || body.vacct_no || body.vact_num || '').trim();
      const vaDate = String(body.va_date || body.vact_expire_dt || body.vact_expire || '').trim();
      bankAccount = [bankName, account, vaDate].filter((v) => v && v.length > 0).join('/');
      depositName = '(주)보미오라';
    } else if (settleCase === '계좌이체') {
      bankAccount = String(body.bank_name || body.bankname || '').trim();
    } else {
      bankAccount = String(body.card_name || body.bank_name || body.commid || '').trim();
    }

    const appNo = String(body.app_no || '').trim();
    const appTime = this.parseAppTime(body.app_time);
    const otherPayType = String(body.card_other_pay_type || '').trim();
    return { settleCase, bankAccount, depositName, appNo, appTime, otherPayType };
  }

  parseAppTime(raw) {
    const value = String(raw || '').trim();
    if (!/^\d{14}$/.test(value)) return null;
    return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)} ${value.slice(8, 10)}:${value.slice(10, 12)}:${value.slice(12, 14)}`;
  }

  resolveClientIp(req) {
    const forwarded = String(req.headers['x-forwarded-for'] || '').trim();
    if (forwarded) {
      return forwarded.split(',')[0].trim();
    }
    const ip = String(req.ip || req.connection?.remoteAddress || '').trim();
    return ip || '127.0.0.1';
  }

  pickFirstValue(source, keys) {
    const obj = source && typeof source === 'object' ? source : {};
    for (const key of keys || []) {
      const raw = obj[key];
      const value = String(raw == null ? '' : raw).trim();
      if (value) return value;
    }
    return '';
  }

  mapKcpErrorMessage(code, fallbackMessage) {
    const key = String(code || '').trim();
    return KCP_ERROR_MESSAGE_MAP[key] || fallbackMessage || '결제 처리 중 오류가 발생했습니다.';
  }

  buildHandledError({ code, defaultMessage, raw, cancel }) {
    const error = new Error(this.mapKcpErrorMessage(code, defaultMessage));
    error.code = String(code || 'UNKNOWN');
    error.raw = raw || null;
    error.cancel = cancel || null;
    return error;
  }

  resolveClientErrorMessage(error) {
    if (!error) return '결제 처리 중 오류가 발생했습니다.';
    return String(error.message || '결제 처리 중 오류가 발생했습니다.');
  }

  resolveClientErrorCode(error) {
    if (!error) return null;
    const code = String(error.code || '').trim();
    return code || null;
  }

  resolveCancelModType({ escrowUse, usePayMethod }) {
    const isEscrow = escrowUse === true;
    const method = String(usePayMethod || '').trim();
    if (isEscrow && method === '001000000000') return 'STE5';
    if (isEscrow) return 'STE2';
    return 'STSC';
  }

  async tryAutoCancel({ orderId, tno, pendingRequest, approval, clientIp, reason }) {
    const txn = String(tno || '').trim();
    if (!txn) {
      logKcpPayProblem({
        level: 'error',
        action: '자동취소',
        who: pendingRequest?.mbId || '알 수 없음',
        what: {
          odId: orderId,
          cartIds: pendingRequest?.cartIds,
          amount: pendingRequest?.amount ?? approval?.amount,
        },
        how: {
          action: '결제 실패 후 KCP 자동 망취소 시도',
          modDesc: reason || 'AUTO_CANCEL',
          ip: clientIp,
        },
        why: `거래번호(tno)가 없어 자동취소를 할 수 없음 / 원인=${reason || 'AUTO_CANCEL'}`,
        detail: { stage: 'auto_cancel_no_tno', reason: reason || 'AUTO_CANCEL' },
      });
      return { attempted: false, success: false, reason: 'NO_TNO' };
    }

    const modType = this.resolveCancelModType({
      escrowUse: pendingRequest?.escrowUse === true || String(approval?.escw_yn || '').trim().toUpperCase() === 'Y',
      usePayMethod: approval?.use_pay_method,
    });

    try {
      const result = await kcpApprovalService.cancel({
        orderId,
        tno: txn,
        modType,
        modDesc: reason || 'AUTO_CANCEL',
        clientIp,
      });
      console.log('↩️ [KCP auto-cancel] result', {
        order_id: String(orderId || ''),
        tno: txn,
        mod_type: modType,
        res_cd: String(result?.res_cd || ''),
      });
      if (result.success !== true) {
        logKcpPayProblem({
          level: 'error',
          action: '자동취소',
          who: pendingRequest?.mbId || '알 수 없음',
          what: {
            odId: orderId,
            cartIds: pendingRequest?.cartIds,
            tno: txn,
            amount: pendingRequest?.amount ?? approval?.amount,
          },
          how: {
            action: '결제 실패 후 KCP 자동 망취소',
            modType,
            modDesc: reason || 'AUTO_CANCEL',
            ip: clientIp,
          },
          why: `(${result?.res_cd || 'NO_CODE'}) ${result?.res_msg || '자동취소 실패'} / 원인=${reason || 'AUTO_CANCEL'}`,
          detail: {
            stage: 'auto_cancel',
            res_cd: result?.res_cd || null,
            res_msg: result?.res_msg || null,
            reason: reason || 'AUTO_CANCEL',
          },
        });
      }
      return {
        attempted: true,
        success: result.success === true,
        mod_type: modType,
        res_cd: result?.res_cd || null,
        res_msg: result?.res_msg || null,
      };
    } catch (cancelError) {
      console.error('❌ [KCP auto-cancel] failed', {
        order_id: String(orderId || ''),
        tno: txn,
        mod_type: modType,
        message: cancelError.message,
      });
      logKcpPayProblem({
        level: 'error',
        action: '자동취소',
        who: pendingRequest?.mbId || '알 수 없음',
        what: {
          odId: orderId,
          cartIds: pendingRequest?.cartIds,
          tno: txn,
          amount: pendingRequest?.amount ?? approval?.amount,
        },
        how: {
          action: '결제 실패 후 KCP 자동 망취소(브리지 예외)',
          modType,
          modDesc: reason || 'AUTO_CANCEL',
          ip: clientIp,
        },
        why: `${cancelError.message || '자동취소 브리지 실패'} / 원인=${reason || 'AUTO_CANCEL'}`,
        detail: { stage: 'auto_cancel_bridge', message: cancelError.message, reason: reason || 'AUTO_CANCEL' },
      });
      return {
        attempted: true,
        success: false,
        mod_type: modType,
        error: cancelError.message,
      };
    }
  }

  resolveShopReturnUrl(req, raw) {
    const fallback = 'https://bomiora.net/';
    const value = String(raw || '').trim();
    if (!value) return fallback;
    let parsed;
    try {
      parsed = new URL(value);
    } catch (_) {
      return fallback;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return fallback;
    const host = parsed.hostname.toLowerCase();
    const requestHost = String(req.get('host') || '').split(':')[0].toLowerCase();
    const allowed = new Set([
      'bomiora.net',
      'www.bomiora.net',
      'localhost',
      '127.0.0.1',
    ]);
    if (requestHost) allowed.add(requestHost);
    if (!allowed.has(host)) return fallback;
    return `${parsed.origin}/`;
  }

  resolveCallbackUrl(req, configuredUrl) {
    const requestHost = String(req.get('host') || '').trim();
    // 프록시 없이 갤럭시→PC IP 로 붙는 경우 실제 스킴은 http
    const proto = String(req.protocol || 'http').replace(/:$/, '');
    const requestOrigin = `${proto}://${requestHost}`;
    const fallback = `${requestOrigin}/api/kcp-pay/callback`;
    const configured = String(configuredUrl || '').trim();

    if (!configured) {
      return fallback;
    }

    // pending 토큰은 요청을 받은 서버 메모리에만 있음.
    // 로컬/사설망(172.x, 192.168.x 등)으로 앱이 붙으면 bomiora.net 콜백으로 보내면 안 됨.
    const hostOnly = requestHost.split(':')[0];
    const isPrivateOrLocal =
      /^(localhost|127\.0\.0\.1|0\.0\.0\.0)$/i.test(hostOnly)
      || /^10\.\d+\.\d+\.\d+$/.test(hostOnly)
      || /^192\.168\.\d+\.\d+$/.test(hostOnly)
      || /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(hostOnly);

    if (isPrivateOrLocal) {
      return fallback;
    }

    return configured;
  }
}

module.exports = new KcpPayController();
