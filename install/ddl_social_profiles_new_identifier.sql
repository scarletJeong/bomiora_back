-- .net / 앱 신키 네이버 ID. identifier 는 .kr 구키 ID 로 유지한다.
ALTER TABLE bomiora_member_social_profiles
  ADD COLUMN new_identifier VARCHAR(255) NULL AFTER identifier;

ALTER TABLE bomiora_member_social_profiles
  ADD INDEX idx_provider_new_identifier (provider, new_identifier);
