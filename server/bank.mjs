import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT_DIR } from './env.mjs';

const DATA_DIR = path.join(ROOT_DIR, 'server', 'data');

export const questions = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'questions.json'), 'utf8'));
export const syllabus = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'syllabus.json'), 'utf8'));
export const benchmarks = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'benchmarks.json'), 'utf8'));

export const questionById = new Map();
const bySubject = { physics: [], chemistry: [], mathematics: [] };
const byChapter = new Map();

for (const q of questions) {
  questionById.set(q.id, q);
  if (bySubject[q.subject]) bySubject[q.subject].push(q);
  const key = `${q.subject}:${q.chapter}`;
  if (!byChapter.has(key)) byChapter.set(key, []);
  byChapter.get(key).push(q);
}

// Seeded deterministic PRNG for stable curated mock test blueprints
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededShuffle(arr, rng) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function pickBalanced(pool, count, rng, preferDiagrams = 0, usedGlobal = new Set()) {
  const fresh = pool.filter((q) => !usedGlobal.has(q.id));
  const src = fresh.length >= count ? fresh : pool;

  const diagPool = seededShuffle(src.filter((q) => q.questionImages && q.questionImages.length > 0), rng);
  const nonDiagPool = seededShuffle(src.filter((q) => !(q.questionImages && q.questionImages.length > 0)), rng);

  // Also bias toward recent active syllabus 2021-2025 PYQs first while ensuring chapter variety
  const recentRank = (q) => (q.isPyq5Yr ? 0 : q.year ? 1 : 2);
  nonDiagPool.sort((a, b) => recentRank(a) - recentRank(b) || rng() - 0.5);

  const picked = [];
  const usedChapters = new Map();
  const tryAdd = (q, maxPerCh) => {
    if (picked.length >= count) return false;
    if (picked.some((p) => p.id === q.id)) return false;
    const cc = usedChapters.get(q.chapter) || 0;
    if (cc >= maxPerCh) return false;
    picked.push(q);
    usedChapters.set(q.chapter, cc + 1);
    return true;
  };

  for (const q of diagPool) {
    if (picked.length >= Math.min(preferDiagrams, count)) break;
    tryAdd(q, 2);
  }
  for (const q of [...nonDiagPool, ...diagPool]) {
    if (picked.length >= count) break;
    tryAdd(q, 2);
  }
  for (const q of src) {
    if (picked.length >= count) break;
    tryAdd(q, 999);
  }
  for (const q of picked) usedGlobal.add(q.id);
  return picked;
}

function assembleJeePatternPaper(subjectPools, mcqPerSubj, numPerSubj, seed, usedGlobal, diagramBias = 3) {
  const rng = mulberry32(seed);
  const ordered = [];
  for (const subj of ['physics', 'chemistry', 'mathematics']) {
    const pool = subjectPools[subj] || [];
    const mcqs = pickBalanced(
      pool.filter((q) => q.type === 'mcq'),
      mcqPerSubj,
      rng,
      subj === 'physics' ? diagramBias : subj === 'chemistry' ? Math.max(1, diagramBias - 1) : 1,
      usedGlobal
    );
    const nums = pickBalanced(
      pool.filter((q) => q.type === 'numerical'),
      numPerSubj,
      rng,
      0,
      usedGlobal
    );
    ordered.push(
      ...mcqs.map((q) => ({ id: q.id, section: 'A', subject: subj })),
      ...nums.map((q) => ({ id: q.id, section: 'B', subject: subj }))
    );
  }
  return ordered;
}

const PART_TEST_THEMES = [
  {
    id: 'pt-01',
    title: 'Part Test 1 • Mechanics Foundations & Algebra Core',
    description: 'Kinematics, NLM, Friction, Mole Concept, Atomic Structure, Quadratics & Sequences.',
    classMix: 'Class 11 Focus',
    chapters: [
      'units-and-measurements', 'motion-in-a-straight-line', 'motion-in-a-plane', 'laws-of-motion', 'circular-motion',
      'some-basic-concepts-of-chemistry', 'structure-of-atom', 'periodic-table-and-periodicity',
      'sets-and-relations', 'quadratic-equation-and-inequalities', 'sequences-and-series', 'complex-numbers',
    ],
  },
  {
    id: 'pt-02',
    title: 'Part Test 2 • Work, Rotation, Bonding & Trigonometry',
    description: 'Work-Energy-Power, COM, Rotation, Chemical Bonding, GOC, Binomial & P&C.',
    classMix: 'Class 11 Focus',
    chapters: [
      'work-power-and-energy', 'center-of-mass', 'rotational-motion', 'gravitation',
      'chemical-bonding-and-molecular-structure', 'basics-of-organic-chemistry', 'redox-reactions',
      'permutations-and-combinations', 'binomial-theorem', 'trigonometric-ratio-and-identites', 'trigonometric-functions-and-equations',
    ],
  },
  {
    id: 'pt-03',
    title: 'Part Test 3 • Fluids, Thermo, Equilibrium & Conics',
    description: 'Solids & Fluids, Thermodynamics, KTG, SHM, Waves, Equilibrium, Hydrocarbons & Coordinate Geometry.',
    classMix: 'Class 11 Focus',
    chapters: [
      'properties-of-matter', 'heat-and-thermodynamics', 'simple-harmonic-motion', 'waves',
      'thermodynamics', 'chemical-equilibrium', 'ionic-equilibrium', 'hydrocarbons',
      'straight-lines-and-pair-of-straight-lines', 'circle', 'parabola', 'ellipse', 'hyperbola', 'statistics',
    ],
  },
  {
    id: 'pt-04',
    title: 'Part Test 4 • Electrostatics, Solutions & Differential Calculus',
    description: 'Electrostatics, Capacitors, Current Electricity, Solutions, Electrochemistry, Matrices & Limits.',
    classMix: 'Class 12 Focus',
    chapters: [
      'electrostatics', 'capacitor', 'current-electricity',
      'solutions', 'electrochemistry', 'chemical-kinetics-and-nuclear-chemistry',
      'functions', 'matrices-and-determinants', 'limits-continuity-and-differentiability', 'differentiation', 'application-of-derivatives',
    ],
  },
  {
    id: 'pt-05',
    title: 'Part Test 5 • Magnetism, Coordination & Integral Calculus',
    description: 'Moving Charges, EMI, AC, p/d/f-Block, Coordination Compounds, Definite Integrals, Area & DE.',
    classMix: 'Class 12 Focus',
    chapters: [
      'magnetics', 'magnetic-properties-of-matter', 'electromagnetic-induction', 'alternating-current', 'electromagnetic-waves',
      'p-block-elements', 'd-and-f-block-elements', 'coordination-compounds',
      'indefinite-integrals', 'definite-integration', 'area-under-the-curves', 'differential-equations',
    ],
  },
  {
    id: 'pt-06',
    title: 'Part Test 6 • Optics, Modern Physics, Organic & Vectors/3D',
    description: 'Ray & Wave Optics, Dual Nature, Atoms & Nuclei, Semiconductors, Haloalkanes to Biomolecules, Vectors, 3D & Probability.',
    classMix: 'Class 12 Focus',
    chapters: [
      'geometrical-optics', 'wave-optics', 'dual-nature-of-radiation', 'atoms-and-nuclei', 'electronic-devices',
      'haloalkanes-and-haloarenes', 'alcohols-phenols-and-ethers', 'aldehydes-ketones-and-carboxylic-acids', 'compounds-containing-nitrogen', 'biomolecules',
      'vector-algebra', '3d-geometry', 'probability', 'inverse-trigonometric-functions',
    ],
  },
  {
    id: 'pt-07',
    title: 'Part Test 7 • High-Yield Hybrid: Mechanics + Electrostatics',
    description: 'Combined Class 11 + 12 bridge test linking NLM/WPE with Electrostatics, Capacitors & Vectors.',
    classMix: 'Class 11 + 12 Hybrid',
    chapters: [
      'laws-of-motion', 'work-power-and-energy', 'electrostatics', 'capacitor',
      'some-basic-concepts-of-chemistry', 'solutions', 'chemical-equilibrium', 'electrochemistry',
      'vector-algebra', '3d-geometry', 'straight-lines-and-pair-of-straight-lines', 'circle',
    ],
  },
  {
    id: 'pt-08',
    title: 'Part Test 8 • High-Yield Hybrid: Organic Mastery',
    description: 'Complete GOC to Amines & Biomolecules alongside Modern Physics & Calculus Applications.',
    classMix: 'Class 11 + 12 Hybrid',
    chapters: [
      'dual-nature-of-radiation', 'atoms-and-nuclei', 'electronic-devices', 'geometrical-optics',
      'basics-of-organic-chemistry', 'hydrocarbons', 'haloalkanes-and-haloarenes', 'alcohols-phenols-and-ethers', 'aldehydes-ketones-and-carboxylic-acids', 'compounds-containing-nitrogen', 'biomolecules',
      'limits-continuity-and-differentiability', 'application-of-derivatives', 'definite-integration', 'differential-equations',
    ],
  },
  {
    id: 'pt-09',
    title: 'Part Test 9 • High-Yield Hybrid: Physical & Thermodynamics',
    description: 'Thermodynamics across Physics & Chemistry paired with Kinetics, Current Electricity & Algebra.',
    classMix: 'Class 11 + 12 Hybrid',
    chapters: [
      'heat-and-thermodynamics', 'properties-of-matter', 'current-electricity', 'alternating-current',
      'thermodynamics', 'chemical-kinetics-and-nuclear-chemistry', 'ionic-equilibrium', 'electrochemistry',
      'matrices-and-determinants', 'sequences-and-series', 'binomial-theorem', 'probability',
    ],
  },
  {
    id: 'pt-10',
    title: 'Part Test 10 • High-Yield Hybrid: Inorganic + Waves & Optics',
    description: 'Periodic Trends, Bonding, p/d/f-Block & Coordination paired with SHM, Waves, Optics & Conics.',
    classMix: 'Class 11 + 12 Hybrid',
    chapters: [
      'simple-harmonic-motion', 'waves', 'geometrical-optics', 'wave-optics',
      'periodic-table-and-periodicity', 'chemical-bonding-and-molecular-structure', 'p-block-elements', 'd-and-f-block-elements', 'coordination-compounds',
      'parabola', 'ellipse', 'hyperbola', 'complex-numbers',
    ],
  },
];

// Build curated catalog once on startup
function buildCatalog() {
  const catalog = [];
  const activeOnly = {
    physics: bySubject.physics.filter((q) => q.inActiveSyllabus),
    chemistry: bySubject.chemistry.filter((q) => q.inActiveSyllabus),
    mathematics: bySubject.mathematics.filter((q) => q.inActiveSyllabus),
  };
  const cls11 = {
    physics: activeOnly.physics.filter((q) => q.classLevel === 11),
    chemistry: activeOnly.chemistry.filter((q) => q.classLevel === 11),
    mathematics: activeOnly.mathematics.filter((q) => q.classLevel === 11),
  };
  const cls12 = {
    physics: activeOnly.physics.filter((q) => q.classLevel === 12),
    chemistry: activeOnly.chemistry.filter((q) => q.classLevel === 12),
    mathematics: activeOnly.mathematics.filter((q) => q.classLevel === 12),
  };

  // 1. JEE 2027 Full Mock Tests (12 curated tests, 75 Qs each, 300 marks, 180 min)
  const usedFull = new Set();
  for (let i = 1; i <= 12; i++) {
    const items = assembleJeePatternPaper(activeOnly, 20, 5, 202700 + i * 37, usedFull, 3);
    const diagCount = items.filter((it) => questionById.get(it.id)?.hasDiagram).length;
    catalog.push({
      id: `full-2027-${String(i).padStart(2, '0')}`,
      kind: 'full-2027',
      title: `JEE 2027 Full Mock Test #${i}`,
      subtitle: 'Complete Class 11 + 12 • Official 75-Q Compulsory Pattern',
      badge: i <= 3 ? 'Recommended' : i % 2 === 0 ? 'High Yield' : 'Latest Pattern',
      difficulty: i <= 4 ? 'Moderate' : i <= 8 ? 'Moderate–Hard' : 'Exam Level+',
      totalQuestions: 75,
      maxScore: 300,
      timeLimitSec: 180 * 60,
      diagramCount: diagCount,
      classMix: 'Class 11 + 12',
      items,
    });
  }

  // 2. Class 11 Full Syllabus Mock Tests (6 tests)
  const used11 = new Set();
  for (let i = 1; i <= 6; i++) {
    const items = assembleJeePatternPaper(cls11, 20, 5, 110000 + i * 53, used11, 3);
    const diagCount = items.filter((it) => questionById.get(it.id)?.hasDiagram).length;
    catalog.push({
      id: `class-11-${String(i).padStart(2, '0')}`,
      kind: 'class-11',
      title: `Class 11 Full Syllabus Mock #${i}`,
      subtitle: 'Physics, Chemistry & Maths • Complete Grade 11 Syllabus',
      badge: 'Class 11',
      difficulty: i <= 2 ? 'Moderate' : 'Exam Level',
      totalQuestions: 75,
      maxScore: 300,
      timeLimitSec: 180 * 60,
      diagramCount: diagCount,
      classMix: 'Class 11 Only',
      items,
    });
  }

  // 3. Class 12 Full Syllabus Mock Tests (6 tests)
  const used12 = new Set();
  for (let i = 1; i <= 6; i++) {
    const items = assembleJeePatternPaper(cls12, 20, 5, 120000 + i * 67, used12, 3);
    const diagCount = items.filter((it) => questionById.get(it.id)?.hasDiagram).length;
    catalog.push({
      id: `class-12-${String(i).padStart(2, '0')}`,
      kind: 'class-12',
      title: `Class 12 Full Syllabus Mock #${i}`,
      subtitle: 'Physics, Chemistry & Maths • Complete Grade 12 Syllabus',
      badge: 'Class 12',
      difficulty: i <= 2 ? 'Moderate' : 'Exam Level',
      totalQuestions: 75,
      maxScore: 300,
      timeLimitSec: 180 * 60,
      diagramCount: diagCount,
      classMix: 'Class 12 Only',
      items,
    });
  }

  // 4. Class 11 + 12 Part Tests (10 structured tests, 45 Qs = 15 per subj [12 MCQ + 3 Num], 105 min)
  const usedPt = new Set();
  PART_TEST_THEMES.forEach((pt, idx) => {
    const chSet = new Set(pt.chapters);
    const pools = {
      physics: activeOnly.physics.filter((q) => chSet.has(q.chapter)),
      chemistry: activeOnly.chemistry.filter((q) => chSet.has(q.chapter)),
      mathematics: activeOnly.mathematics.filter((q) => chSet.has(q.chapter)),
    };
    const items = assembleJeePatternPaper(pools, 12, 3, 55000 + idx * 91, usedPt, 2);
    const diagCount = items.filter((it) => questionById.get(it.id)?.hasDiagram).length;
    catalog.push({
      id: pt.id,
      kind: 'part-test',
      title: pt.title,
      subtitle: pt.description,
      badge: pt.classMix,
      difficulty: idx < 3 ? 'Moderate' : idx < 6 ? 'Exam Level' : 'High Yield',
      totalQuestions: items.length,
      maxScore: items.length * 4,
      timeLimitSec: Math.round((items.length / 75) * 180) * 60,
      diagramCount: diagCount,
      classMix: pt.classMix,
      items,
    });
  });

  return catalog;
}

export const testCatalog = buildCatalog();
export const catalogById = new Map(testCatalog.map((t) => [t.id, t]));

const DIAGRAMS_RELEASE_BASE = (
  process.env.DIAGRAMS_CDN_BASE ||
  'https://github.com/yasamarium/jeeignite-diagrams/releases/download/v1'
).replace(/\/+$/, '');

const DIAGRAMS_SVG_BASE = (
  process.env.DIAGRAMS_SVG_CDN_BASE ||
  'https://cdn.jsdelivr.net/gh/yasamarium/jeeignite-diagrams@v1/vector'
).replace(/\/+$/, '');

export function resolveDiagramUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return rawUrl;
  const trimmed = rawUrl.trim();
  if (/^(https?:)?\/\//i.test(trimmed) || trimmed.startsWith('data:')) return trimmed;
  const clean = trimmed.replace(/^\/+/, '').replace(/^diagrams\//, '');
  if (!clean || clean.includes('..')) return trimmed;
  if (clean.endsWith('.svg') && clean.startsWith('vector/')) {
    return `${DIAGRAMS_SVG_BASE}/${clean.slice('vector/'.length)}`;
  }
  const flat = clean.replace(/\//g, '__');
  return `${DIAGRAMS_RELEASE_BASE}/${flat}`;
}

export function toPublicQuestion(q, includeSolution = false) {
  const base = {
    id: q.id,
    subject: q.subject,
    classLevel: q.classLevel,
    ntaUnit: q.ntaUnit,
    chapter: q.chapter,
    chapterName: q.chapterName,
    topic: q.topic,
    inActiveSyllabus: q.inActiveSyllabus,
    type: q.type,
    exam: q.exam,
    year: q.year,
    shiftLabel: q.shiftLabel,
    difficulty: q.difficulty,
    question: q.question,
    questionImages: (q.questionImages || []).map(resolveDiagramUrl),
    options: q.options || [],
    hasDiagram: Boolean(q.hasDiagram),
    isPyq5Yr: Boolean(q.isPyq5Yr),
  };
  if (includeSolution) {
    base.correctOption = q.correctOption;
    base.numericalAnswer = q.numericalAnswer;
    base.solution = q.solution || '';
    base.solutionImages = (q.solutionImages || []).map(resolveDiagramUrl);
  }
  return base;
}

export function generateCustomTestSession(opts = {}, excludeIds = new Set()) {
  const {
    kind = 'chapter',
    subject = 'all',
    chapters = [],
    classLevel = 'all',
    type = 'mixed',
    yearFilter = 'all',
    difficulty = 'all',
    diagramsOnly = false,
    activeOnly = false,
    count = 20,
    customTimeMin = null,
    title = null,
    questionIds = null,
    timePerQSec = 144,
    mode = 'exam',
  } = opts;

  // Direct ID list (e.g. mistake drill, bookmarked practice, recommended pack)
  if (Array.isArray(questionIds) && questionIds.length > 0) {
    const valid = questionIds
      .map((id) => questionById.get(id))
      .filter(Boolean);
    const items = valid.map((q) => ({
      id: q.id,
      section: q.type === 'numerical' ? 'B' : 'A',
      subject: q.subject,
    }));
    const clampedLen = items.length;
    return {
      id: `custom-${crypto.randomBytes(5).toString('hex')}`,
      kind,
      title: title || `Focused Practice Set (${clampedLen} Qs)`,
      mode,
      totalQuestions: clampedLen,
      maxScore: clampedLen * 4,
      timeLimitSec: customTimeMin ? Math.max(300, Math.min(180 * 60, Math.round(Number(customTimeMin) * 60))) : Math.max(600, Math.round(clampedLen * timePerQSec)),
      items,
      questions: valid.map((q) => toPublicQuestion(q, false)),
    };
  }

  let pool = questions;
  if (activeOnly) {
    pool = pool.filter((q) => q.inActiveSyllabus);
  }
  if (Array.isArray(chapters) && chapters.length > 0) {
    const chSet = new Set(chapters);
    // Support both composite "subject:chapter" keys (for multi-subject custom tests) and plain chapter slugs
    pool = pool.filter((q) => chSet.has(`${q.subject}:${q.chapter}`) || chSet.has(q.chapter));
  } else if (subject && subject !== 'all') {
    pool = pool.filter((q) => q.subject === subject);
  }
  if (classLevel === '11' || classLevel === 11) {
    pool = pool.filter((q) => q.classLevel === 11);
  } else if (classLevel === '12' || classLevel === 12) {
    pool = pool.filter((q) => q.classLevel === 12);
  }
  if (type === 'mcq') pool = pool.filter((q) => q.type === 'mcq');
  if (type === 'numerical') pool = pool.filter((q) => q.type === 'numerical');
  if (diagramsOnly) pool = pool.filter((q) => q.questionImages && q.questionImages.length > 0);
  if (yearFilter === '5yr') pool = pool.filter((q) => q.isPyq5Yr);
  else if (yearFilter === '2024-2025') pool = pool.filter((q) => q.year && q.year >= 2024);
  else if (/^\d{4}$/.test(String(yearFilter))) {
    const yr = Number(yearFilter);
    pool = pool.filter((q) => q.year === yr);
  }
  if (difficulty && difficulty !== 'all') {
    const filteredDiff = pool.filter((q) => q.difficulty === difficulty);
    if (filteredDiff.length >= Math.min(5, count)) pool = filteredDiff;
  }

  // Fallback gracefully if filters were too tight
  if (pool.length === 0) {
    pool = subject !== 'all' ? bySubject[subject] || questions : questions;
  }

  const targetCount = Math.max(5, Math.min(75, Number(count) || 20, pool.length));
  const seed = Math.floor(Math.random() * 1e9);
  const rng = mulberry32(seed);

  let selected = [];
  if (subject === 'all' && kind === 'full-2027' && targetCount === 75) {
    const activePools = {
      physics: pool.filter((q) => q.subject === 'physics' && q.inActiveSyllabus),
      chemistry: pool.filter((q) => q.subject === 'chemistry' && q.inActiveSyllabus),
      mathematics: pool.filter((q) => q.subject === 'mathematics' && q.inActiveSyllabus),
    };
    const items = assembleJeePatternPaper(activePools, 20, 5, seed, new Set(excludeIds), 3);
    selected = items.map((it) => questionById.get(it.id)).filter(Boolean);
  } else {
    const fresh = pool.filter((q) => !excludeIds.has(q.id));
    const source = seededShuffle(fresh.length >= targetCount ? fresh : pool, rng);
    // Balance selection fairly across selected chapters when multiple chapters are chosen
    if (Array.isArray(chapters) && chapters.length > 1) {
      const buckets = new Map();
      for (const q of source) {
        const k = `${q.subject}:${q.chapter}`;
        if (!buckets.has(k)) buckets.set(k, []);
        buckets.get(k).push(q);
      }
      const bucketLists = [...buckets.values()];
      let cursor = 0;
      while (selected.length < targetCount && bucketLists.some((b) => b.length > 0)) {
        const b = bucketLists[cursor % bucketLists.length];
        if (b.length > 0) selected.push(b.shift());
        cursor++;
      }
    } else if (type === 'mixed' && targetCount >= 10) {
      const wantNum = Math.max(2, Math.round(targetCount * 0.2));
      const nums = source.filter((q) => q.type === 'numerical').slice(0, wantNum);
      const mcqs = source.filter((q) => q.type === 'mcq').slice(0, targetCount - nums.length);
      selected = [...mcqs, ...nums];
      if (selected.length < targetCount) {
        for (const q of source) {
          if (selected.length >= targetCount) break;
          if (!selected.some((s) => s.id === q.id)) selected.push(q);
        }
      }
    } else {
      selected = source.slice(0, targetCount);
    }
    // Sort by subject then section A before B
    const sOrder = { physics: 0, chemistry: 1, mathematics: 2 };
    selected.sort((a, b) => (sOrder[a.subject] - sOrder[b.subject]) || (a.type === 'mcq' ? -1 : 1));
  }

  const items = selected.map((q) => ({
    id: q.id,
    section: q.type === 'numerical' ? 'B' : 'A',
    subject: q.subject,
  }));

  const autoTitle =
    (title && String(title).trim()) ||
    (chapters.length === 1
      ? `${selected[0]?.chapterName || 'Chapter'} Test (${items.length} Qs)`
      : chapters.length > 1
      ? `Custom Test • ${chapters.length} Chapters (${items.length} Qs)`
      : subject !== 'all'
      ? `${subject.charAt(0).toUpperCase() + subject.slice(1)} Sectional Test (${items.length} Qs)`
      : `Custom JEE Practice (${items.length} Qs)`);

  const computedTimeSec =
    customTimeMin && Number(customTimeMin) > 0
      ? Math.max(300, Math.min(180 * 60, Math.round(Number(customTimeMin) * 60)))
      : Math.max(600, Math.round(items.length * (subject === 'mathematics' ? 175 : 144)));

  return {
    id: `custom-${crypto.randomBytes(5).toString('hex')}`,
    kind,
    title: autoTitle,
    mode,
    subjectFilter: chapters.length > 0 ? 'custom' : subject,
    totalQuestions: items.length,
    maxScore: items.length * 4,
    timeLimitSec: computedTimeSec,
    items,
    questions: selected.map((q) => toPublicQuestion(q, false)),
  };
}

export function estimateBenchmark(score, maxScore = 300) {
  const scaled = Math.max(-75, Math.min(300, maxScore > 0 ? Math.round((score / maxScore) * 300) : 0));
  const curve = benchmarks.marksCurve || [];
  let percentile = 10;
  let rank = 1200000;
  let totalCandidates = 1350000;

  if (curve.length > 0) {
    if (scaled <= curve[0].marks) {
      percentile = Math.max(1, curve[0].percentile * Math.max(0.05, scaled / Math.max(1, curve[0].marks)));
      rank = curve[0].rank;
      totalCandidates = curve[0].totalCandidates;
    } else if (scaled >= curve[curve.length - 1].marks) {
      percentile = curve[curve.length - 1].percentile;
      rank = curve[curve.length - 1].rank;
      totalCandidates = curve[curve.length - 1].totalCandidates;
    } else {
      for (let i = 0; i < curve.length - 1; i++) {
        const a = curve[i];
        const b = curve[i + 1];
        if (scaled >= a.marks && scaled <= b.marks) {
          const t = b.marks === a.marks ? 0 : (scaled - a.marks) / (b.marks - a.marks);
          percentile = a.percentile + t * (b.percentile - a.percentile);
          rank = Math.round(a.rank + t * (b.rank - a.rank));
          totalCandidates = a.totalCandidates;
          break;
        }
      }
    }
  }
  percentile = Number(Math.min(100, Math.max(0.5, percentile)).toFixed(2));
  rank = Math.max(1, Math.round(rank));

  const unlockedNits = (benchmarks.nitCutoffs || [])
    .filter((n) => n.closingRank >= rank)
    .slice(0, 6);

  const shiftNotes = (benchmarks.shiftAnalysis || []).map((s) => ({
    examDate: s.Exam_Date,
    shift: s.Shift,
    marks99: Number(s.Marks_for_99_Percentile),
    marks95: Number(s.Marks_for_95_Percentile),
    difficulty: s.Difficulty_Level,
  }));

  return {
    scaledScore: scaled,
    percentile,
    rank,
    totalCandidates,
    benchmarkYear: benchmarks.latestYear,
    unlockedNits,
    shiftNotes,
    categoryCutoffs: benchmarks.categoryCutoffs || [],
  };
}

export function isNumericalMatch(userVal, expectedVal) {
  if (userVal === null || userVal === undefined || String(userVal).trim() === '') return false;
  const u = parseFloat(String(userVal).trim());
  const e = parseFloat(String(expectedVal).trim());
  if (Number.isNaN(u) || Number.isNaN(e)) return false;
  return Math.abs(u - e) <= 0.015;
}

// Pre-sort once at boot so queryPyqs never re-sorts 12,935 items per request
const questionsSortedByYear = [...questions].sort(
  (a, b) => (b.year || 0) - (a.year || 0) || (b.hasDiagram ? 1 : 0) - (a.hasDiagram ? 1 : 0)
);

export function queryPyqs({
  subject = 'all',
  chapter = 'all',
  year = '5yr',
  type = 'all',
  hasDiagram = false,
  classLevel = 'all',
  search = '',
  activeOnly = false,
  page = 1,
  limit = 15,
}) {
  let pool = questionsSortedByYear;
  if (subject !== 'all') pool = pool.filter((q) => q.subject === subject);
  if (chapter !== 'all') pool = pool.filter((q) => q.chapter === chapter);
  if (classLevel === '11' || classLevel === '12') {
    const c = Number(classLevel);
    pool = pool.filter((q) => q.classLevel === c);
  }
  if (year === '5yr') pool = pool.filter((q) => q.isPyq5Yr);
  else if (/^\d{4}$/.test(year)) {
    const y = Number(year);
    pool = pool.filter((q) => q.year === y);
  }
  if (type === 'mcq' || type === 'numerical') pool = pool.filter((q) => q.type === type);
  if (hasDiagram === true || hasDiagram === 'true') pool = pool.filter((q) => q.hasDiagram);
  if (activeOnly === true || activeOnly === 'true') pool = pool.filter((q) => q.inActiveSyllabus);

  if (search && search.trim()) {
    const term = search.trim().toLowerCase();
    pool = pool.filter(
      (q) =>
        q.question.toLowerCase().includes(term) ||
        q.chapterName.toLowerCase().includes(term) ||
        (q.topic || '').toLowerCase().includes(term) ||
        (q.shiftLabel || '').toLowerCase().includes(term)
    );
  }

  // Already pre-sorted (newest year first)
  const sorted = pool;
  const total = sorted.length;
  const pageNum = Math.max(1, Number(page) || 1);
  const pageSize = Math.max(5, Math.min(50, Number(limit) || 15));
  const slice = sorted.slice((pageNum - 1) * pageSize, pageNum * pageSize);

  return {
    total,
    page: pageNum,
    limit: pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
    items: slice.map((q) => toPublicQuestion(q, true)),
  };
}
