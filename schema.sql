-- 【Claude（Anthropic）制作 · 算鱼账 第三阶段】D1 建表
-- 用法：npx.cmd wrangler d1 execute suanyuzhang --remote --file=schema.sql
-- 全部表都带 family_hash（= SHA-256("google:" + Google 帐号编号)，一个 Google 帐号一本账）并建索引
-- seq：每个家庭一个严格递增的版本号，同步只看它，不看手机时间

CREATE TABLE IF NOT EXISTS families (
  family_hash TEXT PRIMARY KEY,
  seq INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- 登录凭证（只存哈希）：一个 Google 帐号一本账，每台手机登录一次就有一个
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  family_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- 资料整行存 JSON（以后加字段不用改表）
CREATE TABLE IF NOT EXISTS boats (
  family_hash TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
  seq INTEGER NOT NULL, server_updated_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (family_hash, id)
);
CREATE INDEX IF NOT EXISTS idx_boats_seq ON boats (family_hash, seq);

CREATE TABLE IF NOT EXISTS items (
  family_hash TEXT NOT NULL, id TEXT NOT NULL, boat_id TEXT NOT NULL, data TEXT NOT NULL,
  seq INTEGER NOT NULL, server_updated_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (family_hash, id)
);
CREATE INDEX IF NOT EXISTS idx_items_seq ON items (family_hash, seq);

CREATE TABLE IF NOT EXISTS receipts (
  family_hash TEXT NOT NULL, id TEXT NOT NULL, boat_id TEXT NOT NULL, date TEXT NOT NULL, data TEXT NOT NULL,
  seq INTEGER NOT NULL, server_updated_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (family_hash, id)
);
CREATE INDEX IF NOT EXISTS idx_receipts_seq ON receipts (family_hash, seq);

-- 照片只存资料，图档在 Google Drive（drive_file_id）
CREATE TABLE IF NOT EXISTS photos (
  family_hash TEXT NOT NULL, id TEXT NOT NULL, receipt_id TEXT, drive_file_id TEXT,
  bytes INTEGER, mime TEXT, data TEXT NOT NULL,
  seq INTEGER NOT NULL, server_updated_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (family_hash, id)
);
CREATE INDEX IF NOT EXISTS idx_photos_seq ON photos (family_hash, seq);

-- 安全：IP 频率限制、家庭码错误封锁（只存 IP 的哈希）
CREATE TABLE IF NOT EXISTS rate_limit (
  ip_hash TEXT NOT NULL, kind TEXT NOT NULL, window_start INTEGER NOT NULL, count INTEGER NOT NULL,
  PRIMARY KEY (ip_hash, kind)
);

-- 每个家庭每天的识别次数
CREATE TABLE IF NOT EXISTS ocr_usage (
  family_hash TEXT NOT NULL, day TEXT NOT NULL, count INTEGER NOT NULL,
  PRIMARY KEY (family_hash, day)
);

-- 手机号 / 用户名登录（一本账最多一个用户名；密码只存 PBKDF2 哈希）
CREATE TABLE IF NOT EXISTS logins (
  name TEXT PRIMARY KEY,
  family_hash TEXT NOT NULL UNIQUE,
  pw TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 找回码（忘记密码用；只存 PBKDF2 哈希）。第一次有人拿找回码时 worker.js 也会自己建这张表
CREATE TABLE IF NOT EXISTS recovery (
  family_hash TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- 手机通知：每台手机的推送地址和要收哪几种（prefs JSON：rest 晚上提醒休息、month 每月 1 号提醒结账、problems 出问题时、feedback 有人写意见）
CREATE TABLE IF NOT EXISTS push_subs (
  endpoint_hash TEXT PRIMARY KEY,
  family_hash TEXT NOT NULL,
  session_hash TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  prefs TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  fails INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_push_family ON push_subs(family_hash);

-- 出问题记录（照片存不进 Drive、识别失败、同步被拒）：好了就删掉
CREATE TABLE IF NOT EXISTS problems (
  family_hash TEXT NOT NULL,
  kind TEXT NOT NULL,
  since INTEGER NOT NULL,
  count INTEGER NOT NULL,
  notified_at INTEGER,
  PRIMARY KEY (family_hash, kind)
);

-- 意见箱：妈妈写哪里不好用，其他手机收到通知、可以标成处理好了
CREATE TABLE IF NOT EXISTS feedback (
  id TEXT PRIMARY KEY,
  family_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  text TEXT NOT NULL,
  tags TEXT NOT NULL,
  context TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0,
  done_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_feedback_family ON feedback(family_hash, created_at);

-- 意见附的照片、视频：一个文件切成很多块，每块是 base64 文字（约 1.6MB；D1 一行最多 2MB）
CREATE TABLE IF NOT EXISTS feedback_files (
  family_hash TEXT NOT NULL,
  file_id TEXT NOT NULL,
  part INTEGER NOT NULL,
  feedback_id TEXT NOT NULL,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (family_hash, file_id, part)
);
CREATE INDEX IF NOT EXISTS idx_feedback_files_day ON feedback_files(family_hash, created_at);

-- 管理员：输对管理员口令的手机（记登录凭证的哈希）；登出就删掉
CREATE TABLE IF NOT EXISTS admins (
  session_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);
