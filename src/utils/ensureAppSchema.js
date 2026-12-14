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
