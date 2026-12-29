/**
 * Adaptive Intelligence Engine for JEEprakriti.
 * Connects server-side to an OpenAI-compatible reasoning completion endpoint
 * (configured via AI_API_KEY, AI_BASE_URL, AI_MODEL, AI_REASONING_EFFORT in .env)
 * for deep post-test analysis, personalized profile coaching, live exam pacing guidance,
 * and step-by-step question tutoring — with a rich deterministic JEE-domain analytical
 * fallback whenever no valid external key is present.
 *
 * NOTE: Never expose provider names, model IDs, or API keys in user-facing responses.
 */

const DEFAULT_BASE_URL = 'https://api.groq.com/openai/v1';
const DEFAULT_MODEL = 'openai/gpt-oss-120b';
const GROQ_FALLBACK_MODELS = ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b'];
const VALID_EFFORTS = new Set(['low', 'medium', 'high']);

function getConfig() {
  const rawKeys = [
    process.env.AI_API_KEY || '',
    process.env.AI_API_KEY_2 || '',
    process.env.GROQ_API_KEY || '',
  ]
    .flatMap((v) => String(v).split(/[,\s]+/))
    .map((v) => v.trim())
    .filter((v) => v.length >= 20);
  const baseUrl = (process.env.AI_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  const isGroq = baseUrl.includes('groq.com');
  const keys = [...new Set(rawKeys)].filter((k) => (!isGroq || k.startsWith('gsk_')));
  const model = (process.env.AI_MODEL || DEFAULT_MODEL).trim();
  const rawEffort = (process.env.AI_REASONING_EFFORT || 'medium').trim().toLowerCase();
  const reasoningEffort = VALID_EFFORTS.has(rawEffort) ? rawEffort : 'medium';
  const models = isGroq
    ? [...new Set([model, ...GROQ_FALLBACK_MODELS])]
    : [model];
  return { key: keys[0] || '', keys, baseUrl, model, models, reasoningEffort, isGroq };
}

function isConfiguredForExternalAI() {
  return getConfig().keys.length > 0;
}

export function getAIEngineStatus() {
  return {
    active: isConfiguredForExternalAI(),
    mode: isConfiguredForExternalAI() ? 'live' : 'adaptive-local',
  };
}

function stripThinkTags(text) {
  if (!text) return '';
  let out = text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/[\u202f\u00a0\u2009\u200a\u2007\u2008]/g, ' ')
    .replace(/[\u200b\u200c\u200d\ufeff]/g, '')
    .replace(/[\u2010\u2011]/g, '-');
  // Escape-aware conversion of \[...\] and \(...\) so \\[4pt] inside aligned blocks is preserved
  let res = '';
  let i = 0;
  let inDisp = false;
  let inInl = false;
  while (i < out.length) {
    const c = out[i];
    const n = out[i + 1];
    if (c === '\\' && n === '\\') { res += '\\\\'; i += 2; continue; }
    if (c === '\\' && n === '[' && !inDisp && !inInl) { res += '$$'; inDisp = true; i += 2; continue; }
    if (c === '\\' && n === ']' && inDisp) { res += '$$'; inDisp = false; i += 2; continue; }
    if (c === '\\' && n === '(' && !inDisp && !inInl) { res += '$'; inInl = true; i += 2; continue; }
    if (c === '\\' && n === ')' && inInl) { res += '$'; inInl = false; i += 2; continue; }
    res += c;
    i += 1;
  }
  if (inDisp) res += '\n$$';
  else if (inInl) res += '$';
  return res.trim();
}

function parseJsonLoose(raw) {
  if (!raw) return null;
  const cleaned = stripThinkTags(raw)
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function callExternalMessages(messages, opts = {}) {
  const cfg = getConfig();
  if (cfg.keys.length === 0) return null;
  const {
    maxCompletionTokens = 1600,
    temperature = 0.35,
    reasoningEffort = cfg.reasoningEffort,
    jsonMode = false,
    timeoutMs = 24000,
  } = opts;

  for (const key of cfg.keys) {
    for (const model of cfg.models) {
      const isReasoningModel = /gpt-oss|qwen|r1|reasoning/i.test(model);
      const buildPayload = (includeReasoningFlags) => {
        const payload = {
          model,
          temperature,
          messages,
        };
        if (cfg.isGroq || isReasoningModel) {
          payload.max_completion_tokens = maxCompletionTokens;
        } else {
          payload.max_tokens = maxCompletionTokens;
        }
        if (jsonMode) {
          payload.response_format = { type: 'json_object' };
        }
        if (includeReasoningFlags && isReasoningModel) {
          payload.reasoning_effort = VALID_EFFORTS.has(reasoningEffort) ? reasoningEffort : 'medium';
          if (cfg.isGroq) {
            payload.reasoning_format = 'hidden';
          }
        }
        return payload;
      };

      const attempt = async (includeReasoningFlags) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${key}`,
            },
            body: JSON.stringify(buildPayload(includeReasoningFlags)),
            signal: controller.signal,
          });
          if (!res.ok) return { ok: false, status: res.status, text: '' };
          const data = await res.json();
          const content = stripThinkTags(data?.choices?.[0]?.message?.content || '');
          return { ok: Boolean(content), status: res.status, text: content };
        } catch {
          return { ok: false, status: 0, text: '' };
        } finally {
          clearTimeout(timer);
        }
      };

      const first = await attempt(true);
      if (first.ok) return first.text;
      if (first.status === 400 && isReasoningModel) {
        const second = await attempt(false);
        if (second.ok) return second.text;
      }
      // On 401/403 rotate immediately to next key instead of trying more models on the bad key
      if (first.status === 401 || first.status === 403) break;
    }
  }
  return null;
}

async function callExternalAI(systemPrompt, userPrompt, opts = {}) {
  return callExternalMessages(
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    opts
  );
}

export function buildDeterministicReport(summary) {
  const {
    testTitle,
    score,
    maxScore,
    correct,
    wrong,
    skipped,
    totalQuestions,
    accuracy,
    durationSec,
    timeLimitSec,
    subjectStats,
    chapterStats,
    benchmark,
    mistakeBreakdown,
  } = summary;

  const pct = maxScore > 0 ? Math.round((score / maxScore) * 100) : 0;
  const avgSecPerAttempt = correct + wrong > 0 ? Math.round(durationSec / (correct + wrong)) : 0;
  const targetSecPerQ = totalQuestions > 0 ? Math.round(timeLimitSec / totalQuestions) : 144;
  const negativeLoss = wrong;
  const potentialScore = Math.min(maxScore, score + wrong * 5);

  const sortedSubjects = Object.entries(subjectStats)
    .filter(([, s]) => s.total > 0)
    .sort((a, b) => b[1].score - a[1].score);
  const strongestSubj = sortedSubjects[0]?.[0] || 'physics';
  const weakestSubj = sortedSubjects[sortedSubjects.length - 1]?.[0] || 'mathematics';

  const weakChapters = chapterStats
    .filter((c) => c.wrong > 0 || (c.skipped > 0 && c.correct === 0))
    .sort((a, b) => b.wrong * 3 + b.skipped - (a.wrong * 3 + a.skipped))
    .slice(0, 6);

  const strongChapters = chapterStats
    .filter((c) => c.correct > 0 && c.accuracy >= 70)
    .sort((a, b) => b.correct - a.correct)
    .slice(0, 6);

  const timeTakingChapters = chapterStats
    .map((c) => {
      const att = c.correct + c.wrong + c.skipped;
      const avgSec = att > 0 ? Math.round((c.timeSec || 0) / att) : 0;
      return { ...c, avgSec };
    })
    .filter((c) => c.avgSec >= 135)
    .sort((a, b) => b.avgSec - a.avgSec)
    .slice(0, 6);

  const headline =
    pct >= 75
      ? `Strong exam command at ${score}/${maxScore}. Push precision to lock in a top-tier percentile.`
      : pct >= 55
      ? `Solid base at ${score}/${maxScore}, with ${wrong * 5} recoverable marks sitting inside wrong attempts.`
      : pct >= 35
      ? `Building momentum at ${score}/${maxScore}. Eliminating negative-marking bleed can jump your rank sharply.`
      : `Diagnostic baseline locked at ${score}/${maxScore}. Focus on high-yield Class 11 & 12 fundamentals first.`;

  const insights = [];
  if (wrong > 0) {
    insights.push(
      `Negative Marking Bleed: ${wrong} incorrect responses deducted ${negativeLoss} raw marks directly—and cost ${potentialScore - score} marks relative to accurate attempts.`
    );
  }
  if (avgSecPerAttempt > targetSecPerQ * 1.15) {
    insights.push(
      `Pacing Alert: You averaged ${avgSecPerAttempt}s per attempted question vs the ${targetSecPerQ}s target rhythm. Apply the 2-minute skip rule on calculation-heavy Section B problems.`
    );
  } else if (avgSecPerAttempt > 0 && avgSecPerAttempt < targetSecPerQ * 0.6 && accuracy < 65) {
    insights.push(
      `Rush-Error Signature: Fast attempts (${avgSecPerAttempt}s/Q) paired with ${accuracy.toFixed(0)}% accuracy point to skipped verification checks and sign/unit slips.`
    );
  } else if (avgSecPerAttempt > 0) {
    insights.push(
      `Balanced Tempo: Your ${avgSecPerAttempt}s/Q pacing aligns well with the JEE Main ${targetSecPerQ}s target window.`
    );
  }

  if (mistakeBreakdown.timeSink > 0) {
    insights.push(
      `Time Sinks Detected: ${mistakeBreakdown.timeSink} questions absorbed over 3 minutes yet yielded zero or negative marks.`
    );
  }
  if (mistakeBreakdown.silly > 0) {
    insights.push(
      `Fast Wrong Calls: ${mistakeBreakdown.silly} incorrect attempts took under 45 seconds—prime targets for option-elimination & re-reading discipline.`
    );
  }
  if (skipped > totalQuestions * 0.35) {
    insights.push(
      `Coverage Gap: ${skipped} questions remained unattempted. Even capturing 30% of these from familiar chapters adds +${Math.round(skipped * 0.3 * 4)} marks.`
    );
  }

  const label = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  const actionPlan = [
    {
      day: 'Day 1–2',
      title: `Post-Mortem & Mistake Mapping (${wrong} Errors)`,
      detail: weakChapters.length
        ? `Re-solve every wrong question from ${weakChapters.slice(0, 2).map((c) => c.chapterName).join(' and ')} without looking at solutions, then tag the exact error cause in your Revision Notebook.`
        : `Review every skipped and slow-correct question to lock down shortcut methods.`,
    },
    {
      day: 'Day 3–4',
      title: `Targeted Chapter Repair — ${label(weakestSubj)}`,
      detail: weakChapters[0]
        ? `Take two 15-question timed chapter drills on ${weakChapters[0].chapterName}${weakChapters[1] ? ` and ${weakChapters[1].chapterName}` : ''} focusing on 2021–2026 PYQ patterns.`
        : `Build speed in ${label(weakestSubj)} Section A MCQs with a strict 100s/Q cap.`,
    },
    {
      day: 'Day 5',
      title: 'Section B Numerical Accuracy Drill',
      detail:
        'Since Section B has zero optional skips and −1 negative marking, practice 20 compulsory numerical questions with careful decimal/rounding checks.',
    },
    {
      day: 'Day 6–7',
      title: `Reinforce ${label(strongestSubj)} & Retest`,
      detail: `Defend your edge in ${label(strongestSubj)} while targeting +16 to +24 marks above ${score} in your next timed simulation.`,
    },
  ];

  return {
    headline,
    executiveSummary: `${testTitle} placed you at an estimated ${benchmark.percentile.toFixed(2)} percentile (~AIR ${benchmark.rank.toLocaleString('en-IN')}). Your strongest anchor was ${label(strongestSubj)} (${subjectStats[strongestSubj]?.score ?? 0} marks), while ${label(weakestSubj)} offers the highest near-term score upside.`,
    keyInsights: insights.slice(0, 5),
    weakChapters: weakChapters.map((c) => ({
      chapter: c.chapter,
      chapterName: c.chapterName,
      subject: c.subject,
      wrong: c.wrong,
      skipped: c.skipped,
      accuracy: c.accuracy,
      diagnosis:
        c.wrong >= 2
          ? 'Recurring error cluster — revise core formulas & re-attempt PYQs.'
          : c.wrong === 1
          ? 'Isolated slip — check calculation/sign assumptions.'
          : 'Unattempted gap — add foundational drills to schedule.',
    })),
    strongChapters: strongChapters.map((c) => ({
      chapter: c.chapter,
      chapterName: c.chapterName,
      subject: c.subject,
      correct: c.correct,
      accuracy: c.accuracy,
    })),
    timeTakingChapters: timeTakingChapters.map((c) => ({
      chapter: c.chapter,
      chapterName: c.chapterName,
      subject: c.subject,
      avgSec: c.avgSec,
      wrong: c.wrong,
      correct: c.correct,
    })),
    recoverableMarks: potentialScore - score,
    negativeLoss,
    avgSecPerAttempt,
    targetSecPerQ,
    actionPlan,
    generatedAt: new Date().toISOString(),
  };
}

export async function generateFullAnalysis(summary) {
  const base = buildDeterministicReport(summary);
  const prompt = `Analyze this JEE Main mock test performance strictly as valid JSON with keys:
- headline (string, max 18 words)
- executiveSummary (string, 2-3 crisp sentences citing actual score, percentile, and strongest/weakest subject)
- keyInsights (array of 4-5 sharp, actionable coaching strings)
- actionPlan (array of 4 objects, each with keys: day, title, detail)
- weakChapterNotes (object mapping exact chapterName -> 1 concise diagnostic sentence)

Student test telemetry:
${JSON.stringify({
    title: summary.testTitle,
    score: `${summary.score}/${summary.maxScore}`,
    correct: summary.correct,
    wrong: summary.wrong,
    skipped: summary.skipped,
    accuracy: summary.accuracy,
    percentile: summary.benchmark.percentile,
    rank: summary.benchmark.rank,
    avgSecPerAttempt: base.avgSecPerAttempt,
    targetSecPerQ: base.targetSecPerQ,
    mistakeBreakdown: summary.mistakeBreakdown,
    subjects: summary.subjectStats,
    weakChapters: base.weakChapters.map((c) => ({
      chapterName: c.chapterName,
      subject: c.subject,
      wrong: c.wrong,
      skipped: c.skipped,
      accuracy: c.accuracy,
    })),
    strongChapters: base.strongChapters.map((c) => ({
      chapterName: c.chapterName,
      accuracy: c.accuracy,
    })),
    timeTakingChapters: base.timeTakingChapters.map((c) => ({
      chapterName: c.chapterName,
      avgSec: c.avgSec,
    })),
  })}`;

  const raw = await callExternalAI(
    'You are JEEprakriti Intelligence, a rigorous, encouraging senior JEE Main coach. Always ground insights strictly in the supplied telemetry, return valid JSON only, and never mention any model, vendor, or provider name.',
    prompt,
    {
      maxCompletionTokens: 2800,
      reasoningEffort: 'medium',
      jsonMode: true,
      timeoutMs: 24000,
    }
  );
  const parsed = parseJsonLoose(raw);
  if (parsed && parsed.headline && parsed.executiveSummary && Array.isArray(parsed.keyInsights)) {
    const mergedWeak = base.weakChapters.map((c) => {
      const note = parsed.weakChapterNotes?.[c.chapterName];
      return note && typeof note === 'string' && note.length >= 12 ? { ...c, diagnosis: note.trim() } : c;
    });
    const validPlan =
      Array.isArray(parsed.actionPlan) &&
      parsed.actionPlan.length >= 3 &&
      parsed.actionPlan.every((p) => p && p.day && p.title && p.detail)
        ? parsed.actionPlan.slice(0, 4).map((p) => ({
            day: String(p.day),
            title: String(p.title),
            detail: String(p.detail),
          }))
        : base.actionPlan;
    return {
      ...base,
      headline: String(parsed.headline),
      executiveSummary: String(parsed.executiveSummary),
      keyInsights: parsed.keyInsights.slice(0, 5).map(String),
      weakChapters: mergedWeak,
      actionPlan: validPlan,
    };
  }
  return base;
}

export async function generateProfileCoach(profileData) {
  const {
    studentName = 'Student',
    targetYear = 'JEE 2027',
    targetPercentile = 99.5,
    totalAttempts = 0,
    weakTopics = [],
    strongTopics = [],
    timeTakingTopics = [],
    tagCounts = {},
    mistakesCount = 0,
    timeTakingCount = 0,
  } = profileData;

  const topWeak = weakTopics.slice(0, 4).map((t) => t.chapterName);
  const topStrong = strongTopics.slice(0, 3).map((t) => t.chapterName);
  const topSlow = timeTakingTopics.slice(0, 3).map((t) => `${t.chapterName} (${t.avgTimeSec ?? t.avgSec ?? 0}s)`);
  const topTag =
    Object.entries(tagCounts)
      .filter(([k]) => k !== 'Unattempted' && k !== 'Correct')
      .sort((a, b) => b[1] - a[1])[0]?.[0] || 'Conceptual Gap';

  const fallback = {
    headline: topWeak.length
      ? `Prioritize ${topWeak.slice(0, 2).join(' & ')} to unlock your fastest jump toward ${targetPercentile}%ile.`
      : `Build baseline telemetry with a timed mock to unlock your ${targetYear} sprint plan.`,
    priorityFocus: topWeak.length
      ? `Your accuracy dip concentrates in ${topWeak.join(', ')}. Pair short 15-minute formula checks with 2021–2026 PYQ drills before attempting your next full mock.`
      : `Start with one 30-minute mixed diagnostic sprint covering Class 11 & 12 core chapters.`,
    mistakePatternAdvice:
      mistakesCount > 0
        ? `You currently have ${mistakesCount} active mistakes led by "${topTag}". Re-solve each flagged item blind within 48 hours and log the exact trigger line in your Revision Notebook.`
        : `Zero active mistakes right now — keep challenging yourself with compulsory Section B numericals where −1 applies.`,
    timeStrategy: topSlow.length
      ? `Time drags most in ${topSlow.join(', ')}. Enforce a strict 2-minute checkpoint: if your equation path is not clear by 120 seconds, mark for review and move on.`
      : `Keep targeting ~90s on Chemistry MCQs, ~135s on Physics, and save your buffer for lengthy Mathematics calculations.`,
    threeDayPlan: [
      {
        day: 'Day 1',
        duration: '20 min',
        task: topWeak[0] ? `15m Weak Sprint on ${topWeak[0]} + 5m error tagging` : '15m High-Yield PCM Mixed Sprint',
      },
      {
        day: 'Day 2',
        duration: '25 min',
        task: mistakesCount > 0 ? 'Re-attempt 10 unresolved mistakes without hints' : '15m Section B Numerical Accuracy Drill',
      },
      {
        day: 'Day 3',
        duration: '30 min',
        task: topStrong[0]
          ? `30m Hybrid Test: mix ${topWeak[0] || 'weak topics'} with ${topStrong[0]} to defend speed`
          : '30m Rapid Revision Mock across 2021–2026 PYQs',
      },
    ],
    generatedAt: new Date().toISOString(),
  };

  const prompt = `Build a concise, data-grounded personalized JEE Main study coach summary as valid JSON with keys:
- headline (string, max 16 words)
- priorityFocus (string, 2 sentences referencing actual weak topics)
- mistakePatternAdvice (string, 1-2 sentences citing mistake counts/tags)
- timeStrategy (string, 1-2 sentences referencing slow chapters/avg seconds)
- threeDayPlan (array of exactly 3 objects: { day, duration, task } using 15–30 min sprints)

Student profile:
${JSON.stringify({
    name: studentName,
    targetYear,
    targetPercentile,
    totalAttempts,
    mistakesCount,
    timeTakingCount,
    tagCounts,
    weakTopics: topWeak,
    strongTopics: topStrong,
    timeTakingTopics: topSlow,
  })}`;

  const raw = await callExternalAI(
    'You are JEEprakriti Intelligence, a calm, sharp JEE mentor creating concrete 15–30 minute recovery sprints. Return strictly valid JSON and never mention any model, vendor, or provider name.',
    prompt,
    {
      maxCompletionTokens: 2000,
      reasoningEffort: 'medium',
      jsonMode: true,
      timeoutMs: 22000,
    }
  );
  const parsed = parseJsonLoose(raw);
  if (
    parsed &&
    parsed.headline &&
    parsed.priorityFocus &&
    parsed.mistakePatternAdvice &&
    parsed.timeStrategy &&
    Array.isArray(parsed.threeDayPlan) &&
    parsed.threeDayPlan.length >= 3
  ) {
    return {
      headline: String(parsed.headline),
      priorityFocus: String(parsed.priorityFocus),
      mistakePatternAdvice: String(parsed.mistakePatternAdvice),
      timeStrategy: String(parsed.timeStrategy),
      threeDayPlan: parsed.threeDayPlan.slice(0, 3).map((p, idx) => ({
        day: String(p.day || `Day ${idx + 1}`),
        duration: String(p.duration || '20 min'),
        task: String(p.task || 'Targeted revision sprint'),
      })),
      generatedAt: new Date().toISOString(),
    };
  }
  return fallback;
}

export async function generateLiveInsight(payload) {
  const {
    questionNumber,
    totalQuestions,
    subject,
    chapterName,
    qType,
    difficulty,
    timeSpentSec,
    totalElapsedSec,
    timeLimitSec,
    answeredCount,
    markedCount,
    subjectAnswered,
    userAction,
  } = payload;

  const targetPace = totalQuestions > 0 ? timeLimitSec / totalQuestions : 144;
  const expectedDone = targetPace > 0 ? totalElapsedSec / targetPace : 0;
  const deltaQ = Math.round(answeredCount - expectedDone);
  const remainingSec = Math.max(0, timeLimitSec - totalElapsedSec);
  const remainingQ = Math.max(1, totalQuestions - answeredCount);
  const secLeftPerQ = Math.round(remainingSec / remainingQ);

  let status = 'on_track';
  let headline = 'Steady rhythm';
  let message = '';

  if (timeSpentSec >= 210) {
    status = 'alert';
    headline = `Time check on Q${questionNumber}`;
    message = `You've spent ${Math.floor(timeSpentSec / 60)}m ${timeSpentSec % 60}s on this ${chapterName} ${qType === 'numerical' ? 'numerical' : 'MCQ'}. Mark for Review and revisit after securing quicker marks.`;
  } else if (deltaQ <= -4) {
    status = 'warn';
    headline = `Slightly behind pace (${deltaQ} Q)`;
    message = `About ${secLeftPerQ}s available per remaining question. Prioritize rapid-scoring Chemistry & confident Section A MCQs first.`;
  } else if (deltaQ >= 3) {
    status = 'ahead';
    headline = `Ahead of target (+${deltaQ} Q buffer)`;
    message = `Strong speed! Use this cushion to double-check sign conventions and rounding on ${chapterName} (${qType === 'numerical' ? '−1 negative applies here' : 'Section A'}).`;
  } else if (userAction === 'mark') {
    status = 'info';
    headline = `Flagged for second pass`;
    message = `${markedCount} question${markedCount === 1 ? '' : 's'} queued in review. Remember: Answered + Marked for Review counts toward final evaluation.`;
  } else if (userAction === 'save') {
    status = 'ahead';
    headline = `Response locked (${answeredCount}/${totalQuestions})`;
    message = `${subject.charAt(0).toUpperCase() + subject.slice(1)} progress: ${subjectAnswered || 0} saved. Next focus: keep accuracy above 78% to protect net marks.`;
  } else {
    status = 'on_track';
    headline = `${chapterName} • ${difficulty.charAt(0).toUpperCase() + difficulty.slice(1)}`;
    message =
      qType === 'numerical'
        ? `Compulsory Numerical: verify units, decimal precision, and sign before saving (−1 applies on wrong entry).`
        : `Read stem qualifiers carefully (incorrect / not / order) before eliminating options. ${secLeftPerQ}s/Q remaining budget.`;
  }

  // Upgrade message with live AI coaching on explicit ask / long stall without slowing normal clicks
  if (userAction === 'ask' || timeSpentSec >= 240) {
    const aiMsg = await callExternalAI(
      'You are JEEprakriti Live Exam Coach. Give ONE crisp tactical pacing/strategy tip (max 45 words) without mentioning any question answer or model name.',
      `Q${questionNumber}/${totalQuestions} (${subject}, ${chapterName}, ${qType}, ${difficulty}). Time on Q: ${timeSpentSec}s. Answered: ${answeredCount}/${totalQuestions}. Time budget left per remaining Q: ${secLeftPerQ}s. Pace delta: ${deltaQ} Q.`,
      {
        maxCompletionTokens: 600,
        reasoningEffort: 'low',
        timeoutMs: 10000,
      }
    );
    if (aiMsg) message = aiMsg;
  }

  return {
    status,
    headline,
    message,
    pacing: {
      answeredCount,
      deltaQuestions: deltaQ,
      secLeftPerQuestion: secLeftPerQ,
      targetSecPerQ: Math.round(targetPace),
      timeSpentSec,
    },
    timestamp: Date.now(),
  };
}

export async function generateQuestionHint(q, mode = 'hint') {
  const isExplain = mode === 'explain';
  const label = isExplain
    ? 'clear, exam-focused step-by-step concept walkthrough ending with the final answer'
    : 'single tactical hint WITHOUT revealing the final answer or option letter';
  const prompt = `Provide a ${label} for this JEE Main ${q.subject} (${q.chapterName}) question.
Question: ${q.question}
${q.type === 'mcq' ? `Options: ${q.options.map((o, i) => `(${String.fromCharCode(65 + i)}) ${o}`).join(' | ')}` : 'Type: Numerical Value'}
${isExplain && q.solution ? `Reference solution (verify carefully): ${q.solution.slice(0, 900)}` : ''}
${isExplain && q.type === 'mcq' ? `Correct Option: (${String.fromCharCode(65 + (q.correctOption ?? 0))})` : isExplain ? `Correct Numerical Answer: ${q.numericalAnswer}` : ''}
Keep it concise (${isExplain ? 'under 180 words' : 'under 90 words'}), use $...$ for inline math, and format steps cleanly.`;

  const aiText = await callExternalAI(
    'You are JEEprakriti Tutor, an expert Physics, Chemistry, and Mathematics mentor for JEE Main. Write accurate, crisp coaching explanations using $...$ LaTeX. Never mention any model, vendor, or provider name.',
    prompt,
    {
      maxCompletionTokens: isExplain ? 1600 : 900,
      reasoningEffort: isExplain ? 'medium' : 'low',
      timeoutMs: isExplain ? 20000 : 12000,
    }
  );
  if (aiText) return { text: aiText, mode };

  // Rich deterministic concept hint/explanation fallback
  if (isExplain) {
    if (q.solution && q.solution.length > 40) {
      return { text: q.solution, mode: 'explain' };
    }
    return {
      text: `Break this ${q.chapterName} problem into three checks: (1) list all given constraints and units, (2) apply the governing ${q.subject} relation from ${q.ntaUnit}, and (3) verify boundary values or option dimensions. Correct answer: ${q.type === 'mcq' ? `Option ${String.fromCharCode(65 + (q.correctOption ?? 0))}` : q.numericalAnswer}.`,
      mode: 'explain',
    };
  }

  const subjectHints = {
    physics: `Start by identifying the conserved quantity or governing law in **${q.chapterName}**. Draw a quick schematic of forces, fields, or rays, check SI units, and watch sign conventions before substituting numbers.`,
    chemistry: `Anchor on the core rule inside **${q.chapterName}** — check oxidation states, limiting reagent, electronic/steric effects, or thermodynamic sign conventions depending on the reaction condition stated.`,
    mathematics: `Simplify the given expression in **${q.chapterName}** first: check domain constraints, symmetry, or boundary values. Testing simple special cases often eliminates 2 options instantly.`,
  };
  const extra = q.hasDiagram
    ? ' Pay close attention to labels, axes, and directions in the accompanying diagram.'
    : q.type === 'numerical'
    ? ' Watch whether the prompt asks for the exact integer, nearest integer, or ratio.'
    : '';
  return {
    text: (subjectHints[q.subject] || subjectHints.physics) + extra,
    mode: 'hint',
  };
}

/**
 * Multi-turn JEE Study Tutor chat engine.
 * Uses the configured external reasoning model when AI_API_KEY is present,
 * with a rich, personalized deterministic JEE mentor fallback otherwise.
 */
const FORMULA_KNOWLEDGE = [
  {
    match: /rotat|torque|moment of inertia|angular momentum|rolling/i,
    title: 'Rotational Motion — Core JEE Toolkit',
    body: `Here are the highest-yield equations for **Rotational Motion**:

- **Parallel & Perpendicular Axes:** $I = I_{cm} + Md^2$ and $I_z = I_x + I_y$ (planar lamina)
- **Rolling Kinetic Energy:** $K = \\frac{1}{2}Mv_{cm}^2\\left(1 + \\frac{k^2}{R^2}\\right)$
- **Incline Rolling Acceleration:** $a = \\frac{g\\sin\\theta}{1 + k^2/R^2}$ (pure rolling without slipping)
- **Conservation of Angular Momentum:** $\\vec{\\tau}_{ext} = 0 \\implies I_1\\omega_1 = I_2\\omega_2$
- **Work-Energy:** $W_{\\text{friction}} = 0$ in pure rolling!

**Common Exam Trap:** Check whether the axis is fixed or moving (instantaneous axis of rotation) before writing $\\tau = I\\alpha$. For a moving pivot, always add the pseudo-torque term if the pivot accelerates.`,
  },
  {
    match: /electrostat|gauss|flux|electric field|potential|capacitor|dipole/i,
    title: 'Electrostatics & Capacitance — High-Yield Summary',
    body: `Key relations that appear frequently in JEE Main **Electrostatics**:

- **Gauss's Law:** $\\Phi = \\oint \\vec{E}\\cdot d\\vec{A} = \\frac{q_{in}}{\\varepsilon_0}$ (charge at cube corner contributes $\\frac{q}{8\\varepsilon_0}$; at face centre $\\frac{q}{2\\varepsilon_0}$)
- **Dipole on Axial / Equatorial Line:** $E_{ax} = \\frac{2kp}{r^3}$, $E_{eq} = \\frac{kp}{r^3}$
- **Field–Potential Link:** $\\vec{E} = -\\nabla V$ (in 1D, $E = -\\frac{dV}{dx}$)
- **Capacitor Energy:** $U = \\frac{1}{2}CV^2 = \\frac{q^2}{2C}$

**Quick Check:** Always verify whether the battery stays **connected** ($V$ constant) or **disconnected** ($q$ constant) when inserting a dielectric slab!`,
  },
  {
    match: /integrat|calculus|definite|king|property|area under/i,
    title: 'Definite Integration — Fastest JEE Tricks',
    body: `Master these 4 properties to cut **Definite Integration** time in half:

- **King's Property:** $\\int_a^b f(x)\\,dx = \\int_a^b f(a+b-x)\\,dx$
- **Symmetry:** $\\int_{-a}^a f(x)\\,dx = 0$ for odd $f$, and $2\\int_0^a f(x)\\,dx$ for even $f$
- **Leibniz Rule:** $\\frac{d}{dx}\\int_{u(x)}^{v(x)} f(t)\\,dt = f(v)v'(x) - f(u)u'(x)$
- **Walli's Formula:** Rapidly evaluates $\\int_0^{\\pi/2} \\sin^m x \\cos^n x\\,dx$

**Exam Tip:** Whenever you see $\\frac{f(x)}{f(x)+f(a+b-x)}$, King's property almost always evaluates it to $\\frac{b-a}{2}$.`,
  },
  {
    match: /matrix|matrices|determinant|eigen|cayley|adjoint|inverse/i,
    title: 'Matrices & Determinants — Quick Scoring Rules',
    body: `Top high-ROI identities for **Matrices & Determinants** ($n \\times n$):

- **Determinant of Adjoint:** $|\\operatorname{adj}(A)| = |A|^{n-1}$
- **Nested Adjoint:** $|\\operatorname{adj}(\\operatorname{adj}(A))| = |A|^{(n-1)^2}$
- **Scalar Scaling:** $|kA| = k^n |A|$
- **Inverse Rule:** $(AB)^{-1} = B^{-1}A^{-1}$ and $A\\cdot \\operatorname{adj}(A) = |A|I$
- **Cayley-Hamilton:** Every square matrix satisfies its own characteristic equation $|A - \\lambda I| = 0$.

**Shortcut:** Put a quick $2 \\times 2$ diagonal test matrix to double-check exponents in power questions.`,
  },
  {
    match: /thermodyn|carnot|entropy|enthalpy|gibbs|isothermal|adiabatic/i,
    title: 'Thermodynamics — Sign Convention Mastery',
    body: `Watch the **Physics vs Chemistry sign convention** in Thermodynamics:

- **Physics:** $\\Delta Q = \\Delta U + W$ (work done **by** gas is $+W$)
- **Chemistry:** $\\Delta U = q + w$ (work done **on** gas is $+w$)
- **Adiabatic Reversible:** $PV^\\gamma = \\text{const}$, $TV^{\\gamma-1} = \\text{const}$, $W = \\frac{nR(T_1 - T_2)}{\\gamma - 1}$
- **Carnot Efficiency:** $\\eta = 1 - \\frac{T_C}{T_H}$ (temperatures strictly in **Kelvin**!)
- **Gibbs Free Energy:** $\\Delta G = \\Delta H - T\\Delta S$ (spontaneous when $\\Delta G < 0$)`,
  },
  {
    match: /coord|ligand|cft|cfse|isomer|werner|goc|aromatic|acidic|basic|organic/i,
    title: 'Chemistry High-Yield Revision Anchor',
    body: `Focus on fast-recall patterns that win **15+ extra minutes** for Maths:

- **CFT Splitting:** $\\Delta_t = \\frac{4}{9}\\Delta_o$; strong-field ligands ($\\text{CN}^-, \\text{CO}, \\text{NO}_2^-$) pair electrons when $\\Delta_o > P$.
- **Magnetic Moment:** $\\mu = \\sqrt{n(n+2)}\\,\\text{BM}$ ($n$ = unpaired electrons).
- **GOC Acidic Strength Order:** $-\\text{NO}_2 > -\\text{CN} > -\\text{SO}_3\\text{H} > -\\text{CHO} > -\\text{COR} > -\\text{COOR}$ (check $-M$, $-I$, and ortho effect first!).
- **Aromaticity (Hückel):** Cyclic, planar, fully conjugated, $(4n+2)\\pi$ electrons.`,
  },
  {
    match: /current|kirchhoff|ohm|wheatstone|rc circuit|meter bridge|resistance/i,
    title: 'Current Electricity — Fast Circuit Rules',
    body: `High-frequency **Current Electricity** toolkit:

- **Drift Velocity:** $I = n e A v_d$ and $\\rho = \\frac{m}{ne^2\\tau}$
- **Balanced Wheatstone Bridge:** $\\frac{R_1}{R_2} = \\frac{R_3}{R_4} \\implies$ zero current through central arm
- **RC Charging / Discharging:** $q(t) = q_0(1 - e^{-t/RC})$ and $q(t) = q_0 e^{-t/RC}$, time constant $\\tau = RC$
- **Maximum Power Transfer:** $R_{load} = r_{internal} \\implies P_{max} = \\frac{E^2}{4r}$`,
  },
];

export async function generateTutorChatReply({
  studentName = 'Student',
  targetYear = 'JEE 2027',
  targetPercentile = 99.5,
  profileSummary = null,
  history = [],
  message = '',
  matchingQuestions = [],
}) {
  const cleanMsg = String(message || '').trim();
  const weakLine = profileSummary?.weakTopics?.length
    ? profileSummary.weakTopics.slice(0, 5).map((t) => `${t.chapterName} (${t.accuracy}% acc, ${t.wrong}W)`).join('; ')
    : 'No completed tests yet';
  const strongLine = profileSummary?.strongTopics?.length
    ? profileSummary.strongTopics.slice(0, 4).map((t) => `${t.chapterName} (${t.accuracy}%)`).join('; ')
    : 'None locked yet';

  if (isConfiguredForExternalAI()) {
    const hasMathOrSolve = /\b(solve|find|derive|prove|calculate|integrate|differentiate|why|how|explain|difference|mechanism|reaction|circuit|force|torque|flux|potential|limit|matrix|vector|probability|equilibrium|entropy|enthalpy|orbital|hybrid)\b|[=+\-*/^]/i.test(cleanMsg);
    const sys = `You are JEEprakriti AI Tutor, an expert Physics, Chemistry, and Mathematics mentor for JEE Main & Advanced.
Student: ${studentName} | Target: ${targetYear} (${targetPercentile}%ile)
Student weak chapters (use ONLY when asked about progress/weaknesses/study plan): ${weakLine}
Student strong chapters: ${strongLine}
Active mistakes: ${profileSummary?.mistakesCount ?? 0}

Instructions:
- Directly and accurately answer the student's exact concept, doubt, numerical, or follow-up question. Never repeat generic welcome menus.
- Match the student's language naturally (English or clear Hinglish with English scientific terms if they write in Hinglish/Hindi).
- For calculations/derivations: show crisp numbered steps, verify SI units, signs, and boundary conditions, and end with a bold **Final Answer**.
- Format equations strictly using $...$ (inline) and $$...$$ (display) LaTeX — never use \\[...\\] or \\(...\\), and use plain ASCII spaces instead of narrow no-break spaces. Keep paragraphs tight and readable.
- Always close every \\begin{aligned}...\\end{aligned} and $$...$$ block cleanly.
- Never mention any underlying AI provider, API, vendor, or model name.`;

    const messages = [
      { role: 'system', content: sys },
      ...history.slice(-16).map((m) => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: String(m.content || '').slice(0, 2400),
      })),
      { role: 'user', content: cleanMsg },
    ];

    const liveText = await callExternalMessages(messages, {
      maxCompletionTokens: hasMathOrSolve ? 4096 : 2800,
      temperature: hasMathOrSolve ? 0.25 : 0.45,
      reasoningEffort: hasMathOrSolve ? 'medium' : 'low',
      timeoutMs: 36000,
    });
    if (liveText) return { text: liveText, mode: 'live' };
  }

  // Smart deterministic JEE mentor fallback (personalized with real Supabase stats!)
  const firstName = String(studentName || 'Student').split(/\s+/)[0];
  const lower = cleanMsg.toLowerCase();

  // 1. Weak topics / mistakes / performance analysis
  if (/weak|mistake|error|score|lose|losing|improve|analy[sz]/i.test(lower)) {
    const weakList = profileSummary?.weakTopics || [];
    if (weakList.length === 0) {
      return {
        mode: 'adaptive-local',
        text: `Hi **${firstName}**! I checked your workspace — you haven't submitted a graded mock yet, so I don't have mistake clusters mapped yet.\n\n**Fastest way to unlock personalized guidance:**\n1. Take a **15-min revision sprint** or **Full Mock #1** from **Tests & Mocks**.\n2. Every wrong, rushed ($<45\\text{s}$), and slow ($>150\\text{s}$) question is mapped automatically to your chapter profile.\n3. Ask me *"analyze my weak topics"* right after, and I'll build your exact mark-recovery checklist.`,
      };
    }
    const bullets = weakList
      .slice(0, 5)
      .map((t) => `- **${t.chapterName}** — ${t.accuracy}% accuracy (${t.wrong} wrong, avg ${t.avgTimeSec}s/Q)`)
      .join('\n');
    const recoverable = Math.min(48, (profileSummary.mistakesCount || 0) * 5);
    return {
      mode: 'adaptive-local',
      text: `Here is your live weakness snapshot, **${firstName}** (${profileSummary.totalAttempts} test(s) analyzed):\n\n${bullets}\n\n**Mark Recovery Target:** Fixing your **${profileSummary.mistakesCount}** active mistakes could recover up to **+${recoverable} marks** ($+4$ correct instead of $-1$ penalty).\n\n**What to do next (45 min total):**\n1. Open **Custom Builder → Load My Weak Topics** and launch a **20-min Focus Sprint**.\n2. Before solving each question, pause 10 seconds to verify units, signs, and domain constraints.\n3. Re-visit **Mistakes** and mark each fixed error as *Resolved*.`,
    };
  }

  // 2. Study plan / timetable / strategy / pacing / negative marking
  if (/plan|schedule|timetable|7[- ]day|week|strategy|time|pace|speed|negative|silly/i.test(lower)) {
    const focusChapters = (profileSummary?.weakTopics || []).slice(0, 3).map((t) => t.chapterName);
    const focusLine = focusChapters.length
      ? `Focusing heavily on your priority gaps: **${focusChapters.join(', ')}**.`
      : 'Balancing high-yield Class 11 & 12 chapters from 2021–2026 PYQs.';
    return {
      mode: 'adaptive-local',
      text: `Here is a focused **7-Day JEE Plan** tailored for **${targetYear}** (Goal: **${targetPercentile}%ile**).\n${focusLine}\n\n- **Optimal 3-Hour Exam Order:** Chemistry ($35\\text{ min}$) → Physics ($65\\text{ min}$) → Mathematics ($80\\text{ min}$).\n- **Two-Pass Rule:** Skip any question crossing $150\\text{s}$ without a clear path; return in the final 15 minutes.\n- **Day 1–2:** 30-min weak-topic sprints + revise formula flashcards in **Notebook**.\n- **Day 3–4:** Solve 25 recent **2024–2026 PYQs** from high-yield chapters (Current Electricity, Coordination Compounds, Matrices, 3D Geometry).\n- **Day 5:** Full 75-question CBT Mock under real exam conditions.\n- **Day 6:** Deep **Analysis** audit — tag every wrong question as *Silly* vs *Conceptual*.\n- **Day 7:** Re-attempt missed & time-taking questions only (zero new topics).`,
    };
  }

  // 3. Topic formula sheets / conceptual lookups
  const kb = FORMULA_KNOWLEDGE.find((k) => k.match.test(lower));
  if (kb) {
    const extra = matchingQuestions.length
      ? `\n\n**Matching Bank Practice:** Found **${matchingQuestions.length}** related PYQ(s) in your archive — e.g. *${matchingQuestions[0].chapterName}* (${matchingQuestions[0].shiftLabel || 'JEE Main'}). Head to **PYQ Archive** or **Custom Builder** to drill them timed.`
      : '';
    return { mode: 'adaptive-local', text: `### ${kb.title}\n\n${kb.body}${extra}` };
  }

  // 4. Honest fallback if live AI is momentarily unavailable (avoid repeating a generic canned menu)
  const topicHint = matchingQuestions.length
    ? `\n\nIn the meantime, I found **${matchingQuestions.length}** related PYQ(s) in the bank (starting with **${matchingQuestions[0].chapterName}**, ${matchingQuestions[0].shiftLabel || 'PYQ'}) inside **PYQ Archive**.`
    : '';
  return {
    mode: 'adaptive-local',
    text: `I couldn't reach the full live tutor response for **"${cleanMsg.slice(0, 80)}${cleanMsg.length > 80 ? '…' : ''}"** right now — please tap send once more in a few seconds.${topicHint}`,
  };
}
