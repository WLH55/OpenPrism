// SQLite 存储引擎（ADR 0008）：领域表建模 + WAL + synchronous=FULL。
// 全部 DDL 收敛在本文件；各 store 持有 DatabaseSync 做同步读写（persona 注入/会话签发的同步语义不破）。
// harness 零平台依赖铁律不破：node:sqlite 只允许出现在 src/app 层。

import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

// 2（2026-10-01）：删遗留七表（L1/L2/L3 旧记忆六表 + model_config），存量库由 dropLegacyTables 收尾
export const SCHEMA_VERSION = 2;

const DDL = `
CREATE TABLE IF NOT EXISTS users (
  uid        TEXT PRIMARY KEY,
  username   TEXT NOT NULL UNIQUE,
  salt       TEXT NOT NULL,
  pwd_hash   TEXT NOT NULL,
  created_ts INTEGER NOT NULL,
  avatar     TEXT,
  emoji      TEXT NOT NULL DEFAULT '',
  color      TEXT NOT NULL DEFAULT '',
  builtins_seeded INTEGER NOT NULL DEFAULT 0,
  tz_offset_minutes INTEGER
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  uid        TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_sessions_uid ON sessions(uid);

-- 账本：五类记录（event 流水 / plan 计划 / checkin 打卡 / void 作废 / goal 目标）单表继承，
-- (uid, seq) 主键 = 用户内追加序；void 引用 target_seq，折叠层剔除、审计保留。
-- goal（2026-09-28 B1，SDD 个人工作台业务借鉴）：方向/阶段/项目层级一等公民；
-- 修订 = 追加新快照（同 goalId 最新胜出），void 仅真删；title/due 复用既有列。
CREATE TABLE IF NOT EXISTS ledger_entries (
  uid         TEXT NOT NULL,
  seq         INTEGER NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('event','plan','checkin','void','goal')),
  ts          INTEGER NOT NULL,
  source      TEXT NOT NULL CHECK (source IN ('agent','ui')),
  actor_conv  TEXT,
  actor_agent TEXT,
  time        INTEGER,
  category    TEXT,
  note        TEXT,
  value       REAL,
  unit        TEXT,
  attrs_json  TEXT,
  plan_id     TEXT,
  title       TEXT,
  scope       TEXT,
  due         TEXT,
  ndays       INTEGER,
  times_per_period INTEGER, -- 习惯计划：每周期目标数（day=每日次数；week/month/year=每期不同日数）。NULL=一次性本周期计划（2026-09-30 习惯化）
  details           TEXT,   -- 计划执行内容（2026-10-17 计划执行内容存储与AI读取）：组数×次数/步骤/要点的自由文本，AI 单查全文指导执行
  weekdays_json     TEXT,   -- 计划星期约束（2026-12-25 Phase 2）：JSON 数组（1=周一…7=周日）
  checkin_plan_id TEXT,
  at          INTEGER,
  done        INTEGER,
  target_seq  INTEGER,
  reason      TEXT,
  goal_id     TEXT,
  level       TEXT,
  parent_id   TEXT,
  g_why       TEXT,
  g_outcome   TEXT,
  g_metric    TEXT,
  g_next_step TEXT,
  g_status    TEXT,
  plan_goal_id TEXT,
  PRIMARY KEY (uid, seq)
);
CREATE INDEX IF NOT EXISTS idx_ledger_kind_time ON ledger_entries(uid, kind, time);
CREATE INDEX IF NOT EXISTS idx_ledger_category ON ledger_entries(uid, category, time);

CREATE TABLE IF NOT EXISTS conversations (
  cid           TEXT PRIMARY KEY,
  uid           TEXT NOT NULL,
  title         TEXT NOT NULL DEFAULT '',
  agent_id      TEXT,
  model_provider_id TEXT,
  pinned        INTEGER NOT NULL DEFAULT 0,
  switches_json TEXT NOT NULL DEFAULT '[]',
  created_ts    INTEGER NOT NULL,
  scene         TEXT
);
CREATE INDEX IF NOT EXISTS idx_conv_uid ON conversations(uid, created_ts);

-- 会话九事件（harness/session/events.ts 词表）：cid = 聊天 cid（feed: 前缀 = 定时提醒会话）。
-- event_json 保留九事件完整原文（content 块多态由 harness 类型管校验）；role 为消息类冗余列。
CREATE TABLE IF NOT EXISTS conversation_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  cid        TEXT NOT NULL,
  seq        INTEGER NOT NULL,
  type       TEXT NOT NULL,
  ts         INTEGER NOT NULL,
  role       TEXT,
  event_json TEXT NOT NULL,
  UNIQUE (cid, seq)
);
CREATE INDEX IF NOT EXISTS idx_events_type ON conversation_events(cid, type, seq);

CREATE TABLE IF NOT EXISTS agents (
  id                TEXT PRIMARY KEY,
  uid               TEXT NOT NULL,
  name              TEXT NOT NULL,
  persona_md        TEXT NOT NULL DEFAULT '',
  bindings_json     TEXT NOT NULL DEFAULT '{}',
  description       TEXT NOT NULL DEFAULT '',
  emoji             TEXT NOT NULL DEFAULT '',
  color             TEXT NOT NULL DEFAULT '',
  avatar            TEXT,
  language          TEXT NOT NULL DEFAULT '',
  model_provider_id TEXT,
  created_ts        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agents_uid ON agents(uid);

CREATE TABLE IF NOT EXISTS skills (
  id            TEXT PRIMARY KEY,
  uid           TEXT NOT NULL,
  name          TEXT NOT NULL,
  description   TEXT NOT NULL DEFAULT '',
  when_to_use   TEXT,
  body_md       TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('ready','installing','failed')),
  version       TEXT,
  enabled       INTEGER NOT NULL DEFAULT 1,
  image_tag     TEXT,
  pkg_sha       TEXT,
  install_error TEXT,
  created_ts    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_skills_uid ON skills(uid);

CREATE TABLE IF NOT EXISTS mcps (
  id           TEXT PRIMARY KEY,
  uid          TEXT NOT NULL,
  name         TEXT NOT NULL,
  url          TEXT NOT NULL,
  headers_json TEXT,
  created_ts   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mcps_uid ON mcps(uid);

CREATE TABLE IF NOT EXISTS tasks (
  id                TEXT PRIMARY KEY,
  uid               TEXT NOT NULL,
  agent_id          TEXT,
  title             TEXT NOT NULL,
  instruction       TEXT NOT NULL,
  trigger_json      TEXT NOT NULL,
  enabled           INTEGER NOT NULL DEFAULT 1,
  tz_offset_minutes INTEGER NOT NULL DEFAULT 0,
  created_ts        INTEGER NOT NULL,
  last_run_ts       INTEGER,
  notify_channel    TEXT,
  builtin           TEXT,
  customized        INTEGER NOT NULL DEFAULT 0 -- 内置任务指令已被用户改过（2026-09-30 任务编辑）：ensureBuiltins 单源同步跳过
);
CREATE INDEX IF NOT EXISTS idx_tasks_uid ON tasks(uid, enabled);

CREATE TABLE IF NOT EXISTS task_runs (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  uid     TEXT NOT NULL,
  task_id TEXT NOT NULL,
  ts      INTEGER NOT NULL,
  status  TEXT NOT NULL CHECK (status IN ('ran','skipped','failed')),
  detail  TEXT
);
CREATE INDEX IF NOT EXISTS idx_runs_task ON task_runs(uid, task_id, ts);

CREATE TABLE IF NOT EXISTS notifications (
  uid     TEXT NOT NULL,
  seq     INTEGER NOT NULL,
  ts      INTEGER NOT NULL,
  kind    TEXT NOT NULL,
  task_id TEXT,
  text    TEXT NOT NULL,
  read_ts INTEGER,
  PRIMARY KEY (uid, seq)
);

-- 微信机器人绑定（2026-09-27 iLink 桥；2026-12-25 起应用层已停用，保留表以利回滚）
CREATE TABLE IF NOT EXISTS wechat_binds (
  uid           TEXT PRIMARY KEY,
  bot_token_enc TEXT NOT NULL,
  ilink_bot_id  TEXT NOT NULL,
  ilink_user_id TEXT NOT NULL,
  state         TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','expired')),
  bound_ts      INTEGER NOT NULL
);

-- 企业微信自建应用（微信插件）唯一微信双向通道（2026-12-25 Phase 1 替换 iLink）
CREATE TABLE IF NOT EXISTS wecom_binds (
  uid             TEXT PRIMARY KEY,
  corp_id         TEXT NOT NULL,
  agent_id        INTEGER NOT NULL,
  secret_enc      TEXT NOT NULL,
  token_enc       TEXT NOT NULL,
  aes_key_enc     TEXT NOT NULL,
  allow_user      TEXT NOT NULL,
  enabled         INTEGER NOT NULL DEFAULT 1,
  created_ts      INTEGER NOT NULL,
  updated_ts      INTEGER NOT NULL,
  last_inbound_ts INTEGER,
  last_push_ts    INTEGER,
  last_push_err   TEXT
);

CREATE TABLE IF NOT EXISTS memory_meta (
  uid         TEXT PRIMARY KEY,
  last_run_ts INTEGER,
  runs        INTEGER NOT NULL DEFAULT 0
);

-- 记忆条目化（2026-09-10，WeKnora 化重构 Spec §6.1）：条目 = 唯一真相，supersede 链不物理删除。
-- 旧 L1/L2/L3 六表已删（2026-10-01，dropLegacyTables）；老库升级时 migrateLegacyMemory 先吸收后删表。
-- kind 增 interest（2026-09-18 主题计数晋升）；存量库 CHECK 无 interest，由 ensureInterestKind 重建表迁移。
CREATE TABLE IF NOT EXISTS memory_items (
  uid           TEXT NOT NULL,
  id            TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('profile','preference','fact','task','interest','state')),
  status        TEXT NOT NULL CHECK (status IN ('active','superseded','archived','pending')),
  origin        TEXT NOT NULL CHECK (origin IN ('explicit','extracted','manual')),
  topic         TEXT NOT NULL DEFAULT '',
  norm_key      TEXT NOT NULL,
  content       TEXT NOT NULL,
  importance    INTEGER NOT NULL DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
  source_ref    TEXT,
  valid_from    INTEGER NOT NULL,
  invalid_at    INTEGER,
  superseded_by TEXT,
  expires_at    INTEGER,
  last_used_ts  INTEGER,
  use_count     INTEGER NOT NULL DEFAULT 0,
  slot_key      TEXT,
  state_status  TEXT CHECK (state_status IS NULL OR state_status IN ('ongoing','resolved')),
  PRIMARY KEY (uid, id)
);
CREATE INDEX IF NOT EXISTS idx_memory_items_key ON memory_items(uid, norm_key, status);
CREATE INDEX IF NOT EXISTS idx_memory_items_live ON memory_items(uid, status, importance, valid_from);

-- FTS5 倒排索引（2026-12-25 Phase 2，Node 22 原生内置）：仅索引 status='active' 条目，分词为 CJK Bigram + 停用词过滤单字 + ASCII 词
CREATE VIRTUAL TABLE IF NOT EXISTS memory_items_fts USING fts5(
  item_id UNINDEXED,
  uid UNINDEXED,
  tokens,
  tokenize='unicode61 remove_diacritics 0'
);

-- 墓碑：只存指纹与主题（不存原文），阻止后台蒸馏复活用户已删除的记忆
CREATE TABLE IF NOT EXISTS memory_tombstones (
  uid         TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  topic       TEXT NOT NULL DEFAULT '',
  source_ref  TEXT,
  created_ts  INTEGER NOT NULL,
  PRIMARY KEY (uid, fingerprint)
);

-- 主题计数（2026-09-18，WeKnora memory_topic_stats 移植）：同一主题跨对话重复出现 → 计数，
-- 达阈值自动晋升 interest 记忆；aliases 收录历次说法（归一索引 + interest 向量重建原料）；
-- forgotten_ts = 用户"不再追踪"（永不再自动晋升）；promoted_ts 防重复晋升。
CREATE TABLE IF NOT EXISTS memory_topic_stats (
  uid            TEXT NOT NULL,
  normalized_key TEXT NOT NULL,
  topic          TEXT NOT NULL,
  aliases_json   TEXT NOT NULL DEFAULT '[]',
  hits           INTEGER NOT NULL DEFAULT 0,
  last_seen_ts   INTEGER NOT NULL,
  promoted_ts    INTEGER,
  forgotten_ts   INTEGER,
  PRIMARY KEY (uid, normalized_key)
);

-- 多模型接入（2026-09-07）：model_providers 多行 + model_active 激活指针；旧单表 model_config 已删（2026-10-01）。
CREATE TABLE IF NOT EXISTS model_providers (
  id             TEXT PRIMARY KEY,
  uid            TEXT NOT NULL,
  platform       TEXT NOT NULL DEFAULT '',
  base_url       TEXT NOT NULL,
  model          TEXT NOT NULL,
  context_window INTEGER,
  key_enc        TEXT,
  created_ts     INTEGER NOT NULL,
  multimodal     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_model_providers_uid ON model_providers(uid, created_ts);

CREATE TABLE IF NOT EXISTS model_active (
  uid         TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL
);

-- 向量召回（2026-09-18，WeKnora memory_item_embeddings 移植）：BLOB（小端 float32）= 唯一真相；
-- model_id = providerId:model名（换提供方或换模型名 → 旧向量自然失效，由回填按新模型重建）；
-- source_fingerprint = 条目内容指纹（内容变更即重算）。个人规模进程内余弦扫描，不用向量索引扩展。
CREATE TABLE IF NOT EXISTS memory_item_embeddings (
  uid                TEXT NOT NULL,
  item_id            TEXT NOT NULL,
  model_id           TEXT NOT NULL,
  dims               INTEGER NOT NULL,
  vector             BLOB NOT NULL,
  source_fingerprint TEXT NOT NULL,
  created_ts         INTEGER NOT NULL,
  PRIMARY KEY (uid, item_id)
);

-- 查询向量缓存（铁律 2 的确定性面）：同文本同模型只算一次；注入块因此 = 库状态（含本表）+ 日志内
-- query 文本 的确定性推导，重放无需任何外部调用。
CREATE TABLE IF NOT EXISTS query_vectors (
  uid         TEXT NOT NULL,
  text_key    TEXT NOT NULL,
  model_id    TEXT NOT NULL,
  dims        INTEGER NOT NULL,
  vector      BLOB NOT NULL,
  created_ts  INTEGER NOT NULL,
  PRIMARY KEY (uid, text_key, model_id)
);

CREATE TABLE IF NOT EXISTS archives (
  uid        TEXT PRIMARY KEY,
  list_json  TEXT NOT NULL DEFAULT '[]',
  updated_ts INTEGER
);

-- 今天页自定义卡片（2026-10-12 工作台化一期；2026-12-26 P2 扩展为 6 类活卡片）：
-- Agent/用户创建的配置驱动小卡，payload_json 按 kind 严格校验后落库，渲染在前端按 kind 分发。
CREATE TABLE IF NOT EXISTS widgets (
  id          TEXT PRIMARY KEY,
  uid         TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('note','progress','metric','habit_grid','feed','checklist')),
  title       TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  sort        INTEGER NOT NULL DEFAULT 0,
  created_ts  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_widgets_uid ON widgets(uid, sort);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 7 天个人实验（2026-12-26 P3）：冻结开始前 7 天基线，实时对比实验期变化
CREATE TABLE IF NOT EXISTS experiments (
  id            TEXT PRIMARY KEY,
  uid           TEXT NOT NULL,
  title         TEXT NOT NULL,
  hypothesis    TEXT NOT NULL DEFAULT '',
  metric_type   TEXT NOT NULL CHECK (metric_type IN ('checkins','habit','category')),
  metric_ref    TEXT NOT NULL DEFAULT '',
  start_date    TEXT NOT NULL,
  end_date      TEXT NOT NULL,
  baseline_json TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('active','concluded','abandoned')),
  conclusion    TEXT,
  created_ts    INTEGER NOT NULL,
  concluded_ts  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_experiments_uid ON experiments(uid, status, created_ts);

-- 图片内容寻址存储（2026-10-17 媒体膨胀治理）：base64 不再内联进 conversation_events.event_json，
-- 事件里 image 块只留 blobRef（sha256 hex）。ref 即拉图能力凭证（不可枚举），同图天然去重；
-- 已知取舍：删除会话不回收 blobs（无反向引用，泄漏量级 MB/图，后续可加 GC）。
CREATE TABLE IF NOT EXISTS conversation_blobs (
  ref        TEXT PRIMARY KEY,
  media_type TEXT NOT NULL,
  data       BLOB NOT NULL,
  created_ts INTEGER NOT NULL
);
`;

/** 存量库补列（CREATE TABLE IF NOT EXISTS 不会给已存在的表加列） */
function ensureColumn(db: DatabaseSync, table: string, column: string, decl: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[];
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
}

/**
 * 存量库 memory_items 的 kind CHECK 不含 interest（SQLite 改 CHECK 只能重建表）：
 * 检测建表 SQL 里没有 interest 即重建（数据原样搬运 + 重建索引）；幂等，新库直接跳过。
 */
function ensureInterestKind(db: DatabaseSync): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memory_items'").get() as
    | { sql: string }
    | undefined;
  if (!row || row.sql.includes("'task','interest'")) return;
  // 重建跨多条自动提交 DDL——包进事务（SQLite DDL 可回滚），中途崩溃不留半迁移态
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
    CREATE TABLE memory_items_rebuild (
      uid           TEXT NOT NULL,
      id            TEXT NOT NULL,
      kind          TEXT NOT NULL CHECK (kind IN ('profile','preference','fact','task','interest')),
      status        TEXT NOT NULL CHECK (status IN ('active','superseded','archived','pending')),
      origin        TEXT NOT NULL CHECK (origin IN ('explicit','extracted','manual')),
      topic         TEXT NOT NULL DEFAULT '',
      norm_key      TEXT NOT NULL,
      content       TEXT NOT NULL,
      importance    INTEGER NOT NULL DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
      source_ref    TEXT,
      valid_from    INTEGER NOT NULL,
      invalid_at    INTEGER,
      superseded_by TEXT,
      expires_at    INTEGER,
      last_used_ts  INTEGER,
      use_count     INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (uid, id)
    );
    INSERT INTO memory_items_rebuild (uid, id, kind, status, origin, topic, norm_key, content, importance, source_ref, valid_from, invalid_at, superseded_by, expires_at, last_used_ts, use_count)
      SELECT uid, id, kind, status, origin, topic, norm_key, content, importance, source_ref, valid_from, invalid_at, superseded_by, expires_at, last_used_ts, use_count FROM memory_items;
    DROP TABLE memory_items;
    ALTER TABLE memory_items_rebuild RENAME TO memory_items;
    CREATE INDEX IF NOT EXISTS idx_memory_items_key ON memory_items(uid, norm_key, status);
    CREATE INDEX IF NOT EXISTS idx_memory_items_live ON memory_items(uid, status, importance, valid_from);
  `);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * 存量库 memory_items 的 kind CHECK 补 state + slot_key / state_status 列（2026-12-25 Phase 2）：
 * 检测建表 SQL 里没有 'state' 即事务重建表；幂等，新库直接跳过。
 */
function ensureStateKind(db: DatabaseSync): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memory_items'").get() as
    | { sql: string }
    | undefined;
  if (!row || row.sql.includes("'state'")) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
    CREATE TABLE memory_items_rebuild (
      uid           TEXT NOT NULL,
      id            TEXT NOT NULL,
      kind          TEXT NOT NULL CHECK (kind IN ('profile','preference','fact','task','interest','state')),
      status        TEXT NOT NULL CHECK (status IN ('active','superseded','archived','pending')),
      origin        TEXT NOT NULL CHECK (origin IN ('explicit','extracted','manual')),
      topic         TEXT NOT NULL DEFAULT '',
      norm_key      TEXT NOT NULL,
      content       TEXT NOT NULL,
      importance    INTEGER NOT NULL DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
      source_ref    TEXT,
      valid_from    INTEGER NOT NULL,
      invalid_at    INTEGER,
      superseded_by TEXT,
      expires_at    INTEGER,
      last_used_ts  INTEGER,
      use_count     INTEGER NOT NULL DEFAULT 0,
      slot_key      TEXT,
      state_status  TEXT CHECK (state_status IS NULL OR state_status IN ('ongoing','resolved')),
      PRIMARY KEY (uid, id)
    );
    INSERT INTO memory_items_rebuild (uid, id, kind, status, origin, topic, norm_key, content, importance, source_ref, valid_from, invalid_at, superseded_by, expires_at, last_used_ts, use_count)
      SELECT uid, id, kind, status, origin, topic, norm_key, content, importance, source_ref, valid_from, invalid_at, superseded_by, expires_at, last_used_ts, use_count FROM memory_items;
    DROP TABLE memory_items;
    ALTER TABLE memory_items_rebuild RENAME TO memory_items;
    CREATE INDEX IF NOT EXISTS idx_memory_items_key ON memory_items(uid, norm_key, status);
    CREATE INDEX IF NOT EXISTS idx_memory_items_live ON memory_items(uid, status, importance, valid_from);
  `);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * 存量库 ledger_entries 的 kind CHECK 不含 goal（SQLite 改 CHECK 只能重建表）：
 * 检测建表 SQL 里没有 'goal' 即重建（数据原样搬运 + 重建索引 + 补 goal 列）；幂等，新库直接跳过。
 * 导出仅为迁移测试（test/app-fold-goal.test.ts），调用方只有 openDb。
 */
export function ensureGoalKind(db: DatabaseSync): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ledger_entries'").get() as
    | { sql: string }
    | undefined;
  if (!row || row.sql.includes("'void','goal'")) return;
  // 重建跨多条自动提交 DDL——包进事务（SQLite DDL 可回滚），中途崩溃不留半迁移态（账本表尤其致命）
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
    CREATE TABLE ledger_entries_rebuild (
      uid         TEXT NOT NULL,
      seq         INTEGER NOT NULL,
      kind        TEXT NOT NULL CHECK (kind IN ('event','plan','checkin','void','goal')),
      ts          INTEGER NOT NULL,
      source      TEXT NOT NULL CHECK (source IN ('agent','ui')),
      actor_conv  TEXT,
      actor_agent TEXT,
      time        INTEGER,
      category    TEXT,
      note        TEXT,
      value       REAL,
      unit        TEXT,
      attrs_json  TEXT,
      plan_id     TEXT,
      title       TEXT,
      scope       TEXT,
      due         TEXT,
      ndays       INTEGER,
      times_per_period INTEGER,
      checkin_plan_id TEXT,
      at          INTEGER,
      done        INTEGER,
      target_seq  INTEGER,
      reason      TEXT,
      goal_id     TEXT,
      level       TEXT,
      parent_id   TEXT,
      g_why       TEXT,
      g_outcome   TEXT,
      g_metric    TEXT,
      g_next_step TEXT,
      g_status    TEXT,
      plan_goal_id TEXT,
      PRIMARY KEY (uid, seq)
    );
    INSERT INTO ledger_entries_rebuild (uid, seq, kind, ts, source, actor_conv, actor_agent, time, category, note, value, unit, attrs_json, plan_id, title, scope, due, ndays, checkin_plan_id, at, done, target_seq, reason)
      SELECT uid, seq, kind, ts, source, actor_conv, actor_agent, time, category, note, value, unit, attrs_json, plan_id, title, scope, due, ndays, checkin_plan_id, at, done, target_seq, reason FROM ledger_entries;
    DROP TABLE ledger_entries;
    ALTER TABLE ledger_entries_rebuild RENAME TO ledger_entries;
    CREATE INDEX IF NOT EXISTS idx_ledger_kind_time ON ledger_entries(uid, kind, time);
    CREATE INDEX IF NOT EXISTS idx_ledger_category ON ledger_entries(uid, category, time);
  `);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * 存量库 widgets 的 kind CHECK 扩展到 6 类（2026-12-26 P2）：
 * 检测建表 SQL 里不含 'checklist' 即事务重建表；幂等，新库直接跳过。
 */
export function ensureWidgetKinds(db: DatabaseSync): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'widgets'").get() as
    | { sql: string }
    | undefined;
  if (!row || row.sql.includes("'checklist'")) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
    CREATE TABLE widgets_rebuild (
      id           TEXT PRIMARY KEY,
      uid          TEXT NOT NULL,
      kind         TEXT NOT NULL CHECK (kind IN ('note','progress','metric','habit_grid','feed','checklist')),
      title        TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      sort         INTEGER NOT NULL DEFAULT 0,
      created_ts   INTEGER NOT NULL
    );
    INSERT INTO widgets_rebuild (id, uid, kind, title, payload_json, sort, created_ts)
      SELECT id, uid, kind, title, payload_json, sort, created_ts FROM widgets;
    DROP TABLE widgets;
    ALTER TABLE widgets_rebuild RENAME TO widgets;
    CREATE INDEX IF NOT EXISTS idx_widgets_uid ON widgets(uid, sort);
  `);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** 打开（或创建）数据库：DDL 幂等；":memory:" 供测试 */
export function openDb(dbPath: string): DatabaseSync {
  if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode=WAL;");
  db.exec("PRAGMA synchronous=FULL;");
  db.exec("PRAGMA busy_timeout=5000;");
  db.exec("PRAGMA foreign_keys=ON;");
  db.exec(DDL);
  ensureColumn(db, "conversations", "model_provider_id", "TEXT"); // 会话级模型绑定（2026-09-07）
  ensureColumn(db, "conversations", "pinned", "INTEGER NOT NULL DEFAULT 0"); // 置顶（定时提醒会话）
  ensureColumn(db, "conversations", "scene", "TEXT"); // 场景标签（2026-10-12 工作台化一期）：可选，侧栏按场景过滤
  ensureColumn(db, "tasks", "notify_channel", "TEXT"); // 任务级通知渠道（inapp 默认 | wechat，2026-09-27）
  ensureColumn(db, "tasks", "builtin", "TEXT"); // 内置任务标记（daily-brief|daily-report|weekly-review，2026-09-29）
  ensureColumn(db, "users", "builtins_seeded", "INTEGER NOT NULL DEFAULT 0"); // 内置三件套种子一次性标记（删了不复活，2026-09-29）
  ensureColumn(db, "users", "tz_offset_minutes", "INTEGER"); // 用户档案时区（2026-09-29：浏览器上报/个人资料页可改；agent 工具层与微信对话统一口径）
  // 伙伴创建向导（2026-09-07，对齐 DeepTutor）：身份字段 + 回复语言 + 默认模型；persona_md 语义升级为「灵魂」
  ensureColumn(db, "agents", "description", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "agents", "emoji", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "agents", "color", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "agents", "avatar", "TEXT"); // data:image/* data URL，≤200KB
  ensureColumn(db, "agents", "language", "TEXT NOT NULL DEFAULT ''"); // ''=自动跟随 | zh | en
  ensureColumn(db, "agents", "model_provider_id", "TEXT"); // 伙伴默认模型；NULL = 跟随会话/全局
  // 记忆条目化（2026-09-10）：调度与水位线状态扩列（chat 水位线 / ledger 水位线 / tasks 指纹 / 去抖计划 / 在飞 / 提取节流 / 整理时钟）
  ensureColumn(db, "memory_meta", "extract_cursor", "INTEGER");
  ensureColumn(db, "memory_meta", "ledger_cursor", "INTEGER");
  ensureColumn(db, "memory_meta", "tasks_fingerprint", "TEXT");
  ensureColumn(db, "memory_meta", "scheduled_ts", "INTEGER");
  ensureColumn(db, "memory_meta", "in_flight_since", "INTEGER");
  ensureColumn(db, "memory_meta", "last_extract_ts", "INTEGER");
  ensureColumn(db, "memory_meta", "consolidated_ts", "INTEGER");
  // 主题计数与向量召回（2026-09-18）：晋升阈值（NULL=默认 3）+ 记忆绑定的 embedding 提供方（NULL=语义召回关闭）
  ensureColumn(db, "memory_meta", "interest_threshold", "INTEGER");
  ensureColumn(db, "memory_meta", "embedding_provider_id", "TEXT");
  ensureColumn(db, "model_providers", "kind", "TEXT NOT NULL DEFAULT 'chat'"); // 提供方用途（chat|embedding，2026-09-18）
  ensureColumn(db, "model_providers", "multimodal", "INTEGER NOT NULL DEFAULT 0"); // 该模型是否支持图片识别（对话里发图的前提）
  // 用户形象（头像/emoji/色盘，与 agents 同字段同校验）
  ensureColumn(db, "users", "avatar", "TEXT");
  ensureColumn(db, "users", "emoji", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "users", "color", "TEXT NOT NULL DEFAULT ''");
  ensureInterestKind(db); // 存量库 kind CHECK 补 interest（重建表，幂等）
  ensureStateKind(db); // 存量库 kind CHECK 补 state + slot_key/state_status（重建表，幂等，2026-12-25 Phase 2）
  ensureColumn(db, "memory_items", "slot_key", "TEXT");
  ensureColumn(db, "memory_items", "state_status", "TEXT");
  ensureGoalKind(db); // 存量库 kind CHECK 补 goal + goal 列（重建表，幂等，2026-09-28 B1）
  ensureWidgetKinds(db); // 存量库 widgets CHECK 扩 6 类活卡片（重建表，幂等，2026-12-26 P2）
  // 习惯化 + 任务编辑新列（2026-09-30）：必须在 ensureGoalKind 之后——重建会 DROP 原表，先加的列会被带走
  ensureColumn(db, "ledger_entries", "times_per_period", "INTEGER");
  ensureColumn(db, "tasks", "customized", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "ledger_entries", "details", "TEXT"); // 计划执行内容（2026-10-17 计划执行内容存储与AI读取）
  ensureColumn(db, "ledger_entries", "weekdays_json", "TEXT"); // 计划星期约束（2026-12-25 Phase 2）
  // 任务微信推送上下文锚（2026-09-30）：空 contextToken 凭空推送 iLink 可拒（ret=-2 prepare failed 实锤），
  // 存最近入站消息的 token 供主动推送复用
  ensureColumn(db, "wechat_binds", "last_context_token", "TEXT");
  ensureColumn(db, "wechat_binds", "last_msg_ts", "INTEGER");
  // 技能安装态（2026-10-21 技能系统 Docker 沙箱化）：存量粘贴技能默认 ready+enabled；image_tag 为空 = 无脚本执行面
  ensureColumn(db, "skills", "status", "TEXT NOT NULL DEFAULT 'ready'");
  ensureColumn(db, "skills", "version", "TEXT");
  ensureColumn(db, "skills", "enabled", "INTEGER NOT NULL DEFAULT 1");
  ensureColumn(db, "skills", "image_tag", "TEXT");
  ensureColumn(db, "skills", "pkg_sha", "TEXT");
  ensureColumn(db, "skills", "install_error", "TEXT");
  migrateTaskFeedCid(db); // 提醒会话 cid 补 uid（存量改名，幂等，2026-09-30）
  // REPLACE 而非 IGNORE：schema_version 声明「当前 schema 版本」，升级（如 v2 删遗留表）后跟随代码刷新
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
  return db;
}

/**
 * 提醒会话 cid 历史格式 feed:<agentId|default> 不含 uid：cid 是 conversations 全表主键，
 * 多用户下跨用户冲突——第二个用户首次触发任务时 INSERT OR IGNORE 被主键静默忽略，
 * 回查得 undefined 直接崩溃（task_runs 全数 failed，2026-09-30 生产事故）。
 * 一次性改名为 feed:<uid>:<agentId|default>；conversation_events.cid 同步搬移（事件表无外键，
 * 两步 UPDATE 包一个事务）。uid/agentId 均为 UUID 不含冒号，GLOB 'feed:*:*' 区分新旧格式。幂等。
 */
export function migrateTaskFeedCid(db: DatabaseSync): void {
  db.exec("BEGIN");
  try {
    db.exec(`
      UPDATE conversation_events SET cid = (
        SELECT 'feed:' || c.uid || ':' || COALESCE(c.agent_id, 'default') FROM conversations c WHERE c.cid = conversation_events.cid
      ) WHERE cid IN (SELECT cid FROM conversations WHERE cid LIKE 'feed:%' AND cid NOT GLOB 'feed:*:*');
      UPDATE conversations SET cid = 'feed:' || uid || ':' || COALESCE(agent_id, 'default')
        WHERE cid LIKE 'feed:%' AND cid NOT GLOB 'feed:*:*';
    `);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * 遗留表清理（2026-10-01，schema v2）：旧记忆六表（l1_entities/l1_changes/l2_entries/l2_meta/
 * l3_meta/memory_slots）+ 单模型 model_config 已无代码读写，DROP 收尾。
 * 幂等（IF EXISTS，中断最坏删一半、下次启动续删）。
 * 必须在 migrateLegacyMemory / migrateLegacyModelConfig 之后调用——老库升级先吸收数据再删表，
 * 顺序由 main.ts 装配保证。
 */
export function dropLegacyTables(db: DatabaseSync): void {
  db.exec(`
    DROP TABLE IF EXISTS l1_entities;
    DROP TABLE IF EXISTS l1_changes;
    DROP TABLE IF EXISTS l2_entries;
    DROP TABLE IF EXISTS l2_meta;
    DROP TABLE IF EXISTS l3_meta;
    DROP TABLE IF EXISTS memory_slots;
    DROP TABLE IF EXISTS model_config;
  `);
}

/** 图片字节入库（内容寻址）：返回 sha256 hex 引用。同图（同字节）INSERT OR IGNORE 天然去重。 */
export function storeImageBlob(db: DatabaseSync, bytes: Uint8Array, mediaType: string, now: number = Date.now()): string {
  const ref = createHash("sha256").update(bytes).digest("hex");
  db.prepare("INSERT OR IGNORE INTO conversation_blobs (ref, media_type, data, created_ts) VALUES (?, ?, ?, ?)").run(
    ref,
    mediaType,
    bytes,
    now,
  );
  return ref;
}

/** 按引用批量取图（onRequest 回填 / hydrate 用）：ref → { mediaType, data(base64) } */
export function readImageBlobs(db: DatabaseSync, refs: string[]): Map<string, { mediaType: string; dataBase64: string }> {
  const out = new Map<string, { mediaType: string; dataBase64: string }>();
  for (const ref of refs) {
    if (out.has(ref)) continue;
    const row = db.prepare("SELECT media_type, data FROM conversation_blobs WHERE ref = ?").get(ref) as
      | { media_type: string; data: Uint8Array }
      | undefined;
    if (row) out.set(ref, { mediaType: row.media_type, dataBase64: Buffer.from(row.data).toString("base64") });
  }
  return out;
}

/**
 * 存量事件内联图片迁移（2026-10-17 媒体膨胀治理）：user/message 事件里 image 块的 base64 data
 * 抽到 conversation_blobs，event_json 重写为 blobRef 引用形态（seq/type/ts 不动，投影不受扰动）。
 * 幂等：无内联 data 的事件是 no-op。必须在任何 SqliteSessionLog.open 之前跑（main.ts 启动序列保证）。
 */
export function migrateInlineImages(db: DatabaseSync): void {
  // 已知取舍（评审 m2，接受）：一次性 .all() 物化含图事件（LIKE 预筛后）+ 逐行 parse，启动峰值内存约为数据量数倍——
  // 当前生产规模（29MB 事件/1.8G 可用）无碍；更大库可改 iterate 流式。崩溃收敛性：blob 先写、事件后改，任意中断点重跑幂等收敛。
  const rows = db
    .prepare("SELECT cid, seq, event_json FROM conversation_events WHERE type = 'user/message' AND event_json LIKE '%\"type\":\"image\"%'")
    .all() as unknown as { cid: string; seq: number; event_json: string }[];
  let moved = 0;
  let savedChars = 0;
  const update = db.prepare("UPDATE conversation_events SET event_json = ? WHERE cid = ? AND seq = ?");
  for (const row of rows) {
    let event: { message?: { content?: Array<Record<string, unknown>> } };
    try {
      event = JSON.parse(row.event_json);
    } catch {
      continue; // 坏行不动（历史遗留由重建机制兜底）
    }
    const content = event.message?.content;
    if (!Array.isArray(content)) continue;
    let changed = false;
    for (const block of content) {
      if (block?.["type"] !== "image" || typeof block["data"] !== "string") continue;
      const bytes = Buffer.from(block["data"] as string, "base64");
      const mediaType = String(block["mediaType"] ?? "image/png");
      const ref = storeImageBlob(db, bytes, mediaType);
      savedChars += (block["data"] as string).length;
      delete block["data"];
      block["blobRef"] = ref;
      changed = true;
      moved += 1;
    }
    if (changed) update.run(JSON.stringify(event), row.cid, row.seq);
  }
  if (moved > 0) {
    process.stdout.write(`[openprism] 内联图片迁移：${moved} 张入 blobs 表，事件日志瘦身约 ${Math.round(savedChars / 1024 / 1024)}MB\n`);
  }
}
