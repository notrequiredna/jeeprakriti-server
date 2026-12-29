import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { loadEnv, ROOT_DIR } from './env.mjs';

loadEnv();

const { Pool } = pg;

/**
 * Normalizes postgres:// / postgresql:// URLs whose password may contain
 * unencoded reserved characters such as `@` or `#` (e.g. `p@ss#word`).
 */
export function normalizePostgresUrl(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const schemeMatch = trimmed.match(/^(postgres(?:ql)?:\/\/)(.+)$/i);
  if (!schemeMatch) return trimmed;
  const scheme = schemeMatch[1];
  const rest = schemeMatch[2];
  // Match the LAST '@' immediately preceding a valid host[:port][/path[?query]]
  const hostMatch = rest.match(/^(.*)@([A-Za-z0-9.-]+(?::\d+)?(?:[/?].*)?)$/);
  if (!hostMatch) return trimmed;
  const creds = hostMatch[1];
  const hostAndMore = hostMatch[2];
  const colonIdx = creds.indexOf(':');
  if (colonIdx === -1) return trimmed;
  const user = encodeURIComponent(decodeURIComponentSafe(creds.slice(0, colonIdx)));
  const pass = encodeURIComponent(decodeURIComponentSafe(creds.slice(colonIdx + 1)));
  return `${scheme}${user}:${pass}@${hostAndMore}`;
}

function decodeURIComponentSafe(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

const DATABASE_URL = normalizePostgresUrl(process.env.DATABASE_URL || process.env.POSTGRES_URL || '');
export const DB_MODE = DATABASE_URL ? 'postgres' : 'sqlite';

let pgPool = null;
let sqliteDb = null;
let initPromise = null;

function createPgPool() {
  const isLocal = /localhost|127\.0\.0\.1/.test(DATABASE_URL);
  return new Pool({
    connectionString: DATABASE_URL,
    ssl: isLocal ? false : { rejectUnauthorized: false },
    max: process.env.VERCEL ? 4 : 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 12000,
    allowExitOnIdle: Boolean(process.env.VERCEL),
  });
}

async function initPostgres() {
  pgPool = createPgPool();
  // Create isolated jee_* tables so shared Supabase databases never collide with other apps.
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS jee_users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      salt TEXT NOT NULL,
      target_year TEXT NOT NULL DEFAULT 'JEE 2027',
      target_percentile DOUBLE PRECISION NOT NULL DEFAULT 99.5,
      avatar_color TEXT NOT NULL DEFAULT '#F472B6',
      is_demo INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS jee_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES jee_users(id) ON DELETE CASCADE,
      expires_at BIGINT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS jee_attempts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES jee_users(id) ON DELETE CASCADE,
      test_id TEXT NOT NULL,
      test_title TEXT NOT NULL,
      test_kind TEXT NOT NULL,
      subject_filter TEXT,
      mode TEXT NOT NULL DEFAULT 'exam',
      total_questions INTEGER NOT NULL,
      attempted_count INTEGER NOT NULL,
      correct_count INTEGER NOT NULL,
      wrong_count INTEGER NOT NULL,
      skipped_count INTEGER NOT NULL,
      score INTEGER NOT NULL,
      max_score INTEGER NOT NULL,
      accuracy DOUBLE PRECISION NOT NULL,
      duration_sec INTEGER NOT NULL,
      time_limit_sec INTEGER NOT NULL,
      predicted_percentile DOUBLE PRECISION,
      predicted_rank INTEGER,
      responses_json TEXT NOT NULL,
      question_ids_json TEXT NOT NULL,
      chapter_stats_json TEXT NOT NULL,
      subject_stats_json TEXT NOT NULL,
      ai_report_json TEXT,
      submitted_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS jee_bookmarks (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES jee_users(id) ON DELETE CASCADE,
      question_id TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      tags_json TEXT NOT NULL DEFAULT '[]',
      folder TEXT NOT NULL DEFAULT 'General',
      mastery TEXT NOT NULL DEFAULT 'to_revise',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(user_id, question_id)
    );

    CREATE TABLE IF NOT EXISTS jee_mistake_overrides (
      user_id TEXT NOT NULL REFERENCES jee_users(id) ON DELETE CASCADE,
      question_id TEXT NOT NULL,
      error_tag TEXT NOT NULL,
      resolved INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, question_id)
    );

    CREATE TABLE IF NOT EXISTS jee_server_runtime (
      id TEXT PRIMARY KEY,
      base_url TEXT NOT NULL,
      runner TEXT,
      region TEXT,
      questions_count INTEGER DEFAULT 0,
      uptime_sec INTEGER DEFAULT 0,
      updated_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS jee_email_otps (
      email TEXT PRIMARY KEY,
      code_hash TEXT NOT NULL,
      salt TEXT NOT NULL,
      purpose TEXT NOT NULL DEFAULT 'register',
      payload_json TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      expires_at BIGINT NOT NULL,
      resend_after BIGINT NOT NULL,
      created_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS jee_ai_conversations (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES jee_users(id) ON DELETE CASCADE,
      title TEXT NOT NULL DEFAULT 'New Study Chat',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS jee_ai_messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES jee_ai_conversations(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES jee_users(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS jee_custom_presets (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES jee_users(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      config_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS jee_user_state (
      user_id TEXT NOT NULL REFERENCES jee_users(id) ON DELETE CASCADE,
      state_key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, state_key)
    );

    CREATE TABLE IF NOT EXISTS jee_announcements (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'notice',
      media_url TEXT,
      media_type TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS jee_admin_sessions (
      token_hash TEXT PRIMARY KEY,
      expires_at BIGINT NOT NULL,
      created_at TEXT NOT NULL
    );

    ALTER TABLE jee_users ADD COLUMN IF NOT EXISTS email_verified INTEGER NOT NULL DEFAULT 1;

    CREATE INDEX IF NOT EXISTS idx_jee_sessions_user ON jee_sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_jee_attempts_user ON jee_attempts(user_id, submitted_at DESC);
    CREATE INDEX IF NOT EXISTS idx_jee_bookmarks_user ON jee_bookmarks(user_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_jee_ai_conv_user ON jee_ai_conversations(user_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_jee_ai_msg_conv ON jee_ai_messages(conversation_id, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_jee_presets_user ON jee_custom_presets(user_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_jee_announcements_created ON jee_announcements(created_at DESC);
  `);
}

async function initSqlite() {
  const { DatabaseSync } = await import('node:sqlite');
  const dataDir = process.env.VERCEL
    ? path.join(os.tmpdir(), 'jeeignite')
    : path.join(ROOT_DIR, 'server', 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'jeeignite.sqlite');
  sqliteDb = new DatabaseSync(dbPath);
  sqliteDb.exec('PRAGMA journal_mode = WAL;');
  sqliteDb.exec('PRAGMA foreign_keys = ON;');
  sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS jee_users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      salt TEXT NOT NULL,
      target_year TEXT NOT NULL DEFAULT 'JEE 2027',
      target_percentile REAL NOT NULL DEFAULT 99.5,
      avatar_color TEXT NOT NULL DEFAULT '#F472B6',
      is_demo INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS jee_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES jee_users(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS jee_attempts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      test_id TEXT NOT NULL,
      test_title TEXT NOT NULL,
      test_kind TEXT NOT NULL,
      subject_filter TEXT,
      mode TEXT NOT NULL DEFAULT 'exam',
      total_questions INTEGER NOT NULL,
      attempted_count INTEGER NOT NULL,
      correct_count INTEGER NOT NULL,
      wrong_count INTEGER NOT NULL,
      skipped_count INTEGER NOT NULL,
      score INTEGER NOT NULL,
      max_score INTEGER NOT NULL,
      accuracy REAL NOT NULL,
      duration_sec INTEGER NOT NULL,
      time_limit_sec INTEGER NOT NULL,
      predicted_percentile REAL,
      predicted_rank INTEGER,
      responses_json TEXT NOT NULL,
      question_ids_json TEXT NOT NULL,
      chapter_stats_json TEXT NOT NULL,
      subject_stats_json TEXT NOT NULL,
      ai_report_json TEXT,
      submitted_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES jee_users(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS jee_bookmarks (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      question_id TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      tags_json TEXT NOT NULL DEFAULT '[]',
      folder TEXT NOT NULL DEFAULT 'General',
      mastery TEXT NOT NULL DEFAULT 'to_revise',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(user_id, question_id),
      FOREIGN KEY (user_id) REFERENCES jee_users(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS jee_mistake_overrides (
      user_id TEXT NOT NULL,
      question_id TEXT NOT NULL,
      error_tag TEXT NOT NULL,
      resolved INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, question_id),
      FOREIGN KEY (user_id) REFERENCES jee_users(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS jee_server_runtime (
      id TEXT PRIMARY KEY,
      base_url TEXT NOT NULL,
      runner TEXT,
      region TEXT,
      questions_count INTEGER DEFAULT 0,
      uptime_sec INTEGER DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS jee_email_otps (
      email TEXT PRIMARY KEY,
      code_hash TEXT NOT NULL,
      salt TEXT NOT NULL,
      purpose TEXT NOT NULL DEFAULT 'register',
      payload_json TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL,
      resend_after INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS jee_ai_conversations (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT 'New Study Chat',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES jee_users(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS jee_ai_messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (conversation_id) REFERENCES jee_ai_conversations(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES jee_users(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS jee_custom_presets (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      config_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES jee_users(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS jee_user_state (
      user_id TEXT NOT NULL,
      state_key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, state_key),
      FOREIGN KEY (user_id) REFERENCES jee_users(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS jee_announcements (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'notice',
      media_url TEXT,
      media_type TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS jee_admin_sessions (
      token_hash TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_jee_attempts_user ON jee_attempts(user_id, submitted_at DESC);
    CREATE INDEX IF NOT EXISTS idx_jee_bookmarks_user ON jee_bookmarks(user_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_jee_announcements_created ON jee_announcements(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_jee_ai_conv_user ON jee_ai_conversations(user_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_jee_ai_msg_conv ON jee_ai_messages(conversation_id, created_at ASC);
  `);
}

export async function initDb() {
  if (!initPromise) {
    initPromise = (DB_MODE === 'postgres' ? initPostgres() : initSqlite()).catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

function toPgSql(sql) {
  let idx = 0;
  return sql.replace(/\?/g, () => `$${++idx}`);
}

function isTransientPgErr(err) {
  const msg = String(err?.message || '');
  return /Connection terminated|timeout|ECONNRESET|EPIPE|57P01|57P02|57P03|08006|08003/i.test(msg);
}

async function runPgQuery(sql, params) {
  const pgSql = toPgSql(sql);
  try {
    return await pgPool.query(pgSql, params);
  } catch (err) {
    if (isTransientPgErr(err)) {
      await new Promise((r) => setTimeout(r, 250));
      return pgPool.query(pgSql, params);
    }
    throw err;
  }
}

export async function queryOne(sql, params = []) {
  await initDb();
  if (DB_MODE === 'postgres') {
    const r = await runPgQuery(sql, params);
    return r.rows[0] || null;
  }
  return sqliteDb.prepare(sql).get(...params) || null;
}

export async function queryAll(sql, params = []) {
  await initDb();
  if (DB_MODE === 'postgres') {
    const r = await runPgQuery(sql, params);
    return r.rows;
  }
  return sqliteDb.prepare(sql).all(...params);
}

export async function execSql(sql, params = []) {
  await initDb();
  if (DB_MODE === 'postgres') {
    return runPgQuery(sql, params);
  }
  return sqliteDb.prepare(sql).run(...params);
}

export function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { hash, salt };
}

export function verifyPassword(password, expectedHash, salt) {
  const actual = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHash, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export async function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const now = Date.now();
  const expiresAt = now + 1000 * 60 * 60 * 24 * 30; // 30 days
  await execSql(
    'INSERT INTO jee_sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)',
    [tokenHash, userId, expiresAt, new Date(now).toISOString()]
  );
  return { token, expiresAt };
}

export async function getUserByToken(token) {
  if (!token) return null;
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const row = await queryOne(
    `SELECT u.id, u.name, u.email, u.target_year, u.target_percentile, u.avatar_color, u.is_demo, u.created_at, s.expires_at
     FROM jee_sessions s
     JOIN jee_users u ON u.id = s.user_id
     WHERE s.token_hash = ?`,
    [tokenHash]
  );
  if (!row) return null;
  if (Number(row.expires_at) < Date.now()) {
    await execSql('DELETE FROM jee_sessions WHERE token_hash = ?', [tokenHash]);
    return null;
  }
  return formatUser(row);
}

export async function deleteSession(token) {
  if (!token) return;
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  await execSql('DELETE FROM jee_sessions WHERE token_hash = ?', [tokenHash]);
}

export function formatUser(row) {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    targetYear: row.target_year,
    targetPercentile: Number(row.target_percentile),
    avatarColor: row.avatar_color,
    isDemo: Boolean(row.is_demo),
    createdAt: row.created_at,
  };
}

export async function upsertRuntimeHeartbeat({ id = 'primary', baseUrl, runner = '', region = '', questionsCount = 0, uptimeSec = 0 }) {
  if (!baseUrl) return;
  await execSql(
    `INSERT INTO jee_server_runtime (id, base_url, runner, region, questions_count, uptime_sec, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       base_url = EXCLUDED.base_url,
       runner = EXCLUDED.runner,
       region = EXCLUDED.region,
       questions_count = EXCLUDED.questions_count,
       uptime_sec = EXCLUDED.uptime_sec,
       updated_at = EXCLUDED.updated_at`,
    [id, baseUrl, runner, region, Number(questionsCount) || 0, Number(uptimeSec) || 0, Date.now()]
  );
}

export async function getActiveRuntimeServer(maxAgeMs = 150000) {
  const row = await queryOne(
    'SELECT id, base_url, runner, region, questions_count, uptime_sec, updated_at FROM jee_server_runtime ORDER BY updated_at DESC LIMIT 1'
  );
  if (!row) return null;
  const ageMs = Date.now() - Number(row.updated_at);
  if (ageMs > maxAgeMs) return null;
  return {
    id: row.id,
    baseUrl: row.base_url,
    runner: row.runner,
    region: row.region,
    questionsCount: Number(row.questions_count) || 0,
    uptimeSec: Number(row.uptime_sec) || 0,
    updatedAt: Number(row.updated_at),
    ageSec: Math.round(ageMs / 1000),
  };
}

export function hashOtp(code, email, salt = crypto.randomBytes(12).toString('hex')) {
  const hash = crypto.createHash('sha256').update(`${salt}:${String(email).toLowerCase()}:${String(code)}`).digest('hex');
  return { hash, salt };
}

export function verifyOtpHash(code, email, expectedHash, salt) {
  const actual = Buffer.from(
    crypto.createHash('sha256').update(`${salt}:${String(email).toLowerCase()}:${String(code)}`).digest('hex'),
    'hex'
  );
  const expected = Buffer.from(expectedHash, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export function verifyAdminPin(pinInput) {
  const candidate = String(pinInput || '').trim();
  if (!candidate) return false;
  const expectedPlain = (process.env.ADMIN_PIN || '').trim();
  const expectedHash = (process.env.ADMIN_PIN_HASH || '').trim().toLowerCase();
  if (expectedPlain) {
    const a = crypto.createHash('sha256').update(candidate).digest();
    const b = crypto.createHash('sha256').update(expectedPlain).digest();
    return crypto.timingSafeEqual(a, b);
  }
  if (expectedHash && /^[a-f0-9]{64}$/.test(expectedHash)) {
    const a = crypto.createHash('sha256').update(candidate).digest();
    const b = Buffer.from(expectedHash, 'hex');
    return crypto.timingSafeEqual(a, b);
  }
  return false;
}

export async function createAdminSession() {
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const now = Date.now();
  const expiresAt = now + 1000 * 60 * 60 * 12; // 12 hours
  await execSql(
    'INSERT INTO jee_admin_sessions (token_hash, expires_at, created_at) VALUES (?, ?, ?)',
    [tokenHash, expiresAt, new Date(now).toISOString()]
  );
  return { token, expiresAt };
}

export async function verifyAdminSession(token) {
  if (!token) return false;
  const tokenHash = crypto.createHash('sha256').update(String(token)).digest('hex');
  const row = await queryOne(
    'SELECT token_hash, expires_at FROM jee_admin_sessions WHERE token_hash = ?',
    [tokenHash]
  );
  if (!row) return false;
  if (Number(row.expires_at) < Date.now()) {
    await execSql('DELETE FROM jee_admin_sessions WHERE token_hash = ?', [tokenHash]);
    return false;
  }
  return true;
}

export async function deleteAdminSession(token) {
  if (!token) return;
  const tokenHash = crypto.createHash('sha256').update(String(token)).digest('hex');
  await execSql('DELETE FROM jee_admin_sessions WHERE token_hash = ?', [tokenHash]);
}

export async function closeDb() {
  if (pgPool) {
    await pgPool.end().catch(() => {});
    pgPool = null;
  }
  if (sqliteDb) {
    sqliteDb.close();
    sqliteDb = null;
  }
}
