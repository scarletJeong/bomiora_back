const pool = require('../../../../config/database');
const pointRepository = require('../../point/repositories/PointRepository');
const couponRepository = require('../../coupon/repositories/CouponRepository');
const { notifyPointEarned } = require('../../notification/services/MemberNotifyService');
const { formatKstStamp } = require('../../../../utils/healthDateTime');

class OrderRepository {
  _notifyReceiptPoint(mbId, pointResult) {
    if (!pointResult?.granted || !pointResult?.needsNotify) return;
    const amount = Number(pointResult.poPoint || 0);
    if (amount <= 0) return;
    notifyPointEarned(mbId, amount, pointResult.poId).catch((e) => {
      console.error('[Order] 수령확인 적립 푸시 실패:', e?.message || e);
    });
  }
  bufferToString(value) {
    if (value == null) return '';
    if (typeof value === 'string') return value;
    if (Buffer.isBuffer(value)) return value.toString('utf8');
    if (value && value.type === 'Buffer' && Array.isArray(value.data)) {
      return Buffer.from(value.data).toString('utf8');
    }
    return String(value);
  }

  /** 우편번호 → od_zip1(3) / od_zip2(2). zip1에 5자리 통째로 와도 분리(char(3) 잘림 방지). */
  splitZipParts(zip1, zip2) {
    const z1 = this.bufferToString(zip1).replace(/\D/g, '');
    const z2 = this.bufferToString(zip2).replace(/\D/g, '');
    let digits = z1.length >= 5 && !z2 ? z1 : `${z1}${z2}`;
    digits = digits.replace(/\D/g, '');
    if (!digits) return { zip1: '', zip2: '' };
    if (digits.length >= 5) {
      return { zip1: digits.slice(0, 3), zip2: digits.slice(3, 6) };
    }
    if (digits.length > 3) {
      return { zip1: digits.slice(0, 3), zip2: digits.slice(3) };
    }
    return { zip1: digits, zip2: '' };
  }

  /** 웹과 동일: R|N. J(다음 지번) → N. */
  normalizeAddrJibeon(value) {
    let j = this.bufferToString(value).trim().toUpperCase();
    if (j === 'J') j = 'N';
    return j === 'N' || j === 'R' ? j : '';
  }

  buildStatusFilter(status) {
    switch (status) {
      case 'payment':
        return {
          sql: "od_status IN ('주문', '입금') AND (od_cancel_price IS NULL OR od_cancel_price = 0) AND od_status NOT IN ('취소', '반품')",
          params: []
        };
      case 'cancel':
        return {
          sql: "od_status NOT IN ('주문', '입금', '준비', '배송', '완료')",
          params: []
        };
      case 'preparing':
        return {
          sql: "od_status IN ('준비') AND (od_cancel_price IS NULL OR od_cancel_price = 0) AND od_status NOT IN ('취소', '반품')",
          params: []
        };
      case 'delivering':
        return {
          sql: "od_status IN ('배송', '완료') AND (delivery_completed IS NULL OR delivery_completed != 1)",
          params: []
        };
      case 'finish':
        return {
          sql: 'delivery_completed = 1',
          params: []
        };
      default:
        return { sql: '1=1', params: [] };
    }
  }

  buildPeriodFilter(period) {
    if (!period || Number(period) <= 0) {
      return { sql: '1=1', params: [] };
    }
    return {
      sql: "NULLIF(od_time, '0000-00-00 00:00:00') >= DATE_SUB(NOW(), INTERVAL ? MONTH)",
      params: [Number(period)]
    };
  }

  async getOrders(mbId, period, status, page, size) {
    const statusFilter = this.buildStatusFilter(status);
    const periodFilter = this.buildPeriodFilter(period);
    const safeSize = Math.min(Math.max(Number(size) || 10, 1), 200);
    const offset = Number(page) * safeSize;

    const whereSql = `mb_id = ? AND ${periodFilter.sql} AND ${statusFilter.sql}`;
    const whereParams = [mbId, ...periodFilter.params, ...statusFilter.params];
    const [rows] = await pool.query(
      `SELECT od_id, mb_id, od_name, od_hp,
              od_addr1, od_addr2, od_addr3, od_status,
              od_cart_count, od_cart_price, od_cart_coupon, od_send_cost, od_send_cost2,
              od_send_coupon, od_coupon, od_receipt_point,
              od_receipt_price, od_settle_case, od_bank_account, od_misu,
              NULLIF(od_time, '0000-00-00 00:00:00') AS od_time,
              delivery_completed, admin_completed,
              NULLIF(auto_confirm_at, '0000-00-00 00:00:00') AS auto_confirm_at
       FROM bomiora_shop_order
       WHERE ${whereSql}
       ORDER BY od_id DESC
       LIMIT ${safeSize + 1} OFFSET ${Number(offset) || 0}`,
      whereParams
    );
    const hasMore = rows.length > safeSize;
    const pageRows = hasMore ? rows.slice(0, safeSize) : rows;
    const total = offset + pageRows.length + (hasMore ? 1 : 0);

    return { rows: pageRows, total, hasMore };
  }

  /**
   * 회원 주문 전체의 상태별 건수. 목록 페이지와 무관하다.
   * open 은 처방·일반 주문 전체에서 취소·반품만 뺀 건수다.
   */
  async countOrderStatuses(mbId) {
    const memberId = String(mbId || '').trim();
    if (!memberId) {
      return this._emptyStatusCounts();
    }
    const delivered = `(
      IFNULL(o.delivery_completed, 0) = 1
      OR (
        IFNULL(o.admin_completed, 0) = 1
        AND o.auto_confirm_at IS NOT NULL
        AND o.auto_confirm_at <> '0000-00-00 00:00:00'
        AND o.auto_confirm_at < NOW()
      )
    )`;
    const [rows] = await pool.query(
      `SELECT
         SUM(o.od_status = '주문' AND NOT ${delivered}) AS payment_waiting,
         SUM(
           o.od_status IN ('입금', '준비')
           AND IFNULL(c.done, 0) = 1
           AND NOT ${delivered}
         ) AS consultation_done,
         SUM(
           (
             (o.od_status = '입금' AND IFNULL(c.done, 0) = 0)
             OR (
               o.od_status = '준비'
               AND IFNULL(c.done, 0) = 0
               AND IFNULL(c.rx, 0) = 1
             )
           )
           AND NOT ${delivered}
         ) AS paid,
         SUM(
           o.od_status = '준비'
           AND IFNULL(c.done, 0) = 0
           AND IFNULL(c.rx, 0) = 0
           AND NOT ${delivered}
         ) AS preparing,
         SUM(o.od_status IN ('배송', '완료') AND NOT ${delivered}) AS delivering,
         SUM(${delivered} AND o.od_status NOT IN ('취소', '반품')) AS completed,
         SUM(o.od_status IN ('취소', '반품')) AS cancelled,
         SUM(
           IFNULL(k.rx, 0) = 0
           AND IFNULL(k.gen, 0) = 1
           AND o.od_status = '주문'
           AND NOT ${delivered}
         ) AS general_waiting,
         SUM(
           IFNULL(k.rx, 0) = 0
           AND IFNULL(k.gen, 0) = 1
           AND ${delivered}
           AND o.od_status NOT IN ('취소', '반품')
         ) AS general_completed,
         SUM(
           IFNULL(k.rx, 0) = 1
           AND o.od_status NOT IN ('취소', '반품', '주문')
           AND NOT ${delivered}
         ) AS open_prescription,
         SUM(
           IFNULL(k.rx, 0) = 0
           AND o.od_status NOT IN ('취소', '반품', '주문')
           AND NOT ${delivered}
         ) AS open_general
       FROM bomiora_shop_order o
       LEFT JOIN (
         SELECT c.od_id,
                MAX(
                  CASE
                    WHEN LOWER(IFNULL(NULLIF(c.ct_kind, ''), IFNULL(i.it_kind, ''))) = 'prescription'
                     AND (c.parent IS NULL OR TRIM(CAST(c.parent AS CHAR)) = '')
                    THEN 1 ELSE 0
                  END
                ) AS rx,
                MAX(
                  CASE
                    WHEN LOWER(IFNULL(NULLIF(c.ct_kind, ''), IFNULL(i.it_kind, ''))) = 'general'
                     AND (c.parent IS NULL OR TRIM(CAST(c.parent AS CHAR)) = '')
                    THEN 1 ELSE 0
                  END
                ) AS gen
           FROM bomiora_shop_cart c
           LEFT JOIN bomiora_shop_item_new i ON i.it_id = c.it_id
          GROUP BY c.od_id
       ) k ON k.od_id = o.od_id
       LEFT JOIN (
         SELECT h.od_id,
                MAX(
                  CASE
                    WHEN h.hp_9 = 'prescription'
                     AND h.hp_10 = 'completion'
                     AND h.hp_mdatetime IS NOT NULL
                     AND h.hp_mdatetime <> '0000-00-00 00:00:00'
                    THEN 1 ELSE 0
                  END
                ) AS done,
                MAX(CASE WHEN h.hp_9 = 'prescription' THEN 1 ELSE 0 END) AS rx
           FROM bomiora_shop_health_profiles_cart h
          WHERE h.mb_id = ?
          GROUP BY h.od_id
       ) c ON c.od_id = o.od_id
      WHERE o.mb_id = ?`,
      [memberId, memberId]
    );
    const row = rows[0] || {};
    const num = (key) => Number(row[key] || 0);
    const paid = num('paid');
    const consultationDone = num('consultation_done');
    const preparing = num('preparing');
    const delivering = num('delivering');
    const paymentWaiting = num('payment_waiting');
    const completed = num('completed');
    return {
      payment_waiting: paymentWaiting,
      paid,
      consultation_done: consultationDone,
      preparing,
      delivering,
      completed,
      cancelled: num('cancelled'),
      general_waiting: num('general_waiting'),
      general_completed: num('general_completed'),
      // 진행중(취소·결제대기·배송완료 제외) — 탭 배지용
      open_prescription: num('open_prescription'),
      open_general: num('open_general'),
      // 마이페이지: 처방+일반 포함(취소·반품만 제외한 넓게 본 건수)
      open: paymentWaiting +
        paid +
        consultationDone +
        preparing +
        delivering +
        completed,
    };
  }

  _emptyStatusCounts() {
    return {
      payment_waiting: 0,
      paid: 0,
      consultation_done: 0,
      preparing: 0,
      delivering: 0,
      completed: 0,
      cancelled: 0,
      general_waiting: 0,
      general_completed: 0,
      open_prescription: 0,
      open_general: 0,
      open: 0,
    };
  }

  async _countOrders(whereSql, whereParams) {
    const [countRows] = await pool.query(
      `SELECT COUNT(*) AS total FROM bomiora_shop_order WHERE ${whereSql}`,
      whereParams
    );
    return Number(countRows[0]?.total || 0);
  }

  /** 처방 이력: hp_9 = 'prescription' 1건이라도 있으면 있음 (웹 `shop.lib.php` 기준). */
  async hasPrescriptionShippedOrCompleted(mbId) {
    const id = String(mbId || '').trim();
    if (!id) return false;
    // 본서버 일부 행은 hp_9가 비어 있음 → 문진/예약 행 존재만으로도 처방 이력으로 본다.
    const [hpRows] = await pool.query(
      `SELECT 1
         FROM bomiora_shop_health_profiles_cart
        WHERE mb_id = ?
        LIMIT 1`,
      [id]
    );
    if (hpRows.length > 0) return true;

    const [cartRows] = await pool.query(
      `SELECT 1
         FROM bomiora_shop_cart c
         INNER JOIN bomiora_shop_order o ON o.od_id = c.od_id
        WHERE o.mb_id = ?
          AND LOWER(TRIM(CAST(IFNULL(c.ct_kind, '') AS CHAR))) = 'prescription'
          AND o.od_status IN ('입금', '준비', '배송', '완료')
        LIMIT 1`,
      [id]
    );
    return cartRows.length > 0;
  }

  async getOrderDetail(odId, mbId) {
    const [rows] = await pool.query(
      `SELECT od_id, mb_id, od_name, od_email, od_tel, od_hp,
              od_zip1, od_zip2, od_addr1, od_addr2, od_addr3, od_addr_jibeon,
              od_b_name, od_b_tel, od_b_hp, od_b_zip1, od_b_zip2, od_b_addr1, od_b_addr2, od_b_addr3, od_b_addr_jibeon,
              od_memo, od_status, od_cart_count, od_cart_price, od_cart_coupon,
              od_send_cost, od_send_cost2, od_send_coupon, od_receipt_price, od_cancel_price, od_receipt_point, od_coupon, od_misu,
              od_settle_case, od_bank_account, od_deposit_name, od_delivery_company, od_invoice,
              od_pg, od_tno, od_app_no, od_test, od_other_pay_type,
              CASE
                WHEN od_status IN ('취소', '반품') THEN od_shop_memo
                ELSE NULL
              END AS od_shop_memo,
              CASE
                WHEN od_status IN ('취소', '반품') THEN od_mod_history
                ELSE NULL
              END AS od_mod_history,
              NULLIF(od_time, '0000-00-00 00:00:00') AS od_time,
              NULLIF(od_invoice_time, '0000-00-00 00:00:00') AS od_invoice_time,
              NULLIF(od_receipt_time, '0000-00-00 00:00:00') AS od_receipt_time,
              delivery_completed, admin_completed,
              NULLIF(auto_confirm_at, '0000-00-00 00:00:00') AS auto_confirm_at
       FROM bomiora_shop_order
       WHERE od_id = ? AND mb_id = ?
       LIMIT 1`,
      [odId, mbId]
    );
    return rows.length ? rows[0] : null;
  }

  async findById(odId) {
    const [rows] = await pool.query('SELECT * FROM bomiora_shop_order WHERE od_id = ? LIMIT 1', [odId]);
    return rows.length ? rows[0] : null;
  }

  async updateOrder(odId, fields) {
    const sets = [];
    const values = [];
    Object.entries(fields).forEach(([key, value]) => {
      sets.push(`${key} = ?`);
      values.push(value);
    });
    if (!sets.length) return;
    values.push(odId);
    await pool.query(`UPDATE bomiora_shop_order SET ${sets.join(', ')} WHERE od_id = ?`, values);
  }

  async cancelHealthProfilesForOrder(connection, { mbId, odId }) {
    const memberId = String(mbId || '').trim();
    const orderId = String(odId || '').replace(/,/g, '').replace(/\s/g, '').trim();
    if (!memberId || !orderId) return;
    const q = connection || pool;
    await q.query(
      `UPDATE bomiora_shop_health_profiles_cart
          SET hp_status = '취소', hp_mdatetime = NOW()
        WHERE mb_id = ?
          AND REPLACE(REPLACE(CAST(od_id AS CHAR), ',', ''), ' ', '') = ?
          AND hp_status <> '취소'`,
      [memberId, orderId]
    );
  }

  /**
   * 주문 취소와 그 주문 쿠폰 해제를 한 트랜잭션으로 처리한다.
   * 쿠폰 해제가 실패하면 주문 상태도 롤백된다.
   */
  async cancelOrderReleasingCoupons(odId, mbId, fields) {
    const sets = [];
    const values = [];
    Object.entries(fields).forEach(([key, value]) => {
      sets.push(`${key} = ?`);
      values.push(value);
    });
    if (!sets.length) return;
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      values.push(odId);
      const [updated] = await connection.query(
        `UPDATE bomiora_shop_order SET ${sets.join(', ')} WHERE od_id = ? AND od_status <> '취소'`,
        values
      );
      if (!updated || Number(updated.affectedRows) < 1) {
        await connection.rollback();
        const err = new Error('이미 취소된 주문입니다.');
        err.code = 'ORDER_ALREADY_CANCELLED';
        throw err;
      }
      await couponRepository.releaseCouponsForOrder(connection, { mbId, odId });
      await this.cancelHealthProfilesForOrder(connection, { mbId, odId });
      await pointRepository.restoreCancelledOrderPoint(connection, {
        mbId,
        odId,
        content: `주문번호 ${String(odId).trim()} 본인 취소`,
        relAction: '본인취소',
      });
      await connection.commit();
      pointRepository.invalidateMemberPoint(mbId);
    } catch (error) {
      try {
        await connection.rollback();
      } catch (_) {}
      throw error;
    } finally {
      connection.release();
    }
  }

  async getItemImagesByItIds(itIds) {
    if (!itIds.length) return [];
    const placeholders = itIds.map(() => '?').join(', ');
    const [rows] = await pool.query(
      `SELECT it_id, it_img1 FROM bomiora_shop_item_new WHERE it_id IN (${placeholders})`,
      itIds
    );
    return rows;
  }

  async getReservation(mbId, odId) {
    const [rows] = await pool.query(
      `SELECT DATE_FORMAT(hp_rsvt_date, '%Y-%m-%d') AS hp_rsvt_date, hp_rsvt_stime, hp_rsvt_etime
       FROM bomiora_shop_health_profiles_cart
       WHERE mb_id = ? AND od_id = ?
       ORDER BY hp_no DESC
       LIMIT 1`,
      [mbId, odId]
    );
    return rows.length ? rows[0] : null;
  }

  /**
   * 주문 상세용: 비대면/상담완료 + 예약정보를 한 번에 조회
   * KCP 결제 전 임시 od_id 로 저장된 행이 있으면 주문 상품(it_id)으로 찾아 재연결
   */
  async getHealthAndReservation(mbId, odId) {
    const odIdStr = String(odId ?? '').replace(/[^0-9]/g, '').trim();
    let [rows] = await pool.query(
      `SELECT hp_no, hp_9, hp_10, hp_mdatetime,
              DATE_FORMAT(hp_rsvt_date, '%Y-%m-%d') AS hp_rsvt_date, hp_rsvt_stime, hp_rsvt_etime
         FROM bomiora_shop_health_profiles_cart
        WHERE mb_id = ? AND od_id = ?
        ORDER BY hp_no DESC
        LIMIT 8`,
      [mbId, odIdStr]
    );

    // 결제 확정 od_id 미연결(임시 od_id 잔존) 보정
    if (!rows.length && odIdStr) {
      const [cartItems] = await pool.query(
        `SELECT DISTINCT it_id
           FROM bomiora_shop_cart
          WHERE mb_id = ? AND od_id = ?`,
        [mbId, odIdStr]
      );
      const itIds = (Array.isArray(cartItems) ? cartItems : [])
        .map((row) => String(row.it_id ?? '').trim())
        .filter(Boolean);

      if (itIds.length) {
        const placeholders = itIds.map(() => '?').join(', ');
        const [orphans] = await pool.query(
          `SELECT hp_no, hp_9, hp_10, hp_mdatetime,
              DATE_FORMAT(hp_rsvt_date, '%Y-%m-%d') AS hp_rsvt_date, hp_rsvt_stime, hp_rsvt_etime
             FROM bomiora_shop_health_profiles_cart h
            WHERE h.mb_id = ?
              AND h.it_id IN (${placeholders})
              AND h.hp_rsvt_date IS NOT NULL
              AND CAST(h.hp_rsvt_date AS CHAR) NOT IN ('', '0000-00-00')
              AND (
                h.od_id IS NULL OR h.od_id = '' OR h.od_id = '0'
                OR REPLACE(REPLACE(CAST(h.od_id AS CHAR), ',', ''), ' ', '') NOT IN (
                  SELECT o.od_id FROM bomiora_shop_order o WHERE o.mb_id = ?
                )
              )
              AND EXISTS (
                SELECT 1
                  FROM bomiora_shop_order ord
                 WHERE ord.mb_id = ?
                   AND ord.od_id = ?
                   AND NULLIF(ord.od_time, '0000-00-00 00:00:00') IS NOT NULL
                   AND h.hp_wdatetime < DATE_ADD(DATE(ord.od_time), INTERVAL 2 DAY)
                   AND h.hp_wdatetime >= LEAST(
                         DATE(ord.od_time),
                         DATE_SUB(ord.od_time, INTERVAL 24 HOUR)
                       )
              )
            ORDER BY h.hp_no DESC`,
          [mbId, ...itIds, mbId, mbId, odIdStr]
        );

        if (Array.isArray(orphans) && orphans.length) {
          const healNos = orphans.map((row) => Number(row.hp_no)).filter((n) => n > 0);
          if (healNos.length) {
            const healPlaceholders = healNos.map(() => '?').join(', ');
            await pool.query(
              `UPDATE bomiora_shop_health_profiles_cart
                  SET od_id = ?, hp_mdatetime = NOW()
                WHERE mb_id = ?
                  AND hp_no IN (${healPlaceholders})`,
              [odIdStr, mbId, ...healNos]
            );
          }
          rows = orphans;
        }
      }
    }

    const isPrescriptionOrder = rows.length > 0;
    let isConsultationDone = false;
    for (const row of rows) {
      const hp9 = String(row.hp_9 || '').trim();
      const hp10 = String(row.hp_10 || '').trim();
      const md = row.hp_mdatetime;
      const hasMd =
        md != null &&
        String(md) !== '' &&
        String(md) !== '0000-00-00 00:00:00';
      if (hp9 === 'prescription' && hp10 === 'completion' && hasMd) {
        isConsultationDone = true;
        break;
      }
    }

    const top = rows[0] || null;
    return {
      isPrescriptionOrder,
      isConsultationDone,
      reservation: top
        ? {
            hp_rsvt_date: top.hp_rsvt_date,
            hp_rsvt_stime: top.hp_rsvt_stime,
            hp_rsvt_etime: top.hp_rsvt_etime,
          }
        : null,
    };
  }

  /**
   * 비대면(건강문진) 주문 여부 + 상담완료 여부.
   * 상담완료: hp_9=prescription, hp_10=completion, hp_mdatetime 존재
   * (diagnosis2_list_update.php 처방 저장 규칙과 동일)
   */
  async getHealthProfileFlagsByOdIds(mbId, odIds) {
    if (!odIds.length) return {};
    const placeholders = odIds.map(() => '?').join(', ');
    const [rows] = await pool.query(
      `SELECT h.od_id,
              1 AS is_telemedicine,
              MAX(CASE
                    WHEN h.hp_9 = 'prescription'
                     AND h.hp_10 = 'completion'
                     AND h.hp_mdatetime IS NOT NULL
                     AND h.hp_mdatetime <> '0000-00-00 00:00:00'
                    THEN 1 ELSE 0
                  END) AS is_consultation_done,
              SUBSTRING_INDEX(GROUP_CONCAT(
                CASE
                  WHEN h.hp_rsvt_date IS NULL
                    OR CAST(h.hp_rsvt_date AS CHAR) IN ('', '0000-00-00', '0000-00-00 00:00:00')
                  THEN NULL
                  ELSE DATE_FORMAT(h.hp_rsvt_date, '%Y-%m-%d')
                END
                ORDER BY h.hp_no DESC SEPARATOR ','
              ), ',', 1) AS hp_rsvt_date,
              SUBSTRING_INDEX(GROUP_CONCAT(
                NULLIF(TRIM(CAST(h.hp_rsvt_stime AS CHAR)), '')
                ORDER BY h.hp_no DESC SEPARATOR ','
              ), ',', 1) AS hp_rsvt_stime,
              SUBSTRING_INDEX(GROUP_CONCAT(
                NULLIF(TRIM(CAST(h.hp_rsvt_etime AS CHAR)), '')
                ORDER BY h.hp_no DESC SEPARATOR ','
              ), ',', 1) AS hp_rsvt_etime
       FROM bomiora_shop_health_profiles_cart h
       WHERE h.mb_id = ? AND h.od_id IN (${placeholders})
       GROUP BY h.od_id`,
      [mbId, ...odIds]
    );
    const map = {};
    rows.forEach((row) => {
      map[String(row.od_id)] = {
        isPrescriptionOrder: Number(row.is_telemedicine || 0) === 1,
        isConsultationDone: Number(row.is_consultation_done || 0) === 1,
        hp_rsvt_date: row.hp_rsvt_date || null,
        hp_rsvt_stime: row.hp_rsvt_stime || null,
        hp_rsvt_etime: row.hp_rsvt_etime || null,
      };
    });
    return map;
  }

  /**
   * 결제 직후 예약 행의 od_id 가 아직 최종 주문번호가 아니면 목록에 예약시간이 빠진다.
   * 같은 상품이고, 주문일 다음날 23:59까지 저장된 미연결 예약만 붙인다.
   */
  async fillMissingReservationFlags(mbId, healthFlags, cartsByOrder, orderTimesByOdId) {
    const missing = Object.keys(orderTimesByOdId).filter((odId) => {
      const flags = healthFlags[odId];
      const date = String(flags?.hp_rsvt_date || '').trim();
      const stime = String(flags?.hp_rsvt_stime || '').trim();
      const etime = String(flags?.hp_rsvt_etime || '').trim();
      const dateOk = date && date !== '0000-00-00';
      return !dateOk && !stime && !etime;
    });
    if (!missing.length) return;

    const itToOdIds = new Map();
    const itIds = [];
    for (const odId of missing) {
      const ids = [...new Set(
        (cartsByOrder[odId] || [])
          .map((c) => String(c.it_id ?? '').trim())
          .filter(Boolean)
      )];
      for (const itId of ids) {
        if (!itToOdIds.has(itId)) {
          itToOdIds.set(itId, []);
          itIds.push(itId);
        }
        itToOdIds.get(itId).push(odId);
      }
    }
    if (!itIds.length) return;

    const placeholders = itIds.map(() => '?').join(', ');
    const [rows] = await pool.query(
      `SELECT hp_no, it_id, hp_9, hp_10, hp_mdatetime, hp_wdatetime,
              DATE_FORMAT(hp_rsvt_date, '%Y-%m-%d') AS hp_rsvt_date,
              hp_rsvt_stime, hp_rsvt_etime
         FROM bomiora_shop_health_profiles_cart
        WHERE mb_id = ?
          AND it_id IN (${placeholders})
          AND (
            (hp_rsvt_date IS NOT NULL AND CAST(hp_rsvt_date AS CHAR) NOT IN ('', '0000-00-00', '0000-00-00 00:00:00'))
            OR NULLIF(TRIM(CAST(hp_rsvt_stime AS CHAR)), '') IS NOT NULL
            OR NULLIF(TRIM(CAST(hp_rsvt_etime AS CHAR)), '') IS NOT NULL
          )
          AND (
            od_id IS NULL OR od_id = '' OR od_id = '0'
            OR REPLACE(REPLACE(CAST(od_id AS CHAR), ',', ''), ' ', '') NOT IN (
              SELECT o.od_id FROM bomiora_shop_order o WHERE o.mb_id = ?
            )
          )
        ORDER BY hp_no DESC`,
      [mbId, ...itIds, mbId]
    );

    const savedByNextDayEnd = (orderTime, profileTime) => {
      const order = orderTime instanceof Date ? orderTime : new Date(orderTime);
      const profile = profileTime instanceof Date ? profileTime : new Date(profileTime);
      if (Number.isNaN(order.getTime()) || Number.isNaN(profile.getTime())) return false;
      const kst = new Date(order.getTime() + 9 * 3600 * 1000);
      const y = kst.getUTCFullYear();
      const m = kst.getUTCMonth();
      const day = kst.getUTCDate();
      const end = Date.UTC(y, m, day + 1, 23, 59, 59, 999) - 9 * 3600 * 1000;
      const dayStart = Date.UTC(y, m, day, 0, 0, 0, 0) - 9 * 3600 * 1000;
      const start = Math.min(dayStart, order.getTime() - 24 * 3600 * 1000);
      const at = profile.getTime();
      return at >= start && at <= end;
    };

    const takenOrders = new Set();
    const linkByOrder = new Map();
    for (const row of Array.isArray(rows) ? rows : []) {
      const itId = String(row.it_id ?? '').trim();
      const owners = (itToOdIds.get(itId) || []).filter((odId) => !takenOrders.has(odId));
      let best = null;
      for (const odId of owners) {
        if (!savedByNextDayEnd(orderTimesByOdId[odId], row.hp_wdatetime)) continue;
        const gap = Math.abs(
          (orderTimesByOdId[odId] instanceof Date
            ? orderTimesByOdId[odId].getTime()
            : new Date(orderTimesByOdId[odId]).getTime()) - (
            row.hp_wdatetime instanceof Date
              ? row.hp_wdatetime.getTime()
              : new Date(row.hp_wdatetime).getTime()
          )
        );
        if (!best || gap < best.gap) best = { odId, gap };
      }
      if (!best) continue;
      takenOrders.add(best.odId);
      const prev = healthFlags[best.odId] || {};
      const hp9 = String(row.hp_9 || '').trim();
      const hp10 = String(row.hp_10 || '').trim();
      const md = row.hp_mdatetime;
      const hasMd = md != null && String(md) !== '' && String(md) !== '0000-00-00 00:00:00';
      healthFlags[best.odId] = {
        isPrescriptionOrder: true,
        isConsultationDone:
          prev.isConsultationDone === true ||
          (hp9 === 'prescription' && hp10 === 'completion' && hasMd),
        hp_rsvt_date: row.hp_rsvt_date || null,
        hp_rsvt_stime: row.hp_rsvt_stime || null,
        hp_rsvt_etime: row.hp_rsvt_etime || null,
      };
      linkByOrder.set(best.odId, { itId, hpNo: Number(row.hp_no) });
    }

    for (const [odId, link] of linkByOrder) {
      const hpNos = (Array.isArray(rows) ? rows : [])
        .filter((row) => {
          if (String(row.it_id ?? '').trim() !== link.itId) return false;
          return savedByNextDayEnd(orderTimesByOdId[odId], row.hp_wdatetime);
        })
        .map((row) => Number(row.hp_no))
        .filter((n) => n > 0);
      if (!hpNos.length) continue;
      const healPlaceholders = hpNos.map(() => '?').join(', ');
      await pool.query(
        `UPDATE bomiora_shop_health_profiles_cart
            SET od_id = ?, hp_mdatetime = NOW()
          WHERE mb_id = ?
            AND hp_no IN (${healPlaceholders})`,
        [odId, mbId, ...hpNos]
      );
    }
  }

  /** @deprecated use getHealthProfileFlagsByOdIds — 하위 호환 */
  async getPrescriptionFlagsByOdIds(mbId, odIds) {
    const flags = await this.getHealthProfileFlagsByOdIds(mbId, odIds);
    const map = {};
    Object.keys(flags).forEach((odId) => {
      map[odId] = flags[odId].isPrescriptionOrder === true;
    });
    return map;
  }

  /** 비대면 진료 주문 여부 (health_profiles_cart 존재) */
  async isPrescriptionOrder(mbId, odId) {
    const [rows] = await pool.query(
      `SELECT 1
       FROM bomiora_shop_health_profiles_cart
       WHERE mb_id = ? AND od_id = ?
       LIMIT 1`,
      [mbId, odId]
    );
    return rows.length > 0;
  }

  /** 상담(처방) 완료 여부 */
  async isConsultationDone(mbId, odId) {
    const [rows] = await pool.query(
      `SELECT 1
       FROM bomiora_shop_health_profiles_cart
       WHERE mb_id = ?
         AND od_id = ?
         AND hp_9 = 'prescription'
         AND hp_10 = 'completion'
         AND hp_mdatetime IS NOT NULL
         AND hp_mdatetime <> '0000-00-00 00:00:00'
       LIMIT 1`,
      [mbId, odId]
    );
    return rows.length > 0;
  }

  async getAddressById(mbId, addressId) {
    const [rows] = await pool.query(
      `SELECT ad_id, ad_name, ad_tel, ad_hp, ad_zip1, ad_zip2, ad_addr1, ad_addr2, ad_addr3, ad_jibeon
       FROM bomiora_shop_order_address
       WHERE mb_id = ? AND ad_id = ?
       LIMIT 1`,
      [mbId, addressId]
    );
    return rows.length ? rows[0] : null;
  }

  async updateOrderAddress(odId, mbId, address) {
    const zip = this.splitZipParts(address.ad_zip1, address.ad_zip2);
    const [result] = await pool.query(
      `UPDATE bomiora_shop_order
       SET od_name = ?, od_tel = ?, od_hp = ?, od_zip1 = ?, od_zip2 = ?,
           od_addr1 = ?, od_addr2 = ?, od_addr3 = ?, od_addr_jibeon = ?
       WHERE od_id = ? AND mb_id = ?`,
      [
        address.ad_name || '',
        address.ad_tel || '',
        address.ad_hp || '',
        zip.zip1,
        zip.zip2,
        address.ad_addr1 || '',
        address.ad_addr2 || '',
        address.ad_addr3 || '',
        this.normalizeAddrJibeon(address.ad_jibeon),
        odId,
        mbId
      ]
    );
    return result.affectedRows > 0;
  }

  /** 배송요청사항(od_memo) 변경 */
  async updateOrderMemo(odId, mbId, memo) {
    const [result] = await pool.query(
      `UPDATE bomiora_shop_order
       SET od_memo = ?
       WHERE od_id = ? AND mb_id = ?`,
      [String(memo ?? ''), odId, mbId]
    );
    return result.affectedRows > 0;
  }

  /**
   * 배송지 변경을 위한 모든 유효성 검사 및 업데이트를 원자적으로 수행 (속도 최적화)
   * @returns {Promise<{success: boolean, error?: string}>}
   */
  async validateAndChangeAddress(odId, mbId, addressId) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      // 1. 주문 정보 및 상담 완료 여부 동시 조회 (Lock)
      const [orderRows] = await conn.query(
        `SELECT o.od_id, o.mb_id, o.od_status,
                (SELECT 1 FROM bomiora_shop_health_profiles_cart h
                 WHERE h.mb_id = o.mb_id AND h.od_id = o.od_id
                   AND h.hp_9 = 'prescription' AND h.hp_10 = 'completion'
                   AND h.hp_mdatetime IS NOT NULL AND h.hp_mdatetime <> '0000-00-00 00:00:00'
                 LIMIT 1) AS is_consultation_done
         FROM bomiora_shop_order o
         WHERE o.od_id = ? AND o.mb_id = ?
         LIMIT 1 FOR UPDATE`,
        [odId, mbId]
      );

      if (!orderRows.length) {
        return { success: false, error: '주문을 찾을 수 없습니다.' };
      }

      const order = orderRows[0];
      const odStatus = this.bufferToString(order.od_status).trim();

      if (!['주문', '입금', '준비'].includes(odStatus)) {
        return { success: false, error: '배송지는 결제대기/배송준비 상태에서만 변경할 수 있습니다.' };
      }
      if (order.is_consultation_done) {
        return { success: false, error: '처방 주문은 배송지 변경이 불가능합니다.' };
      }

      // 2. 새 주소 정보 조회
      const [addrRows] = await conn.query(
        `SELECT ad_name, ad_tel, ad_hp, ad_zip1, ad_zip2, ad_addr1, ad_addr2, ad_addr3, ad_jibeon
         FROM bomiora_shop_order_address
         WHERE mb_id = ? AND ad_id = ?
         LIMIT 1`,
        [mbId, addressId]
      );

      if (!addrRows.length) {
        return { success: false, error: '선택한 배송지를 찾을 수 없습니다.' };
      }

      const addr = addrRows[0];

      // 3. 주문 주소 업데이트 (addr1=기본, addr2=상세, zip 3+2, jibeon=R|N)
      const zip = this.splitZipParts(addr.ad_zip1, addr.ad_zip2);
      await conn.query(
        `UPDATE bomiora_shop_order
         SET od_name = ?, od_tel = ?, od_hp = ?, od_zip1 = ?, od_zip2 = ?,
             od_addr1 = ?, od_addr2 = ?, od_addr3 = ?, od_addr_jibeon = ?,
             od_b_name = ?, od_b_tel = ?, od_b_hp = ?, od_b_zip1 = ?, od_b_zip2 = ?,
             od_b_addr1 = ?, od_b_addr2 = ?, od_b_addr3 = ?, od_b_addr_jibeon = ?
         WHERE od_id = ? AND mb_id = ?`,
        [
          this.bufferToString(addr.ad_name) || '',
          this.bufferToString(addr.ad_tel) || '',
          this.bufferToString(addr.ad_hp) || '',
          zip.zip1,
          zip.zip2,
          this.bufferToString(addr.ad_addr1) || '',
          this.bufferToString(addr.ad_addr2) || '',
          this.bufferToString(addr.ad_addr3) || '',
          this.normalizeAddrJibeon(addr.ad_jibeon),
          this.bufferToString(addr.ad_name) || '',
          this.bufferToString(addr.ad_tel) || '',
          this.bufferToString(addr.ad_hp) || '',
          zip.zip1,
          zip.zip2,
          this.bufferToString(addr.ad_addr1) || '',
          this.bufferToString(addr.ad_addr2) || '',
          this.bufferToString(addr.ad_addr3) || '',
          this.normalizeAddrJibeon(addr.ad_jibeon),
          odId,
          mbId
        ]
      );

      await conn.commit();
      return { success: true };
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  }

  /**
   * 배송요청사항 변경을 위한 유효성 검사 및 업데이트를 통합 수행 (속도 최적화)
   * @returns {Promise<{success: boolean, error?: string}>}
   */
  async validateAndUpdateOrderMemo(odId, mbId, memo) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const [orderRows] = await conn.query(
        `SELECT o.od_id, o.mb_id, o.od_status,
                (SELECT 1 FROM bomiora_shop_health_profiles_cart h
                 WHERE h.mb_id = o.mb_id AND h.od_id = o.od_id
                   AND h.hp_9 = 'prescription' AND h.hp_10 = 'completion'
                   AND h.hp_mdatetime IS NOT NULL AND h.hp_mdatetime <> '0000-00-00 00:00:00'
                 LIMIT 1) AS is_consultation_done
         FROM bomiora_shop_order o
         WHERE o.od_id = ? AND o.mb_id = ?
         LIMIT 1 FOR UPDATE`,
        [odId, mbId]
      );

      if (!orderRows.length) {
        return { success: false, error: '주문을 찾을 수 없습니다.' };
      }

      const order = orderRows[0];
      const odStatus = this.bufferToString(order.od_status).trim();

      if (!['주문', '입금', '준비'].includes(odStatus)) {
        return { success: false, error: '배송요청사항은 결제대기/배송준비 상태에서만 변경할 수 있습니다.' };
      }
      if (order.is_consultation_done) {
        return { success: false, error: '처방 주문은 배송요청사항 변경이 불가능합니다.' };
      }

      await conn.query(
        'UPDATE bomiora_shop_order SET od_memo = ? WHERE od_id = ? AND mb_id = ?',
        [String(memo ?? ''), odId, mbId]
      );

      await conn.commit();
      return { success: true };
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  }

  _addMinutes(hhmm, minutes) {
    const m = String(hhmm || '').trim().match(/^(\d{1,2}):(\d{2})/);
    if (!m) return String(hhmm || '').trim();
    let hour = Number(m[1]);
    let minute = Number(m[2]) + Number(minutes || 0);
    if (minute >= 60) {
      hour += Math.floor(minute / 60);
      minute %= 60;
    }
    hour = ((hour % 24) + 24) % 24;
    return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  }

  async _reservationRelayMinutes() {
    try {
      const [rows] = await pool.query(
        'SELECT de_rsvt_grelay_time FROM bomiora_shop_default LIMIT 1'
      );
      const raw = rows?.[0]?.de_rsvt_grelay_time;
      const n = raw != null ? Number(raw) : NaN;
      return Number.isFinite(n) && n > 0 ? n : 30;
    } catch (_) {
      return 30;
    }
  }

  async updateReservation(mbId, odId, date, time, endTime) {
    const odIdStr = String(odId ?? '').replace(/[^0-9]/g, '').trim();
    const start = String(time || '').trim();
    const givenEnd = String(endTime || '').trim();
    let resolvedEnd = /^\d{1,2}:\d{2}$/.test(givenEnd)
      ? givenEnd.length === 4
        ? `0${givenEnd}`
        : givenEnd
      : '';
    if (!resolvedEnd) {
      resolvedEnd = this._addMinutes(start, await this._reservationRelayMinutes());
    }
    const [result] = await pool.query(
      `UPDATE bomiora_shop_health_profiles_cart
       SET hp_rsvt_date = ?, hp_rsvt_stime = ?, hp_rsvt_etime = ?, hp_mdatetime = NOW()
       WHERE mb_id = ?
         AND REPLACE(REPLACE(CAST(od_id AS CHAR), ',', ''), ' ', '') = ?`,
      [date, start, resolvedEnd, mbId, odIdStr]
    );
    return result.affectedRows > 0;
  }

  /**
   * 고객 수령확인 (웹 mypage/order_completion.php 와 동일)
   * @returns {{ already: boolean, auto: boolean, order: object }}
   */
  async confirmOrderReceipt(odId, mbId, options = {}) {
    const actorId = String(options.actorId || mbId || '').trim() || mbId;
    const clientIp = String(options.clientIp || '').trim();
    const conn = await pool.getConnection();

    try {
      await conn.beginTransaction();

      const [orderRows] = await conn.query(
        `SELECT od_id, mb_id, od_status, delivery_completed, auto_confirm_at, admin_completed
         FROM bomiora_shop_order
         WHERE od_id = ? AND mb_id = ?
         LIMIT 1
         FOR UPDATE`,
        [odId, mbId]
      );
      if (!orderRows.length) {
        const err = new Error('주문을 찾을 수 없습니다.');
        err.statusCode = 404;
        throw err;
      }

      const order = orderRows[0];
      const odStatus = this.bufferToString(order.od_status).trim();
      const deliveryCompleted = Number(order.delivery_completed || 0) === 1;

      if (deliveryCompleted || odStatus === '완료') {
        await conn.commit();
        return {
          already: true,
          auto: false,
          order,
          point: null,
        };
      }

      // 앱 수령확인 버튼은 배송중일 때만 노출. DB 표기는 '배송' 또는 '배송중'
      const confirmableStatuses = ['배송', '배송중'];
      if (!confirmableStatuses.includes(odStatus)) {
        const err = new Error(
          `수령확인할 수 없는 주문 상태입니다. (현재: ${odStatus || '알 수 없음'})`
        );
        err.statusCode = 400;
        err.code = 'INVALID_STATUS';
        throw err;
      }

      const autoAt = order.auto_confirm_at;
      const autoExpired =
        autoAt != null &&
        String(autoAt) !== '' &&
        String(autoAt) !== '0000-00-00 00:00:00' &&
        new Date(autoAt).getTime() <= Date.now();

      // 자동확정 기한 경과: 웹과 같이 자동 처리 후 안내
      if (autoExpired) {
        await conn.query(
          `UPDATE bomiora_shop_order
           SET delivery_completed = 1,
               delivery_completed_at = COALESCE(NULLIF(auto_confirm_at, '0000-00-00 00:00:00'), NOW()),
               od_status = '완료',
               auto_confirm_at = NULL
           WHERE od_id = ? AND mb_id = ?`,
          [odId, mbId]
        );
        await conn.query(
          `UPDATE bomiora_shop_cart
           SET ct_status = '완료'
           WHERE od_id = ? AND mb_id = ?`,
          [odId, mbId]
        );

        let pointResult = null;
        try {
          pointResult = await pointRepository.grantOrderReceiptPoint({
            mbId,
            odId,
            conn,
          });
        } catch (e) {
          console.error(
            '[Order] 자동수령확정 포인트 적립 실패:',
            e?.message || e
          );
        }

        await conn.commit();
        this._notifyReceiptPoint(mbId, pointResult);
        return {
          auto: true,
          already: false,
          point: pointResult,
          order: {
            od_id: odId,
            od_status: '완료',
            delivery_completed: 1,
          },
        };
      }

      const [cartRows] = await conn.query(
        `SELECT ct_id, it_id, io_id, io_type, ct_qty, ct_stock_use, ct_point_use, ct_point, ct_history
         FROM bomiora_shop_cart
         WHERE od_id = ? AND mb_id = ?
         ORDER BY ct_id ASC
         FOR UPDATE`,
        [odId, mbId]
      );

      const now = this._formatLocalDateTime(new Date());
      const itIds = [];

      for (const ct of cartRows) {
        let stockUse = Number(ct.ct_stock_use || 0);
        const qty = Number(ct.ct_qty || 0);
        const ioId = ct.io_id != null ? String(ct.io_id).trim() : '';
        const ioType = ct.io_type != null ? Number(ct.io_type) : 0;

        // 재고 미차감이면 완료 시점에 차감 (웹 order_completion.php)
        if (!stockUse && qty > 0) {
          stockUse = 1;
          if (ioId) {
            await conn.query(
              `UPDATE bomiora_shop_item_option
               SET io_stock_qty = io_stock_qty - ?
               WHERE it_id = ? AND io_id = ? AND io_type = ?`,
              [qty, ct.it_id, ioId, ioType]
            );
          } else {
            await conn.query(
              `UPDATE bomiora_shop_item_new
               SET it_stock_qty = it_stock_qty - ?
               WHERE it_id = ?`,
              [qty, ct.it_id]
            );
          }
        }

        // 웹: 이미 지급된 배송포인트 플래그 정리 (포인트 원장 삭제는 생략 — 수령확정 시 차감 부작용 방지)
        const pointUse = Number(ct.ct_point_use || 0);
        const historyLine = `\n완료|${actorId}|${now}|${clientIp}`;

        await conn.query(
          `UPDATE bomiora_shop_cart
           SET ct_point_use = ?,
               ct_stock_use = ?,
               ct_status = '완료',
               ct_history = CONCAT(IFNULL(ct_history, ''), ?)
           WHERE od_id = ? AND ct_id = ?`,
          [pointUse, stockUse, historyLine, odId, ct.ct_id]
        );

        if (ct.it_id) itIds.push(String(ct.it_id));
      }

      const uniqueItIds = [...new Set(itIds)];
      for (const itId of uniqueItIds) {
        const [sumRows] = await conn.query(
          `SELECT COALESCE(SUM(ct_qty), 0) AS sum_qty
           FROM bomiora_shop_cart
           WHERE it_id = ? AND ct_status = '완료'`,
          [itId]
        );
        const sumQty = Number(sumRows[0]?.sum_qty || 0);
        await conn.query(
          `UPDATE bomiora_shop_item_new SET it_sum_qty = ? WHERE it_id = ?`,
          [sumQty, itId]
        );

        // health_profiles_cart.ct_status 컬럼이 없는 환경도 있어 실패는 무시
        try {
          await conn.query(
            `UPDATE bomiora_shop_health_profiles_cart
             SET ct_status = '완료'
             WHERE od_id = ? AND it_id = ?`,
            [odId, itId]
          );
        } catch (_) {
          /* optional column */
        }
      }

      await conn.query(
        `UPDATE bomiora_shop_order
         SET od_status = '완료',
             delivery_completed = 1,
             delivery_completed_at = NOW(),
             auto_confirm_at = NULL
         WHERE od_id = ? AND mb_id = ?`,
        [odId, mbId]
      );

      let pointResult = null;
      try {
        pointResult = await pointRepository.grantOrderReceiptPoint({
          mbId,
          odId,
          conn,
        });
      } catch (e) {
        console.error('[Order] 수령확인 포인트 적립 실패:', e?.message || e);
      }

      await conn.commit();
      this._notifyReceiptPoint(mbId, pointResult);
      return {
        auto: false,
        already: false,
        point: pointResult,
        order: {
          od_id: odId,
          od_status: '완료',
          delivery_completed: 1,
        },
      };
    } catch (error) {
      try {
        await conn.rollback();
      } catch (_) {
        /* ignore */
      }
      throw error;
    } finally {
      conn.release();
    }
  }

  /** 자동 수령확정 대상 일괄 처리 (크론/배치) */
  async processDueAutoConfirms(limit = 100) {
    const [rows] = await pool.query(
      `SELECT od_id, mb_id
       FROM bomiora_shop_order
       WHERE (delivery_completed IS NULL OR delivery_completed = 0)
         AND od_status IN ('배송', '완료')
         AND auto_confirm_at IS NOT NULL
         AND auto_confirm_at <> '0000-00-00 00:00:00'
         AND auto_confirm_at <= NOW()
       ORDER BY auto_confirm_at ASC
       LIMIT ?`,
      [Number(limit) || 100]
    );

    const results = { processed: 0, failed: 0, odIds: [] };
    for (const row of rows) {
      const odId = String(row.od_id);
      const mbId = String(row.mb_id || '').trim();
      try {
        const conn = await pool.getConnection();
        try {
          await conn.beginTransaction();
          await conn.query(
            `UPDATE bomiora_shop_order
             SET delivery_completed = 1,
                 delivery_completed_at = COALESCE(NULLIF(auto_confirm_at, '0000-00-00 00:00:00'), NOW()),
                 od_status = '완료',
                 auto_confirm_at = NULL
             WHERE od_id = ? AND mb_id = ?
               AND (delivery_completed IS NULL OR delivery_completed = 0)`,
            [odId, mbId]
          );
          await conn.query(
            `UPDATE bomiora_shop_cart
             SET ct_status = '완료'
             WHERE od_id = ? AND mb_id = ?`,
            [odId, mbId]
          );
          let pointResult = null;
          try {
            pointResult = await pointRepository.grantOrderReceiptPoint({
              mbId,
              odId,
              conn,
            });
          } catch (e) {
            console.error(
              '[Order] 배치 자동수령 포인트 적립 실패:',
              odId,
              e?.message || e
            );
          }
          await conn.commit();
          this._notifyReceiptPoint(mbId, pointResult);
          results.processed += 1;
          results.odIds.push(odId);
        } catch (e) {
          await conn.rollback();
          results.failed += 1;
        } finally {
          conn.release();
        }
      } catch (_) {
        results.failed += 1;
      }
    }
    return results;
  }

  _formatLocalDateTime(d) {
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`;
  }

  /** `은행/계좌/YYYYMMDDHHmmss` 셋째 칸. 없으면 빈 문자열. */
  depositDeadlineCompact(bankAccount) {
    const raw = this.bufferToString(bankAccount);
    const parts = raw.split('/').map((part) => part.trim()).filter(Boolean);
    if (parts.length < 3) return '';
    const digits = parts[2].replace(/\D/g, '');
    if (digits.length < 12) return '';
    return `${digits.slice(0, 12)}${digits.length >= 14 ? digits.slice(12, 14) : '00'}`;
  }

  kstNowCompact() {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Seoul',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(new Date());
    const pick = (type) => parts.find((part) => part.type === type)?.value || '00';
    const hour = pick('hour') === '24' ? '00' : pick('hour');
    return `${pick('year')}${pick('month')}${pick('day')}${hour}${pick('minute')}${pick('second')}`;
  }

  /**
   * 결제대기(od_status=주문)인데 가상계좌 입금기한이 지난 주문을 취소한다.
   * 입금 통보로 이미 '입금'이 된 행은 WHERE 조건 때문에 건드리지 않는다.
   */
  async cancelExpiredUnpaidDeposits({ mbId = '', odId = '', limit = 100 } = {}) {
    const nowCompact = this.kstNowCompact();
    const params = [];
    let where = `od_status = '주문' AND od_bank_account LIKE '%/%/%'`;
    const memberId = String(mbId || '').trim();
    const orderId = String(odId || '').trim();
    if (memberId) {
      where += ' AND mb_id = ?';
      params.push(memberId);
    }
    if (orderId) {
      where += ' AND od_id = ?';
      params.push(orderId);
    }
    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 200);
    const [rows] = await pool.query(
      `SELECT od_id, mb_id, od_bank_account, od_shop_memo,
              od_receipt_price, od_cart_price, od_send_cost, od_send_cost2,
              od_send_coupon, od_cart_coupon, od_coupon, od_receipt_point
         FROM bomiora_shop_order
        WHERE ${where}
        ORDER BY od_id ASC
        LIMIT ${safeLimit}`,
      params
    );

    const cancelled = [];
    for (const row of rows) {
      const deadline = this.depositDeadlineCompact(row.od_bank_account);
      if (!deadline || deadline >= nowCompact) continue;

      const targetId = String(row.od_id);
      const receipt = Number(row.od_receipt_price) || 0;
      const computed = receipt > 0
        ? receipt
        : (Number(row.od_cart_price) || 0)
          + (Number(row.od_send_cost) || 0)
          + (Number(row.od_send_cost2) || 0)
          - (Number(row.od_send_coupon) || 0)
          - (Number(row.od_cart_coupon) || 0)
          - (Number(row.od_coupon) || 0)
          - (Number(row.od_receipt_point) || 0);
      const cancelPrice = Math.max(0, computed);
      const stamp = formatKstStamp(new Date());
      const line = `(${stamp}) 시스템 자동 취소\n가상계좌 입금기한 초과`;
      const prev = this.bufferToString(row.od_shop_memo).trim();
      const memo = prev ? `${prev}\n${line}` : line;

      const memberId = this.bufferToString(row.mb_id).trim();
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        const [updated] = await connection.query(
          `UPDATE bomiora_shop_order
              SET od_status = '취소',
                  od_cancel_price = ?,
                  status_changed_at = NOW(),
                  od_shop_memo = ?
            WHERE od_id = ?
              AND od_status = '주문'`,
          [cancelPrice, memo, targetId]
        );
        if (!updated || Number(updated.affectedRows) < 1) {
          await connection.rollback();
          continue;
        }
        await connection.query(
          `UPDATE bomiora_shop_cart SET ct_status = '취소' WHERE od_id = ?`,
          [targetId]
        );
        await couponRepository.releaseCouponsForOrder(connection, {
          mbId: memberId,
          odId: targetId,
        });
        await this.cancelHealthProfilesForOrder(connection, {
          mbId: memberId,
          odId: targetId,
        });
        await pointRepository.restoreCancelledOrderPoint(connection, {
          mbId: memberId,
          odId: targetId,
          content: `주문번호 ${targetId} 가상계좌 입금기한 초과 취소`,
          relAction: '입금기한취소',
        });
        await connection.commit();
        pointRepository.invalidateMemberPoint(memberId);
        couponRepository.invalidateMemberCoupons(memberId);
        cancelled.push({
          odId: targetId,
          mbId: memberId,
        });
      } catch (error) {
        try {
          await connection.rollback();
        } catch (_) {}
        console.error('[Order] 입금기한 초과 취소 실패', {
          odId: targetId,
          message: error?.message || error,
        });
      } finally {
        connection.release();
      }
    }
    return cancelled;
  }

  /**
   * 탈퇴 안내 화면용. 결제대기·결제완료·배송준비, 상담완료, 진행 중 예약.
   */
  async countWithdrawProgress(mbId) {
    const memberId = String(mbId || '').trim();
    const empty = {
      paymentWaiting: 0,
      paid: 0,
      preparing: 0,
      consultationDone: 0,
      ongoingReservation: 0,
    };
    if (!memberId) return empty;

    const statuses = await this.countOrderStatuses(memberId);
    const [rows] = await pool.query(
      `SELECT
         COUNT(DISTINCT CASE
           WHEN IFNULL(h.hp_status, '') <> '취소'
            AND (
              IFNULL(h.hp_status, '') = '상담완료'
              OR (
                h.hp_9 = 'prescription'
                AND h.hp_10 = 'completion'
                AND h.hp_mdatetime IS NOT NULL
                AND h.hp_mdatetime <> '0000-00-00 00:00:00'
              )
            )
           THEN IF(TRIM(CAST(h.od_id AS CHAR)) = '', h.hp_no, h.od_id)
         END) AS consultation_done,
         COUNT(DISTINCT CASE
           WHEN IFNULL(h.hp_status, '') NOT IN ('취소', '상담완료')
            AND NOT (
              h.hp_9 = 'prescription'
              AND h.hp_10 = 'completion'
              AND h.hp_mdatetime IS NOT NULL
              AND h.hp_mdatetime <> '0000-00-00 00:00:00'
            )
            AND (
              (
                h.hp_rsvt_date IS NOT NULL
                AND CAST(h.hp_rsvt_date AS CHAR) NOT IN ('', '0000-00-00', '0000-00-00 00:00:00')
              )
              OR IFNULL(h.hp_status, '') IN ('쇼핑', '입금', '준비')
            )
           THEN IF(TRIM(CAST(h.od_id AS CHAR)) = '', h.hp_no, h.od_id)
         END) AS ongoing_reservation
       FROM bomiora_shop_health_profiles_cart h
       WHERE h.mb_id = ?`,
      [memberId]
    );
    const row = rows[0] || {};
    return {
      paymentWaiting: Number(statuses.payment_waiting || 0),
      paid: Number(statuses.paid || 0),
      preparing: Number(statuses.preparing || 0),
      consultationDone: Number(row.consultation_done || 0),
      ongoingReservation: Number(row.ongoing_reservation || 0),
    };
  }

  /** 탈퇴 시 끝나지 않은 예약을 취소하고 사유를 회원탈퇴로 남긴다. */
  async cancelOngoingReservationsForWithdraw(connection, mbId) {
    const memberId = String(mbId || '').trim();
    if (!memberId) return 0;
    const q = connection || pool;
    const [result] = await q.query(
      `UPDATE bomiora_shop_health_profiles_cart
          SET hp_status = '취소',
              hp_output = 'N',
              hp_mdatetime = NOW(),
              hp_memo = CASE
                WHEN TRIM(IFNULL(hp_memo, '')) = '' THEN '회원탈퇴'
                WHEN TRIM(hp_memo) LIKE '회원탈퇴%' THEN hp_memo
                ELSE CONCAT('회원탈퇴', '\n', hp_memo)
              END
        WHERE mb_id = ?
          AND IFNULL(hp_status, '') NOT IN ('취소', '상담완료')
          AND NOT (
            hp_9 = 'prescription'
            AND hp_10 = 'completion'
            AND hp_mdatetime IS NOT NULL
            AND hp_mdatetime <> '0000-00-00 00:00:00'
          )
          AND (
            (
              hp_rsvt_date IS NOT NULL
              AND CAST(hp_rsvt_date AS CHAR) NOT IN ('', '0000-00-00', '0000-00-00 00:00:00')
            )
            OR IFNULL(hp_status, '') IN ('쇼핑', '입금', '준비')
          )`,
      [memberId]
    );
    return Number(result?.affectedRows || 0);
  }
}

module.exports = new OrderRepository();
