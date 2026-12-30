const { reserveRepository, str } = require('../repositories/ReserveRepository');
const { getImageDataBase } = require('../../../config/publicUrls');

const STATUS_REQUESTED = 'requested';
const STATUS_CONFIRMED = 'confirmed';
const STATUS_CANCELLED = 'cancelled';
const PUB_PUBLISHED = 'published';

const SPECIALS = {
  none: '해당없음',
  disabled: '등록장애인',
  rare: '희귀질환자',
  diabetes1: '제1형 당뇨병 환자',
  longterm: '장기요양 수급자',
  correction: '교정시설 수용자',
  hospice: '호스피스 대상 환자',
  infectious: '제1·2급 감염병 확진 후 격리 중인 환자',
  sailor: '선원',
  soldier: '군인',
  police: '경찰공무원',
  firefighter: '소방공무원',
  veteran: '국가보훈 희생·공헌자',
  overseas: '국외 체류 중인 재외국민',
};

const HEALTH_SNAP_KEYS = [
  'answer_1', 'answer_2', 'answer_4', 'answer_5',
  'answer_7', 'answer_7_1', 'answer_8', 'answer_9', 'answer_10', 'answer_11', 'answer_12',
  'answer_13', 'answer_13_period', 'answer_13_dosage', 'answer_13_medicine', 'answer_13_sideeffect',
  'pf_4', 'pf_5', 'pf_7', 'pf_tm_area', 'pf_tm_special',
];

function kstNow() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(new Date());
  const get = (type) => parts.find((p) => p.type === type)?.value || '00';
  const hour = get('hour') === '24' ? '00' : get('hour');
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    time: `${hour}:${get('minute')}`,
    datetime: `${get('year')}-${get('month')}-${get('day')} ${hour}:${get('minute')}:${get('second')}`,
  };
}

function decodeJson(raw, fallback) {
  const text = str(raw).trim();
  if (!text) return fallback;
  try {
    return JSON.parse(text);
  } catch (_) {
    return fallback;
  }
}

function decodeSpecialty(raw) {
  const decoded = decodeJson(raw, null);
  if (Array.isArray(decoded)) {
    return decoded.map((v) => str(v).trim()).filter(Boolean);
  }
  return str(raw)
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

function decodeHours(raw) {
  const decoded = decodeJson(raw, {});
  return decoded && typeof decoded === 'object' && !Array.isArray(decoded) ? decoded : {};
}

function jsonStringList(raw) {
  const decoded = decodeJson(raw, null);
  if (Array.isArray(decoded)) {
    return decoded.map((v) => str(v).trim()).filter(Boolean);
  }
  return str(raw)
    .split(/\r?\n|,/)
    .map((v) => v.trim())
    .filter(Boolean);
}

function photosList(row) {
  const raw = str(row?.hs_photos_json);
  const list = ['', '', ''];
  const decoded = decodeJson(raw, null);
  if (Array.isArray(decoded)) {
    for (let i = 0; i < 3; i += 1) list[i] = str(decoded[i] || '');
    return list;
  }
  if (str(row?.hs_cover_image)) return [str(row.hs_cover_image), '', ''];
  return list;
}

function photoUrl(filename, hsId) {
  const name = str(filename).trim();
  if (!name) return '';
  if (/^https?:\/\//i.test(name) || name.startsWith('/')) return name;
  const safe = name.replace(/[^a-zA-Z0-9._\-]/g, '');
  if (!safe) return '';
  const base = getImageDataBase();
  if (hsId > 0) return `${base}/reserve/${hsId}/${safe}`;
  return `${base}/hospital/${safe}`;
}

function staffPhotoUrl(filename) {
  const name = str(filename).trim();
  if (!name) return '';
  if (/^https?:\/\//i.test(name) || name.startsWith('/')) return name;
  const safe = name.replace(/[^a-zA-Z0-9._\-]/g, '');
  if (!safe) return '';
  return `${getImageDataBase()}/hospital/${safe}`;
}

function kstParts(ms) {
  const kst = new Date(ms + 9 * 60 * 60 * 1000);
  return {
    year: kst.getUTCFullYear(),
    month: kst.getUTCMonth() + 1,
    day: kst.getUTCDate(),
    weekday: kst.getUTCDay(),
    hour: kst.getUTCHours(),
    minute: kst.getUTCMinutes(),
  };
}

function weekdayKey(dateYmd) {
  const ts = Date.parse(`${dateYmd}T00:00:00+09:00`);
  if (!Number.isFinite(ts)) return '';
  return ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][kstParts(ts).weekday] || '';
}

function isKrPublicHoliday(dateYmd) {
  const md = String(dateYmd).slice(5, 10);
  return ['01-01', '03-01', '05-01', '05-05', '06-06', '08-15', '10-03', '10-09', '12-25'].includes(md);
}

function hoursSlotForDate(hours, dateYmd) {
  if (!hours || typeof hours !== 'object') return null;
  if (isKrPublicHoliday(dateYmd) && Object.prototype.hasOwnProperty.call(hours, 'holiday')) {
    return hours.holiday && typeof hours.holiday === 'object' ? hours.holiday : null;
  }
  const key = weekdayKey(dateYmd);
  if (!key || !Object.prototype.hasOwnProperty.call(hours, key)) return null;
  return hours[key] && typeof hours[key] === 'object' ? hours[key] : null;
}

function hoursBreakSlot(daySlot) {
  const br = daySlot && daySlot.break;
  if (!br || typeof br !== 'object') return null;
  const open = str(br.open);
  const close = str(br.close);
  if (!/^\d{2}:\d{2}$/.test(open) || !/^\d{2}:\d{2}$/.test(close) || close <= open) return null;
  return { open, close };
}

function normalizePolicyMinutes(raw, fallback = 30, legacyHours = false) {
  const allowed = [10, 20, 30, 60, 120];
  let value = Number(raw);
  if (allowed.includes(value)) return value;
  if (legacyHours && value > 0 && value <= 24) {
    value *= 60;
    if (allowed.includes(value)) return value;
  }
  if (!Number.isFinite(value) || value <= 0) {
    return allowed.includes(Number(fallback)) ? Number(fallback) : 30;
  }
  return allowed.reduce((best, opt) => (Math.abs(opt - value) < Math.abs(best - value) ? opt : best), allowed[0]);
}

function parseMemo(memo) {
  const text = str(memo);
  const out = { name: '', phone: '', interests: '', note: '', base: '' };
  const name = text.match(/성함:([^/]+)/);
  const phone = text.match(/연락처:([^/]+)/);
  const interests = text.match(/관심진료:([^/]+)/);
  const note = text.match(/상담내용:([^/]+)/);
  if (name) out.name = name[1].trim();
  if (phone) out.phone = phone[1].trim();
  if (interests) out.interests = interests[1].trim();
  if (note) out.note = note[1].trim();
  out.base = text
    .split(' / ')
    .map((part) => part.trim())
    .filter((part) => part && !/^(성함:|연락처:|관심진료:|상담내용:|마케팅동의:)/.test(part))
    .join(' / ');
  return out;
}

function statusMeta(status) {
  const map = {
    requested: {
      key: 'requested',
      label: '예약 대기',
      title: '일정 확인을 기다리고 있어요',
      desc: '선택한 병원에서 고객님의 진료 항목과 희망 일정을 확인하고 있습니다.',
      step: 1,
    },
    confirmed: {
      key: 'confirmed',
      label: '예약 확정',
      title: '예약이 확정되었어요',
      desc: '안내된 일정에 맞춰 상담을 준비해 주세요.',
      step: 2,
    },
    completed: {
      key: 'completed',
      label: '상담 완료',
      title: '상담이 완료되었어요',
      desc: '상담이 완료되었습니다. 필요하시면 다시 예약을 신청해 주세요.',
      step: 3,
    },
    cancelled: {
      key: 'cancelled',
      label: '취소',
      title: '예약이 취소되었어요',
      desc: '예약이 취소되었습니다. 새로운 희망 일정을 다시 신청해 주세요.',
      step: 1,
    },
    noshow: {
      key: 'noshow',
      label: '취소',
      title: '예약이 취소되었어요',
      desc: '예약이 취소되었습니다. 새로운 희망 일정을 다시 신청해 주세요.',
      step: 1,
    },
  };
  return map[status] || {
    key: status,
    label: status,
    title: status,
    desc: '',
    step: 1,
  };
}

function cancelReasonLabel(reason) {
  const text = str(reason).trim();
  if (!text) return '';
  if (text === 'hospital_confirm_delay' || text === '병원의 예약 확정이 지연되고 있어요.' || text === '병원 예약 확정 지연') {
    return '병원의 예약 확정이 지연되고 있어요.';
  }
  return text;
}

function scheduleLabel(date, time, style = 'short') {
  const d = str(date);
  const t = str(time).slice(0, 5);
  const ts = Date.parse(`${d}T${t || '00:00'}:00+09:00`);
  if (!Number.isFinite(ts)) return `${d} ${t}`.trim();
  const parts = kstParts(ts);
  const days = ['일', '월', '화', '수', '목', '금', '토'];
  const y = parts.year;
  const m = parts.month;
  const day = parts.day;
  const w = days[parts.weekday];
  const hh = String(parts.hour).padStart(2, '0');
  const mm = String(parts.minute).padStart(2, '0');
  if (style === 'dot') return `${y}. ${m}. ${day}. (${w}) ${hh}:${mm}`;
  return `${m}월 ${day}일 ${hh}:${mm}`;
}

class ReserveService {
  constructor() {
    this._schema = null;
  }

  async schema() {
    if (this._schema) return this._schema;
    const hasPartner = await reserveRepository.tableExists('bomiora_partner');
    this._schema = {
      hasPartner,
      hasPriority: hasPartner ? await reserveRepository.columnExists('bomiora_partner', 'hs_priority') : false,
      hasReview: hasPartner ? await reserveRepository.columnExists('bomiora_partner', 'hs_review_status') : false,
      hasPartnerMb: hasPartner ? await reserveRepository.columnExists('bomiora_partner', 'hs_partner_mb_id') : false,
      hasPhotos: hasPartner ? await reserveRepository.columnExists('bomiora_partner', 'hs_photos_json') : false,
      hasTm: await reserveRepository.columnExists('bomiora_member', 'mb_tm_area'),
    };
    return this._schema;
  }

  publicWhere(schema) {
    let where = `hs_publication_status = '${PUB_PUBLISHED}'`;
    if (schema.hasPartnerMb && schema.hasReview) {
      where += " AND (hs_partner_mb_id = '' OR hs_review_status = 'approved')";
    }
    return where;
  }

  formatClinic(row, favIds = []) {
    if (!row) return null;
    const hsId = Number(row.hs_id) || 0;
    const photos = photosList(row)
      .map((name) => photoUrl(name, hsId))
      .filter(Boolean);
    const cover = photoUrl(row.hs_cover_image, hsId) || photos[0] || '';
    return {
      id: hsId,
      name: str(row.hs_name),
      region_sido: str(row.hs_region_sido),
      region_sigungu: str(row.hs_region_sigungu),
      address: str(row.hs_address),
      address_detail: str(row.hs_address_detail),
      lat: Number(row.hs_lat) || 0,
      lng: Number(row.hs_lng) || 0,
      specialty: decodeSpecialty(row.hs_specialty),
      keywords: str(row.hs_keywords)
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean),
      description: str(row.hs_description),
      hours: decodeHours(row.hs_hours_json),
      phone: str(row.hs_phone_public),
      website: str(row.hs_website),
      map_place_url: str(row.hs_map_place_url),
      cover_image: cover,
      photos,
      accepting: str(row.hs_accept_status) !== 'closed',
      is_favorite: favIds.includes(hsId),
      today_open: false,
      today_status: null,
    };
  }

  async favoriteIds(mbId) {
    if (!mbId) return [];
    const rows = await reserveRepository.query(
      'SELECT hs_id FROM bomiora_partner_favorite WHERE mb_id = ? ORDER BY fv_id DESC',
      [mbId]
    );
    return rows.map((row) => Number(row.hs_id)).filter((id) => id > 0);
  }

  async listFavorites(mbId) {
    const ids = await this.favoriteIds(mbId);
    const items = [];
    for (const hsId of ids) {
      const row = await this.getPublished(hsId);
      if (!row) continue;
      items.push(this.formatClinic(row, ids));
    }
    return items;
  }

  async isClosedDay(hsId, dateYmd) {
    const row = await reserveRepository.queryOne(
      'SELECT hd_id FROM bomiora_partner_closed_day WHERE hs_id = ? AND hd_date = ? LIMIT 1',
      [hsId, dateYmd]
    );
    return Boolean(row);
  }

  async todayStatus(hours, hsId) {
    const now = kstNow();
    const result = {
      has_hours: hours && Object.keys(hours).length > 0,
      is_open: false,
      status: 'unknown',
      status_label: '',
      range: '',
      break_range: '',
    };
    if (!result.has_hours) return result;
    if (hsId > 0 && (await this.isClosedDay(hsId, now.date))) {
      result.status = 'closed';
      result.status_label = '휴진';
      return result;
    }
    const slot = hoursSlotForDate(hours, now.date);
    if (!slot || !slot.open || !slot.close) {
      result.status = 'closed';
      result.status_label = '휴진';
      return result;
    }
    result.range = `${slot.open}–${slot.close}`;
    const br = hoursBreakSlot(slot);
    if (br) result.break_range = `${br.open}–${br.close}`;
    if (now.time < slot.open) {
      result.status = 'before';
      result.status_label = '진료 전';
      return result;
    }
    if (now.time >= slot.close) {
      result.status = 'after';
      result.status_label = '진료 종료';
      return result;
    }
    if (br && now.time >= br.open && now.time < br.close) {
      result.status = 'break';
      result.status_label = '휴게 중';
      result.is_open = true;
      return result;
    }
    result.is_open = true;
    result.status = 'open';
    result.status_label = '진료 중';
    return result;
  }

  async attachToday(item) {
    const status = await this.todayStatus(item.hours, item.id);
    item.today_status = status;
    item.today_open = status.status === 'open' || status.status === 'break';
    return item;
  }

  async partnerSetting(key, fallback) {
    try {
      const row = await reserveRepository.queryOne(
        'SELECT st_value FROM bomiora_partner_setting WHERE st_key = ? LIMIT 1',
        [key]
      );
      if (row && str(row.st_value) !== '') return Number(row.st_value);
    } catch (_) {
      // 설정 테이블이 없어도 기본값으로 동작한다.
    }
    return fallback;
  }

  leadMinutes(hospital) {
    if (hospital.hs_lead_hours !== undefined && hospital.hs_lead_hours !== '' && Number(hospital.hs_lead_hours) === 0) {
      return 0;
    }
    const raw = hospital.hs_lead_hours !== undefined && hospital.hs_lead_hours !== ''
      ? Number(hospital.hs_lead_hours)
      : 120;
    return normalizePolicyMinutes(raw, 120, true);
  }

  consultInterval(hospital) {
    const raw = hospital.hs_consult_interval !== undefined && hospital.hs_consult_interval !== ''
      ? Number(hospital.hs_consult_interval)
      : 30;
    return normalizePolicyMinutes(raw, 30, false);
  }

  hourlyLimit(hospital) {
    if (hospital.hs_daily_limit === undefined || hospital.hs_daily_limit === '') return 5;
    return Math.max(0, Number(hospital.hs_daily_limit) || 0);
  }

  async dateBlocked(hospital, dateYmd) {
    if (str(hospital.hs_accept_status) === 'closed') {
      return '현재 신규 상담 예약 접수를 받지 않습니다.';
    }
    if (await this.isClosedDay(hospital.hs_id, dateYmd)) {
      return '선택하신 날짜는 병원 휴무일입니다.';
    }
    if (dateYmd === kstNow().date && str(hospital.hs_same_day) === 'deny') {
      return '당일 상담 예약은 접수하지 않습니다.';
    }
    return '';
  }

  async slotBookedCounts(hsId, dateYmd) {
    const rows = await reserveRepository.query(
      `SELECT LEFT(bk_requested_time, 5) AS t, COUNT(*) AS cnt
         FROM bomiora_partner_booking
        WHERE hs_id = ?
          AND bk_requested_date = ?
          AND bk_status IN ('requested','confirmed','completed')
        GROUP BY LEFT(bk_requested_time, 5)`,
      [hsId, dateYmd]
    );
    const map = {};
    for (const row of rows) map[str(row.t)] = Number(row.cnt) || 0;
    return map;
  }

  async slotOptions(hospital, dateYmd) {
    const hours = decodeHours(hospital.hs_hours_json);
    const slot = hoursSlotForDate(hours, dateYmd);
    if (!slot || !slot.open || !slot.close) return [];
    if (await this.dateBlocked(hospital, dateYmd)) return [];
    const br = hoursBreakSlot(slot);
    const interval = this.consultInterval(hospital);
    const lead = this.leadMinutes(hospital);
    const hourly = this.hourlyLimit(hospital);
    const booked = hourly > 0 ? await this.slotBookedCounts(hospital.hs_id, dateYmd) : {};
    const now = kstNow();
    const earliest = Date.parse(`${now.date}T${now.time}:00+09:00`) + lead * 60 * 1000;
    const slots = [];
    let cursor = Date.parse(`${dateYmd}T${slot.open}:00+09:00`);
    const end = Date.parse(`${dateYmd}T${slot.close}:00+09:00`);
    while (cursor < end) {
      const clock = kstParts(cursor);
      const hm = `${String(clock.hour).padStart(2, '0')}:${String(clock.minute).padStart(2, '0')}`;
      const inBreak = br && hm >= br.open && hm < br.close;
      const full = hourly > 0 && (booked[hm] || 0) >= hourly;
      if (!inBreak && cursor >= earliest && !full) slots.push(hm);
      cursor += interval * 60 * 1000;
    }
    return slots;
  }

  async operableSlot(hospital, dateYmd, timeHm) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateYmd)) return [false, '날짜 형식이 올바르지 않습니다.'];
    if (!/^\d{2}:\d{2}$/.test(timeHm)) return [false, '시간 형식이 올바르지 않습니다.'];
    const now = kstNow();
    if (dateYmd < now.date) return [false, '과거 날짜는 신청할 수 없습니다.'];
    if (dateYmd === now.date && timeHm <= now.time) {
      return [false, '현재 시각 이후의 희망 시간을 선택해 주세요.'];
    }
    const hours = decodeHours(hospital.hs_hours_json);
    const slot = hoursSlotForDate(hours, dateYmd);
    if (!slot || !slot.open || !slot.close) return [false, '선택하신 날짜는 병원 휴진일입니다.'];
    if (timeHm < slot.open || timeHm >= slot.close) {
      return [false, `선택하신 시간은 병원 운영 시간이 아닙니다. (${slot.open}~${slot.close})`];
    }
    const br = hoursBreakSlot(slot);
    if (br && timeHm >= br.open && timeHm < br.close) {
      return [false, `선택하신 시간은 휴게시간입니다. (${br.open}~${br.close})`];
    }
    const blocked = await this.dateBlocked(hospital, dateYmd);
    if (blocked) return [false, blocked];
    const lead = this.leadMinutes(hospital);
    const slotAt = Date.parse(`${dateYmd}T${timeHm}:00+09:00`);
    const nowAt = Date.parse(`${now.date}T${now.time}:00+09:00`);
    if (lead > 0 && slotAt < nowAt + lead * 60 * 1000) {
      const label = lead >= 60 && lead % 60 === 0 ? `${lead / 60}시간` : `${lead}분`;
      return [false, `상담 ${label} 전까지 신청할 수 있습니다.`];
    }
    const hourly = this.hourlyLimit(hospital);
    if (hourly > 0) {
      const booked = await this.slotBookedCounts(hospital.hs_id, dateYmd);
      if ((booked[timeHm] || 0) >= hourly) {
        return [false, '선택하신 시간은 예약 접수가 마감되었습니다.'];
      }
    }
    return [true, ''];
  }

  async search(filters = {}) {
    const schema = await this.schema();
    if (!schema.hasPartner) return [];
    const where = [this.publicWhere(schema)];
    const params = [];
    if (filters.sido) {
      where.push('hs_region_sido = ?');
      params.push(filters.sido);
    }
    if (filters.sigungu) {
      where.push('hs_region_sigungu = ?');
      params.push(filters.sigungu);
    }
    if (filters.q) {
      if (filters.qNameOnly) {
        where.push('hs_name LIKE ?');
        params.push(`%${filters.q}%`);
      } else {
        where.push('(hs_name LIKE ? OR hs_keywords LIKE ? OR hs_address LIKE ? OR hs_specialty LIKE ?)');
        params.push(`%${filters.q}%`, `%${filters.q}%`, `%${filters.q}%`, `%${filters.q}%`);
      }
    }
    if (filters.specialty) {
      where.push('hs_specialty LIKE ?');
      params.push(`%${filters.specialty}%`);
    }
    if (filters.bbox && filters.bbox.length === 4) {
      where.push('hs_lat BETWEEN ? AND ?');
      where.push('hs_lng BETWEEN ? AND ?');
      params.push(filters.bbox[0], filters.bbox[2], filters.bbox[1], filters.bbox[3]);
    }

    let extra = '';
    let order = schema.hasPriority ? 'hs_priority DESC, hs_name ASC' : 'hs_name ASC';
    if (filters.lat && filters.lng) {
      extra = `, (6371 * ACOS(LEAST(1, GREATEST(-1,
        COS(RADIANS(?)) * COS(RADIANS(hs_lat)) * COS(RADIANS(hs_lng) - RADIANS(?))
        + SIN(RADIANS(?)) * SIN(RADIANS(hs_lat))
      )))) AS distance_km`;
      params.unshift(filters.lat, filters.lng, filters.lat);
      order = 'distance_km ASC';
    }

    const rows = await reserveRepository.query(
      `SELECT *${extra} FROM bomiora_partner WHERE ${where.join(' AND ')} ORDER BY ${order}`,
      params
    );
    const favIds = await this.favoriteIds(filters.mbId);
    const list = [];
    for (const row of rows) {
      const item = this.formatClinic(row, favIds);
      if (row.distance_km != null) item.distance_km = Math.round(Number(row.distance_km) * 100) / 100;
      if (filters.radiusKm > 0 && !(item.distance_km <= filters.radiusKm)) continue;
      await this.attachToday(item);
      list.push(item);
    }
    return list;
  }

  async filters() {
    const schema = await this.schema();
    if (!schema.hasPartner) return { regions: {}, specialties: [] };
    const regionRows = await reserveRepository.query(
      `SELECT DISTINCT hs_region_sido, hs_region_sigungu
         FROM bomiora_partner
        WHERE ${this.publicWhere(schema)}
        ORDER BY hs_region_sido, hs_region_sigungu`
    );
    const regions = {};
    for (const row of regionRows) {
      const sido = str(row.hs_region_sido);
      if (!sido) continue;
      if (!regions[sido]) regions[sido] = [];
      const sigungu = str(row.hs_region_sigungu);
      if (sigungu && !regions[sido].includes(sigungu)) regions[sido].push(sigungu);
    }
    const specRows = await reserveRepository.query(
      `SELECT hs_specialty FROM bomiora_partner WHERE ${this.publicWhere(schema)}`
    );
    const set = new Set();
    for (const row of specRows) {
      for (const sp of decodeSpecialty(row.hs_specialty)) set.add(sp);
    }
    return { regions, specialties: [...set].sort((a, b) => a.localeCompare(b, 'ko')) };
  }

  async getPublished(hsId) {
    const schema = await this.schema();
    if (!schema.hasPartner) return null;
    return reserveRepository.queryOne(
      `SELECT * FROM bomiora_partner WHERE hs_id = ? AND ${this.publicWhere(schema)} LIMIT 1`,
      [hsId]
    );
  }

  async practitioners(hsId) {
    const rows = await reserveRepository.query(
      `SELECT * FROM bomiora_partner_practitioner
        WHERE hs_id = ?
        ORDER BY hp_sort ASC, hp_id ASC`,
      [hsId]
    );
    return rows.map((row) => {
      const photos = jsonStringList(row.hp_photos_json);
      const photoName = photos.find(Boolean) || str(row.hp_photo);
      return {
        name: str(row.hp_name),
        title: str(row.hp_title),
        specialty_note: str(row.hp_specialty_note),
        bio: str(row.hp_bio),
        photo: staffPhotoUrl(photoName),
        gender: ['male', 'female'].includes(str(row.hp_gender)) ? str(row.hp_gender) : '',
        career: jsonStringList(row.hp_career_json),
        activity: jsonStringList(row.hp_activity_json),
      };
    });
  }

  async prices(hsId) {
    const rows = await reserveRepository.query(
      'SELECT * FROM bomiora_partner_price WHERE hs_id = ? ORDER BY pr_sort ASC, pr_id ASC',
      [hsId]
    );
    return rows.map((row) => ({
      category: str(row.pr_category),
      item_name: str(row.pr_item_name),
      price_text: str(row.pr_price_text),
      note: str(row.pr_note),
    }));
  }

  async faqs(hsId) {
    try {
      const rows = await reserveRepository.query(
        `SELECT fq_question, fq_answer
           FROM bomiora_partner_faq
          WHERE hs_id = ? AND fq_active = 1
          ORDER BY fq_sort ASC, fq_id ASC`,
        [hsId]
      );
      return rows.map((row) => ({
        question: str(row.fq_question),
        answer: str(row.fq_answer),
      }));
    } catch (_) {
      return [];
    }
  }

  async detail(hsId, mbId) {
    const row = await this.getPublished(hsId);
    if (!row) return null;
    const favIds = await this.favoriteIds(mbId);
    const hospital = this.formatClinic(row, favIds);
    await this.attachToday(hospital);
    return {
      hospital,
      practitioners: await this.practitioners(hsId),
      prices: await this.prices(hsId),
      faqs: await this.faqs(hsId),
    };
  }

  async consultOptions(hsId) {
    const hospital = await this.getPublished(hsId);
    if (!hospital) return [];
    const prices = await this.prices(hsId);
    const options = [];
    prices.forEach((price, idx) => {
      const title = str(price.item_name).trim();
      if (!title) return;
      options.push({
        id: `price_${idx}`,
        title,
        desc: str(price.note).trim() || str(price.price_text).trim(),
      });
    });
    if (!options.length) {
      for (const sp of decodeSpecialty(hospital.hs_specialty)) {
        options.push({ id: `sp_${sp}`, title: sp, desc: '' });
      }
    }
    return options;
  }

  async activeConsent() {
    return reserveRepository.queryOne(
      `SELECT ct_version, ct_body
         FROM bomiora_partner_consent_text
        WHERE ct_purpose = 'booking_request' AND ct_active = 1
        ORDER BY ct_id DESC
        LIMIT 1`
    );
  }

  qualifyOptions() {
    return {
      specials: Object.entries(SPECIALS).map(([code, label]) => ({ code, label })),
    };
  }

  async getQualify(mbId) {
    const schema = await this.schema();
    if (!schema.hasTm) return { area: '', special: '' };
    const row = await reserveRepository.queryOne(
      'SELECT mb_tm_area, mb_tm_special FROM bomiora_member WHERE mb_id = ? LIMIT 1',
      [mbId]
    );
    return {
      area: str(row?.mb_tm_area),
      special: str(row?.mb_tm_special),
    };
  }

  async saveQualify(mbId, area, special) {
    const nextArea = area === 'seoul' ? 'seoul' : area === 'other' ? 'other' : '';
    if (!nextArea) return '거주 지역을 선택해 주세요.';
    if (!SPECIALS[special]) return '해당되는 사항을 선택해 주세요.';
    const schema = await this.schema();
    if (!schema.hasTm) return '자격확인 항목을 저장할 수 없습니다.';
    const sido = nextArea === 'seoul' ? '서울특별시' : '';
    const now = kstNow().datetime;
    await reserveRepository.query(
      `UPDATE bomiora_member
          SET mb_tm_area = ?,
              mb_tm_sido = ?,
              mb_tm_sigungu = '',
              mb_tm_special = ?,
              mb_tm_insert_datetime = IFNULL(mb_tm_insert_datetime, ?),
              mb_tm_update_datetime = ?
        WHERE mb_id = ?`,
      [nextArea, sido, special, now, now, mbId]
    );
    return '';
  }

  async healthProfile(mbId) {
    return reserveRepository.queryOne(
      'SELECT * FROM bomiora_member_health_profiles WHERE mb_id = ? ORDER BY pf_no DESC LIMIT 1',
      [mbId]
    );
  }

  profileReady(profile) {
    if (!profile) return false;
    return Boolean(str(profile.answer_1) && str(profile.answer_2) && str(profile.answer_4) && str(profile.answer_5));
  }

  async snapshot(mbId, memo) {
    const parsed = parseMemo(memo);
    const member = await reserveRepository.queryOne(
      'SELECT mb_name, mb_hp, mb_tm_area, mb_tm_special FROM bomiora_member WHERE mb_id = ? LIMIT 1',
      [mbId]
    );
    let name = parsed.name || str(member?.mb_name);
    let phone = parsed.phone || str(member?.mb_hp);
    let tmArea = str(member?.mb_tm_area);
    let tmSpecial = str(member?.mb_tm_special);
    const profile = await this.healthProfile(mbId);
    let healthJson = '';
    if (profile) {
      const snap = {};
      for (const key of HEALTH_SNAP_KEYS) {
        if (Object.prototype.hasOwnProperty.call(profile, key)) snap[key] = profile[key] == null ? '' : str(profile[key]);
      }
      if (!tmArea && snap.pf_tm_area) tmArea = snap.pf_tm_area;
      if (!tmSpecial && snap.pf_tm_special) tmSpecial = snap.pf_tm_special;
      healthJson = JSON.stringify(snap);
    }
    return {
      applicant_name: name.slice(0, 80),
      applicant_phone: phone.slice(0, 40),
      consult_title: parsed.interests.slice(0, 120),
      tm_area: tmArea.slice(0, 10),
      tm_special: tmSpecial.slice(0, 30),
      health_json: healthJson,
    };
  }

  async expireUnconfirmed() {
    const now = kstNow().datetime;
    const rows = await reserveRepository.query(
      `SELECT bk_id
         FROM bomiora_partner_booking
        WHERE bk_status = 'requested'
          AND bk_requested_date <> ''
          AND bk_requested_date <> '0000-00-00'
          AND TIMESTAMP(CONCAT(bk_requested_date, ' ', IF(IFNULL(bk_requested_time, '') = '', '00:00:00', bk_requested_time))) < ?
        ORDER BY bk_id ASC
        LIMIT 500`,
      [now]
    );
    for (const row of rows) {
      const bkId = Number(row.bk_id);
      await reserveRepository.query(
        `UPDATE bomiora_partner_booking
            SET bk_status = 'cancelled',
                bk_cancel_reason = 'hospital_confirm_delay',
                bk_cancelled_at = ?
          WHERE bk_id = ? AND bk_status = 'requested'`,
        [now, bkId]
      );
      await reserveRepository.query(
        `INSERT INTO bomiora_partner_booking_event
            SET bk_id = ?, ev_actor_mb_id = 'system', ev_from_status = 'requested',
                ev_to_status = 'cancelled', ev_created_at = ?`,
        [bkId, now]
      );
    }
  }

  async doctorName(hsId) {
    const list = await this.practitioners(hsId);
    if (list[0]?.name) return `${list[0].name} 한의사`;
    return '확인 중';
  }

  async formatBooking(row, memberName = '') {
    const status = str(row.bk_status);
    const meta = statusMeta(status);
    const parsed = parseMemo(row.bk_memo_public);
    const applicant = str(row.bk_applicant_name) || parsed.name || memberName;
    const phone = str(row.bk_applicant_phone) || parsed.phone;
    const consult = str(row.bk_consult_title) || parsed.interests;
    const hsId = Number(row.hs_id) || 0;
    const date = str(row.bk_requested_date).slice(0, 10);
    const time = str(row.bk_requested_time);
    const visitAt = Date.parse(`${date}T${(time || '00:00').slice(0, 5)}:00+09:00`);
    const canCancel = (status === STATUS_REQUESTED || status === STATUS_CONFIRMED)
      && (!Number.isFinite(visitAt) || visitAt >= Date.now());
    return {
      id: Number(row.bk_id) || 0,
      hs_id: hsId,
      hospital_name: str(row.hs_name),
      hospital_address: str(row.hs_address),
      hospital_phone: str(row.hs_phone_public),
      cover_image: photoUrl(row.hs_cover_image, hsId),
      status,
      status_key: meta.key,
      status_label: meta.label,
      status_title: meta.title,
      status_desc: meta.desc,
      progress_step: meta.step,
      doctor_name: hsId > 0 ? await this.doctorName(hsId) : '확인 중',
      schedule_label: scheduleLabel(date, time, 'short'),
      schedule_dot: scheduleLabel(date, time, 'dot'),
      date,
      time: time.slice(0, 5),
      interests: consult || '-',
      consult_title: consult || '-',
      applicant,
      phone,
      tm_area: str(row.bk_tm_area),
      tm_special: str(row.bk_tm_special),
      tm_area_label: str(row.bk_tm_area) === 'seoul' ? '서울' : str(row.bk_tm_area) === 'other' ? '서울 외 지역' : '',
      tm_special_label: SPECIALS[str(row.bk_tm_special)] || '',
      cancel_reason: cancelReasonLabel(row.bk_cancel_reason),
      created_at: str(row.bk_created_at),
      can_cancel: canCancel && status === STATUS_REQUESTED,
      health_json: str(row.bk_health_json),
      memo: str(row.bk_memo_public),
    };
  }

  async createBooking(mbId, payload) {
    const hsId = Number(payload.hs_id) || 0;
    const date = str(payload.date).trim();
    const time = str(payload.time).trim().slice(0, 5);
    const lang = str(payload.preferred_lang || '한국어').slice(0, 40);
    const memo = str(payload.memo).slice(0, 500);
    const consentVersion = str(payload.consent_version).trim();
    const idem = str(payload.idempotency_key).replace(/[^a-zA-Z0-9_\-]/g, '').slice(0, 64);
    if (!payload.agree) return [false, '안내 사항에 동의해 주세요.'];
    if (!idem) return [false, '중복 방지 키가 필요합니다.'];

    const hospital = await this.getPublished(hsId);
    if (!hospital) return [false, '병원을 찾을 수 없습니다.'];
    const [ok, msg] = await this.operableSlot(hospital, date, time);
    if (!ok) return [false, msg];

    const exists = await reserveRepository.queryOne(
      'SELECT * FROM bomiora_partner_booking WHERE bk_idempotency_key = ? LIMIT 1',
      [idem]
    );
    if (exists) return [true, exists];

    const consent = await this.activeConsent();
    if (!consent || str(consent.ct_version) !== consentVersion) {
      return [false, '동의 문구 버전이 올바르지 않습니다. 페이지를 새로고침 후 다시 시도해 주세요.'];
    }

    const snap = await this.snapshot(mbId, memo);
    const now = kstNow().datetime;
    const result = await reserveRepository.query(
      `INSERT INTO bomiora_partner_booking SET
          hs_id = ?, mb_id = ?, bk_requested_date = ?, bk_requested_time = ?,
          bk_preferred_lang = ?, bk_status = ?, bk_consent_version = ?,
          bk_idempotency_key = ?, bk_memo_public = ?,
          bk_applicant_name = ?, bk_applicant_phone = ?, bk_consult_title = ?,
          bk_tm_area = ?, bk_tm_special = ?, bk_health_json = ?, bk_created_at = ?`,
      [
        hsId, mbId, date, time, lang, STATUS_REQUESTED, consentVersion, idem, memo,
        snap.applicant_name, snap.applicant_phone, snap.consult_title,
        snap.tm_area, snap.tm_special, snap.health_json, now,
      ]
    );
    const bkId = result.insertId;
    await reserveRepository.query(
      `INSERT INTO bomiora_partner_booking_event
          SET bk_id = ?, ev_actor_mb_id = ?, ev_from_status = '', ev_to_status = ?, ev_created_at = ?`,
      [bkId, mbId, STATUS_REQUESTED, now]
    );
    const row = await reserveRepository.queryOne(
      'SELECT * FROM bomiora_partner_booking WHERE bk_id = ? LIMIT 1',
      [bkId]
    );
    return [true, row];
  }

  async cancelBooking(mbId, bkId, cancelReason) {
    let reason = str(cancelReason).trim();
    if (!reason) return [false, '취소 사유를 선택해 주세요.'];
    if (!/^고객\s*요청\s*\(/.test(reason)) {
      reason = `고객 요청 (${reason.slice(0, 280)})`;
    }
    reason = reason.slice(0, 300);
    const row = await reserveRepository.queryOne(
      'SELECT * FROM bomiora_partner_booking WHERE bk_id = ? AND mb_id = ? LIMIT 1',
      [bkId, mbId]
    );
    if (!row) return [false, '예약을 찾을 수 없습니다.'];
    const from = str(row.bk_status);
    if (from !== STATUS_REQUESTED && from !== STATUS_CONFIRMED) {
      return [false, '취소할 수 있는 상태가 아닙니다.'];
    }
    const date = str(row.bk_requested_date).slice(0, 10);
    const time = str(row.bk_requested_time).trim();
    if (date && date !== '0000-00-00') {
      const visitAt = Date.parse(`${date}T${(time || '00:00').slice(0, 5)}:00+09:00`);
      if (Number.isFinite(visitAt) && visitAt < Date.now()) {
        return [false, '희망 일정이 지나 취소할 수 없습니다.'];
      }
    }
    const now = kstNow().datetime;
    await reserveRepository.query(
      `UPDATE bomiora_partner_booking
          SET bk_status = ?, bk_cancel_reason = ?, bk_cancelled_at = ?
        WHERE bk_id = ? AND mb_id = ? AND bk_status = ?`,
      [STATUS_CANCELLED, reason, now, bkId, mbId, from]
    );
    await reserveRepository.query(
      `INSERT INTO bomiora_partner_booking_event
          SET bk_id = ?, ev_actor_mb_id = ?, ev_from_status = ?, ev_to_status = ?, ev_created_at = ?`,
      [bkId, mbId, from, STATUS_CANCELLED, now]
    );
    const next = await reserveRepository.queryOne(
      'SELECT * FROM bomiora_partner_booking WHERE bk_id = ? LIMIT 1',
      [bkId]
    );
    return [true, next];
  }

  async memberBookings(mbId) {
    await this.expireUnconfirmed();
    const member = await reserveRepository.queryOne(
      'SELECT mb_name FROM bomiora_member WHERE mb_id = ? LIMIT 1',
      [mbId]
    );
    const rows = await reserveRepository.query(
      `SELECT b.*, h.hs_name, h.hs_address, h.hs_cover_image, h.hs_phone_public
         FROM bomiora_partner_booking b
         INNER JOIN bomiora_partner h ON h.hs_id = b.hs_id
        WHERE b.mb_id = ?
        ORDER BY b.bk_created_at DESC`,
      [mbId]
    );
    const list = [];
    for (const row of rows) list.push(await this.formatBooking(row, str(member?.mb_name)));
    return list;
  }

  async memberBooking(mbId, bkId) {
    await this.expireUnconfirmed();
    const member = await reserveRepository.queryOne(
      'SELECT mb_name FROM bomiora_member WHERE mb_id = ? LIMIT 1',
      [mbId]
    );
    const row = await reserveRepository.queryOne(
      `SELECT b.*, h.hs_name, h.hs_address, h.hs_cover_image, h.hs_phone_public
         FROM bomiora_partner_booking b
         INNER JOIN bomiora_partner h ON h.hs_id = b.hs_id
        WHERE b.bk_id = ? AND b.mb_id = ?
        LIMIT 1`,
      [bkId, mbId]
    );
    if (!row) return null;
    const item = await this.formatBooking(row, str(member?.mb_name));
    let health = {};
    try {
      health = row.bk_health_json ? JSON.parse(str(row.bk_health_json)) : {};
    } catch (_) {
      health = {};
    }
    if (!health || typeof health !== 'object' || !Object.keys(health).length) {
      health = (await this.healthProfile(mbId)) || {};
    }
    item.health = health;
    return item;
  }

  async openBookingCount(mbId) {
    await this.expireUnconfirmed();
    const row = await reserveRepository.queryOne(
      `SELECT COUNT(*) AS cnt
         FROM bomiora_partner_booking
        WHERE mb_id = ? AND bk_status IN ('requested','confirmed')`,
      [mbId]
    );
    return Number(row?.cnt) || 0;
  }

  async toggleFavorite(mbId, hsId) {
    const hospital = await this.getPublished(hsId);
    if (!hospital) return [false, '병원을 찾을 수 없습니다.'];
    const exists = await reserveRepository.queryOne(
      'SELECT fv_id FROM bomiora_partner_favorite WHERE mb_id = ? AND hs_id = ? LIMIT 1',
      [mbId, hsId]
    );
    if (exists) {
      await reserveRepository.query(
        'DELETE FROM bomiora_partner_favorite WHERE fv_id = ?',
        [exists.fv_id]
      );
      return [true, { favorited: false }];
    }
    await reserveRepository.query(
      'INSERT INTO bomiora_partner_favorite SET mb_id = ?, hs_id = ?, fv_created_at = ?',
      [mbId, hsId, kstNow().datetime]
    );
    return [true, { favorited: true }];
  }
}

module.exports = new ReserveService();
