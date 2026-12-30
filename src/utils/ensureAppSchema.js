const fs = require('fs');
const path = require('path');
const pool = require('../config/database');

let _ensured = false;
let _ensuring = null;

async function tableExists(table) {
  const [rows] = await pool.query(
    `SELECT 1 AS ok
       FROM INFORMATION_SCHEMA.TABLES
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = ?
      LIMIT 1`,
    [table]
  );
  return rows.length > 0;
}

async function columnExists(table, column) {
  const [rows] = await pool.query(
    `SELECT 1 AS ok
       FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = ?
        AND COLUMN_NAME = ?
      LIMIT 1`,
    [table, column]
  );
  return rows.length > 0;
}

async function ensureColumn(table, column, ddlFragment) {
  if (!(await tableExists(table))) {
    console.warn(`[SchemaEnsure] ${table} 없음 — ${column} 스킵`);
    return;
  }
  if (await columnExists(table, column)) return;
  await pool.query(`ALTER TABLE \`${table}\` ${ddlFragment}`);
  console.log(`[SchemaEnsure] ${table}.${column} 추가`);
}

async function ensureTable(table, createSql) {
  if (await tableExists(table)) return;
  await pool.query(createSql);
  console.log(`[SchemaEnsure] ${table} 테이블 생성`);
}

async function indexExists(table, indexName) {
  const [rows] = await pool.query(
    `SELECT 1 AS ok
       FROM INFORMATION_SCHEMA.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = ?
        AND INDEX_NAME = ?
      LIMIT 1`,
    [table, indexName]
  );
  return rows.length > 0;
}

async function ensureReserveTables() {
  const sqlPath = path.join(__dirname, '../../install/ddl_reserve.sql');
  if (!fs.existsSync(sqlPath)) {
    console.warn('[SchemaEnsure] install/ddl_reserve.sql 없음 — 병원예약 테이블 스킵');
    return;
  }
  const sql = fs.readFileSync(sqlPath, 'utf8');
  const statements = sql
    .split(';')
    .map((part) => part.replace(/--.*$/gm, '').trim())
    .filter((part) => /^CREATE TABLE IF NOT EXISTS/i.test(part));
  for (const statement of statements) {
    const match = statement.match(/CREATE TABLE IF NOT EXISTS `([^`]+)`/i);
    const table = match ? match[1] : '';
    if (table && (await tableExists(table))) continue;
    await pool.query(statement);
    if (table) console.log(`[SchemaEnsure] ${table} 테이블 생성`);
  }
}

async function ensureIndex(table, indexName, ddl) {
  if (!(await tableExists(table))) {
    console.warn(`[SchemaEnsure] ${table} 없음 — ${indexName} 스킵`);
    return;
  }
  if (await indexExists(table, indexName)) return;
  await pool.query(ddl);
  console.log(`[SchemaEnsure] ${table}.${indexName} 추가`);
}

/**
 * 앱 API가 기대하는 핵심 테이블·컬럼을 부팅 시 보정한다.
 * (이미 있으면 스킵. 데이터 이관은 하지 않음.)
 */
async function ensureAppSchema() {
  if (_ensured) return;
  if (_ensuring) return _ensuring;

  _ensuring = (async () => {
    try {
      // --- 상품 컬럼 (목록/홈 카드 필수) ---
      await ensureColumn(
        'bomiora_shop_item_new',
        'it_flutter_image_url',
        `ADD COLUMN it_flutter_image_url varchar(500) NULL DEFAULT NULL COMMENT 'Flutter 상품 이미지 폴더/URL'`
      );
      await ensureColumn(
        'bomiora_shop_item_new',
        'it_nolist',
        `ADD COLUMN it_nolist tinyint(4) NOT NULL DEFAULT 0`
      );
      await ensureColumn(
        'bomiora_shop_item',
        'it_flutter_image_url',
        `ADD COLUMN it_flutter_image_url varchar(500) NULL DEFAULT NULL COMMENT 'Flutter 상품 이미지 폴더/URL'`
      );

      // --- 찜 / 배송지 ---
      await ensureColumn(
        'bomiora_shop_wish',
        'wi_it_kind',
        `ADD COLUMN wi_it_kind VARCHAR(32) NOT NULL DEFAULT '' COMMENT '찜 유형 prescription|general|content' AFTER it_id`
      );
      await ensureColumn(
        'bomiora_shop_order_address',
        'ad_memo',
        `ADD COLUMN ad_memo VARCHAR(255) NOT NULL DEFAULT '' COMMENT '배송 요청사항' AFTER ad_jibeon`
      );

      // --- 상품평(리뷰) ---
      await ensureColumn(
        'bomiora_shop_item_use',
        'od_id',
        `ADD COLUMN od_id VARCHAR(32) NOT NULL DEFAULT '' COMMENT '주문번호' AFTER mb_id`
      );
      await ensureColumn(
        'bomiora_shop_item_use',
        'total_is_score',
        `ADD COLUMN total_is_score DECIMAL(3,1) NULL DEFAULT NULL COMMENT '상품만족도 0.1~5' AFTER is_score4`
      );

      // --- 1:1 문의 종료 플래그 ---
      await ensureColumn(
        'bomiora_write_online',
        'is_closed',
        `ADD COLUMN is_closed TINYINT(1) NOT NULL DEFAULT 0 COMMENT '문의 종료 여부' AFTER wr_10`
      );

      // --- 로그인 포인트 푸시 중복 방지 (PointRepository 와 동일 스키마) ---
      await ensureTable(
        'bomiora_fcm_login_point_push',
        `CREATE TABLE IF NOT EXISTS \`bomiora_fcm_login_point_push\` (
          \`mb_id\` VARCHAR(20) NOT NULL,
          \`ymd\` CHAR(10) NOT NULL,
          \`fcm_token_hash\` CHAR(64) NOT NULL DEFAULT '',
          \`sent_at\` DATETIME NOT NULL,
          PRIMARY KEY (\`mb_id\`, \`ymd\`, \`fcm_token_hash\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='로그인 포인트 푸시 발송 기록'`
      );

      // --- SMS/알림톡 OTP (프로필 휴대폰·아이디/비번 찾기) ---
      await ensureTable(
        'bm_member_sms_otp',
        `CREATE TABLE IF NOT EXISTS \`bm_member_sms_otp\` (
          \`otp_id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          \`otp_token\` CHAR(32) NOT NULL COMMENT '클라이언트가 검증 시 제출하는 불투명 토큰',
          \`otp_purpose\` VARCHAR(32) NOT NULL DEFAULT 'password_find' COMMENT '용도 구분',
          \`mb_hp\` VARCHAR(20) NOT NULL COMMENT '하이픈 포함 정규화 번호',
          \`mb_name\` VARCHAR(100) NOT NULL DEFAULT '' COMMENT '요청 시 입력 이름(감사 로그)',
          \`otp_code_hash\` CHAR(64) NOT NULL COMMENT 'SHA-256 hex',
          \`expires_at\` DATETIME NOT NULL COMMENT '만료 시각',
          \`verified_yn\` CHAR(1) NOT NULL DEFAULT 'N' COMMENT 'Y/N/X(실패잠금)',
          \`try_count\` TINYINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '검증 실패 횟수',
          \`ip_addr\` VARCHAR(45) NOT NULL DEFAULT '',
          \`reg_time\` DATETIME NOT NULL,
          PRIMARY KEY (\`otp_id\`),
          UNIQUE KEY \`uk_otp_token\` (\`otp_token\`),
          KEY \`idx_hp_purpose_time\` (\`mb_hp\`, \`otp_purpose\`, \`reg_time\`),
          KEY \`idx_expires\` (\`expires_at\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='회원 휴대폰 OTP'`
      );

      // --- FCM 토큰 ---
      await ensureTable(
        'bomiora_member_fcm_token',
        `CREATE TABLE IF NOT EXISTS \`bomiora_member_fcm_token\` (
          \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          \`mb_id\` VARCHAR(50) NOT NULL COMMENT '회원 ID',
          \`fcm_token\` VARCHAR(512) NOT NULL COMMENT 'FCM 등록 토큰',
          \`fcm_token_hash\` CHAR(64) NOT NULL COMMENT 'SHA256(fcm_token)',
          \`platform\` VARCHAR(16) NOT NULL DEFAULT 'android' COMMENT 'android|ios|web',
          \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          \`updated_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (\`id\`),
          UNIQUE KEY \`uk_fcm_token_hash\` (\`fcm_token_hash\`),
          KEY \`idx_mb_id\` (\`mb_id\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='회원 FCM 디바이스 토큰'`
      );
      await ensureColumn(
        'bomiora_member',
        'mb_notif_order',
        `ADD COLUMN mb_notif_order TINYINT(1) NOT NULL DEFAULT 0 COMMENT '주문 정보 알림'`
      );
      await ensureColumn(
        'bomiora_member',
        'mb_notif_marketing',
        `ADD COLUMN mb_notif_marketing TINYINT(1) NOT NULL DEFAULT 0 COMMENT '마케팅 수신 동의'`
      );
      await ensureColumn(
        'bomiora_member',
        'mb_notif_app_push',
        `ADD COLUMN mb_notif_app_push TINYINT(1) NOT NULL DEFAULT 0 COMMENT '앱 푸시 수신'`
      );
      await ensureColumn(
        'bomiora_member',
        'mb_notif_sms',
        `ADD COLUMN mb_notif_sms TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'SMS 수신'`
      );

      // --- 알림 인박스 ---
      await ensureTable(
        'bomiora_member_notification',
        `CREATE TABLE IF NOT EXISTS \`bomiora_member_notification\` (
          \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          \`mb_id\` VARCHAR(20) NOT NULL DEFAULT '' COMMENT '회원 ID',
          \`notification_id\` VARCHAR(100) NOT NULL DEFAULT '' COMMENT '클라이언트 안정 ID',
          \`type\` VARCHAR(32) NOT NULL DEFAULT '' COMMENT 'point|coupon|review|contact 등',
          \`category\` VARCHAR(50) NOT NULL DEFAULT '' COMMENT '표시용 카테고리',
          \`title\` VARCHAR(255) NOT NULL DEFAULT '',
          \`body\` TEXT NULL,
          \`link_id\` VARCHAR(100) DEFAULT NULL COMMENT '주문/문의/쿠폰 등 연결 ID',
          \`is_read\` TINYINT(1) NOT NULL DEFAULT 0,
          \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (\`id\`),
          UNIQUE KEY \`uk_mb_notification\` (\`mb_id\`, \`notification_id\`),
          KEY \`idx_mb_created\` (\`mb_id\`, \`created_at\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='회원 알림 인박스'`
      );

      // --- 문진표 ---
      await ensureColumn(
        'bomiora_member_health_profiles',
        'answer_10_2',
        `ADD COLUMN answer_10_2 VARCHAR(512) NULL DEFAULT NULL COMMENT '주로 하는 운동(종목)' AFTER answer_10`
      );
      // 처방 장바구니 문진(/api/cart/healthprofile) — INSERT/UPDATE가 answer_10_2 사용
      await ensureColumn(
        'bomiora_shop_health_profiles_cart',
        'answer_10_2',
        `ADD COLUMN answer_10_2 VARCHAR(512) NULL DEFAULT NULL COMMENT '주로 하는 운동(종목)' AFTER answer_10`
      );
      await ensureColumn(
        'bomiora_member_health_profiles',
        'answer_7_1',
        `ADD COLUMN answer_7_1 VARCHAR(255) NULL DEFAULT NULL COMMENT '문진 추가답변' AFTER answer_7`
      );
      await ensureColumn(
        'bomiora_member_health_profiles',
        'answer_13_period',
        `ADD COLUMN answer_13_period VARCHAR(255) NULL DEFAULT NULL AFTER answer_13`
      );
      await ensureColumn(
        'bomiora_member_health_profiles',
        'answer_13_dosage',
        `ADD COLUMN answer_13_dosage VARCHAR(255) NULL DEFAULT NULL AFTER answer_13_period`
      );
      await ensureColumn(
        'bomiora_member_health_profiles',
        'answer_13_medicine',
        `ADD COLUMN answer_13_medicine VARCHAR(512) NULL DEFAULT NULL AFTER answer_13_dosage`
      );
      await ensureColumn(
        'bomiora_member_health_profiles',
        'answer_13_sideeffect',
        `ADD COLUMN answer_13_sideeffect VARCHAR(512) NULL DEFAULT NULL AFTER answer_13_medicine`
      );

      // --- 홈 섹션 노출 ---
      await ensureTable(
        'bomiora_shop_item_display',
        `CREATE TABLE IF NOT EXISTS \`bomiora_shop_item_display\` (
          \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'PK',
          \`section\` VARCHAR(30) NOT NULL DEFAULT '' COMMENT '섹션: new | md_pick',
          \`it_id\` VARCHAR(20) NOT NULL DEFAULT '' COMMENT '상품 ID',
          \`sort_order\` INT NOT NULL DEFAULT 0 COMMENT '노출 순서',
          \`use_yn\` TINYINT(1) NOT NULL DEFAULT 1 COMMENT '노출 여부',
          \`created_by\` VARCHAR(100) NOT NULL DEFAULT '' COMMENT '등록자 ID',
          \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '등록일',
          \`updated_by\` VARCHAR(100) DEFAULT NULL COMMENT '수정자 ID',
          \`updated_at\` DATETIME NULL DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP COMMENT '수정일',
          PRIMARY KEY (\`id\`),
          UNIQUE KEY \`uk_section_it\` (\`section\`, \`it_id\`),
          KEY \`idx_section_use_sort\` (\`section\`, \`use_yn\`, \`sort_order\`),
          KEY \`idx_it_id\` (\`it_id\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='홈 섹션별 상품 노출 순서'`
      );

      // --- 최근 본 상품 ---
      await ensureTable(
        'bomiora_shop_recent_view',
        `CREATE TABLE IF NOT EXISTS bomiora_shop_recent_view (
          rv_id INT AUTO_INCREMENT PRIMARY KEY,
          mb_id VARCHAR(64) NOT NULL,
          it_id VARCHAR(20) NOT NULL,
          it_kind VARCHAR(20) DEFAULT '' COMMENT 'prescription / general',
          rv_time DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          rv_ip VARCHAR(50) DEFAULT NULL,
          UNIQUE KEY uk_mb_it (mb_id, it_id),
          KEY idx_mb_time (mb_id, rv_time)
        ) ENGINE=InnoDB
          DEFAULT CHARSET=utf8mb4
          COLLATE=utf8mb4_unicode_ci
          COMMENT='최근 본 상품'`
      );

      // --- 공지 ---
      await ensureTable(
        'bm_notice',
        `CREATE TABLE IF NOT EXISTS bm_notice (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '공지사항 PK',
          title VARCHAR(255) NOT NULL COMMENT '제목',
          content LONGTEXT NOT NULL COMMENT '내용',
          view_count INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '조회수',
          is_notice TINYINT(1) NOT NULL DEFAULT 0 COMMENT '상단 고정 공지 여부',
          writer_name VARCHAR(100) NOT NULL COMMENT '작성자명',
          created_by VARCHAR(100) NOT NULL COMMENT '등록자 ID',
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '등록일',
          updated_by VARCHAR(100) DEFAULT NULL COMMENT '수정자 ID',
          updated_at DATETIME NULL DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP COMMENT '수정일',
          image_path VARCHAR(500) DEFAULT NULL COMMENT '대표 이미지 경로',
          is_deleted TINYINT(1) NOT NULL DEFAULT 0 COMMENT '삭제 여부',
          PRIMARY KEY (id),
          KEY idx_notice_created_at (created_at),
          KEY idx_notice_deleted (is_deleted),
          KEY idx_notice_is_notice (is_notice),
          KEY idx_notice_search_title (title(191)),
          KEY idx_notice_search_writer (writer_name)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='공지사항'`
      );

      // --- 이벤트 ---
      await ensureTable(
        'bm_event',
        `CREATE TABLE IF NOT EXISTS \`bm_event\` (
          \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'PK',
          \`title\` VARCHAR(255) NOT NULL DEFAULT '' COMMENT '제목',
          \`content\` LONGTEXT NOT NULL COMMENT '내용',
          \`writer_name\` VARCHAR(100) NOT NULL DEFAULT '' COMMENT '작성자명',
          \`image_path\` VARCHAR(500) DEFAULT NULL COMMENT '팝업 이미지',
          \`begin_time\` DATETIME NOT NULL DEFAULT '1970-01-01 00:00:00' COMMENT '이벤트 시작',
          \`end_time\` DATETIME NOT NULL DEFAULT '2099-12-31 23:59:59' COMMENT '이벤트 종료',
          \`sort_order\` INT NOT NULL DEFAULT 0 COMMENT '노출 순서',
          \`view_count\` INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '조회수',
          \`created_by\` VARCHAR(100) NOT NULL DEFAULT '' COMMENT '등록자 ID',
          \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '등록일',
          \`updated_by\` VARCHAR(100) DEFAULT NULL COMMENT '수정자 ID',
          \`updated_at\` DATETIME NULL DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP COMMENT '수정일',
          PRIMARY KEY (\`id\`),
          KEY \`idx_event_active\` (\`begin_time\`, \`end_time\`, \`sort_order\`, \`id\`),
          KEY \`idx_event_title\` (\`title\`(191))
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='이벤트(메인 팝업)'`
      );

      // --- 콘텐츠 ---
      await ensureTable(
        'bm_content',
        `CREATE TABLE IF NOT EXISTS bm_content (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '콘텐츠 게시글 PK',
          category VARCHAR(50) NOT NULL COMMENT '콘텐츠 카테고리',
          thumbnail VARCHAR(500) DEFAULT NULL COMMENT '대표 썸네일(선택)',
          title VARCHAR(255) NOT NULL COMMENT '제목',
          content LONGTEXT NOT NULL COMMENT '내용용(HTML)',
          sort_order INT NOT NULL DEFAULT 0 COMMENT '정렬순서',
          is_notice TINYINT(1) NOT NULL DEFAULT 0 COMMENT '공지 등록 여부',
          is_published TINYINT(1) NOT NULL DEFAULT 1 COMMENT '노출 여부',
          view_count INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '조회수',
          recommend_count INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '추천수',
          writer_name VARCHAR(100) NOT NULL COMMENT '작성자명',
          created_by VARCHAR(100) NOT NULL COMMENT '등록자 ID',
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '등록일',
          updated_by VARCHAR(100) DEFAULT NULL COMMENT '수정자 ID',
          updated_at DATETIME NULL DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP COMMENT '수정일',
          is_deleted TINYINT(1) NOT NULL DEFAULT 0 COMMENT '삭제 여부',
          PRIMARY KEY (id),
          KEY idx_content_deleted (is_deleted),
          KEY idx_content_category (category),
          KEY idx_content_notice (is_notice, created_at),
          KEY idx_content_publish (is_published),
          KEY idx_content_sort (sort_order, id),
          KEY idx_content_title_prefix (title(191))
        ) ENGINE=InnoDB
          DEFAULT CHARSET=utf8mb4
          COLLATE=utf8mb4_unicode_ci
          COMMENT='건강 콘텐츠 게시글'`
      );

      // 기존 bm_content 에 컬럼만 빠진 경우
      await ensureColumn(
        'bm_content',
        'recommend_count',
        `ADD COLUMN recommend_count INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '추천수' AFTER view_count`
      );

      await ensureTable(
        'bm_content_recommend_log',
        `CREATE TABLE IF NOT EXISTS bm_content_recommend_log (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'PK',
          content_id BIGINT UNSIGNED NOT NULL COMMENT 'bm_content.id',
          mb_id VARCHAR(64) NOT NULL COMMENT '회원 ID',
          pf_no INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '미사용. 기본값 0',
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY uk_content_member (content_id, mb_id),
          KEY idx_cr_mb (mb_id),
          KEY idx_cr_content (content_id)
        ) ENGINE=InnoDB
          DEFAULT CHARSET=utf8mb4
          COLLATE=utf8mb4_unicode_ci
          COMMENT='콘텐츠 추천 이력'`
      );

      // --- 배너 ---
      await ensureTable(
        'bm_banner',
        `CREATE TABLE IF NOT EXISTS \`bm_banner\` (
          \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'PK',
          \`title\` VARCHAR(255) NOT NULL DEFAULT '' COMMENT '관리용 제목',
          \`writer_name\` VARCHAR(100) NOT NULL DEFAULT '' COMMENT '등록/수정 관리자명',
          \`link_url\` VARCHAR(500) NOT NULL DEFAULT '' COMMENT '클릭 시 이동 URL',
          \`image_path\` VARCHAR(500) NOT NULL DEFAULT '' COMMENT '이미지 경로',
          \`placement\` VARCHAR(30) NOT NULL DEFAULT 'main' COMMENT '노출 위치',
          \`target_kind\` VARCHAR(20) NOT NULL DEFAULT 'all' COMMENT '상품 구분',
          \`sort_order\` INT NOT NULL DEFAULT 0 COMMENT '노출 순서',
          \`begin_time\` DATETIME NOT NULL DEFAULT '1970-01-01 00:00:00' COMMENT '게시 시작',
          \`end_time\` DATETIME NOT NULL DEFAULT '2099-12-31 23:59:59' COMMENT '게시 종료',
          \`is_use\` TINYINT(1) NOT NULL DEFAULT 1 COMMENT '노출 여부',
          \`is_deleted\` TINYINT(1) NOT NULL DEFAULT 0 COMMENT '삭제 여부',
          \`created_by\` VARCHAR(100) NOT NULL DEFAULT '' COMMENT '등록자 ID',
          \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '등록일',
          \`updated_by\` VARCHAR(100) DEFAULT NULL COMMENT '수정자 ID',
          \`updated_at\` DATETIME NULL DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP COMMENT '수정일',
          PRIMARY KEY (\`id\`),
          KEY \`idx_banner_lookup\` (\`is_deleted\`, \`is_use\`, \`placement\`, \`target_kind\`, \`begin_time\`, \`end_time\`, \`sort_order\`),
          KEY \`idx_banner_title\` (\`title\`(191))
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='슬라이드 배너'`
      );
      await ensureColumn(
        'bm_banner',
        'writer_name',
        `ADD COLUMN writer_name VARCHAR(100) NOT NULL DEFAULT '' COMMENT '등록/수정 관리자명' AFTER title`
      );
      await ensureColumn(
        'bm_banner',
        'image_path',
        `ADD COLUMN image_path VARCHAR(500) NOT NULL DEFAULT '' COMMENT '이미지 경로' AFTER link_url`
      );
      await ensureColumn(
        'bm_banner',
        'placement',
        `ADD COLUMN placement VARCHAR(30) NOT NULL DEFAULT 'main' COMMENT '노출 위치' AFTER image_path`
      );
      await ensureColumn(
        'bm_banner',
        'target_kind',
        `ADD COLUMN target_kind VARCHAR(20) NOT NULL DEFAULT 'all' COMMENT '상품 구분' AFTER placement`
      );

      // --- 공통 카테고리 ---
      await ensureTable(
        'bm_category',
        `CREATE TABLE IF NOT EXISTS bm_category (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '카테고리 PK',
          grp VARCHAR(50) NOT NULL COMMENT '카테고리 그룹 (예: faq)',
          category_name VARCHAR(100) NOT NULL COMMENT '카테고리명',
          is_use TINYINT(1) NOT NULL DEFAULT 1 COMMENT '사용 여부',
          created_by VARCHAR(100) NOT NULL DEFAULT '' COMMENT '등록자',
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '등록일',
          updated_by VARCHAR(100) DEFAULT NULL COMMENT '수정자',
          updated_at DATETIME NULL DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP COMMENT '수정일',
          is_deleted TINYINT(1) NOT NULL DEFAULT 0 COMMENT '삭제 여부',
          PRIMARY KEY (id),
          KEY idx_category_grp (grp),
          KEY idx_category_use (is_use),
          KEY idx_category_deleted (is_deleted)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='공통 카테고리'`
      );
      await ensureColumn(
        'bm_category',
        'created_by',
        `ADD COLUMN created_by VARCHAR(100) NOT NULL DEFAULT '' COMMENT '등록자' AFTER is_use`
      );
      await ensureColumn(
        'bm_category',
        'created_at',
        `ADD COLUMN created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '등록일' AFTER created_by`
      );
      await ensureColumn(
        'bm_category',
        'updated_by',
        `ADD COLUMN updated_by VARCHAR(100) DEFAULT NULL COMMENT '수정자' AFTER created_at`
      );
      await ensureColumn(
        'bm_category',
        'updated_at',
        `ADD COLUMN updated_at DATETIME NULL DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP COMMENT '수정일' AFTER updated_by`
      );
      await ensureColumn(
        'bm_category',
        'is_deleted',
        `ADD COLUMN is_deleted TINYINT(1) NOT NULL DEFAULT 0 COMMENT '삭제 여부'`
      );

      // --- FAQ ---
      await ensureTable(
        'bm_faq',
        `CREATE TABLE IF NOT EXISTS bm_faq (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'FAQ PK',
          category VARCHAR(50) NOT NULL COMMENT 'FAQ 카테고리',
          question VARCHAR(500) NOT NULL COMMENT '질문',
          answer LONGTEXT NOT NULL COMMENT '답변',
          view_count INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '조회수',
          sort_order INT NOT NULL DEFAULT 0 COMMENT '정렬순서',
          is_pinned TINYINT(1) NOT NULL DEFAULT 0 COMMENT '상단 고정 FAQ 여부',
          writer_name VARCHAR(100) NOT NULL DEFAULT '' COMMENT '작성자명',
          created_by VARCHAR(100) NOT NULL DEFAULT '' COMMENT '등록자 ID',
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '등록일',
          updated_by VARCHAR(100) DEFAULT NULL COMMENT '수정자 ID',
          updated_at DATETIME NULL DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP COMMENT '수정일',
          is_deleted TINYINT(1) NOT NULL DEFAULT 0 COMMENT '삭제 여부',
          PRIMARY KEY (id),
          KEY idx_faq_deleted (is_deleted),
          KEY idx_faq_category (category),
          KEY idx_faq_sort (sort_order, id),
          KEY idx_faq_pinned (is_pinned),
          KEY idx_faq_question_prefix (question(191))
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='FAQ'`
      );
      await ensureColumn(
        'bm_faq',
        'writer_name',
        `ADD COLUMN writer_name VARCHAR(100) NOT NULL DEFAULT '' COMMENT '작성자명' AFTER sort_order`
      );
      await ensureColumn(
        'bm_faq',
        'created_by',
        `ADD COLUMN created_by VARCHAR(100) NOT NULL DEFAULT '' COMMENT '등록자 ID' AFTER writer_name`
      );
      await ensureColumn(
        'bm_faq',
        'created_at',
        `ADD COLUMN created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '등록일' AFTER created_by`
      );
      await ensureColumn(
        'bm_faq',
        'updated_by',
        `ADD COLUMN updated_by VARCHAR(100) DEFAULT NULL COMMENT '수정자 ID' AFTER created_at`
      );
      await ensureColumn(
        'bm_faq',
        'updated_at',
        `ADD COLUMN updated_at DATETIME NULL DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP COMMENT '수정일' AFTER updated_by`
      );
      await ensureColumn(
        'bm_faq',
        'is_pinned',
        `ADD COLUMN is_pinned TINYINT(1) NOT NULL DEFAULT 0 COMMENT '상단 고정 FAQ 여부' AFTER sort_order`
      );
      await ensureColumn(
        'bm_faq',
        'is_deleted',
        `ADD COLUMN is_deleted TINYINT(1) NOT NULL DEFAULT 0 COMMENT '삭제 여부'`
      );

      // --- 소셜 신키 ID / 전환 로그 (이미 있으면 스킵) ---
      await ensureColumn(
        'bomiora_member_social_profiles',
        'new_identifier',
        `ADD COLUMN new_identifier VARCHAR(255) NULL DEFAULT NULL COMMENT '신 앱 OAuth identifier' AFTER identifier`
      );
      await ensureIndex(
        'bomiora_member_social_profiles',
        'idx_provider_new_identifier',
        `ALTER TABLE \`bomiora_member_social_profiles\` ADD INDEX idx_provider_new_identifier (provider, new_identifier)`
      );
      await ensureTable(
        'bomiora_social_oauth_migration_log',
        `CREATE TABLE IF NOT EXISTS \`bomiora_social_oauth_migration_log\` (
          \`log_no\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '로그 PK',
          \`mb_id\` VARCHAR(255) NOT NULL DEFAULT '' COMMENT '회원 ID',
          \`provider\` VARCHAR(20) NOT NULL DEFAULT '' COMMENT 'Kakao|Naver',
          \`status\` VARCHAR(20) NOT NULL DEFAULT 'pending' COMMENT 'pending|success|failed',
          \`migration_step\` VARCHAR(30) NOT NULL DEFAULT '' COMMENT '전환 단계',
          \`chain_id\` VARCHAR(32) NOT NULL DEFAULT '' COMMENT '한 번의 시도 묶음 ID',
          \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '기록 시각',
          \`mp_no\` INT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'social profile mp_no',
          \`old_identifier\` VARCHAR(255) NOT NULL DEFAULT '' COMMENT '구 앱 OAuth identifier',
          \`new_identifier\` VARCHAR(255) NOT NULL DEFAULT '' COMMENT '신 앱 OAuth identifier',
          \`oauth_email\` VARCHAR(255) NOT NULL DEFAULT '' COMMENT 'OAuth 이메일',
          \`oauth_name\` VARCHAR(255) NOT NULL DEFAULT '' COMMENT 'OAuth 이름',
          \`oauth_phone\` VARCHAR(50) NOT NULL DEFAULT '' COMMENT 'OAuth 휴대폰',
          \`oauth_sid\` VARCHAR(100) NOT NULL DEFAULT '' COMMENT 'OAuth sid',
          \`ip\` VARCHAR(45) NOT NULL DEFAULT '' COMMENT '요청 IP',
          \`note\` VARCHAR(500) NOT NULL DEFAULT '' COMMENT '메모',
          \`extra_json\` TEXT NULL COMMENT '추가 JSON',
          PRIMARY KEY (\`log_no\`),
          KEY \`idx_chain_id\` (\`chain_id\`),
          KEY \`idx_mb_id\` (\`mb_id\`(100)),
          KEY \`idx_provider_created\` (\`provider\`, \`created_at\`),
          KEY \`idx_status\` (\`status\`),
          KEY \`idx_identifiers\` (\`provider\`, \`old_identifier\`(80), \`new_identifier\`(80))
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='소셜 OAuth 키 전환 감사 로그'`
      );

      await ensureReserveTables();

      _ensured = true;
      console.log('[SchemaEnsure] ensureAppSchema 완료');
    } catch (e) {
      console.warn('[SchemaEnsure] ensureAppSchema 실패(계속 진행):', e.message);
    } finally {
      _ensuring = null;
    }
  })();

  return _ensuring;
}

module.exports = {
  ensureAppSchema,
  ensureColumn,
  ensureTable,
  tableExists,
  columnExists,
};
