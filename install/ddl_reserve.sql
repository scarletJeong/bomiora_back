-- 파트너(병원예약) 모듈 스키마 (prefix: bomiora_)
-- Asia/Seoul 기준 애플리케이션에서 일정 처리
-- 신규 DB: 이 파일 실행. 기존 DB 컬럼 코멘트는 채팅으로 받은 ALTER COMMENT SQL 사용.

-- ---------------------------------------------------------------------------
-- 병원(파트너) 마스터
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `bomiora_partner` (
  `hs_id` int(11) NOT NULL AUTO_INCREMENT COMMENT '병원 PK',
  `mb_id` varchar(20) NOT NULL DEFAULT '' COMMENT '병원 소유자(원장) 회원아이디. 직원은 partner_member만 사용',
  `hs_name` varchar(100) NOT NULL DEFAULT '' COMMENT '병원명',
  `hs_region_sido` varchar(40) NOT NULL DEFAULT '' COMMENT '시·도',
  `hs_region_sigungu` varchar(40) NOT NULL DEFAULT '' COMMENT '시·군·구',
  `hs_address` varchar(255) NOT NULL DEFAULT '' COMMENT '기본 주소',
  `hs_address_detail` varchar(255) NOT NULL DEFAULT '' COMMENT '상세 주소',
  `hs_lat` decimal(10,7) NOT NULL DEFAULT 0.0000000 COMMENT '위도',
  `hs_lng` decimal(10,7) NOT NULL DEFAULT 0.0000000 COMMENT '경도',
  `hs_specialty` text NOT NULL COMMENT '진료 분류(단일 문자열 또는 JSON)',
  `hs_keywords` varchar(500) NOT NULL DEFAULT '' COMMENT '검색 키워드(쉼표 구분)',
  `hs_description` text NOT NULL COMMENT '병원 소개',
  `hs_hours_json` text NOT NULL COMMENT '요일별 운영시간 JSON',
  `hs_phone_public` varchar(40) NOT NULL DEFAULT '' COMMENT '병원 공개 전화번호',
  `hs_website` varchar(255) NOT NULL DEFAULT '' COMMENT '웹사이트 URL',
  `hs_map_place_url` varchar(500) NOT NULL DEFAULT '' COMMENT '지도 장소 URL',
  `hs_cover_image` varchar(500) NOT NULL DEFAULT '' COMMENT '대표 사진 파일명',
  `hs_photos_json` text NOT NULL COMMENT '병원 사진 목록 JSON(최대 3장)',
  `hs_brochure_path` varchar(500) NOT NULL DEFAULT '' COMMENT '안내자료 파일명',
  `hs_publication_status` varchar(20) NOT NULL DEFAULT 'draft' COMMENT '공개상태. draft|published 등',
  `hs_partner_mb_id` varchar(20) NOT NULL DEFAULT '' COMMENT '파트너 연결 회원아이디(소유자, mb_id와 동기화)',
  `hs_review_status` varchar(20) NOT NULL DEFAULT '' COMMENT '입점심사. editing|pending|approved|stopped|terminated',
  `hs_review_note` varchar(500) NOT NULL DEFAULT '' COMMENT '심사·중지·해지 사유 메모',
  `hs_manager_name` varchar(80) NOT NULL DEFAULT '' COMMENT '입점 담당자 이름',
  `hs_manager_phone` varchar(40) NOT NULL DEFAULT '' COMMENT '입점 담당자 연락처',
  `hs_manager_email` varchar(100) NOT NULL DEFAULT '' COMMENT '입점 담당자 이메일',
  `hs_submitted_at` datetime DEFAULT NULL COMMENT '입점 신청 제출 시각',
  `hs_accept_status` varchar(20) NOT NULL DEFAULT 'accept' COMMENT '예약 접수. accept|pause 등',
  `hs_consult_interval` int(11) NOT NULL DEFAULT 30 COMMENT '상담 간격(분)',
  `hs_lead_hours` int(11) NOT NULL DEFAULT 2 COMMENT '예약 가능 최소 선행 시간',
  `hs_daily_limit` int(11) NOT NULL DEFAULT 0 COMMENT '일일 예약 상한. 0=무제한',
  `hs_same_day` varchar(10) NOT NULL DEFAULT 'allow' COMMENT '당일 예약. allow|deny',
  `hs_list_labels` text COMMENT '목록 노출 라벨 JSON/텍스트',
  `hs_priority` int(11) NOT NULL DEFAULT 0 COMMENT '목록 정렬 우선순위(클수록 앞)',
  `hs_staff_perms` text COMMENT '레거시 병원단위 직원권한(현재는 partner_member.pm_perms 사용)',
  `hs_created_at` datetime NOT NULL DEFAULT '0000-00-00 00:00:00' COMMENT '등록일시',
  `hs_updated_at` datetime NOT NULL DEFAULT '0000-00-00 00:00:00' COMMENT '수정일시',
  PRIMARY KEY (`hs_id`),
  KEY `hs_pub_region` (`hs_publication_status`,`hs_region_sido`,`hs_region_sigungu`),
  KEY `hs_partner_mb_id` (`hs_partner_mb_id`),
  KEY `mb_id` (`mb_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COMMENT='파트너 병원 마스터';

-- ---------------------------------------------------------------------------
-- 의료진
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `bomiora_partner_practitioner` (
  `hp_id` int(11) NOT NULL AUTO_INCREMENT COMMENT '의료진 PK',
  `hs_id` int(11) NOT NULL DEFAULT 0 COMMENT '병원 ID. bomiora_partner.hs_id',
  `hp_name` varchar(80) NOT NULL DEFAULT '' COMMENT '의료진 이름',
  `hp_title` varchar(120) NOT NULL DEFAULT '' COMMENT '직함·직위',
  `hp_specialty_note` varchar(255) NOT NULL DEFAULT '' COMMENT '진료 분야 메모',
  `hp_gender` varchar(10) NOT NULL DEFAULT '' COMMENT '성별',
  `hp_photo` varchar(255) NOT NULL DEFAULT '' COMMENT '대표 사진 파일명',
  `hp_photos_json` text NOT NULL COMMENT '사진 목록 JSON(최대 3장)',
  `hp_bio` text NOT NULL COMMENT '소개',
  `hp_career_json` text NOT NULL COMMENT '경력 JSON 배열',
  `hp_activity_json` text NOT NULL COMMENT '학술·대외활동 JSON 배열',
  `hp_off_days_json` text NOT NULL COMMENT '개인 휴진 요일 JSON',
  `hp_sort` int(11) NOT NULL DEFAULT 0 COMMENT '정렬 순서',
  `hp_publication_status` varchar(20) NOT NULL DEFAULT 'draft' COMMENT '공개상태. draft|published',
  PRIMARY KEY (`hp_id`),
  KEY `hs_id` (`hs_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COMMENT='병원 의료진';

-- ---------------------------------------------------------------------------
-- 진료·가격
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `bomiora_partner_price` (
  `pr_id` int(11) NOT NULL AUTO_INCREMENT COMMENT '가격 항목 PK',
  `hs_id` int(11) NOT NULL DEFAULT 0 COMMENT '병원 ID. bomiora_partner.hs_id',
  `pr_category` varchar(80) NOT NULL DEFAULT '' COMMENT '카테고리(미사용 가능)',
  `pr_item_name` varchar(120) NOT NULL DEFAULT '' COMMENT '진료·시술명',
  `pr_price_text` varchar(120) NOT NULL DEFAULT '' COMMENT '가격 표시문구(문의는 별도 표기)',
  `pr_note` varchar(255) NOT NULL DEFAULT '' COMMENT '비고',
  `pr_sort` int(11) NOT NULL DEFAULT 0 COMMENT '정렬 순서',
  PRIMARY KEY (`pr_id`),
  KEY `hs_id` (`hs_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COMMENT='병원 진료·가격 안내';

-- ---------------------------------------------------------------------------
-- 예약
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `bomiora_partner_booking` (
  `bk_id` int(11) NOT NULL AUTO_INCREMENT COMMENT '예약 PK',
  `hs_id` int(11) NOT NULL DEFAULT 0 COMMENT '병원 ID. bomiora_partner.hs_id',
  `mb_id` varchar(20) NOT NULL DEFAULT '' COMMENT '신청 회원아이디',
  `bk_requested_date` date NOT NULL DEFAULT '0000-00-00' COMMENT '희망 진료일',
  `bk_requested_time` varchar(10) NOT NULL DEFAULT '' COMMENT '희망 시간(HH:MM)',
  `bk_preferred_lang` varchar(40) NOT NULL DEFAULT '' COMMENT '희망 상담 언어',
  `bk_status` varchar(20) NOT NULL DEFAULT 'requested' COMMENT '상태. requested|confirmed|cancelled',
  `bk_consent_version` varchar(40) NOT NULL DEFAULT '' COMMENT '동의한 약관 버전',
  `bk_idempotency_key` varchar(64) NOT NULL DEFAULT '' COMMENT '중복 신청 방지 키',
  `bk_memo_public` varchar(500) NOT NULL DEFAULT '' COMMENT '신청자 공개 메모',
  `bk_applicant_name` varchar(80) NOT NULL DEFAULT '' COMMENT '신청 시점 성함',
  `bk_applicant_phone` varchar(40) NOT NULL DEFAULT '' COMMENT '신청 시점 연락처',
  `bk_consult_title` varchar(120) NOT NULL DEFAULT '' COMMENT '신청 시점 관심진료',
  `bk_tm_area` varchar(10) NOT NULL DEFAULT '' COMMENT '신청 시점 자격확인 거주구분',
  `bk_tm_special` varchar(30) NOT NULL DEFAULT '' COMMENT '신청 시점 자격확인 특별기준',
  `bk_health_json` mediumtext COMMENT '신청 시점 건강프로필 JSON',
  `bk_internal_memo` varchar(1000) NOT NULL DEFAULT '' COMMENT '병원 내부 메모',
  `bk_cancel_reason` varchar(300) NOT NULL DEFAULT '' COMMENT '취소 사유',
  `bk_created_at` datetime NOT NULL DEFAULT '0000-00-00 00:00:00' COMMENT '신청일시',
  `bk_cancelled_at` datetime DEFAULT NULL COMMENT '취소일시',
  PRIMARY KEY (`bk_id`),
  UNIQUE KEY `bk_idempotency_key` (`bk_idempotency_key`),
  KEY `mb_status` (`mb_id`,`bk_status`),
  KEY `hs_id` (`hs_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COMMENT='병원 예약';

CREATE TABLE IF NOT EXISTS `bomiora_partner_booking_event` (
  `ev_id` int(11) NOT NULL AUTO_INCREMENT COMMENT '예약 이벤트 PK',
  `bk_id` int(11) NOT NULL DEFAULT 0 COMMENT '예약 ID. bomiora_partner_booking.bk_id',
  `ev_actor_mb_id` varchar(20) NOT NULL DEFAULT '' COMMENT '상태변경 수행 회원아이디',
  `ev_from_status` varchar(20) NOT NULL DEFAULT '' COMMENT '변경 전 상태',
  `ev_to_status` varchar(20) NOT NULL DEFAULT '' COMMENT '변경 후 상태',
  `ev_created_at` datetime NOT NULL DEFAULT '0000-00-00 00:00:00' COMMENT '이벤트 시각',
  PRIMARY KEY (`ev_id`),
  KEY `bk_id` (`bk_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COMMENT='예약 상태 변경 이력';

-- ---------------------------------------------------------------------------
-- 휴무·즐겨찾기·동의문
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `bomiora_partner_closed_day` (
  `hd_id` int(11) NOT NULL AUTO_INCREMENT COMMENT '휴무일 PK',
  `hs_id` int(11) NOT NULL DEFAULT 0 COMMENT '병원 ID. bomiora_partner.hs_id',
  `hd_date` date NOT NULL DEFAULT '0000-00-00' COMMENT '휴무 날짜',
  `hd_note` varchar(80) NOT NULL DEFAULT '' COMMENT '휴무 메모',
  PRIMARY KEY (`hd_id`),
  UNIQUE KEY `hs_date` (`hs_id`,`hd_date`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COMMENT='병원 지정 휴무일';

CREATE TABLE IF NOT EXISTS `bomiora_partner_favorite` (
  `fv_id` int(11) NOT NULL AUTO_INCREMENT COMMENT '즐겨찾기 PK',
  `mb_id` varchar(20) NOT NULL DEFAULT '' COMMENT '회원아이디',
  `hs_id` int(11) NOT NULL DEFAULT 0 COMMENT '병원 ID. bomiora_partner.hs_id',
  `fv_created_at` datetime NOT NULL DEFAULT '0000-00-00 00:00:00' COMMENT '등록일시',
  PRIMARY KEY (`fv_id`),
  UNIQUE KEY `mb_hs` (`mb_id`,`hs_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COMMENT='회원 병원 즐겨찾기';

CREATE TABLE IF NOT EXISTS `bomiora_partner_consent_text` (
  `ct_id` int(11) NOT NULL AUTO_INCREMENT COMMENT '동의문 PK',
  `ct_purpose` varchar(40) NOT NULL DEFAULT '' COMMENT '용도 코드(예약 동의 등)',
  `ct_version` varchar(40) NOT NULL DEFAULT '' COMMENT '버전',
  `ct_body` text NOT NULL COMMENT '동의문 본문',
  `ct_active` tinyint(1) NOT NULL DEFAULT 1 COMMENT '사용여부. 1=사용',
  `ct_created_at` datetime NOT NULL DEFAULT '0000-00-00 00:00:00' COMMENT '등록일시',
  PRIMARY KEY (`ct_id`),
  KEY `purpose_active` (`ct_purpose`,`ct_active`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COMMENT='예약 동의문';

-- ---------------------------------------------------------------------------
-- FAQ·진료분류·차단
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `bomiora_partner_faq` (
  `fq_id` int(11) NOT NULL AUTO_INCREMENT COMMENT 'FAQ PK',
  `hs_id` int(11) NOT NULL DEFAULT 0 COMMENT '병원 ID. bomiora_partner.hs_id',
  `fq_question` varchar(150) NOT NULL DEFAULT '' COMMENT '질문',
  `fq_answer` text COMMENT '답변',
  `fq_sort` int(11) NOT NULL DEFAULT 0 COMMENT '정렬 순서',
  `fq_active` tinyint(1) NOT NULL DEFAULT 1 COMMENT '사용여부. 1=사용',
  `fq_updated_at` datetime DEFAULT NULL COMMENT '수정일시',
  PRIMARY KEY (`fq_id`),
  KEY `hs_id` (`hs_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COMMENT='병원 FAQ';

CREATE TABLE IF NOT EXISTS `bomiora_partner_specialty` (
  `sp_id` int(11) NOT NULL AUTO_INCREMENT COMMENT '진료 분류 PK',
  `sp_name` varchar(80) NOT NULL DEFAULT '' COMMENT '진료 분류명',
  `sp_sort` int(11) NOT NULL DEFAULT 0 COMMENT '정렬 순서',
  `sp_active` tinyint(1) NOT NULL DEFAULT 1 COMMENT '사용여부. 1=선택가능, 0=숨김',
  PRIMARY KEY (`sp_id`),
  UNIQUE KEY `sp_name` (`sp_name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COMMENT='진료 분류 마스터(본사 관리)';

CREATE TABLE IF NOT EXISTS `bomiora_partner_block` (
  `bl_id` int(11) NOT NULL AUTO_INCREMENT COMMENT '차단 PK',
  `hs_id` int(11) NOT NULL DEFAULT 0 COMMENT '병원 ID. bomiora_partner.hs_id',
  `mb_id` varchar(20) NOT NULL DEFAULT '' COMMENT '차단 대상 회원아이디',
  `bl_name` varchar(80) NOT NULL DEFAULT '' COMMENT '차단 시점 이름',
  `bl_hp` varchar(20) NOT NULL DEFAULT '' COMMENT '차단 시점 연락처',
  `bl_reason` varchar(200) NOT NULL DEFAULT '' COMMENT '차단 사유',
  `bl_created_by` varchar(20) NOT NULL DEFAULT '' COMMENT '등록한 회원아이디',
  `bl_created_at` datetime DEFAULT NULL COMMENT '등록일시',
  PRIMARY KEY (`bl_id`),
  UNIQUE KEY `hs_mb` (`hs_id`, `mb_id`),
  KEY `hs_hp` (`hs_id`, `bl_hp`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COMMENT='병원별 예약 차단 회원';

-- ---------------------------------------------------------------------------
-- 심사 로그·설정·멤버
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `bomiora_partner_review_log` (
  `rl_id` int(11) NOT NULL AUTO_INCREMENT COMMENT '심사 로그 PK',
  `hs_id` int(11) NOT NULL DEFAULT 0 COMMENT '병원 ID. bomiora_partner.hs_id',
  `rl_status` varchar(20) NOT NULL DEFAULT '' COMMENT '당시 상태/액션 코드',
  `rl_note` varchar(500) NOT NULL DEFAULT '' COMMENT '메모·변경 요약',
  `rl_mb_id` varchar(20) NOT NULL DEFAULT '' COMMENT '처리자 회원아이디',
  `rl_mb_name` varchar(80) NOT NULL DEFAULT '' COMMENT '처리자 이름',
  `rl_created_at` datetime DEFAULT NULL COMMENT '처리일시',
  PRIMARY KEY (`rl_id`),
  KEY `hs_id` (`hs_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COMMENT='입점·운영 상태 변경 로그';

CREATE TABLE IF NOT EXISTS `bomiora_partner_setting` (
  `st_key` varchar(50) NOT NULL COMMENT '설정 키',
  `st_value` varchar(255) NOT NULL DEFAULT '' COMMENT '설정 값',
  `st_updated_at` datetime DEFAULT NULL COMMENT '수정일시',
  PRIMARY KEY (`st_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COMMENT='파트너 모듈 운영 기본값';

CREATE TABLE IF NOT EXISTS `bomiora_partner_member` (
  `pm_id` int(11) NOT NULL AUTO_INCREMENT COMMENT '파트너 멤버 PK',
  `hs_id` int(11) NOT NULL DEFAULT 0 COMMENT '병원 ID. bomiora_partner.hs_id',
  `mb_id` varchar(20) NOT NULL DEFAULT '' COMMENT '회원아이디. bomiora_member.mb_id',
  `pm_role` varchar(20) NOT NULL DEFAULT 'staff' COMMENT '역할. owner=소유자(원장), staff=직원',
  `pm_perms` text COMMENT '직원 메뉴 권한 JSON. owner는 NULL/미사용',
  `pm_created_by` varchar(20) NOT NULL DEFAULT '' COMMENT '등록한 회원아이디',
  `pm_created_at` datetime DEFAULT NULL COMMENT '등록일시',
  PRIMARY KEY (`pm_id`),
  UNIQUE KEY `hs_mb` (`hs_id`,`mb_id`),
  KEY `mb_id` (`mb_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COMMENT='파트너 병원 소속 멤버(원장·직원)';
