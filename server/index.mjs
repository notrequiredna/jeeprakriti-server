import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import express from 'express';
import { loadEnv, ROOT_DIR } from './env.mjs';
import {
  DB_MODE,
  initDb,
  queryOne,
  queryAll,
  execSql,
  hashPassword,
  verifyPassword,
  hashOtp,
  verifyOtpHash,
  createSession,
  getUserByToken,
  deleteSession,
  formatUser,
  getActiveRuntimeServer,
  upsertRuntimeHeartbeat,
  verifyAdminPin,
  createAdminSession,
  verifyAdminSession,
  deleteAdminSession,
} from './db.mjs';
import { sendOtpEmail } from './mailer.mjs';
import {
  questions,
  syllabus,
  benchmarks,
  questionById,
  testCatalog,
  catalogById,
  toPublicQuestion,
  generateCustomTestSession,
  estimateBenchmark,
  isNumericalMatch,
  queryPyqs,
  resolveDiagramUrl,
} from './bank.mjs';
import {
  generateFullAnalysis,
  generateProfileCoach,
  generateLiveInsight,
  generateQuestionHint,
  generateTutorChatReply,
  getAIEngineStatus,
} from './ai.mjs';

loadEnv();

const app = express();
app.use(express.json({ limit: '2mb' }));

// Lightweight built-in gzip compression for API JSON payloads >= 1 KB (zero extra dependencies)
app.use((req, res, next) => {
  const accept = req.headers['accept-encoding'] || '';
  if (!accept.includes('gzip')) return next();
  const origJson = res.json.bind(res);
  res.json = (body) => {
    if (res.getHeader('Content-Encoding') || res.headersSent) return origJson(body);
    const serialized = JSON.stringify(body);
    if (serialized === undefined) return origJson(body);
    const payload = Buffer.from(serialized);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (payload.length < 1024) {
      res.setHeader('Content-Length', payload.length);
      return res.send(payload);
    }
    zlib.gzip(payload, { level: 5 }, (err, compressed) => {
      if (err) {
        return res.send(payload);
      }
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Content-Length', compressed.length);
      res.send(compressed);
    });
    return res;
  };
  next();
});

// Pre-serialized, pre-gzipped static catalogs computed once at startup for sub-millisecond responses
const SYLLABUS_BUF = Buffer.from(JSON.stringify(syllabus));
const SYLLABUS_GZ = zlib.gzipSync(SYLLABUS_BUF, { level: 6 });
const SYLLABUS_ETAG = `"syl-${crypto.createHash('sha1').update(SYLLABUS_BUF).digest('hex').slice(0, 12)}"`;

const BENCHMARKS_BUF = Buffer.from(JSON.stringify(benchmarks));
const BENCHMARKS_GZ = zlib.gzipSync(BENCHMARKS_BUF, { level: 6 });
const BENCHMARKS_ETAG = `"bmk-${crypto.createHash('sha1').update(BENCHMARKS_BUF).digest('hex').slice(0, 12)}"`;

const BANK_STATS_STATIC = {
  totalQuestions: syllabus.totalQuestions,
  totalPyq5Yr: syllabus.totalPyq5Yr,
  total2026: questions.filter((q) => q.year === 2026).length,
  bySubject: syllabus.bySubject,
  fullMocksCount: testCatalog.filter((t) => t.kind === 'full-2027').length,
  class11MocksCount: testCatalog.filter((t) => t.kind === 'class-11').length,
  class12MocksCount: testCatalog.filter((t) => t.kind === 'class-12').length,
  partTestsCount: testCatalog.filter((t) => t.kind === 'part-test').length,
};

let announcementsMemCache = { rows: null, ts: 0 };
const ANNOUNCEMENTS_MEM_TTL_MS = 25_000;

function sendPrecompressedJson(req, res, rawBuf, gzBuf, etag) {
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
  if (req.headers['if-none-match'] === etag) {
    return res.status(304).end();
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if ((req.headers['accept-encoding'] || '').includes('gzip')) {
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Content-Length', gzBuf.length);
    return res.send(gzBuf);
  }
  res.setHeader('Content-Length', rawBuf.length);
  return res.send(rawBuf);
}

// CORS support so frontends (Vercel / custom domains) can talk directly to the 5-hour relay server
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, X-Admin-Token');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

const SERVER_STARTED_AT = Date.now();
const RELAY_ENDPOINT_URL =
  (process.env.RELAY_ENDPOINT_URL || 'https://github.com/notrequiredna/jeeprakriti-server/releases/download/live/endpoint.json').trim();
let relayCache = { url: '', ts: 0 };

async function fetchRelayEndpointFallback() {
  if (!RELAY_ENDPOINT_URL) return '';
  if (Date.now() - relayCache.ts < 20000 && relayCache.url) return relayCache.url;
  try {
    const sep = RELAY_ENDPOINT_URL.includes('?') ? '&' : '?';
    const r = await fetch(`${RELAY_ENDPOINT_URL}${sep}t=${Date.now()}`, {
      redirect: 'follow',
      signal: AbortSignal.timeout(6000),
      headers: { 'User-Agent': 'JEEprakriti-Runtime/1.0', 'Cache-Control': 'no-cache' },
    });
    if (!r.ok) return '';
    const data = await r.json().catch(() => null);
    const url = typeof data?.url === 'string' && data.url.startsWith('https://') ? data.url.replace(/\/+$/, '') : '';
    const updatedMs = data?.updatedAt ? new Date(data.updatedAt).getTime() : Date.now();
    // Accept endpoints within the 6h GitHub Actions window and verify live /api/health
    if (url && Date.now() - updatedMs < 6 * 60 * 60 * 1000) {
      const hr = await fetch(`${url}/api/health`, {
        signal: AbortSignal.timeout(3500),
        headers: { 'User-Agent': 'JEEprakriti-Runtime/1.0' },
      }).catch(() => null);
      if (hr?.ok) {
        relayCache = { url, ts: Date.now() };
        return url;
      }
    }
  } catch {}
  relayCache = { url: '', ts: 0 };
  return '';
}

const COOKIE_NAME = 'jeeignite_sid';

function parseCookies(req) {
  const raw = req.headers.cookie || '';
  const out = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

function getTokenFromReq(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  const cookies = parseCookies(req);
  return cookies[COOKIE_NAME] || null;
}

function setSessionCookie(res, token) {
  const maxAge = 60 * 60 * 24 * 30;
  res.setHeader(
    'Set-Cookie',
    `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}`
  );
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`);
}

async function attachUser(req, _res, next) {
  try {
    const token = getTokenFromReq(req);
    req.user = token ? await getUserByToken(token) : null;
    req.sessionToken = token;
  } catch {
    req.user = null;
    req.sessionToken = null;
  }
  next();
}

function requireAuth(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: 'Please sign in to access your workspace.' });
  }
  next();
}

app.use(attachUser);

// ---------------------------------------------------------------------------
// Utility: compute mistakes & stats for a user
// ---------------------------------------------------------------------------
async function getUserRecentQuestionIds(userId) {
  const rows = await queryAll(
    'SELECT question_ids_json FROM jee_attempts WHERE user_id = ? ORDER BY submitted_at DESC LIMIT 8',
    [userId]
  );
  const ids = new Set();
  for (const r of rows) {
    try {
      for (const id of JSON.parse(r.question_ids_json)) ids.add(id);
    } catch {}
  }
  return ids;
}

function classifyError(resp, timeLimitPerQ = 144) {
  if (resp.status === 'wrong') {
    if (resp.timeSpentSec > 0 && resp.timeSpentSec < 45) return 'Silly / Rush Error';
    if (resp.timeSpentSec > 180) return 'Time Pressure';
    return 'Conceptual Gap';
  }
  if (resp.status === 'skipped') {
    if (resp.timeSpentSec > 150) return 'Time Sink';
    return 'Unattempted';
  }
  return 'Correct';
}

async function aggregateUserMistakes(userId) {
  const attempts = await queryAll(
    'SELECT id, test_title, submitted_at, responses_json FROM jee_attempts WHERE user_id = ? ORDER BY submitted_at DESC',
    [userId]
  );
  const overridesRaw = await queryAll(
    'SELECT question_id, error_tag, resolved FROM jee_mistake_overrides WHERE user_id = ?',
    [userId]
  );
  const overrides = new Map(overridesRaw.map((o) => [o.question_id, o]));

  const chapterMap = new Map();
  const mistakeItems = new Map(); // latest occurrence per question
  const tagCounts = {};

  for (const att of attempts) {
    let responses = [];
    try {
      responses = JSON.parse(att.responses_json);
    } catch {}
    for (const resp of responses) {
      const q = questionById.get(resp.questionId);
      if (!q) continue;

      const chKey = `${q.subject}:${q.chapter}`;
      if (!chapterMap.has(chKey)) {
        chapterMap.set(chKey, {
          subject: q.subject,
          chapter: q.chapter,
          chapterName: q.chapterName,
          classLevel: q.classLevel,
          attempts: 0,
          correct: 0,
          wrong: 0,
          skipped: 0,
          totalTimeSec: 0,
        });
      }
      const cm = chapterMap.get(chKey);
      cm.attempts += 1;
      cm.totalTimeSec += Number(resp.timeSpentSec) || 0;
      if (resp.status === 'correct') cm.correct += 1;
      else if (resp.status === 'wrong') cm.wrong += 1;
      else cm.skipped += 1;

      if (resp.status === 'wrong' || resp.status === 'skipped') {
        const ov = overrides.get(q.id);
        if (!mistakeItems.has(q.id)) {
          const autoTag = classifyError(resp);
          const errorTag = ov?.error_tag || autoTag;
          tagCounts[errorTag] = (tagCounts[errorTag] || 0) + 1;
          mistakeItems.set(q.id, {
            question: toPublicQuestion(q, true),
            status: resp.status,
            userAnswer: resp.userAnswer ?? null,
            timeSpentSec: Number(resp.timeSpentSec) || 0,
            errorTag,
            resolved: Boolean(ov?.resolved),
            attemptId: att.id,
            testTitle: att.test_title,
            submittedAt: att.submitted_at,
          });
        }
      }
    }
  }

  const chapterHeatmap = [...chapterMap.values()]
    .map((c) => {
      const tried = c.correct + c.wrong;
      const accuracy = tried > 0 ? Math.round((c.correct / tried) * 100) : 0;
      const avgTimeSec = c.attempts > 0 ? Math.round(c.totalTimeSec / c.attempts) : 0;
      const severity = c.wrong * 3 + c.skipped;
      return {
        ...c,
        accuracy,
        avgTimeSec,
        severity,
        masteryLabel:
          tried === 0
            ? 'Unexplored'
            : accuracy >= 80
            ? 'Strong'
            : accuracy >= 55
            ? 'Developing'
            : 'Critical',
      };
    })
    .sort((a, b) => b.severity - a.severity || a.accuracy - b.accuracy);

  const items = [...mistakeItems.values()].sort(
    (a, b) => (a.status === 'wrong' ? 0 : 1) - (b.status === 'wrong' ? 0 : 1) || (a.resolved ? 1 : 0) - (b.resolved ? 1 : 0)
  );

  return {
    totalAttempts: attempts.length,
    totalMistakes: items.filter((i) => i.status === 'wrong' && !i.resolved).length,
    totalSkipped: items.filter((i) => i.status === 'skipped' && !i.resolved).length,
    resolvedCount: items.filter((i) => i.resolved).length,
    tagCounts,
    chapterHeatmap,
    items,
  };
}

async function buildRecommendationsForUser(userId, precomputed = null) {
  const mistakes = precomputed?.mistakes !== undefined
    ? precomputed.mistakes
    : (userId ? await aggregateUserMistakes(userId) : null);
  const weakChapters = mistakes ? mistakes.chapterHeatmap.filter((c) => c.wrong > 0 || c.accuracy < 60).slice(0, 6) : [];
  const usedIds = precomputed?.usedIds !== undefined
    ? precomputed.usedIds
    : (userId ? await getUserRecentQuestionIds(userId) : new Set());

  const pickFresh = (predicate, limit = 12) => {
    const matches = questions.filter(predicate);
    const fresh = matches.filter((q) => !usedIds.has(q.id));
    const src = fresh.length >= limit ? fresh : matches;
    return src
      .sort((a, b) => (b.year || 0) - (a.year || 0) || (b.hasDiagram ? 1 : 0) - (a.hasDiagram ? 1 : 0))
      .slice(0, limit);
  };

  const packs = [];

  if (weakChapters.length > 0) {
    const chSet = new Set(weakChapters.slice(0, 3).map((c) => c.chapter));
    const qs = pickFresh((q) => chSet.has(q.chapter) && q.inActiveSyllabus, 15);
    packs.push({
      id: 'rec-weak-fix',
      tag: 'Priority Repair',
      accent: 'pink',
      title: `Fix Your Top ${Math.min(3, weakChapters.length)} Weak Chapters`,
      reason: `Targets ${weakChapters.slice(0, 3).map((c) => c.chapterName).join(', ')} where negative marks clustered across recent attempts.`,
      estimatedGain: '+16 to +24 marks',
      difficulty: 'Adaptive',
      questionIds: qs.map((q) => q.id),
      previewChapters: weakChapters.slice(0, 3).map((c) => c.chapterName),
      count: qs.length,
    });
  }

  const highYieldRecent = pickFresh(
    (q) =>
      q.inActiveSyllabus &&
      q.isPyq5Yr &&
      ['electrostatics', 'current-electricity', 'heat-and-thermodynamics', 'coordination-compounds', 'chemical-bonding-and-molecular-structure', '3d-geometry', 'matrices-and-determinants', 'definite-integration', 'sequences-and-series'].includes(q.chapter),
    20
  );
    packs.push({
      id: 'rec-high-yield-roi',
      tag: 'High-Yield ROI',
      accent: 'gold',
      title: 'Highest-Frequency JEE Main Concepts (2021–2026)',
      reason: 'Hand-picked from the 9 chapters with the strongest recurring question density across recent shifts.',
      estimatedGain: '+20 marks ROI',
      difficulty: 'Moderate–Hard',
      questionIds: highYieldRecent.map((q) => q.id),
      previewChapters: ['Current Electricity', 'Coordination Compounds', '3D Geometry', 'Matrices'],
      count: highYieldRecent.length,
    });

  const numQs = pickFresh((q) => q.inActiveSyllabus && q.isPyq5Yr && q.type === 'numerical', 15);
  packs.push({
    id: 'rec-section-b',
    tag: 'Section B Accuracy',
    accent: 'pink',
    title: 'Compulsory Numerical Precision Set',
    reason: 'Under the latest pattern all 5 Section B numericals carry −1 negative marking. Sharpen integer & decimal accuracy.',
    estimatedGain: '+10 marks saved',
    difficulty: 'Moderate–Hard',
    questionIds: numQs.map((q) => q.id),
    previewChapters: ['Physics Numericals', 'Physical Chem', 'Calculus & Algebra'],
    count: numQs.length,
  });

  const jm2026Pack = pickFresh((q) => q.exam === 'JEE Main' && q.year === 2026 && q.type === 'mcq', 15);
  if (jm2026Pack.length >= 5) {
    packs.push({
      id: 'rec-jm-2026',
      tag: 'Fresh 2026 PYQs',
      accent: 'gold',
      title: 'JEE Main 2026 Jan & Apr Spotlight',
      reason: 'Practice directly on verified 2026 Session 1 (January) and Session 2 (April) shift papers across Physics, Chemistry & Maths.',
      estimatedGain: '+18 marks readiness',
      difficulty: 'Exam Level+',
      questionIds: jm2026Pack.map((q) => q.id),
      previewChapters: ['2026 Jan & Apr Shifts'],
      count: jm2026Pack.length,
    });
  }

  const math2025 = pickFresh((q) => q.subject === 'mathematics' && q.year === 2025, 15);
  if (math2025.length >= 5) {
    packs.push({
      id: 'rec-math-2025',
      tag: 'Fresh 2025 PYQs',
      accent: 'gold',
      title: 'JEE Main 2025 Mathematics Spotlight',
      reason: 'Practice directly on the most recent 2025 session Mathematics pattern to calibrate length and calculation load.',
      estimatedGain: '+16 marks readiness',
      difficulty: 'Exam Level+',
      questionIds: math2025.map((q) => q.id),
      previewChapters: ['2025 Jan & Apr Sessions'],
      count: math2025.length,
    });
  }

  const chemFast = pickFresh(
    (q) =>
      q.subject === 'chemistry' &&
      q.inActiveSyllabus &&
      q.type === 'mcq' &&
      q.difficulty === 'easy' &&
      q.isPyq5Yr,
    20
  );
  packs.push({
    id: 'rec-chem-speed',
    tag: 'Quick Marks Booster',
    accent: 'green',
    title: '12-Minute Chemistry Score Booster',
    reason: 'Build rapid recall on high-accuracy MCQs so you save 15+ extra minutes for Mathematics in the real exam.',
    estimatedGain: '+15 min saved',
    difficulty: 'Easy–Moderate',
    questionIds: chemFast.map((q) => q.id),
    previewChapters: ['d & f Block', 'Biomolecules', 'Periodic Trends'],
    count: chemFast.length,
  });

  // Individual recommended questions
  const priorityQuestions = (weakChapters.length > 0 ? packs[0].questionIds : highYieldRecent.map((q) => q.id))
    .slice(0, 8)
    .map((id) => questionById.get(id))
    .filter(Boolean)
    .map((q) => toPublicQuestion(q, true));

  return {
    personalized: weakChapters.length > 0,
    weakSummary: weakChapters.slice(0, 4),
    packs,
    priorityQuestions,
  };
}

// ---------------------------------------------------------------------------
// Demo Workspace Seeder (optional 1-click realistic showcase account)
// ---------------------------------------------------------------------------
async function ensureDemoAccount() {
  const email = 'demo@jeeignite.app';
  let user = await queryOne('SELECT * FROM jee_users WHERE email = ?', [email]);
  if (!user) {
    const id = 'user_demo_jeeignite';
    const { hash, salt } = hashPassword(crypto.randomBytes(24).toString('hex'));
    await execSql(
      `INSERT INTO jee_users (id, name, email, password_hash, salt, target_year, target_percentile, avatar_color, is_demo, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT (email) DO NOTHING`,
      [id, 'Aarav Sharma', email, hash, salt, 'JEE 2027', 99.6, '#F472B6', new Date().toISOString()]
    );
    user = await queryOne('SELECT * FROM jee_users WHERE email = ?', [email]);
  }

  const cntRow = await queryOne('SELECT COUNT(*) as cnt FROM jee_attempts WHERE user_id = ?', [user.id]);
  const existingAttempts = Number(cntRow?.cnt || 0);
  if (existingAttempts === 0) {
    // Seed 3 realistic graded mock attempts so every analytics view looks authentic
    const configs = [
      { testId: 'full-2027-01', accuracyTarget: 0.62, skipRate: 0.24, daysAgo: 18, durationSec: 10240 },
      { testId: 'pt-01', accuracyTarget: 0.72, skipRate: 0.16, daysAgo: 9, durationSec: 5980 },
      { testId: 'full-2027-02', accuracyTarget: 0.76, skipRate: 0.15, daysAgo: 2, durationSec: 9910 },
    ];
    for (const cfg of configs) {
      const paper = catalogById.get(cfg.testId);
      if (!paper) continue;
      let correct = 0, wrong = 0, skipped = 0;
      const responses = [];
      const subjStats = {
        physics: { total: 0, correct: 0, wrong: 0, skipped: 0, score: 0, timeSec: 0 },
        chemistry: { total: 0, correct: 0, wrong: 0, skipped: 0, score: 0, timeSec: 0 },
        mathematics: { total: 0, correct: 0, wrong: 0, skipped: 0, score: 0, timeSec: 0 },
      };
      const chMap = new Map();

      paper.items.forEach((it, idx) => {
        const q = questionById.get(it.id);
        if (!q) return;
        const r = ((idx * 37 + cfg.daysAgo * 13) % 100) / 100;
        let status = 'skipped';
        let userAnswer = null;
        let timeSpentSec = 25 + ((idx * 19) % 55);
        // Make rotational motion / ionic equilibrium / definite integration weaker for realistic storytelling
        const hardPenalty = ['rotational-motion', 'ionic-equilibrium', 'definite-integration', 'electrostatics'].includes(q.chapter) ? 0.28 : 0;
        const effAcc = Math.max(0.25, cfg.accuracyTarget - hardPenalty);

        if (r > cfg.skipRate) {
          const r2 = ((idx * 53 + cfg.daysAgo * 7) % 100) / 100;
          if (r2 < effAcc) {
            status = 'correct';
            userAnswer = q.type === 'mcq' ? q.correctOption : q.numericalAnswer;
            timeSpentSec = q.subject === 'chemistry' ? 65 + (idx % 45) : 105 + (idx % 85);
            correct++;
          } else {
            status = 'wrong';
            userAnswer = q.type === 'mcq' ? ((q.correctOption + 1) % 4) : String((parseFloat(q.numericalAnswer) || 1) + 2);
            timeSpentSec = idx % 5 === 0 ? 34 : idx % 7 === 0 ? 220 : 128 + (idx % 55);
            wrong++;
          }
        } else {
          skipped++;
        }

        const ss = subjStats[q.subject];
        ss.total++;
        ss.timeSec += timeSpentSec;
        if (status === 'correct') { ss.correct++; ss.score += 4; }
        else if (status === 'wrong') { ss.wrong++; ss.score -= 1; }
        else ss.skipped++;

        if (!chMap.has(q.chapter)) {
          chMap.set(q.chapter, { chapter: q.chapter, chapterName: q.chapterName, subject: q.subject, correct: 0, wrong: 0, skipped: 0 });
        }
        const cs = chMap.get(q.chapter);
        cs[status]++;

        responses.push({
          questionId: q.id,
          section: it.section,
          subject: q.subject,
          status,
          userAnswer,
          correctAnswer: q.type === 'mcq' ? q.correctOption : q.numericalAnswer,
          timeSpentSec,
          markedForReview: idx % 11 === 0,
        });
      });

      const score = correct * 4 - wrong;
      const maxScore = paper.totalQuestions * 4;
      const accuracy = correct + wrong > 0 ? Number(((correct / (correct + wrong)) * 100).toFixed(1)) : 0;
      const benchmark = estimateBenchmark(score, maxScore);
      const chapterStats = [...chMap.values()].map((c) => ({
        ...c,
        accuracy: c.correct + c.wrong > 0 ? Math.round((c.correct / (c.correct + c.wrong)) * 100) : 0,
      }));
      const mistakeBreakdown = {
        silly: responses.filter((r) => r.status === 'wrong' && r.timeSpentSec < 45).length,
        timeSink: responses.filter((r) => r.status !== 'correct' && r.timeSpentSec > 180).length,
      };
      const aiReport = await generateFullAnalysis({
        testTitle: paper.title,
        score,
        maxScore,
        correct,
        wrong,
        skipped,
        totalQuestions: paper.totalQuestions,
        accuracy,
        durationSec: cfg.durationSec,
        timeLimitSec: paper.timeLimitSec,
        subjectStats: subjStats,
        chapterStats,
        benchmark,
        mistakeBreakdown,
      });

      const submittedAt = new Date(Date.now() - cfg.daysAgo * 86400000).toISOString();
      await execSql(
        `INSERT INTO jee_attempts (
          id, user_id, test_id, test_title, test_kind, subject_filter, mode,
          total_questions, attempted_count, correct_count, wrong_count, skipped_count,
          score, max_score, accuracy, duration_sec, time_limit_sec,
          predicted_percentile, predicted_rank,
          responses_json, question_ids_json, chapter_stats_json, subject_stats_json, ai_report_json, submitted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (id) DO NOTHING`,
        [
          `att_demo_${cfg.testId}`,
          user.id,
          paper.id,
          paper.title,
          paper.kind,
          'all',
          'exam',
          paper.totalQuestions,
          correct + wrong,
          correct,
          wrong,
          skipped,
          score,
          maxScore,
          accuracy,
          cfg.durationSec,
          paper.timeLimitSec,
          benchmark.percentile,
          benchmark.rank,
          JSON.stringify(responses),
          JSON.stringify(paper.items.map((i) => i.id)),
          JSON.stringify(chapterStats),
          JSON.stringify(subjStats),
          JSON.stringify(aiReport),
          submittedAt,
        ]
      );
    }

    // Seed 5 meaningful bookmarks into Revision Notebook
    const sampleQs = questions.filter((q) => q.hasDiagram && q.inActiveSyllabus).slice(0, 3)
      .concat(questions.filter((q) => q.year === 2025 && q.subject === 'mathematics').slice(0, 2));
    const notes = [
      'Remember sign convention & check whether torque is taken about instantaneous axis.',
      'Re-draw circuit symmetry first — equipotential nodes collapse resistors cleanly.',
      'High-yield setup. Keep boundary conditions bookmarked for rapid revision.',
      'JEE Main 2025 pattern — try substituting boundary case to verify in 20 seconds.',
      'Watch domain restriction before squaring both sides.',
    ];
    const tags = [['High Yield', 'Must Revise'], ['Formula', 'Circuit'], ['High Yield', 'Tricky'], ['2025 PYQ', 'Tricky'], ['Silly Mistake', 'Concept']];
    const folders = ['Physics Formulas', 'Physics Formulas', 'Key Classics', '2025 Math', '2025 Math'];
    const masteries = ['to_revise', 'reviewing', 'to_revise', 'to_revise', 'mastered'];
    for (let i = 0; i < sampleQs.length; i++) {
      const q = sampleQs[i];
      const now = new Date(Date.now() - i * 3600000).toISOString();
      await execSql(
        `INSERT INTO jee_bookmarks (id, user_id, question_id, note, tags_json, folder, mastery, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, question_id) DO NOTHING`,
        [`bm_demo_${i}`, user.id, q.id, notes[i], JSON.stringify(tags[i]), folders[i], masteries[i], now, now]
      );
    }
  }
  return user;
}

// ---------------------------------------------------------------------------
// Health & Public Data Routes
// ---------------------------------------------------------------------------
app.get('/api/health', asyncHandler(async (_req, res) => {
  await initDb();
  res.json({
    ok: true,
    service: 'JEEprakriti',
    poweredBy: 'AS CLOUD SYSTEM',
    dbMode: DB_MODE,
    aiMode: getAIEngineStatus().mode,
    totalQuestions: syllabus.totalQuestions,
    uptimeSec: Math.round((Date.now() - SERVER_STARTED_AT) / 1000),
  });
}));

// Exposes the live 5-hour rolling relay server URL (from Supabase heartbeat or public release manifest)
app.get('/api/runtime', asyncHandler(async (_req, res) => {
  let rt = null;
  if (DB_MODE === 'postgres') {
    try {
      rt = await getActiveRuntimeServer(150000);
    } catch {}
  }
  if (rt?.baseUrl) {
    res.setHeader('Cache-Control', 'public, max-age=15, s-maxage=15');
    return res.json({
      online: true,
      backendUrl: rt.baseUrl,
      source: 'database',
      dbMode: DB_MODE,
      ageSec: rt.ageSec,
      questionsCount: rt.questionsCount || syllabus.totalQuestions,
    });
  }
  const fallbackUrl = await fetchRelayEndpointFallback();
  res.setHeader('Cache-Control', 'public, max-age=15, s-maxage=15');
  return res.json({
    online: Boolean(fallbackUrl),
    backendUrl: fallbackUrl || null,
    source: fallbackUrl ? 'relay-manifest' : 'serverless',
    dbMode: DB_MODE,
    questionsCount: syllabus.totalQuestions,
  });
}));

app.get('/api/syllabus', (req, res) => {
  sendPrecompressedJson(req, res, SYLLABUS_BUF, SYLLABUS_GZ, SYLLABUS_ETAG);
});

app.get('/api/benchmarks', (req, res) => {
  sendPrecompressedJson(req, res, BENCHMARKS_BUF, BENCHMARKS_GZ, BENCHMARKS_ETAG);
});

// ---------------------------------------------------------------------------
// Auth & Account Routes
// ---------------------------------------------------------------------------
app.get('/api/auth/me', (req, res) => {
  res.json({ user: req.user || null });
});

// Disable direct unverified registration — require Gmail OTP verification
app.post('/api/auth/register', (_req, res) => {
  res.status(400).json({ error: 'Email verification is required. Request a 6-digit OTP first.' });
});

// Step 1: Validate registration fields, save pending hashed OTP in PostgreSQL, send JEEprakriti OTP email
app.post('/api/auth/register/start', asyncHandler(async (req, res) => {
  const { name, email, password, targetYear = 'JEE 2027', targetPercentile = 99.5, avatarColor = '#F472B6' } = req.body || {};
  const cleanName = String(name || '').trim();
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (cleanName.length < 2) return res.status(400).json({ error: 'Please enter your full name.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) return res.status(400).json({ error: 'Please enter a valid email address.' });
  if (String(password || '').length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });

  const exists = await queryOne('SELECT id FROM jee_users WHERE email = ?', [cleanEmail]);
  if (exists) return res.status(409).json({ error: 'An account with this email already exists. Please sign in.' });

  const now = Date.now();
  const pending = await queryOne('SELECT resend_after FROM jee_email_otps WHERE email = ?', [cleanEmail]);
  if (pending && Number(pending.resend_after) > now) {
    const waitSec = Math.ceil((Number(pending.resend_after) - now) / 1000);
    return res.status(429).json({ error: `Please wait ${waitSec}s before requesting another code.` });
  }

  const code = String(crypto.randomInt(100000, 999999));
  const { hash: otpHash, salt: otpSalt } = hashOtp(code, cleanEmail);
  const { hash: pwHash, salt: pwSalt } = hashPassword(String(password));
  const payload = JSON.stringify({
    name: cleanName,
    passwordHash: pwHash,
    passwordSalt: pwSalt,
    targetYear: String(targetYear || 'JEE 2027'),
    targetPercentile: Math.min(100, Math.max(50, Number(targetPercentile) || 99.5)),
    avatarColor: String(avatarColor || '#F472B6'),
  });
  const expiresAt = now + 10 * 60 * 1000;
  const resendAfter = now + 30 * 1000;

  await execSql(
    `INSERT INTO jee_email_otps (email, code_hash, salt, purpose, payload_json, attempts, expires_at, resend_after, created_at)
     VALUES (?, ?, ?, 'register', ?, 0, ?, ?, ?)
     ON CONFLICT (email) DO UPDATE SET
       code_hash = EXCLUDED.code_hash,
       salt = EXCLUDED.salt,
       purpose = EXCLUDED.purpose,
       payload_json = EXCLUDED.payload_json,
       attempts = 0,
       expires_at = EXCLUDED.expires_at,
       resend_after = EXCLUDED.resend_after,
       created_at = EXCLUDED.created_at`,
    [cleanEmail, otpHash, otpSalt, payload, expiresAt, resendAfter, now]
  );

  try {
    await sendOtpEmail({ to: cleanEmail, code, name: cleanName, purpose: 'register' });
  } catch (err) {
    await execSql('DELETE FROM jee_email_otps WHERE email = ?', [cleanEmail]).catch(() => {});
    return res.status(503).json({ error: err?.message || 'Could not send verification email. Please retry.' });
  }

  res.json({ ok: true, email: cleanEmail, expiresIn: 600, resendIn: 30 });
}));

// Step 2: Verify 6-digit OTP, create verified student account, and sign in
app.post('/api/auth/register/verify', asyncHandler(async (req, res) => {
  const cleanEmail = String(req.body?.email || '').trim().toLowerCase();
  const code = String(req.body?.code || '').replace(/\D/g, '').slice(0, 6);
  if (!cleanEmail || code.length !== 6) {
    return res.status(400).json({ error: 'Please enter the 6-digit code sent to your email.' });
  }

  const otpRow = await queryOne('SELECT * FROM jee_email_otps WHERE email = ? AND purpose = ?', [cleanEmail, 'register']);
  if (!otpRow || Number(otpRow.expires_at) < Date.now()) {
    await execSql('DELETE FROM jee_email_otps WHERE email = ?', [cleanEmail]).catch(() => {});
    return res.status(400).json({ error: 'Verification code expired. Please request a fresh OTP.' });
  }
  if (Number(otpRow.attempts) >= 5) {
    await execSql('DELETE FROM jee_email_otps WHERE email = ?', [cleanEmail]).catch(() => {});
    return res.status(429).json({ error: 'Too many invalid attempts. Please request a new code.' });
  }
  if (!verifyOtpHash(code, cleanEmail, otpRow.code_hash, otpRow.salt)) {
    await execSql('UPDATE jee_email_otps SET attempts = attempts + 1 WHERE email = ?', [cleanEmail]);
    return res.status(401).json({ error: 'Incorrect verification code. Please check your inbox and try again.' });
  }

  const exists = await queryOne('SELECT id FROM jee_users WHERE email = ?', [cleanEmail]);
  if (exists) {
    await execSql('DELETE FROM jee_email_otps WHERE email = ?', [cleanEmail]).catch(() => {});
    return res.status(409).json({ error: 'Account already exists. Please sign in.' });
  }

  const pendingData = JSON.parse(otpRow.payload_json || '{}');
  const id = `usr_${crypto.randomBytes(8).toString('hex')}`;
  const nowIso = new Date().toISOString();
  await execSql(
    `INSERT INTO jee_users (id, name, email, password_hash, salt, target_year, target_percentile, avatar_color, is_demo, email_verified, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?)`,
    [
      id,
      String(pendingData.name || 'Student'),
      cleanEmail,
      String(pendingData.passwordHash),
      String(pendingData.passwordSalt),
      String(pendingData.targetYear || 'JEE 2027'),
      Number(pendingData.targetPercentile) || 99.5,
      String(pendingData.avatarColor || '#F472B6'),
      nowIso,
    ]
  );
  await execSql('DELETE FROM jee_email_otps WHERE email = ?', [cleanEmail]);

  const row = await queryOne('SELECT * FROM jee_users WHERE id = ?', [id]);
  const { token } = await createSession(id);
  setSessionCookie(res, token);
  res.status(201).json({ user: formatUser(row), token });
}));

// Passwordless Gmail OTP sign-in for existing verified accounts
app.post('/api/auth/otp/login/start', asyncHandler(async (req, res) => {
  const cleanEmail = String(req.body?.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }
  const userRow = await queryOne('SELECT id, name FROM jee_users WHERE email = ?', [cleanEmail]);
  if (!userRow) {
    return res.status(404).json({ error: 'No account found with this email. Switch to Create Account to sign up.' });
  }

  const now = Date.now();
  const pending = await queryOne('SELECT resend_after FROM jee_email_otps WHERE email = ?', [cleanEmail]);
  if (pending && Number(pending.resend_after) > now) {
    const waitSec = Math.ceil((Number(pending.resend_after) - now) / 1000);
    return res.status(429).json({ error: `Please wait ${waitSec}s before requesting another code.` });
  }

  const code = String(crypto.randomInt(100000, 999999));
  const { hash: otpHash, salt: otpSalt } = hashOtp(code, cleanEmail);
  const expiresAt = now + 10 * 60 * 1000;
  const resendAfter = now + 30 * 1000;

  await execSql(
    `INSERT INTO jee_email_otps (email, code_hash, salt, purpose, payload_json, attempts, expires_at, resend_after, created_at)
     VALUES (?, ?, ?, 'login', NULL, 0, ?, ?, ?)
     ON CONFLICT (email) DO UPDATE SET
       code_hash = EXCLUDED.code_hash,
       salt = EXCLUDED.salt,
       purpose = 'login',
       payload_json = NULL,
       attempts = 0,
       expires_at = EXCLUDED.expires_at,
       resend_after = EXCLUDED.resend_after,
       created_at = EXCLUDED.created_at`,
    [cleanEmail, otpHash, otpSalt, expiresAt, resendAfter, now]
  );

  try {
    await sendOtpEmail({ to: cleanEmail, code, name: userRow.name, purpose: 'login' });
  } catch (err) {
    await execSql('DELETE FROM jee_email_otps WHERE email = ?', [cleanEmail]).catch(() => {});
    return res.status(503).json({ error: err?.message || 'Could not send sign-in code. Please retry.' });
  }

  res.json({ ok: true, email: cleanEmail, expiresIn: 600, resendIn: 30 });
}));

app.post('/api/auth/otp/login/verify', asyncHandler(async (req, res) => {
  const cleanEmail = String(req.body?.email || '').trim().toLowerCase();
  const code = String(req.body?.code || '').replace(/\D/g, '').slice(0, 6);
  if (!cleanEmail || code.length !== 6) {
    return res.status(400).json({ error: 'Please enter the 6-digit code sent to your email.' });
  }

  const otpRow = await queryOne('SELECT * FROM jee_email_otps WHERE email = ? AND purpose = ?', [cleanEmail, 'login']);
  if (!otpRow || Number(otpRow.expires_at) < Date.now()) {
    await execSql('DELETE FROM jee_email_otps WHERE email = ?', [cleanEmail]).catch(() => {});
    return res.status(400).json({ error: 'Sign-in code expired. Please request a fresh OTP.' });
  }
  if (Number(otpRow.attempts) >= 5) {
    await execSql('DELETE FROM jee_email_otps WHERE email = ?', [cleanEmail]).catch(() => {});
    return res.status(429).json({ error: 'Too many invalid attempts. Please request a new code.' });
  }
  if (!verifyOtpHash(code, cleanEmail, otpRow.code_hash, otpRow.salt)) {
    await execSql('UPDATE jee_email_otps SET attempts = attempts + 1 WHERE email = ?', [cleanEmail]);
    return res.status(401).json({ error: 'Incorrect sign-in code. Please check and try again.' });
  }

  const row = await queryOne('SELECT * FROM jee_users WHERE email = ?', [cleanEmail]);
  if (!row) {
    return res.status(404).json({ error: 'Account not found.' });
  }
  await execSql('DELETE FROM jee_email_otps WHERE email = ?', [cleanEmail]);

  const { token } = await createSession(row.id);
  setSessionCookie(res, token);
  res.json({ user: formatUser(row), token });
}));

app.post('/api/auth/login', asyncHandler(async (req, res) => {
  const { email, password } = req.body || {};
  const cleanEmail = String(email || '').trim().toLowerCase();
  const row = await queryOne('SELECT * FROM jee_users WHERE email = ?', [cleanEmail]);
  if (!row || !verifyPassword(String(password || ''), row.password_hash, row.salt)) {
    return res.status(401).json({ error: 'Invalid email or password.' });
  }
  const { token } = await createSession(row.id);
  setSessionCookie(res, token);
  res.json({ user: formatUser(row), token });
}));

app.post('/api/auth/demo', (_req, res) => {
  res.status(403).json({ error: 'Please sign in with your verified email account to enter JEEprakriti.' });
});

app.post('/api/auth/logout', asyncHandler(async (req, res) => {
  await deleteSession(req.sessionToken);
  clearSessionCookie(res);
  res.json({ ok: true });
}));

app.patch('/api/account/profile', requireAuth, asyncHandler(async (req, res) => {
  const { name, targetYear, targetPercentile, avatarColor } = req.body || {};
  const cleanName = name ? String(name).trim() : req.user.name;
  const cleanYear = targetYear ? String(targetYear).trim() : req.user.targetYear;
  const cleanPct = targetPercentile !== undefined ? Math.min(100, Math.max(50, Number(targetPercentile) || 99.5)) : req.user.targetPercentile;
  const cleanColor = avatarColor ? String(avatarColor) : req.user.avatarColor;
  await execSql(
    'UPDATE jee_users SET name = ?, target_year = ?, target_percentile = ?, avatar_color = ? WHERE id = ?',
    [cleanName, cleanYear, cleanPct, cleanColor, req.user.id]
  );
  const row = await queryOne('SELECT * FROM jee_users WHERE id = ?', [req.user.id]);
  res.json({ user: formatUser(row) });
}));

// 4-Category Topic Mastery Profile: Weak Topics, Strong Topics, Mistakes, Time Taking
app.get('/api/account/insights', requireAuth, asyncHandler(async (req, res) => {
  const agg = await aggregateUserMistakes(req.user.id);
  const attempts = await queryAll(
    'SELECT id, test_title, submitted_at, responses_json FROM jee_attempts WHERE user_id = ? ORDER BY submitted_at DESC',
    [req.user.id]
  );

  const slowQuestions = [];
  const seenSlow = new Set();
  for (const att of attempts) {
    let responses = [];
    try {
      responses = JSON.parse(att.responses_json);
    } catch {}
    for (const resp of responses) {
      const t = Number(resp.timeSpentSec) || 0;
      if (t >= 150 && !seenSlow.has(resp.questionId)) {
        const q = questionById.get(resp.questionId);
        if (!q) continue;
        seenSlow.add(resp.questionId);
        slowQuestions.push({
          questionId: q.id,
          subject: q.subject,
          chapter: q.chapter,
          chapterName: q.chapterName,
          status: resp.status,
          timeSpentSec: t,
          testTitle: att.test_title,
          submittedAt: att.submitted_at,
        });
      }
    }
  }
  slowQuestions.sort((a, b) => b.timeSpentSec - a.timeSpentSec);

  const weakTopics = agg.chapterHeatmap
    .filter((c) => c.wrong > 0 || (c.attempts > 0 && c.accuracy < 60))
    .sort((a, b) => b.severity - a.severity || a.accuracy - b.accuracy)
    .slice(0, 14);

  const strongTopics = agg.chapterHeatmap
    .filter((c) => c.correct > 0 && c.accuracy >= 70)
    .sort((a, b) => b.accuracy - a.accuracy || b.correct - a.correct)
    .slice(0, 14);

  const timeTakingTopics = [...agg.chapterHeatmap]
    .filter((c) => c.avgTimeSec >= 120)
    .sort((a, b) => b.avgTimeSec - a.avgTimeSec)
    .slice(0, 14);

  const mistakeItems = agg.items.filter((i) => i.status === 'wrong' && !i.resolved).slice(0, 20);

  res.json({
    totalAttempts: agg.totalAttempts,
    summary: {
      weakCount: weakTopics.length,
      strongCount: strongTopics.length,
      mistakesCount: agg.totalMistakes,
      timeTakingCount: slowQuestions.length,
    },
    weakTopics,
    strongTopics,
    timeTakingTopics,
    timeTakingQuestions: slowQuestions.slice(0, 20),
    tagCounts: agg.tagCounts,
    mistakes: mistakeItems,
  });
}));

// ---------------------------------------------------------------------------
// Dashboard Summary
// ---------------------------------------------------------------------------
app.get('/api/dashboard', asyncHandler(async (req, res) => {
  const userId = req.user?.id || null;
  let recentAttempts = [];
  let bookmarkCount = 0;
  let mistakeCount = 0;
  let bestScore = null;
  let avgScore = null;
  let avgAccuracy = null;
  let trend = [];
  let subjectSummary = { physics: 0, chemistry: 0, mathematics: 0 };

  let precomputedRecs = null;
  if (userId) {
    const [rows, bmRow, mistakes] = await Promise.all([
      queryAll(
        `SELECT id, test_id, test_title, test_kind, total_questions, correct_count, wrong_count, skipped_count,
                score, max_score, accuracy, duration_sec, predicted_percentile, predicted_rank, subject_stats_json, submitted_at
         FROM jee_attempts WHERE user_id = ? ORDER BY submitted_at DESC LIMIT 20`,
        [userId]
      ),
      queryOne('SELECT COUNT(*) as c FROM jee_bookmarks WHERE user_id = ?', [userId]),
      aggregateUserMistakes(userId),
    ]);
    recentAttempts = rows.map((r) => ({
      id: r.id,
      testId: r.test_id,
      testTitle: r.test_title,
      testKind: r.test_kind,
      totalQuestions: r.total_questions,
      correct: r.correct_count,
      wrong: r.wrong_count,
      skipped: r.skipped_count,
      score: r.score,
      maxScore: r.max_score,
      accuracy: Number(r.accuracy),
      durationSec: r.duration_sec,
      predictedPercentile: Number(r.predicted_percentile),
      predictedRank: r.predicted_rank,
      submittedAt: r.submitted_at,
    }));
    if (rows.length > 0) {
      bestScore = Math.max(...rows.map((r) => Math.round((r.score / Math.max(1, r.max_score)) * 300)));
      avgScore = Math.round(rows.reduce((acc, r) => acc + (r.score / Math.max(1, r.max_score)) * 300, 0) / rows.length);
      avgAccuracy = Number((rows.reduce((acc, r) => acc + Number(r.accuracy), 0) / rows.length).toFixed(1));
      trend = rows
        .slice(0, 8)
        .reverse()
        .map((r, i) => ({
          label: `T${i + 1}`,
          title: r.test_title,
          scaledScore: Math.round((r.score / Math.max(1, r.max_score)) * 300),
          accuracy: Number(r.accuracy),
          percentile: Number(r.predicted_percentile),
        }));
      const latestSubj = JSON.parse(rows[0].subject_stats_json || '{}');
      subjectSummary = {
        physics: latestSubj.physics?.score || 0,
        chemistry: latestSubj.chemistry?.score || 0,
        mathematics: latestSubj.mathematics?.score || 0,
      };
    }
    bookmarkCount = Number(bmRow?.c || 0);
    mistakeCount = mistakes.totalMistakes;
    const usedIds = new Set(mistakes.items.map((i) => i.question?.id).filter(Boolean));
    precomputedRecs = { mistakes, usedIds };
  }

  const recs = await buildRecommendationsForUser(userId, precomputedRecs);
  res.json({
    bank: BANK_STATS_STATIC,
    stats: {
      testsTaken: recentAttempts.length,
      bestScore,
      avgScore,
      avgAccuracy,
      bookmarkCount,
      mistakeCount,
      subjectSummary,
    },
    trend,
    recentAttempts: recentAttempts.slice(0, 5),
    recommendations: recs.packs.slice(0, 3),
  });
}));

// ---------------------------------------------------------------------------
// Tests Catalog & Session Endpoints
// ---------------------------------------------------------------------------
app.get('/api/tests', asyncHandler(async (req, res) => {
  const { kind } = req.query;
  const userBest = new Map();
  if (req.user) {
    const rows = await queryAll(
      'SELECT test_id, MAX(score) as best, COUNT(*) as tries, MAX(submitted_at) as last_at FROM jee_attempts WHERE user_id = ? GROUP BY test_id',
      [req.user.id]
    );
    for (const r of rows) userBest.set(r.test_id, { ...r, best: Number(r.best), tries: Number(r.tries) });
  }
  const list = testCatalog
    .filter((t) => !kind || kind === 'all' || t.kind === kind)
    .map(({ items, ...meta }) => ({
      ...meta,
      attempted: userBest.has(meta.id),
      attemptsCount: userBest.get(meta.id)?.tries || 0,
      bestScore: userBest.get(meta.id)?.best ?? null,
      lastAttemptAt: userBest.get(meta.id)?.last_at || null,
    }));
  res.json({ tests: list });
}));

app.get('/api/tests/:id/session', (req, res) => {
  const paper = catalogById.get(req.params.id);
  if (!paper) return res.status(404).json({ error: 'Test not found.' });
  res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
  const mode = req.query.mode === 'guided' ? 'guided' : 'exam';
  const qs = paper.items.map((it) => {
    const q = questionById.get(it.id);
    return { ...toPublicQuestion(q, false), section: it.section };
  });
  res.json({
    id: paper.id,
    kind: paper.kind,
    title: paper.title,
    subtitle: paper.subtitle,
    mode,
    totalQuestions: paper.totalQuestions,
    maxScore: paper.maxScore,
    timeLimitSec: paper.timeLimitSec,
    items: paper.items,
    questions: qs,
  });
});

app.post('/api/tests/custom', asyncHandler(async (req, res) => {
  const excludeIds = req.user ? await getUserRecentQuestionIds(req.user.id) : new Set();
  const session = generateCustomTestSession(req.body || {}, excludeIds);
  const questionsWithSection = session.questions.map((q, idx) => ({
    ...q,
    section: session.items[idx]?.section || (q.type === 'numerical' ? 'B' : 'A'),
  }));
  res.json({ ...session, questions: questionsWithSection });
}));

// Submit & grade test + generate deep AI analysis
app.post('/api/tests/submit', asyncHandler(async (req, res) => {
  const {
    testId,
    testTitle,
    testKind = 'custom',
    subjectFilter = 'all',
    mode = 'exam',
    timeLimitSec = 10800,
    durationSec = 0,
    questionIds = [],
    entries = {}, // { [qId]: { answer, timeSpentSec, markedForReview, visited } }
  } = req.body || {};

  if (!Array.isArray(questionIds) || questionIds.length === 0) {
    return res.status(400).json({ error: 'No questions supplied in submission.' });
  }

  let correct = 0, wrong = 0, skipped = 0;
  const responses = [];
  const subjStats = {
    physics: { total: 0, correct: 0, wrong: 0, skipped: 0, score: 0, timeSec: 0 },
    chemistry: { total: 0, correct: 0, wrong: 0, skipped: 0, score: 0, timeSec: 0 },
    mathematics: { total: 0, correct: 0, wrong: 0, skipped: 0, score: 0, timeSec: 0 },
  };
  const chMap = new Map();

  for (const qId of questionIds) {
    const q = questionById.get(qId);
    if (!q) continue;
    const e = entries[qId] || {};
    const rawAns = e.answer;
    const timeSpentSec = Math.max(0, Math.round(Number(e.timeSpentSec) || 0));
    const hasAns = rawAns !== null && rawAns !== undefined && String(rawAns).trim() !== '';

    let status = 'skipped';
    if (hasAns) {
      const ok = q.type === 'mcq' ? Number(rawAns) === q.correctOption : isNumericalMatch(rawAns, q.numericalAnswer);
      status = ok ? 'correct' : 'wrong';
    }

    if (status === 'correct') correct++;
    else if (status === 'wrong') wrong++;
    else skipped++;

    const ss = subjStats[q.subject];
    ss.total++;
    ss.timeSec += timeSpentSec;
    if (status === 'correct') { ss.correct++; ss.score += 4; }
    else if (status === 'wrong') { ss.wrong++; ss.score -= 1; }
    else ss.skipped++;

    if (!chMap.has(q.chapter)) {
      chMap.set(q.chapter, {
        chapter: q.chapter,
        chapterName: q.chapterName,
        subject: q.subject,
        correct: 0,
        wrong: 0,
        skipped: 0,
        timeSec: 0,
      });
    }
    const cs = chMap.get(q.chapter);
    cs[status]++;
    cs.timeSec += timeSpentSec;

    responses.push({
      questionId: q.id,
      section: q.type === 'numerical' ? 'B' : 'A',
      subject: q.subject,
      status,
      userAnswer: hasAns ? (q.type === 'mcq' ? Number(rawAns) : String(rawAns).trim()) : null,
      correctAnswer: q.type === 'mcq' ? q.correctOption : q.numericalAnswer,
      timeSpentSec,
      markedForReview: Boolean(e.markedForReview),
    });
  }

  const totalQuestions = responses.length;
  const score = correct * 4 - wrong;
  const maxScore = totalQuestions * 4;
  const attempted = correct + wrong;
  const accuracy = attempted > 0 ? Number(((correct / attempted) * 100).toFixed(1)) : 0;
  const benchmark = estimateBenchmark(score, maxScore);
  const chapterStats = [...chMap.values()].map((c) => ({
    ...c,
    accuracy: c.correct + c.wrong > 0 ? Math.round((c.correct / (c.correct + c.wrong)) * 100) : 0,
  }));
  const mistakeBreakdown = {
    silly: responses.filter((r) => r.status === 'wrong' && r.timeSpentSec < 45).length,
    timeSink: responses.filter((r) => r.status !== 'correct' && r.timeSpentSec > 180).length,
  };

  const aiReport = await generateFullAnalysis({
    testTitle: testTitle || 'JEEprakriti Test',
    score,
    maxScore,
    correct,
    wrong,
    skipped,
    totalQuestions,
    accuracy,
    durationSec: Math.round(Number(durationSec) || 0),
    timeLimitSec: Math.round(Number(timeLimitSec) || totalQuestions * 144),
    subjectStats: subjStats,
    chapterStats,
    benchmark,
    mistakeBreakdown,
  });

  const attemptId = `att_${crypto.randomBytes(7).toString('hex')}`;
  const submittedAt = new Date().toISOString();

  if (req.user) {
    await execSql(
      `INSERT INTO jee_attempts (
        id, user_id, test_id, test_title, test_kind, subject_filter, mode,
        total_questions, attempted_count, correct_count, wrong_count, skipped_count,
        score, max_score, accuracy, duration_sec, time_limit_sec,
        predicted_percentile, predicted_rank,
        responses_json, question_ids_json, chapter_stats_json, subject_stats_json, ai_report_json, submitted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        attemptId,
        req.user.id,
        String(testId || attemptId),
        String(testTitle || 'JEEprakriti Test'),
        String(testKind),
        String(subjectFilter),
        String(mode),
        totalQuestions,
        attempted,
        correct,
        wrong,
        skipped,
        score,
        maxScore,
        accuracy,
        Math.round(Number(durationSec) || 0),
        Math.round(Number(timeLimitSec) || totalQuestions * 144),
        benchmark.percentile,
        benchmark.rank,
        JSON.stringify(responses),
        JSON.stringify(responses.map((r) => r.questionId)),
        JSON.stringify(chapterStats),
        JSON.stringify(subjStats),
        JSON.stringify(aiReport),
        submittedAt,
      ]
    );
  }

  // Return full review payload immediately (works for guests too!)
  const reviewItems = responses.map((r) => ({
    ...r,
    question: toPublicQuestion(questionById.get(r.questionId), true),
  }));

  res.json({
    attempt: {
      id: attemptId,
      savedToAccount: Boolean(req.user),
      testId: testId || attemptId,
      testTitle: testTitle || 'JEEprakriti Test',
      testKind,
      mode,
      totalQuestions,
      attempted,
      correct,
      wrong,
      skipped,
      score,
      maxScore,
      accuracy,
      durationSec: Math.round(Number(durationSec) || 0),
      timeLimitSec: Math.round(Number(timeLimitSec) || totalQuestions * 144),
      benchmark,
      subjectStats: subjStats,
      chapterStats,
      aiReport,
      submittedAt,
      reviewItems,
    },
  });
}));

app.get('/api/attempts', requireAuth, asyncHandler(async (req, res) => {
  const rows = await queryAll(
    `SELECT id, test_id, test_title, test_kind, mode, total_questions, attempted_count, correct_count, wrong_count, skipped_count,
            score, max_score, accuracy, duration_sec, predicted_percentile, predicted_rank, submitted_at
     FROM jee_attempts WHERE user_id = ? ORDER BY submitted_at DESC`,
    [req.user.id]
  );
  res.json({
    attempts: rows.map((r) => ({
      id: r.id,
      testId: r.test_id,
      testTitle: r.test_title,
      testKind: r.test_kind,
      mode: r.mode,
      totalQuestions: r.total_questions,
      attempted: r.attempted_count,
      correct: r.correct_count,
      wrong: r.wrong_count,
      skipped: r.skipped_count,
      score: r.score,
      maxScore: r.max_score,
      accuracy: Number(r.accuracy),
      durationSec: r.duration_sec,
      predictedPercentile: Number(r.predicted_percentile),
      predictedRank: r.predicted_rank,
      submittedAt: r.submitted_at,
    })),
  });
}));

app.get('/api/attempts/:id', requireAuth, asyncHandler(async (req, res) => {
  const row = await queryOne('SELECT * FROM jee_attempts WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
  if (!row) return res.status(404).json({ error: 'Attempt not found.' });
  const responses = JSON.parse(row.responses_json || '[]');
  const reviewItems = responses
    .map((r) => {
      const q = questionById.get(r.questionId);
      return q ? { ...r, question: toPublicQuestion(q, true) } : null;
    })
    .filter(Boolean);

  res.json({
    attempt: {
      id: row.id,
      savedToAccount: true,
      testId: row.test_id,
      testTitle: row.test_title,
      testKind: row.test_kind,
      mode: row.mode,
      totalQuestions: row.total_questions,
      attempted: row.attempted_count,
      correct: row.correct_count,
      wrong: row.wrong_count,
      skipped: row.skipped_count,
      score: row.score,
      maxScore: row.max_score,
      accuracy: Number(row.accuracy),
      durationSec: row.duration_sec,
      timeLimitSec: row.time_limit_sec,
      benchmark: estimateBenchmark(row.score, row.max_score),
      subjectStats: JSON.parse(row.subject_stats_json || '{}'),
      chapterStats: JSON.parse(row.chapter_stats_json || '[]'),
      aiReport: JSON.parse(row.ai_report_json || '{}'),
      submittedAt: row.submitted_at,
      reviewItems,
    },
  });
}));

// ---------------------------------------------------------------------------
// Live AI Telemetry & Question Tutor Routes
// ---------------------------------------------------------------------------
app.post('/api/ai/live-insight', asyncHandler(async (req, res) => {
  const insight = await generateLiveInsight(req.body || {});
  res.json(insight);
}));

app.post('/api/ai/hint', asyncHandler(async (req, res) => {
  const { questionId, mode = 'hint' } = req.body || {};
  const q = questionById.get(questionId);
  if (!q) return res.status(404).json({ error: 'Question not found.' });
  const result = await generateQuestionHint(q, mode === 'explain' ? 'explain' : 'hint');
  res.json(result);
}));

app.post('/api/ai/profile-coach', requireAuth, asyncHandler(async (req, res) => {
  const agg = await aggregateUserMistakes(req.user.id);
  const weakTopics = agg.chapterHeatmap
    .filter((c) => c.wrong > 0 || (c.attempts > 0 && c.accuracy < 60))
    .sort((a, b) => b.severity - a.severity || a.accuracy - b.accuracy)
    .slice(0, 8);
  const strongTopics = agg.chapterHeatmap
    .filter((c) => c.correct > 0 && c.accuracy >= 70)
    .sort((a, b) => b.accuracy - a.accuracy || b.correct - a.correct)
    .slice(0, 6);
  const timeTakingTopics = [...agg.chapterHeatmap]
    .filter((c) => c.avgTimeSec >= 120)
    .sort((a, b) => b.avgTimeSec - a.avgTimeSec)
    .slice(0, 6);
  const attRows = await queryAll(
    'SELECT responses_json FROM jee_attempts WHERE user_id = ? ORDER BY submitted_at DESC',
    [req.user.id]
  );
  const slowIds = new Set();
  for (const att of attRows) {
    try {
      for (const resp of JSON.parse(att.responses_json || '[]')) {
        if ((Number(resp.timeSpentSec) || 0) >= 150) slowIds.add(resp.questionId);
      }
    } catch {}
  }
  const coach = await generateProfileCoach({
    studentName: req.user.name,
    targetYear: req.user.targetYear,
    targetPercentile: req.user.targetPercentile,
    totalAttempts: agg.totalAttempts,
    weakTopics,
    strongTopics,
    timeTakingTopics,
    tagCounts: agg.tagCounts,
    mistakesCount: agg.totalMistakes,
    timeTakingCount: slowIds.size,
  });
  await execSql(
    `INSERT INTO jee_user_state (user_id, state_key, value_json, updated_at)
     VALUES (?, 'study_coach', ?, ?)
     ON CONFLICT (user_id, state_key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = EXCLUDED.updated_at`,
    [req.user.id, JSON.stringify(coach), new Date().toISOString()]
  ).catch(() => {});
  res.json({ coach });
}));

// ---------------------------------------------------------------------------
// Persistent AI Study Tutor Chat (PostgreSQL Conversations + Messages)
// ---------------------------------------------------------------------------
app.get('/api/ai/conversations', requireAuth, asyncHandler(async (req, res) => {
  const rows = await queryAll(
    'SELECT id, title, created_at, updated_at FROM jee_ai_conversations WHERE user_id = ? ORDER BY updated_at DESC LIMIT 50',
    [req.user.id]
  );
  res.json({
    conversations: rows.map((r) => ({
      id: r.id,
      title: r.title,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    })),
  });
}));

app.post('/api/ai/conversations', requireAuth, asyncHandler(async (req, res) => {
  const id = `chat_${crypto.randomBytes(7).toString('hex')}`;
  const title = String(req.body?.title || 'New Study Chat').trim().slice(0, 80) || 'New Study Chat';
  const now = new Date().toISOString();
  await execSql(
    'INSERT INTO jee_ai_conversations (id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    [id, req.user.id, title, now, now]
  );
  res.status(201).json({ conversation: { id, title, createdAt: now, updatedAt: now } });
}));

app.get('/api/ai/conversations/:id/messages', requireAuth, asyncHandler(async (req, res) => {
  const conv = await queryOne(
    'SELECT id, title, created_at, updated_at FROM jee_ai_conversations WHERE id = ? AND user_id = ?',
    [req.params.id, req.user.id]
  );
  if (!conv) return res.status(404).json({ error: 'Conversation not found.' });
  const rows = await queryAll(
    'SELECT id, role, content, created_at FROM jee_ai_messages WHERE conversation_id = ? AND user_id = ? ORDER BY created_at ASC',
    [conv.id, req.user.id]
  );
  res.json({
    conversation: { id: conv.id, title: conv.title, createdAt: conv.created_at, updatedAt: conv.updated_at },
    messages: rows.map((r) => ({
      id: r.id,
      role: r.role,
      content: r.content,
      createdAt: r.created_at,
    })),
  });
}));

app.delete('/api/ai/conversations/:id', requireAuth, asyncHandler(async (req, res) => {
  await execSql('DELETE FROM jee_ai_conversations WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
  res.json({ ok: true });
}));

app.post('/api/ai/chat', requireAuth, asyncHandler(async (req, res) => {
  const rawMessage = String(req.body?.message || '').trim().slice(0, 4000);
  if (!rawMessage) return res.status(400).json({ error: 'Please enter a message.' });

  const nowIso = new Date().toISOString();
  let convId = req.body?.conversationId ? String(req.body.conversationId) : '';
  let conv = null;
  if (convId) {
    conv = await queryOne(
      'SELECT id, title, created_at, updated_at FROM jee_ai_conversations WHERE id = ? AND user_id = ?',
      [convId, req.user.id]
    );
  }
  const autoTitle = rawMessage.replace(/\s+/g, ' ').slice(0, 52) + (rawMessage.length > 52 ? '…' : '');
  if (!conv) {
    convId = `chat_${crypto.randomBytes(7).toString('hex')}`;
    await execSql(
      'INSERT INTO jee_ai_conversations (id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      [convId, req.user.id, autoTitle, nowIso, nowIso]
    );
    conv = { id: convId, title: autoTitle, created_at: nowIso, updated_at: nowIso };
  }

  // Load recent history before inserting current prompt
  const histRows = await queryAll(
    'SELECT role, content FROM jee_ai_messages WHERE conversation_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 12',
    [convId, req.user.id]
  );
  const history = histRows.reverse();

  // Persist user message immediately
  const userMsgId = `msg_${crypto.randomBytes(7).toString('hex')}`;
  await execSql(
    'INSERT INTO jee_ai_messages (id, conversation_id, user_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    [userMsgId, convId, req.user.id, 'user', rawMessage, nowIso]
  );

  // Pull live student profile context + matching bank questions
  const agg = await aggregateUserMistakes(req.user.id);
  const profileSummary = {
    totalAttempts: agg.totalAttempts,
    mistakesCount: agg.totalMistakes,
    timeTakingCount: 0,
    weakTopics: agg.chapterHeatmap
      .filter((c) => c.wrong > 0 || (c.attempts > 0 && c.accuracy < 60))
      .sort((a, b) => b.severity - a.severity || a.accuracy - b.accuracy)
      .slice(0, 6),
    strongTopics: agg.chapterHeatmap
      .filter((c) => c.correct > 0 && c.accuracy >= 70)
      .sort((a, b) => b.accuracy - a.accuracy)
      .slice(0, 4),
  };
  const qRes = queryPyqs({ search: rawMessage.split(/\s+/).slice(0, 3).join(' '), limit: '3', page: '1' });

  const aiReply = await generateTutorChatReply({
    studentName: req.user.name,
    targetYear: req.user.targetYear,
    targetPercentile: req.user.targetPercentile,
    profileSummary,
    history,
    message: rawMessage,
    matchingQuestions: qRes?.items || [],
  });

  const replyIso = new Date(Date.now() + 1).toISOString();
  const botMsgId = `msg_${crypto.randomBytes(7).toString('hex')}`;
  await execSql(
    'INSERT INTO jee_ai_messages (id, conversation_id, user_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    [botMsgId, convId, req.user.id, 'assistant', aiReply.text, replyIso]
  );

  const nextTitle = conv.title === 'New Study Chat' ? autoTitle : conv.title;
  await execSql(
    'UPDATE jee_ai_conversations SET title = ?, updated_at = ? WHERE id = ? AND user_id = ?',
    [nextTitle, replyIso, convId, req.user.id]
  );

  res.json({
    conversation: { id: convId, title: nextTitle, createdAt: conv.created_at, updatedAt: replyIso },
    userMessage: { id: userMsgId, role: 'user', content: rawMessage, createdAt: nowIso },
    assistantMessage: { id: botMsgId, role: 'assistant', content: aiReply.text, createdAt: replyIso },
    mode: aiReply.mode,
  });
}));

// ---------------------------------------------------------------------------
// Persistent Custom Test Blueprints (migrated from localStorage to PostgreSQL)
// ---------------------------------------------------------------------------
app.get('/api/presets', requireAuth, asyncHandler(async (req, res) => {
  const rows = await queryAll(
    'SELECT id, title, config_json, created_at, updated_at FROM jee_custom_presets WHERE user_id = ? ORDER BY updated_at DESC LIMIT 20',
    [req.user.id]
  );
  res.json({
    presets: rows.map((r) => {
      const cfg = JSON.parse(r.config_json || '{}');
      return { ...cfg, id: r.id, title: r.title, createdAt: r.created_at, updatedAt: r.updated_at };
    }),
  });
}));

app.post('/api/presets', requireAuth, asyncHandler(async (req, res) => {
  const b = req.body || {};
  const id = b.id && String(b.id).startsWith('p_') ? String(b.id).slice(0, 64) : `p_${crypto.randomBytes(6).toString('hex')}`;
  const title = String(b.title || 'Custom Test Blueprint').trim().slice(0, 120);
  const now = new Date().toISOString();
  const cfg = {
    chapters: Array.isArray(b.chapters) ? b.chapters.slice(0, 100) : [],
    qType: b.qType || 'mixed',
    yearFilter: b.yearFilter || '5yr',
    difficulty: b.difficulty || 'all',
    count: Math.min(75, Math.max(5, Number(b.count) || 25)),
    customTimeMin: b.customTimeMin ? Number(b.customTimeMin) : null,
    mode: b.mode === 'guided' ? 'guided' : 'exam',
  };
  await execSql(
    `INSERT INTO jee_custom_presets (id, user_id, title, config_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, config_json = EXCLUDED.config_json, updated_at = EXCLUDED.updated_at`,
    [id, req.user.id, title, JSON.stringify(cfg), now, now]
  );
  res.status(201).json({ preset: { id, title, ...cfg, createdAt: now, updatedAt: now } });
}));

app.delete('/api/presets/:id', requireAuth, asyncHandler(async (req, res) => {
  await execSql('DELETE FROM jee_custom_presets WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------------------
// Persistent User State (Study Coach plan, saved prefs across devices)
// ---------------------------------------------------------------------------
app.get('/api/account/state/:key', requireAuth, asyncHandler(async (req, res) => {
  const key = String(req.params.key || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  if (!key) return res.status(400).json({ error: 'Invalid state key.' });
  const row = await queryOne(
    'SELECT value_json, updated_at FROM jee_user_state WHERE user_id = ? AND state_key = ?',
    [req.user.id, key]
  );
  res.json({
    value: row ? JSON.parse(row.value_json || 'null') : null,
    updatedAt: row?.updated_at || null,
  });
}));

app.put('/api/account/state/:key', requireAuth, asyncHandler(async (req, res) => {
  const key = String(req.params.key || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  if (!key) return res.status(400).json({ error: 'Invalid state key.' });
  const now = new Date().toISOString();
  await execSql(
    `INSERT INTO jee_user_state (user_id, state_key, value_json, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id, state_key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = EXCLUDED.updated_at`,
    [req.user.id, key, JSON.stringify(req.body?.value ?? null), now]
  );
  res.json({ ok: true, updatedAt: now });
}));

app.get('/api/recommendations', asyncHandler(async (req, res) => {
  res.json(await buildRecommendationsForUser(req.user?.id || null));
}));

// ---------------------------------------------------------------------------
// PYQs Explorer (5-year + archive)
// ---------------------------------------------------------------------------
app.get('/api/pyqs', (req, res) => {
  res.json(queryPyqs(req.query));
});

app.get('/api/questions/:id', (req, res) => {
  const q = questionById.get(req.params.id);
  if (!q) return res.status(404).json({ error: 'Question not found.' });
  res.json({ question: toPublicQuestion(q, true) });
});

// ---------------------------------------------------------------------------
// Mistake Analyzer
// ---------------------------------------------------------------------------
app.get('/api/mistakes', requireAuth, asyncHandler(async (req, res) => {
  res.json(await aggregateUserMistakes(req.user.id));
}));

app.put('/api/mistakes/:questionId', requireAuth, asyncHandler(async (req, res) => {
  const { errorTag, resolved } = req.body || {};
  const qId = req.params.questionId;
  const existing = await queryOne(
    'SELECT * FROM jee_mistake_overrides WHERE user_id = ? AND question_id = ?',
    [req.user.id, qId]
  );
  const tag = errorTag !== undefined ? String(errorTag) : existing?.error_tag || 'Conceptual Gap';
  const resFlag = resolved !== undefined ? (resolved ? 1 : 0) : existing?.resolved || 0;
  await execSql(
    `INSERT INTO jee_mistake_overrides (user_id, question_id, error_tag, resolved, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id, question_id) DO UPDATE SET error_tag = EXCLUDED.error_tag, resolved = EXCLUDED.resolved, updated_at = EXCLUDED.updated_at`,
    [req.user.id, qId, tag, resFlag, new Date().toISOString()]
  );
  res.json({ ok: true, questionId: qId, errorTag: tag, resolved: Boolean(resFlag) });
}));

// ---------------------------------------------------------------------------
// Revision Notebook (Bookmarks + Custom Notes + Tags + Mastery)
// ---------------------------------------------------------------------------
app.get('/api/bookmarks', requireAuth, asyncHandler(async (req, res) => {
  const rows = await queryAll(
    'SELECT * FROM jee_bookmarks WHERE user_id = ? ORDER BY updated_at DESC',
    [req.user.id]
  );
  const items = rows
    .map((r) => {
      const q = questionById.get(r.question_id);
      if (!q) return null;
      return {
        id: r.id,
        questionId: r.question_id,
        note: r.note,
        tags: JSON.parse(r.tags_json || '[]'),
        folder: r.folder,
        mastery: r.mastery,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        question: toPublicQuestion(q, true),
      };
    })
    .filter(Boolean);
  res.json({ bookmarks: items });
}));

app.get('/api/bookmarks/ids', requireAuth, asyncHandler(async (req, res) => {
  const rows = await queryAll('SELECT question_id FROM jee_bookmarks WHERE user_id = ?', [req.user.id]);
  res.json({ ids: rows.map((r) => r.question_id) });
}));

app.post('/api/bookmarks', requireAuth, asyncHandler(async (req, res) => {
  const { questionId, note = '', tags = [], folder = 'General', mastery = 'to_revise' } = req.body || {};
  if (!questionById.has(questionId)) return res.status(404).json({ error: 'Question not found.' });
  const now = new Date().toISOString();
  const id = `bm_${crypto.randomBytes(6).toString('hex')}`;
  const cleanTags = Array.isArray(tags) ? tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 8) : [];
  await execSql(
    `INSERT INTO jee_bookmarks (id, user_id, question_id, note, tags_json, folder, mastery, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, question_id) DO UPDATE SET
       note = EXCLUDED.note,
       tags_json = EXCLUDED.tags_json,
       folder = EXCLUDED.folder,
       mastery = EXCLUDED.mastery,
       updated_at = EXCLUDED.updated_at`,
    [id, req.user.id, questionId, String(note), JSON.stringify(cleanTags), String(folder || 'General'), String(mastery || 'to_revise'), now, now]
  );

  const saved = await queryOne('SELECT * FROM jee_bookmarks WHERE user_id = ? AND question_id = ?', [req.user.id, questionId]);
  res.json({
    bookmark: {
      id: saved.id,
      questionId: saved.question_id,
      note: saved.note,
      tags: JSON.parse(saved.tags_json || '[]'),
      folder: saved.folder,
      mastery: saved.mastery,
      createdAt: saved.created_at,
      updatedAt: saved.updated_at,
      question: toPublicQuestion(questionById.get(questionId), true),
    },
  });
}));

app.delete('/api/bookmarks/:questionId', requireAuth, asyncHandler(async (req, res) => {
  await execSql('DELETE FROM jee_bookmarks WHERE user_id = ? AND question_id = ?', [req.user.id, req.params.questionId]);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// System Announcements & Protected Admin Broadcast Console
// ---------------------------------------------------------------------------
const ADMIN_RATE_MAP = new Map();
const VALID_ANNOUNCEMENT_CATS = new Set(['notice', 'update', 'important', 'study']);

function getClientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket?.remoteAddress || 'unknown';
}

function getAdminToken(req) {
  const hdr = req.headers['x-admin-token'];
  if (typeof hdr === 'string' && hdr.trim()) return hdr.trim();
  return null;
}

async function requireAdmin(req, res, next) {
  try {
    const token = getAdminToken(req);
    const ok = token ? await verifyAdminSession(token) : false;
    if (!ok) return res.status(401).json({ error: 'Admin session expired or invalid.' });
    req.adminToken = token;
    next();
  } catch {
    res.status(401).json({ error: 'Admin authentication required.' });
  }
}

function validateSafeCdnUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return { ok: true, url: '' };
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    return { ok: false, error: 'Please enter a valid http(s) CDN URL.' };
  }
  if (!/^https?:$/i.test(parsed.protocol)) {
    return { ok: false, error: 'Only http(s) CDN links are allowed.' };
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    /^(127\.|10\.|192\.168\.|169\.254\.|0\.|::1$|\[::1\]$|fc|fd)/i.test(host) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
  ) {
    return { ok: false, error: 'Private or local addresses are not allowed.' };
  }
  return { ok: true, url: parsed.toString() };
}

function classifyMediaByUrlAndMime(url, contentType = '') {
  const ct = String(contentType || '').toLowerCase();
  if (ct.startsWith('image/')) return 'image';
  if (ct.startsWith('video/')) return 'video';
  if (ct.startsWith('audio/')) return 'audio';
  if (ct.includes('pdf')) return 'pdf';
  const clean = String(url || '').split('?')[0].split('#')[0].toLowerCase();
  if (/\.(png|jpe?g|webp|gif|avif|svg|bmp)$/.test(clean)) return 'image';
  if (/\.(mp4|webm|mov|m4v|ogv)$/.test(clean)) return 'video';
  if (/\.(mp3|wav|ogg|m4a|aac|flac|opus)$/.test(clean)) return 'audio';
  if (/\.pdf$/.test(clean)) return 'pdf';
  return 'link';
}

async function detectRemoteMediaType(url) {
  if (!url) return null;
  const byExt = classifyMediaByUrlAndMime(url);
  if (byExt !== 'link') return byExt;
  try {
    const res = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      signal: AbortSignal.timeout(4000),
      headers: { 'User-Agent': 'JEEprakriti-MediaCheck/1.0' },
    });
    if (res.ok) {
      return classifyMediaByUrlAndMime(url, res.headers.get('content-type') || '');
    }
  } catch {}
  return 'link';
}

function formatAnnouncement(row) {
  return {
    id: row.id,
    title: row.title || '',
    body: row.body || '',
    category: row.category || 'notice',
    mediaUrl: row.media_url || null,
    mediaType: row.media_type || null,
    createdAt: row.created_at,
  };
}

app.get('/api/announcements', requireAuth, asyncHandler(async (req, res) => {
  const useCache = announcementsMemCache.rows && (Date.now() - announcementsMemCache.ts < ANNOUNCEMENTS_MEM_TTL_MS);
  const [rows, seenRow] = await Promise.all([
    useCache
      ? Promise.resolve(announcementsMemCache.rows)
      : queryAll(
          'SELECT id, title, body, category, media_url, media_type, created_at FROM jee_announcements ORDER BY created_at DESC LIMIT 40'
        ).then((r) => {
          announcementsMemCache = { rows: r, ts: Date.now() };
          return r;
        }),
    queryOne(
      'SELECT value_json FROM jee_user_state WHERE user_id = ? AND state_key = ?',
      [req.user.id, 'announcements_seen']
    ),
  ]);
  let lastSeenAt = null;
  if (seenRow?.value_json) {
    try {
      const parsed = JSON.parse(seenRow.value_json);
      lastSeenAt = parsed?.lastSeenAt || null;
    } catch {}
  }
  res.json({
    announcements: rows.map(formatAnnouncement),
    lastSeenAt,
  });
}));

app.post('/api/announcements/seen', requireAuth, asyncHandler(async (req, res) => {
  const nowIso = new Date().toISOString();
  const seenIso = typeof req.body?.lastSeenAt === 'string' && !Number.isNaN(Date.parse(req.body.lastSeenAt))
    ? new Date(req.body.lastSeenAt).toISOString()
    : nowIso;
  const valJson = JSON.stringify({ lastSeenAt: seenIso });
  await execSql(
    `INSERT INTO jee_user_state (user_id, state_key, value_json, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id, state_key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = EXCLUDED.updated_at`,
    [req.user.id, 'announcements_seen', valJson, nowIso]
  );
  res.json({ ok: true, lastSeenAt: seenIso });
}));

app.post('/api/admin/verify', asyncHandler(async (req, res) => {
  const ip = getClientIp(req);
  const now = Date.now();
  const rec = ADMIN_RATE_MAP.get(ip);
  if (rec && rec.lockedUntil > now) {
    const mins = Math.max(1, Math.ceil((rec.lockedUntil - now) / 60000));
    return res.status(429).json({ error: `Too many invalid attempts. Try again in ${mins} min.` });
  }
  const pin = String(req.body?.pin || '').trim();
  if (!verifyAdminPin(pin)) {
    const fails = rec && now - rec.firstAt < 10 * 60 * 1000 ? rec.fails + 1 : 1;
    const firstAt = rec && now - rec.firstAt < 10 * 60 * 1000 ? rec.firstAt : now;
    const lockedUntil = fails >= 5 ? now + 10 * 60 * 1000 : 0;
    ADMIN_RATE_MAP.set(ip, { fails, firstAt, lockedUntil });
    return res.status(401).json({ error: 'Incorrect PIN.' });
  }
  ADMIN_RATE_MAP.delete(ip);
  const session = await createAdminSession();
  res.json({ ok: true, token: session.token, expiresAt: session.expiresAt });
}));

app.get('/api/admin/session', requireAdmin, asyncHandler(async (_req, res) => {
  res.json({ ok: true });
}));

app.post('/api/admin/logout', asyncHandler(async (req, res) => {
  const token = getAdminToken(req);
  if (token) await deleteAdminSession(token);
  res.json({ ok: true });
}));

app.get('/api/admin/announcements', requireAdmin, asyncHandler(async (_req, res) => {
  const rows = await queryAll(
    'SELECT id, title, body, category, media_url, media_type, created_at FROM jee_announcements ORDER BY created_at DESC LIMIT 60'
  );
  res.json({ announcements: rows.map(formatAnnouncement) });
}));

app.post('/api/admin/announcements', requireAdmin, asyncHandler(async (req, res) => {
  const title = String(req.body?.title || '').trim().slice(0, 140);
  const body = String(req.body?.body || '').trim().slice(0, 4000);
  if (!body) return res.status(400).json({ error: 'Message body is required.' });
  const rawCat = String(req.body?.category || 'notice').trim().toLowerCase();
  const category = VALID_ANNOUNCEMENT_CATS.has(rawCat) ? rawCat : 'notice';

  const checked = validateSafeCdnUrl(req.body?.mediaUrl || '');
  if (!checked.ok) return res.status(400).json({ error: checked.error });
  const mediaUrl = checked.url || null;
  const mediaType = mediaUrl ? await detectRemoteMediaType(mediaUrl) : null;

  const id = `ann_${crypto.randomBytes(7).toString('hex')}`;
  const createdAt = new Date().toISOString();
  await execSql(
    'INSERT INTO jee_announcements (id, title, body, category, media_url, media_type, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [id, title, body, category, mediaUrl, mediaType, createdAt]
  );
  announcementsMemCache = { rows: null, ts: 0 };
  res.status(201).json({
    announcement: formatAnnouncement({
      id,
      title,
      body,
      category,
      media_url: mediaUrl,
      media_type: mediaType,
      created_at: createdAt,
    }),
  });
}));

app.delete('/api/admin/announcements/:id', requireAdmin, asyncHandler(async (req, res) => {
  const id = String(req.params.id || '').trim();
  if (!id) return res.status(400).json({ error: 'Invalid announcement id.' });
  await execSql('DELETE FROM jee_announcements WHERE id = ?', [id]);
  announcementsMemCache = { rows: null, ts: 0 };
  res.json({ ok: true });
}));

// Release CDN streaming proxy fallback (fixes strict MIME / Safari / blocked release-assets hosts)
// Sets exact Content-Type + 1-year immutable Edge Cache while keeping all binaries on GitHub Releases!
app.get('/api/diagram/:flat', async (req, res) => {
  const flat = String(req.params.flat || '').trim();
  if (!flat || !/^[A-Za-z0-9._-]+\.(png|jpg|jpeg|webp|svg)$/i.test(flat)) {
    return res.status(400).json({ error: 'Invalid diagram name.' });
  }
  const target = `https://github.com/yasamarium/jeeignite-diagrams/releases/download/v1/${flat}`;
  try {
    const upstream = await fetch(target, {
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
      headers: { 'User-Agent': 'JEEignite-CDN-Proxy/1.0' },
    });
    if (!upstream.ok) return res.status(upstream.status).end();
    const ext = path.extname(flat).toLowerCase();
    const ctype =
      ext === '.png' ? 'image/png' :
      ext === '.svg' ? 'image/svg+xml; charset=utf-8' :
      ext === '.webp' ? 'image/webp' : 'image/jpeg';
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.setHeader('Content-Type', ctype);
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Cache-Control', 'public, max-age=31536000, s-maxage=31536000, immutable');
    res.setHeader('Content-Length', String(buf.length));
    return res.status(200).send(buf);
  } catch {
    return res.status(502).end();
  }
});

// Static Diagrams (local fallback) & GitHub Releases CDN redirect
const localDiagramsDir = path.join(ROOT_DIR, 'public', 'diagrams');
if (fs.existsSync(localDiagramsDir)) {
  app.use('/diagrams', express.static(localDiagramsDir, { maxAge: '30d' }));
}
app.get('/diagrams/*', (req, res) => {
  const target = resolveDiagramUrl(req.path);
  if (target && /^https?:\/\//i.test(target)) {
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.redirect(302, target);
  }
  return res.status(404).end();
});

const distDir = path.join(ROOT_DIR, 'dist');
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get('*', (req, res) => {
    if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

// Global JSON error handler for async routes
app.use((err, req, res, _next) => {
  console.error('[api-error]', req.method, req.originalUrl, err?.code || '', err?.message || err);
  if (res.headersSent) return;
  res.status(500).json({ error: 'Internal server error. Please retry.' });
});

const PORT = Number(process.env.PORT || 4000);
const HOST = process.env.HOST || '0.0.0.0';
if (!process.env.VERCEL) {
  initDb()
    .then(() => {
      console.log(`Database initialized (mode=${DB_MODE})`);
      // Optional runtime heartbeat loop (used by the 5-hour rolling relay server)
      const hbUrl = (process.env.PUBLIC_SERVER_URL || '').trim();
      if (process.env.ENABLE_RUNTIME_HEARTBEAT === '1' && hbUrl) {
        const beat = () =>
          upsertRuntimeHeartbeat({
            id: process.env.RUNTIME_ID || 'primary',
            baseUrl: hbUrl.replace(/\/+$/, ''),
            runner: process.env.GITHUB_RUN_ID || 'local',
            region: process.env.SERVER_REGION || 'github-actions',
            questionsCount: syllabus.totalQuestions,
            uptimeSec: Math.round((Date.now() - SERVER_STARTED_AT) / 1000),
          }).catch(() => {});
        beat();
        setInterval(beat, 30000).unref();
      }
    })
    .catch((err) => {
      console.error('Database init warning:', err?.message || err);
    })
    .finally(() => {
      app.listen(PORT, HOST, () => {
        console.log(`JEEprakriti server listening on http://${HOST}:${PORT} (${syllabus.totalQuestions} questions, db=${DB_MODE})`);
      });
    });
}

export { app };
export default app;
