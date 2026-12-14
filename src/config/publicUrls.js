/**
 * 공개 이미지·관리자 URL 단일 설정.
 *
 * - 정적 파일 실제 호스트: Cafe24 본계정 (기본 https://bomiora.cafe24.com)
 * - 앱/웹이 보는 API 도메인(bomiora.net)은 IMAGE_BASE_URL
 * - bomiora.net/data/* 는 SPA HTML이 내려오므로 이미지 origin으로 쓰지 않는다.
 */

function trimSlash(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

/** API / 사이트 공개 오리진 (예: https://bomiora.net) */
function getSiteOrigin() {
  return (
    trimSlash(process.env.IMAGE_BASE_URL) ||
    trimSlash(process.env.PUBLIC_SITE_ORIGIN) ||
    'https://bomiora.net'
  );
}

/**
 * Cafe24 정적 파일 베이스 (…/data 포함).
 * 예: https://bomiora.cafe24.com/data
 */
function getImageDataBase() {
  const configured = trimSlash(
    process.env.CAFE24_IMAGE_PUBLIC_BASE || process.env.IMAGE_PUBLIC_BASE || ''
  );
  if (configured) {
    return configured.endsWith('/data') ? configured : `${configured}/data`;
  }
  return 'https://bomiora.cafe24.com/data';
}

/** Cafe24 사이트 오리진 (…/data 제외). 예: https://bomiora.cafe24.com */
function getImageOrigin() {
  const dataBase = getImageDataBase();
  return dataBase.replace(/\/data$/i, '') || 'https://bomiora.cafe24.com';
}

function getAdminWebBase() {
  return (
    trimSlash(process.env.ADMIN_WEB_BASE) ||
    getImageOrigin() ||
    'https://bomiora.cafe24.com'
  );
}

/**
 * 상대/절대 경로를 Cafe24 정적 절대 URL로 만든다.
 * - https://… → 호스트만 본계정으로 정규화(옛 bomiora0 / bomiora.net/data)
 * - data/... → {origin}/{path}
 * - event/... → {dataBase}/event/...
 * - 그 외 → {dataBase}/{path}
 */
function toPublicFileUrl(raw, { underData = true } = {}) {
  const value = String(raw || '').trim();
  if (!value) return '';

  if (/^https?:\/\//i.test(value)) {
    return canonicalizePublicFileUrl(value);
  }

  const path = value.replace(/^\/+/, '');
  const lower = path.toLowerCase();
  const origin = getImageOrigin();
  const dataBase = getImageDataBase();

  if (lower.startsWith('data/')) {
    return `${origin}/${path}`;
  }
  if (underData) {
    return `${dataBase}/${path}`;
  }
  return `${origin}/${path}`;
}

/** 옛 개발호스트·SPA 도메인의 /data 를 본서버 정적 호스트로 맞춤 */
function canonicalizePublicFileUrl(absoluteUrl) {
  try {
    const parsed = new URL(String(absoluteUrl));
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname || '/';
    const origin = getImageOrigin();
    const targetHost = new URL(origin).hostname;

    const rewriteHosts = new Set([
      'bomiora0.mycafe24.com',
      'bomiora.kr',
      'www.bomiora.kr',
      'bomiora.net',
      'www.bomiora.net',
    ]);

    // bomiora.net 은 /data 정적 파일을 안 줌 → Cafe24 본계정으로
    if (rewriteHosts.has(host) || host === targetHost) {
      if (path.toLowerCase().startsWith('/data/') || rewriteHosts.has(host)) {
        parsed.protocol = 'https:';
        parsed.hostname = targetHost;
        parsed.port = '';
      }
    }
    return parsed.toString();
  } catch (_) {
    return String(absoluteUrl || '');
  }
}

/**
 * HTML/텍스트 안의 옛 이미지 호스트를 본서버 Cafe24로 치환.
 * DB에 저장된 절대 URL(bomiora0 / bomiora.kr 등) 대응.
 */
function rewriteLegacyHostsInText(text) {
  if (text == null) return text;
  const raw = String(text);
  if (!raw) return raw;
  let origin;
  try {
    origin = getImageOrigin();
  } catch (_) {
    origin = 'https://bomiora.cafe24.com';
  }
  return raw
    .replace(/https?:\/\/bomiora0\.mycafe24\.com/gi, origin)
    .replace(/https?:\/\/(?:www\.)?bomiora\.kr/gi, origin)
    .replace(/https?:\/\/(?:www\.)?bomiora\.net(?=\/data\/)/gi, origin);
}

module.exports = {
  getSiteOrigin,
  getImageDataBase,
  getImageOrigin,
  getAdminWebBase,
  toPublicFileUrl,
  canonicalizePublicFileUrl,
  rewriteLegacyHostsInText,
};
