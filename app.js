// OpenLab · Tc = 300 K — application logic.
// Kept in its own file so the Content-Security-Policy can forbid inline scripts.
import { initializeApp } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js";
import {
  initializeAuth, indexedDBLocalPersistence, browserLocalPersistence, signInAnonymously
} from "https://www.gstatic.com/firebasejs/11.6.1/firebase-auth.js";
import {
  getFirestore, collection, doc, setDoc, updateDoc, onSnapshot, query, orderBy, limit,
  serverTimestamp, increment, runTransaction, writeBatch, where, getDoc, getDocs
} from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";
import { initializeAppCheck, ReCaptchaEnterpriseProvider } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-app-check.js";

// =========================================================================
// 0. CONFIGURATION
// =========================================================================
const APP_ID = "tc300-lab";
const PIX_KEY = ""; // Optional: paste a Pix key to show the Brazil donation box. Empty = hidden.
// Fraud Defense (reCAPTCHA Enterprise) SITE key (public). Empty = App Check off.
// Off since 2026-12-08: Enterprise needs billing on the project (Spark plan has none).
// To turn on again after enabling billing: "6LcbOEIuAAAAAMvWr5M4JzvLuOE3KJFiJplRUS4h"
const APPCHECK_SITE_KEY = "";
const GEMINI_MODEL = "gemini-3-flash-preview";
const firebaseConfig = {
  apiKey: "AIzaSyB-2l_fX1iWxIekv2C9nyXvjyjJkL7hGQY",
  authDomain: "tc300-lab.firebaseapp.com",
  projectId: "tc300-lab",
  storageBucket: "tc300-lab.firebasestorage.app",
  messagingSenderId: "330423276402",
  appId: "1:330423276402:web:13a0b076976f23e85dc3eb",
  measurementId: "G-KBBB449E5F"
};

const LEASE_MS = 15 * 60 * 1000;           // must match firestore.rules (15 minutes)
// Every open tab pays for every change on the board. So a tab listens only while someone looks at it, and after this many
// live changes it stops and offers a refresh. Without this a busy day with many visitors could cost real money.
const LIVE_CHANGES = 500;
const HIDDEN_MS = 2 * 60 * 1000;
const LIMITS = { candidates: 200, feed: 50, graveyard: 100, contributors: 100 };
const HANDLE_RE = /^@[A-Za-z0-9_.-]{2,31}$/;
const HANDLE_KEY = 'tc300.handle';

// Static program descriptions (rendered from code, never written to the database).
const PROGRAMS = [
  {
    id: 'hydrides', prefix: 'hyd', name: 'Hydrides that survive at ambient pressure',
    desc: 'Hydrogen-rich compounds hold the overall Tc record, but only under huge pressure (H3S, LaH10, and La-Sc-H near 270 K in 2026). The question is whether a ternary hydride can keep strong hydrogen-phonon coupling at 0 GPa. Theory papers have proposed candidates such as Mg2IrH6; none has been confirmed by experiment.'
  },
  {
    id: 'clathrates', prefix: 'cla', name: 'Boron-carbon cage frameworks',
    desc: 'Cage-like (clathrate) lattices of boron and carbon have stiff covalent bonds and high phonon frequencies, which favour conventional superconductivity. The open problems are making them metallic and keeping them stable without pressure. Caution: our ML stability screen cannot judge B-C cages yet. Even SrB3C3, which has been made in the lab (at high pressure), comes out 357–394 meV/atom above the hull, so a "refuted" here may be a model error.'
  },
  {
    id: 'unconventional', prefix: 'unc', name: 'Cuprates and nickelates (parked)',
    desc: 'Cuprates hold the ambient-pressure record (about 133 K, Hg-1223, 1993). The bilayer nickelate La3Ni2O7 reaches about 80 K, but only under roughly 14 GPa. Their pairing is not phonon-driven, so simple phonon screening says little about them. Parked (December 2026): our screens only say whether a structure could exist, so no new work goes here for now.'
  },
  {
    id: 'kagome', prefix: 'kag', name: 'Flat-band and kagome metals (parked)',
    desc: 'Kagome metals such as CsV3Sb5 are studied for flat electronic bands and competing orders. Their known superconductivity is at only a few kelvin; this program asks whether flat bands can be pushed much higher. Parked (December 2026), for the same reason as cuprates and nickelates.'
  },
];
const PROGRAM_BY_ID = Object.fromEntries(PROGRAMS.map(p => [p.id, p]));

const STATUS_LABEL = {
  conjecture: 'Conjecture', in_work: 'In work', checked: 'AI-screened',
  ml_stable: 'Stable (ML), Tc not computed', refuted: 'Refuted', ruled_dead: 'Refuted',
  ml_metastable: 'Metastable (ML), Tc not computed',
  ml_uncertain: "Uncertain: models can't tell (ML, not DFT)",
  ml_verified: 'Two ML models agree it could be stable (not DFT)', disputed: 'Disputed',
};
// Written by the volunteer worker (tc300-worker, Stage 1). Must match firestore.rules.
const ML_LABEL = 'ML-computed, approximate — not DFT';

// =========================================================================
// 1. SMALL HELPERS
// =========================================================================
const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function safeNum(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}
function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)); }
// createdAt / leasedAt may be a Firestore Timestamp (new data) or a number (old data).
function tsMillis(v) {
  if (!v) return 0;
  if (typeof v.toMillis === 'function') return v.toMillis();
  return safeNum(v, 0);
}
function randomToken(len) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => alphabet[b % alphabet.length]).join('');
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function leaseExpiryMs(u) {
  const at = tsMillis(u?.leasedAt);
  if (at) return at + LEASE_MS;
  return safeNum(u?.leaseExpiresAt, 0); // legacy documents
}
function isLeaseExpired(u) {
  return u?.status === 'in_work' && Date.now() > leaseExpiryMs(u);
}
function effectiveStatus(u) {
  // An expired lease gives the candidate back: to 'ml_stable' if it was leased for Stage 2, else to 'conjecture'.
  if (isLeaseExpired(u)) return hasMl(u) ? 'ml_stable' : 'conjecture';
  const s = u?.status || 'conjecture';
  return s === 'ruled_dead' ? 'refuted' : s;
}
function iHoldLease(u) {
  return !!(currentUser && u && u.status === 'in_work' && u.leaseUid === currentUser.uid && !isLeaseExpired(u));
}
function tag(status) {
  const s = status === 'ruled_dead' ? 'refuted' : (status || 'conjecture');
  return `<span class="tag tag-${escapeHtml(s)}">${escapeHtml(STATUS_LABEL[s] || s)}</span>`;
}
function formulaHtml(f) {
  return escapeHtml(f || '').replace(/(\d+(?:\.\d+)?)/g, '<sub>$1</sub>');
}
function fmtNum(v, digits = 0, unit = '') {
  if (v === null || v === undefined || v === '') return '–';
  const n = Number(v);
  if (!Number.isFinite(n)) return '–';
  return (digits ? n.toFixed(digits) : String(Math.round(n * 10) / 10)) + unit;
}
// Stage-1 ML results are kept apart from AI guesses: show the ML number when there is one.
function isPending(u) { return u?.visibility === 'pending'; }
function hasMl(u) { return !!(u && u.mlStage1 && u.mlEHullMeV != null); }
// Calibrated runs (pStable present) pass at P >= 0.5; older runs keep the fixed 50 meV/atom rule.
function stage1Pass(u) {
  const p = u.mlStage1?.pStable;
  return safeNum(u.mlImaginaryModes, 1) === 0 && (p != null ? safeNum(p) >= 0.5 : safeNum(u.mlEHullMeV, 999) <= 50);
}
function numCell(u, mlKey, aiKey) {
  if (hasMl(u)) return `${fmtNum(u[mlKey])}<span class="src" title="${escapeHtml(ML_LABEL)}">ML</span>`;
  if (u[aiKey] === null || u[aiKey] === undefined) return '–';
  return `${fmtNum(u[aiKey])}<span class="src" title="AI guess or contributor number, not calculated">AI</span>`;
}
function hasAiNumbers(u) {
  return ['eHullMeV', 'imaginaryModes', 'predictedTcK'].every(k => u[k] !== null && u[k] !== undefined && u[k] !== '');
}
function timeAgo(ts) {
  const ms = tsMillis(ts);
  if (!ms) return 'just now';
  const sec = Math.max(1, Math.floor((Date.now() - ms) / 1000));
  if (sec < 60) return sec + 's ago';
  if (sec < 3600) return Math.floor(sec / 60) + 'm ago';
  if (sec < 86400) return Math.floor(sec / 3600) + 'h ago';
  return Math.floor(sec / 86400) + 'd ago';
}
function errText(err) {
  const code = err?.code || '';
  if (code === 'permission-denied') return 'the database refused this change (permission denied)';
  if (code === 'unavailable') return 'the database is unreachable right now';
  return code || err?.message || String(err);
}

// =========================================================================
// 2. STATE
// =========================================================================
let db = null;
let auth = null;
let currentUser = null;
let userHandle = '@guest';
let currentTab = 'overview';
const busy = { inspector: false, desk: false, agent: false };

const state = {
  allUnits: [], pendingCount: 0,  // allUnits includes agent ideas still 'pending'; units is the public list
  units: [], feed: [], graveyard: [], contributors: [],
  loaded: { units: false, feed: false, graveyard: false, contributors: false },
  conn: 'connecting',
  activeUnitId: null,
  consoleLease: null,
};

function pubCol(name) { return collection(db, 'artifacts', APP_ID, 'public', 'data', name); }
function pubDoc(name, id) { return doc(db, 'artifacts', APP_ID, 'public', 'data', name, id); }

// =========================================================================
// 3. CONNECTION STATUS (shown honestly in the dark banner)
// =========================================================================
function setConn(kind, title, text) {
  state.conn = kind;
  for (const id of ['conn-dot', 'pill-dot']) {
    const el = $(id);
    if (el) el.className = 'dot ' + kind;
  }
  $('conn-title').textContent = title;
  $('conn-text').textContent = text;
  renderAll();
  if (route.kind === 'candidate') renderCandidatePage();
}

function emptyHtml(title, body) {
  if (state.conn === 'error') {
    return `<div class="empty"><b>Not connected</b>The shared database could not be reached, so there is nothing to show.</div>`;
  }
  if (state.conn === 'connecting') {
    return `<div class="empty">Loading from the shared database…</div>`;
  }
  return `<div class="empty"><b>${escapeHtml(title)}</b>${body}</div>`;
}
function emptyRow(cols, title, body) {
  return `<tr><td colspan="${cols}" class="empty-cell">${emptyHtml(title, body)}</td></tr>`;
}

// =========================================================================
// 4. FIREBASE (App Check + anonymous auth + Firestore listeners)
// =========================================================================
function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('timed out'), { code: 'timeout' })), ms)),
  ]);
}

async function initFirebase() {
  setConn('connecting', 'Connecting', 'Reaching the shared database…');
  try {
    const app = initializeApp(firebaseConfig);
    // App Check: proves requests come from this website, not a script.
    // Must start before Auth/Firestore are used.
    if (APPCHECK_SITE_KEY) {
      document.getElementById('recaptcha-legal')?.removeAttribute('hidden');
      try {
        initializeAppCheck(app, {
          provider: new ReCaptchaEnterpriseProvider(APPCHECK_SITE_KEY),
          isTokenAutoRefreshEnabled: true,
        });
      } catch (e) {
        console.warn('App Check could not start:', e);
      }
    }
    // initializeAuth without a popup/redirect resolver: anonymous sign-in only, so no extra
    // Google scripts or iframes are loaded (keeps the Content-Security-Policy tight).
    auth = initializeAuth(app, { persistence: [indexedDBLocalPersistence, browserLocalPersistence] });
    db = getFirestore(app);
  } catch (err) {
    console.error('Firebase init error:', err);
    setConn('error', 'Offline', 'Could not start the database connection. Lists are empty.');
    return;
  }

  try {
    const cred = await withTimeout(signInAnonymously(auth), 20000);
    currentUser = cred.user;
    loadHandle();
  } catch (err) {
    console.error('Sign-in error:', err);
    const code = String(err?.code || '');
    let msg = `Could not connect (${code || 'unknown error'}). Lists are empty; nothing can be saved.`;
    if (code.includes('requests-from-referer') || code.includes('api-key-not-valid') || code.includes('unauthorized-domain')
        || code.includes('permission-denied') || code.includes('app-check') || code.includes('appCheck')) {
      msg = 'This copy is not running on the official website, so the database refuses it. Lists are empty.';
    } else if (code === 'auth/network-request-failed' || code === 'timeout') {
      msg = 'Network problem: the database could not be reached. Lists are empty; try reloading.';
    } else if (code === 'auth/operation-not-allowed') {
      msg = 'Anonymous sign-in is switched off in the Firebase console. Lists are empty.';
    }
    setConn('error', 'Offline', msg);
    return;
  }

  subscribeCollections();
}

let unsubs = [], liveChanges = 0, hiddenTimer = null;

function pauseLive(why) {
  if (!unsubs.length) return;
  unsubs.forEach(stop => stop());
  unsubs = [];
  if (why === 'busy') {
    setConn('live', 'Paused', 'The board is very busy, so live updates are paused in this tab. ');
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'btn btn-outline btn-sm'; b.textContent = 'Refresh now';
    b.addEventListener('click', resumeLive);
    $('conn-text').append(b);
  }
}
function resumeLive() {
  if (unsubs.length || !currentUser) return;
  liveChanges = 0;
  state.conn = 'connecting';
  subscribeCollections();
}
document.addEventListener('visibilitychange', () => {
  clearTimeout(hiddenTimer);
  if (document.hidden) hiddenTimer = setTimeout(() => pauseLive('hidden'), HIDDEN_MS);
  else if (state.conn !== 'error' && liveChanges < LIVE_CHANGES) resumeLive();
});

function subscribeCollections() {
  const first = {};
  const listen = (key, q, after) => {
    unsubs.push(onSnapshot(q, snap => {
      if (first[key]) liveChanges += snap.docChanges().length;
      first[key] = true;
      let docs = snap.docs.map(d => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }));
      if (key === 'units') {
        // Agent ideas stay out of every public list, count and map until Stage 1 has run (DEPLOY.md step 8).
        state.allUnits = docs;
        docs = docs.filter(u => !isPending(u));
        state.pendingCount = state.allUnits.length - docs.length;
      }
      state[key] = docs;
      state.loaded[key] = true;
      if (state.conn !== 'live') {
        setConn('live', 'Live', 'Connected to the shared database. Updates appear as they happen.');
      } else {
        after();
      }
      if (liveChanges >= LIVE_CHANGES) pauseLive('busy');
    }, err => {
      console.error(`${key} listener error:`, err);
      setConn('error', 'Offline', `Lost the connection while reading ${key} (${err.code || err.message}). Try reloading.`);
    }));
  };

  if (route.kind === 'candidate') loadCandidate();
  listen('units', query(pubCol('candidates'), orderBy('createdAt', 'desc'), limit(LIMITS.candidates)), () => {
    renderAll();
    if (state.activeUnitId) {
      const u = state.units.find(x => x.id === state.activeUnitId);
      if (u) populateInspector(u);
    }
  });
  listen('feed', query(pubCol('feed'), orderBy('createdAt', 'desc'), limit(LIMITS.feed)), () => { renderFeed(); });
  listen('graveyard', query(pubCol('graveyard'), orderBy('createdAt', 'desc'), limit(LIMITS.graveyard)), () => { renderGraveyard(); });
  listen('contributors', query(pubCol('contributors'), orderBy('points', 'desc'), limit(LIMITS.contributors)), () => { renderStats(); renderContributors(); });
}

// =========================================================================
// 5. HANDLE (saved in localStorage; "(you)" decided by uid)
// =========================================================================
function loadHandle() {
  let saved = null;
  try { saved = localStorage.getItem(HANDLE_KEY); } catch (_) {}
  if (saved && HANDLE_RE.test(saved)) userHandle = saved;
  else if (currentUser) userHandle = '@researcher_' + currentUser.uid.slice(0, 4).toLowerCase();
  updateHandleUI();
}
function updateHandleUI() {
  document.querySelectorAll('.js-handle').forEach(el => { el.textContent = userHandle; });
}
function normaliseHandle(raw) {
  let v = String(raw || '').trim();
  if (!v.startsWith('@')) v = '@' + v;
  return v.replace(/[^A-Za-z0-9_.@-]/g, '_').replace(/(?!^)@/g, '_').slice(0, 32);
}
async function saveHandle(raw) {
  const v = normaliseHandle(raw);
  if (!HANDLE_RE.test(v)) {
    const e = $('handle-error');
    e.textContent = 'Use 2 to 31 letters, digits, _ . or - after the @.';
    e.hidden = false;
    return false;
  }
  userHandle = v;
  try { localStorage.setItem(HANDLE_KEY, v); } catch (_) {}
  updateHandleUI();
  // If you already have a contributor entry, rename it too (no entry is created just for a name).
  if (db && currentUser) {
    try { await updateDoc(pubDoc('contributors', currentUser.uid), { handle: v }); }
    catch (err) { if (err?.code !== 'not-found') console.warn('Handle sync failed:', err); }
  }
  showToast('Handle set to ' + v);
  return true;
}

// =========================================================================
// 6. WRITES (every one of these is matched by a rule in firestore.rules)
// =========================================================================
async function awardPoints(pts, screened, proposed, program) {
  if (!currentUser || !db) return;
  try {
    await setDoc(pubDoc('contributors', currentUser.uid), {
      handle: userHandle,
      points: increment(pts),
      unitsChecked: increment(screened),
      unitsSubmitted: increment(proposed),
      primaryProgram: String(program || '').slice(0, 32),
      lastAwardAt: serverTimestamp(),
    }, { merge: true });
  } catch (err) {
    console.warn('Points not awarded:', err);
    showToast('Saved, but points were not added (' + errText(err) + ').');
  }
}

async function postFeed(unitId, note) {
  if (!currentUser || !db) return;
  try {
    const ref = doc(pubCol('feed'));
    const batch = writeBatch(db);
    batch.set(pubDoc('throttle', currentUser.uid + '_f'), { at: serverTimestamp(), ref: ref.id });
    batch.set(ref, {
      route: userHandle.slice(0, 40),
      unitId: String(unitId).slice(0, 40),
      note: String(note || '').slice(0, 300),
      uid: currentUser.uid,
      createdAt: serverTimestamp(),
    });
    await batch.commit();
  } catch (err) {
    console.warn('Feed post failed:', err);
  }
}

async function archiveToGraveyard(unitId, formula, stage, summary) {
  try {
    await setDoc(pubDoc('graveyard', unitId), {
      unitId,
      formula: String(formula).slice(0, 60),
      stage: String(stage).slice(0, 40),
      summary: String(summary).slice(0, 600),
      ownerUid: currentUser.uid,
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    // Already archived by someone else, or refused: not fatal.
    console.warn('Graveyard archive skipped:', err);
  }
}

// A candidate passes only if it meets all the site's stated targets (0 GPa is implied by the program).
function screenVerdict(eHull, imag, tc) {
  const passed = eHull <= 50 && imag === 0 && tc >= 293;
  const stage = eHull > 50 ? 'Unstable (E_hull > 50 meV)'
    : imag > 0 ? 'Imaginary phonon modes'
    : 'Tc below the 293 K target';
  return { passed, status: passed ? 'checked' : 'refuted', stage };
}
function screenLog(by, eHull, imag, tc, how) {
  const v = screenVerdict(eHull, imag, tc);
  return [
    `AI-screened, unverified: no DFT/phonon calculation was run here.`,
    `Screened by ${by} using ${how}.`,
    `E_hull = ${eHull} meV/atom: ${eHull <= 50 ? 'within' : 'above'} the 50 meV limit.`,
    `Imaginary phonon modes = ${imag}: ${imag === 0 ? 'none reported' : 'unstable lattice'}.`,
    `Estimated Tc = ${tc} K (${tc >= 293 ? 'at or above' : 'below'} the 293 K target).`,
    `Verdict: ${v.passed ? 'meets all targets on these numbers (AI-screened)' : 'refuted: ' + v.stage}.`,
  ].join('\n');
}

// Lease an open conjecture (or one whose lease expired). Transaction = no lease stealing.
async function takeLease(unitId) {
  const ref = pubDoc('candidates', unitId);
  const leaseId = 'ls_' + randomToken(10);
  await runTransaction(db, async tx => {
    const snap = await tx.get(ref);
    if (!snap.exists()) throw Object.assign(new Error('This candidate no longer exists.'), { code: 'gone' });
    const u = snap.data();
    const open = u.status === 'conjecture' || (u.status === 'in_work' && isLeaseExpired(u));
    if (!open) throw Object.assign(new Error('Someone else holds this lease, or it is already screened.'), { code: 'taken' });
    tx.update(ref, { status: 'in_work', leasedBy: userHandle, leaseUid: currentUser.uid, leaseId, leasedAt: serverTimestamp() });
  });
  return leaseId;
}

async function releaseLease(unitId) {
  await updateDoc(pubDoc('candidates', unitId), {
    status: 'conjecture', leasedBy: null, leaseUid: null, leaseId: null, leasedAt: null,
  });
}

async function submitScreen(unitId, nums, log) {
  const v = screenVerdict(nums.eHullMeV, nums.imaginaryModes, nums.predictedTcK);
  await updateDoc(pubDoc('candidates', unitId), {
    status: v.status,
    eHullMeV: nums.eHullMeV,
    imaginaryModes: nums.imaginaryModes,
    predictedTcK: nums.predictedTcK,
    lambdaEP: nums.lambdaEP,
    refereeLog: String(log).slice(0, 1000),
    leasedBy: null, leaseUid: null, leaseId: null, leasedAt: null,
  });
  return v;
}

function cleanNumbers(src) {
  return {
    eHullMeV: Math.round(clamp(safeNum(src.eHullMeV, 999), 0, 1000) * 10) / 10,
    imaginaryModes: Math.round(clamp(safeNum(src.imaginaryModes, 1), 0, 100)),
    predictedTcK: Math.round(clamp(safeNum(src.predictedTcK, 0), 0, 1000)),
    lambdaEP: Math.round(clamp(safeNum(src.lambdaEP, 0), 0, 10) * 100) / 100,
  };
}

// =========================================================================
// 7. RENDERERS (all database text is escaped)
// =========================================================================
function renderAll() {
  renderStats();
  renderFeed();
  renderActivity();
  renderRecent();
  renderPrograms();
  renderBoard();
  renderGraveyard();
  renderDisputed();
  renderContributors();
  rebuildMapGraph();
}

function renderStats() {
  const units = state.units;
  const total = units.length;
  const checked = units.filter(u => u.status === 'checked').length;
  const mlStable = units.filter(u => u.status === 'ml_stable').length;
  const mlVerified = units.filter(u => u.status === 'ml_verified').length;
  const refuted = units.filter(u => u.status === 'refuted' || u.status === 'ruled_dead').length;
  const mlMeta = units.filter(u => u.status === 'ml_metastable').length;
  const disputed = units.filter(u => u.status === 'disputed').length;
  const contribs = state.contributors.length;
  const plus = (n, lim) => n >= lim ? n + '+' : String(n);
  const ready = state.conn === 'live';
  $('fact-total').textContent = ready ? plus(total, LIMITS.candidates) : '–';
  $('fact-checked').textContent = ready ? String(checked) : '–';
  $('fact-mlstable').textContent = ready ? String(mlStable) : '–';
  if ($('fact-mlverified')) $('fact-mlverified').textContent = ready ? String(mlVerified) : '–';
  $('fact-refuted').textContent = ready ? String(refuted) : '–';
  $('fact-mlmeta').textContent = ready ? String(mlMeta) : '–';
  $('fact-disputed').textContent = ready ? String(disputed) : '–';
  $('fact-pending').textContent = ready ? String(state.pendingCount) : '–';
  $('stats-note').textContent = ready
    ? `Live from the shared database (the ${LIMITS.candidates} most recent candidates). "Stable" and "two ML models agree" are ML-computed, approximate, not DFT, and say nothing yet about superconductivity.`
    : state.conn === 'error'
      ? 'Not connected right now, so no live counts. The funnel and results below are from the December 2026 offline run.'
      : 'Connecting to the shared database…';
  $('fact-contribs').textContent = ready ? plus(contribs, LIMITS.contributors) : '–';
  const pill = $('hero-pill');
  if (state.conn === 'live') {
    const working = units.filter(u => effectiveStatus(u) === 'in_work').length;
    pill.textContent = `${plus(total, LIMITS.candidates)} candidates · ${working} in work right now`;
  } else if (state.conn === 'error') {
    pill.textContent = 'Not connected to the live board';
  } else {
    pill.textContent = 'Connecting to the live board…';
  }
}

function renderFeed() {
  const el = $('hero-feed');
  if (!el) return;
  if (!state.feed.length) {
    el.innerHTML = emptyHtml('Nothing has happened yet.', 'Be the first: run an agent or lease a conjecture.');
    return;
  }
  el.innerHTML = state.feed.slice(0, 6).map(f => `
    <button class="feed-card" data-action="inspect" data-unit="${escapeHtml(f.unitId)}">
      <span class="meta"><span class="who">${escapeHtml(f.route)} · ${escapeHtml(f.unitId)}</span><span>${escapeHtml(timeAgo(f.createdAt))}</span></span>
      <span class="note" style="display:block">${escapeHtml(f.note)}</span>
    </button>`).join('');
}

function renderActivity() {
  const el = $('activity-bars');
  if (!el) return;
  const DAY = 86400000;
  const startToday = new Date(); startToday.setHours(0, 0, 0, 0);
  const counts = new Array(14).fill(0);
  for (const u of state.units) {
    const t = tsMillis(u.createdAt);
    if (!t) continue;
    const idx = 13 - Math.floor((startToday.getTime() + DAY - 1 - t) / DAY);
    if (idx >= 0 && idx < 14) counts[idx]++;
  }
  const max = Math.max(...counts);
  el.innerHTML = counts.map((c, i) => {
    const h = max ? Math.round((c / max) * 100) : 0;
    const label = `${13 - i === 0 ? 'today' : (13 - i) + ' days ago'}: ${c}`;
    return `<div class="bar${c ? '' : ' zero'}" style="height:${c ? Math.max(4, h) : 0}%" title="${escapeHtml(label)}"></div>`;
  }).join('');
  const sum = counts.reduce((a, b) => a + b, 0);
  const cap = $('activity-caption');
  if (state.conn !== 'live') cap.textContent = 'Not connected: no data to count.';
  else cap.textContent = sum ? `${sum} proposed in the last 14 days, counted from the shared database.` : 'No candidates proposed in the last 14 days yet.';
}

function renderRecent() {
  const el = $('recent-list');
  if (!el) return;
  if (!state.units.length) {
    el.innerHTML = `<div style="padding-top:12px">${emptyHtml('No candidates yet.', 'Be the first to propose one.')}</div>`;
    return;
  }
  el.innerHTML = state.units.slice(0, 5).map(u => `
    <button class="list-row" data-action="inspect" data-unit="${escapeHtml(u.id)}">
      <span>
        <span class="formula">${formulaHtml(u.formula)}</span>
        <span class="mono tiny muted" style="display:block">${escapeHtml(u.id)} · ${escapeHtml(u.submittedBy || '')} · ${escapeHtml(timeAgo(u.createdAt))}</span>
      </span>
      ${tag(effectiveStatus(u))}
    </button>`).join('');
}

function renderPrograms() {
  const el = $('programs-grid');
  if (!el) return;
  el.innerHTML = PROGRAMS.map(p => {
    const pUnits = state.units.filter(u => u.program === p.id);
    const c = { conjecture: 0, in_work: 0, checked: 0, ml_stable: 0, ml_metastable: 0, ml_uncertain: 0, ml_verified: 0, disputed: 0, refuted: 0 };
    pUnits.forEach(u => { c[effectiveStatus(u)] = (c[effectiveStatus(u)] || 0) + 1; });
    const countsHtml = state.conn === 'live'
      ? `<span class="tag tag-conjecture">${c.conjecture} conjecture</span><span class="tag tag-in_work">${c.in_work} in work</span><span class="tag tag-checked">${c.checked} AI-screened</span><span class="tag tag-ml_stable">${c.ml_stable} stable (ML)</span>${c.ml_metastable ? `<span class="tag tag-ml_metastable">${c.ml_metastable} metastable (ML)</span>` : ''}${c.ml_uncertain ? `<span class="tag tag-ml_uncertain">${c.ml_uncertain} uncertain (ML)</span>` : ''}<span class="tag tag-ml_verified">${c.ml_verified} 2 ML models agree</span>${c.disputed ? `<span class="tag tag-disputed">${c.disputed} disputed</span>` : ''}<span class="tag tag-refuted">${c.refuted} refuted</span>`
      : `<span class="tiny muted">Counts appear when connected.</span>`;
    return `
      <article class="card program-card">
        <div class="spread"><span class="label">${escapeHtml(p.id)}</span><button class="linkbtn" data-action="board-program" data-program="${escapeHtml(p.id)}">Open on board →</button></div>
        <h3>${escapeHtml(p.name)}</h3>
        <p>${escapeHtml(p.desc)}</p>
        <div class="counts">${countsHtml}</div>
      </article>`;
  }).join('');
}

function renderBoard() {
  const tbody = $('board-tbody');
  if (!tbody) return;
  const prog = $('board-filter-program').value;
  const stat = $('board-filter-status').value;
  const q = $('board-search').value.trim().toLowerCase();
  const rows = state.units.filter(u => {
    const st = effectiveStatus(u);
    if (prog !== 'all' && u.program !== prog) return false;
    if (stat !== 'all' && st !== stat) return false;
    if (q && !(`${u.id} ${u.formula} ${u.spaceGroup} ${u.submittedBy} ${u.leasedBy || ''}`).toLowerCase().includes(q)) return false;
    return true;
  });
  if (!state.units.length) {
    tbody.innerHTML = emptyRow(8, 'No candidates yet. Be the first.', 'Run an agent to propose one, or check back soon.');
    return;
  }
  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="8" class="empty-cell"><div class="empty">No candidates match these filters.</div></td></tr>`;
    return;
  }
  tbody.innerHTML = rows.map(u => {
    const st = effectiveStatus(u);
    const who = st === 'in_work' && u.leasedBy ? 'lease: ' + u.leasedBy : (u.submittedBy || '–');
    return `
      <tr class="clickable" data-action="inspect" data-unit="${escapeHtml(u.id)}" tabindex="0">
        <td class="mono tiny">${escapeHtml(u.id)}</td>
        <td class="formula">${formulaHtml(u.formula)}</td>
        <td class="mono tiny muted">${escapeHtml(u.spaceGroup || '–')}</td>
        <td class="num">${numCell(u, 'mlEHullMeV', 'eHullMeV')}</td>
        <td class="num">${numCell(u, 'mlImaginaryModes', 'imaginaryModes')}</td>
        <td class="num">${safeNum(u.predictedTcK) ? fmtNum(u.predictedTcK, 0, ' K') + '<span class="src" title="AI guess or contributor number, not calculated">AI</span>' : '–'}</td>
        <td>${tag(st)}</td>
        <td class="mono tiny muted">${escapeHtml(who)}</td>
      </tr>`;
  }).join('');
}

function renderGraveyard() {
  const el = $('graveyard-list');
  if (!el) return;
  if (!state.graveyard.length) {
    el.innerHTML = emptyHtml('The graveyard is empty.', 'Refuted candidates will be archived here.');
    return;
  }
  el.innerHTML = state.graveyard.map(g => `
    <article class="card grave">
      <div class="spread">
        <div class="row"><h3>${formulaHtml(g.formula)}</h3><a class="linkbtn" href="#/c/${encodeURIComponent(g.unitId || '')}">${escapeHtml(g.unitId)}</a></div>
        <span class="row"><span class="tag tag-refuted">${escapeHtml(g.stage)}</span><span class="mono tiny muted">${escapeHtml(timeAgo(g.createdAt))}</span></span>
      </div>
      <p>${escapeHtml(g.summary)}</p>
    </article>`).join('');
}

function renderDisputed() {
  const el = $('disputed-list');
  if (!el) return;
  const rows = state.units.filter(u => u.status === 'disputed');
  if (!rows.length) {
    el.innerHTML = emptyHtml('Nothing disputed on the live board.', 'When a second ML model disagrees with Stage 1, the candidate appears here with both results.');
    return;
  }
  el.innerHTML = rows.map(u => {
    const m = u.mlStage2 || {};
    const reason = m.disputeReason || 'The second-model re-check did not agree with Stage 1.';
    return `
    <article class="card grave">
      <div class="spread">
        <div class="row"><h3>${formulaHtml(u.formula)}</h3><a class="linkbtn" href="#/c/${encodeURIComponent(u.id)}">${escapeHtml(u.id)}</a></div>
        ${tag('disputed')}
      </div>
      <p>Stage 1: E<sub>hull</sub> ${escapeHtml(fmtNum(u.mlEHullMeV, 1))} meV/atom, ${escapeHtml(fmtNum(u.mlImaginaryModes))} imaginary modes. Stage 2: E<sub>hull</sub> ${escapeHtml(fmtNum(m.eHullMeV, 1))}, ${escapeHtml(fmtNum(m.imaginaryModes))} imaginary modes. ${escapeHtml(reason)}</p>
    </article>`;
  }).join('');
}

function renderContributors() {
  const tbody = $('contributors-tbody');
  if (!tbody) return;
  if (!state.contributors.length) {
    tbody.innerHTML = emptyRow(6, 'No contributors yet.', 'Run an agent or screen a candidate to appear here.');
    return;
  }
  tbody.innerHTML = state.contributors.map((c, i) => {
    const isMe = currentUser && c.id === currentUser.uid;
    return `
      <tr class="${isMe ? 'me' : ''}">
        <td class="num muted">${i + 1}</td>
        <td class="mono">${escapeHtml(c.handle || '@anon')}${isMe ? ' <span class="tiny muted">(you)</span>' : ''}</td>
        <td class="num">${safeNum(c.points)}</td>
        <td class="num">${safeNum(c.unitsChecked)}</td>
        <td class="num">${safeNum(c.unitsSubmitted)}</td>
        <td class="mono tiny muted">${escapeHtml(c.primaryProgram || '–')}</td>
      </tr>`;
  }).join('');
}

// =========================================================================
// 8. LIVE MAP (canvas; mouse, touch, pinch; wheel zooms only with Ctrl)
// =========================================================================
let mapNodes = [];
let mapEdges = [];
let mapCam = { x: 0, y: 0, zoom: 1 };
let mapHovered = null;
let mapAnim = null;

function rebuildMapGraph() {
  const progFilter = $('map-filter-program').value;
  const showDead = $('map-show-dead').checked;
  const progs = progFilter === 'all' ? PROGRAMS : PROGRAMS.filter(p => p.id === progFilter);
  mapNodes = [{ id: 'ROOT', kind: 'root', label: 'Tc ≥ 293 K', x: 0, y: 0, r: 24 }];
  mapEdges = [];
  const single = progs.length === 1;
  progs.forEach((p, idx) => {
    const angle = (idx / progs.length) * Math.PI * 2 - Math.PI / 2;
    const px = single ? 0 : Math.cos(angle) * 150;
    const py = single ? -50 : Math.sin(angle) * 150;
    mapNodes.push({ id: 'P_' + p.id, kind: 'program', label: p.id, sub: p.name, x: px, y: py, r: 14 });
    mapEdges.push({ from: 'ROOT', to: 'P_' + p.id, kind: 'program' });
    let units = state.units.filter(u => u.program === p.id);
    if (!showDead) units = units.filter(u => effectiveStatus(u) !== 'refuted');
    const spread = single ? Math.PI * 2 : clamp(units.length * 0.24, 0.45, 1.3);
    units.forEach((u, ui) => {
      const frac = units.length === 1 ? 0 : ui / (units.length - 1) - 0.5;
      const a = single ? (ui / Math.max(1, units.length)) * Math.PI * 2 : angle + frac * spread;
      const ring = 80 + (ui % 3) * 30;
      const st = effectiveStatus(u);
      mapNodes.push({ id: u.id, kind: 'unit', unit: u, st, label: u.formula || u.id,
        x: px + Math.cos(a) * ring, y: py + Math.sin(a) * ring, r: (st === 'checked' || st === 'ml_stable' || st === 'ml_verified') ? (st === 'ml_verified' ? 10.5 : 9) : 7.5 });
      mapEdges.push({ from: 'P_' + p.id, to: u.id, kind: 'unit', st });
    });
  });
  const unitCount = mapNodes.filter(n => n.kind === 'unit').length;
  const live = state.units.filter(u => effectiveStatus(u) === 'in_work').length;
  $('map-badge').textContent = state.conn === 'live'
    ? `${unitCount} candidates shown · ${live} in work`
    : (state.conn === 'error' ? 'Not connected' : 'Loading…');
  const empty = $('map-empty');
  if (state.conn === 'live' && !state.units.length) {
    empty.textContent = 'No candidates on the map yet. Run an agent to place the first one.';
    empty.hidden = false;
  } else if (state.conn === 'error') {
    empty.textContent = 'Not connected to the shared database, so the map is empty.';
    empty.hidden = false;
  } else {
    empty.hidden = true;
  }
}

function w2s(x, y, w, h) { return { x: w / 2 + (x + mapCam.x) * mapCam.zoom, y: h / 2 + (y + mapCam.y) * mapCam.zoom }; }
function mapZoom(f) { mapCam.zoom = clamp(mapCam.zoom * f, 0.4, 3); }

const COLORS = {
  checked: '#7FD1B0', ml_stable: '#8FB8E0', in_work: '#E8BC5C', conjecture: '#AEB8C2', refuted: '#E08A7C',
  ml_metastable: '#B9A6DC', ml_uncertain: '#C9C27A', ml_verified: '#4F86C6', disputed: '#D9A55B',
};

function startMapLoop() {
  const canvas = $('map-canvas');
  const wrap = $('map-wrap');
  const ctx = canvas.getContext('2d');
  function draw(now) {
    if (currentTab !== 'map') { mapAnim = null; return; }
    const dpr = window.devicePixelRatio || 1;
    const w = wrap.clientWidth || 800, h = wrap.clientHeight || 560;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const step = 28 * mapCam.zoom;
    const ox = ((w / 2 + mapCam.x * mapCam.zoom) % step + step) % step;
    const oy = ((h / 2 + mapCam.y * mapCam.zoom) % step + step) % step;
    ctx.fillStyle = 'rgba(255,255,255,0.07)';
    for (let gx = ox; gx < w; gx += step) for (let gy = oy; gy < h; gy += step) ctx.fillRect(gx, gy, 1, 1);

    const byId = new Map(mapNodes.map(n => [n.id, n]));
    const t = (now || 0) / 1000;
    for (const e of mapEdges) {
      const a = byId.get(e.from), b = byId.get(e.to);
      if (!a || !b) continue;
      const pa = w2s(a.x, a.y, w, h), pb = w2s(b.x, b.y, w, h);
      ctx.beginPath(); ctx.moveTo(pa.x, pa.y); ctx.lineTo(pb.x, pb.y);
      ctx.lineWidth = 1;
      ctx.setLineDash(e.kind === 'program' ? [4, 4] : (e.st === 'refuted' ? [2, 3] : []));
      ctx.strokeStyle = e.kind === 'program' ? 'rgba(255,255,255,0.22)' : (e.st === 'in_work' ? 'rgba(232,188,92,0.6)' : 'rgba(255,255,255,0.16)');
      ctx.stroke(); ctx.setLineDash([]);
      if (e.st === 'in_work') {
        const f = (t * 0.6) % 1;
        ctx.beginPath(); ctx.arc(pa.x + (pb.x - pa.x) * f, pa.y + (pb.y - pa.y) * f, 2.4, 0, Math.PI * 2);
        ctx.fillStyle = COLORS.in_work; ctx.fill();
      }
    }
    for (const n of mapNodes) {
      const p = w2s(n.x, n.y, w, h);
      const r = n.r * clamp(mapCam.zoom, 0.75, 1.35);
      const hover = mapHovered && mapHovered.id === n.id;
      ctx.textAlign = 'center';
      if (n.kind === 'root') {
        ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
        ctx.fillStyle = '#12171C'; ctx.fill(); ctx.strokeStyle = '#EDF0F2'; ctx.lineWidth = 1.6; ctx.stroke();
        ctx.fillStyle = '#EDF0F2'; ctx.font = '500 9.5px "IBM Plex Mono", monospace'; ctx.fillText(n.label, p.x, p.y + 3);
        continue;
      }
      if (n.kind === 'program') {
        ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
        ctx.fillStyle = hover ? '#2A333C' : '#1B2229'; ctx.fill();
        ctx.strokeStyle = 'rgba(237,240,242,0.7)'; ctx.lineWidth = 1.3; ctx.stroke();
        ctx.fillStyle = '#C5CDD5'; ctx.font = '500 10.5px "IBM Plex Mono", monospace';
        ctx.fillText(n.label, p.x, p.y - r - 7);
        continue;
      }
      const col = COLORS[n.st] || COLORS.conjecture;
      if (n.st === 'in_work') {
        ctx.beginPath(); ctx.arc(p.x, p.y, r + 3 + Math.sin(t * 4) * 2.5, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(232,188,92,0.45)'; ctx.lineWidth = 1.2; ctx.stroke();
      }
      ctx.beginPath(); ctx.arc(p.x, p.y, hover ? r + 2 : r, 0, Math.PI * 2);
      if (n.st === 'checked' || n.st === 'ml_stable' || n.st === 'ml_verified' || n.st === 'in_work') {
        ctx.fillStyle = col; ctx.fill();
      } else {
        ctx.fillStyle = '#12171C'; ctx.fill();
        ctx.strokeStyle = col; ctx.lineWidth = 1.4;
        if (n.st === 'refuted') ctx.setLineDash([2, 2]);
        ctx.stroke(); ctx.setLineDash([]);
      }
      ctx.fillStyle = n.st === 'refuted' ? 'rgba(197,205,213,0.5)' : '#DDE3E8';
      ctx.font = '400 10px "IBM Plex Mono", monospace';
      ctx.fillText(n.label, p.x, p.y + r + 13);
    }
    mapAnim = requestAnimationFrame(draw);
  }
  if (mapAnim) cancelAnimationFrame(mapAnim);
  mapAnim = requestAnimationFrame(draw);
}

function hitTest(clientX, clientY) {
  const wrap = $('map-wrap');
  const rect = wrap.getBoundingClientRect();
  const sx = clientX - rect.left, sy = clientY - rect.top;
  for (let i = mapNodes.length - 1; i >= 0; i--) {
    const n = mapNodes[i];
    if (n.kind === 'root') continue;
    const p = w2s(n.x, n.y, wrap.clientWidth, wrap.clientHeight);
    if (Math.hypot(sx - p.x, sy - p.y) <= Math.max(14, n.r * mapCam.zoom + 5)) return n;
  }
  return null;
}

function showMapTip(node, clientX, clientY) {
  const tip = $('map-tip');
  const wrap = $('map-wrap');
  if (!node) { tip.hidden = true; return; }
  const rect = wrap.getBoundingClientRect();
  let left = clientX - rect.left + 14, top = clientY - rect.top + 14;
  if (left + 240 > wrap.clientWidth) left = Math.max(8, left - 260);
  if (top + 90 > wrap.clientHeight) top = Math.max(8, top - 100);
  tip.style.left = left + 'px'; tip.style.top = top + 'px';
  if (node.kind === 'unit') {
    const u = node.unit;
    tip.innerHTML = `<div class="mono tiny muted">${escapeHtml(u.id)}</div>
      <div class="formula">${formulaHtml(u.formula)}</div>
      <div style="margin-top:4px">${tag(node.st)}</div>
      <div class="tiny muted" style="margin-top:4px">Click to inspect</div>`;
  } else {
    tip.innerHTML = `<div class="label">${escapeHtml(node.label)}</div><div class="small">${escapeHtml(node.sub || '')}</div>`;
  }
  tip.hidden = false;
}

function setupMapInput() {
  const wrap = $('map-wrap');
  const pointers = new Map();
  let drag = null;
  let pinch = null;

  wrap.addEventListener('pointerdown', e => {
    wrap.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) {
      drag = { moved: false, sx: e.clientX, sy: e.clientY, cx: mapCam.x, cy: mapCam.y };
    } else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, zoom: mapCam.zoom };
      if (drag) drag.moved = true;
    }
  });
  wrap.addEventListener('pointermove', e => {
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      mapCam.zoom = clamp(pinch.zoom * (Math.hypot(a.x - b.x, a.y - b.y) / pinch.dist), 0.4, 3);
      return;
    }
    if (drag && pointers.size === 1) {
      const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
      if (Math.hypot(dx, dy) > 5) drag.moved = true;
      if (drag.moved) { mapCam.x = drag.cx + dx / mapCam.zoom; mapCam.y = drag.cy + dy / mapCam.zoom; }
      return;
    }
    if (e.pointerType === 'mouse') {
      mapHovered = hitTest(e.clientX, e.clientY);
      wrap.style.cursor = mapHovered?.kind === 'unit' ? 'pointer' : 'grab';
      showMapTip(mapHovered, e.clientX, e.clientY);
    }
  });
  const end = e => {
    const wasTap = drag && !drag.moved && pointers.size === 1;
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (pointers.size === 0) {
      if (wasTap && e.type === 'pointerup') {
        const hit = hitTest(e.clientX, e.clientY);
        if (hit?.kind === 'unit') openInspector(hit.id);
      }
      drag = null;
    }
  };
  wrap.addEventListener('pointerup', end);
  wrap.addEventListener('pointercancel', end);
  wrap.addEventListener('pointerleave', e => {
    if (e.pointerType === 'mouse') { mapHovered = null; $('map-tip').hidden = true; }
  });
  let hintTimer = null;
  wrap.addEventListener('wheel', e => {
    if (!(e.ctrlKey || e.metaKey)) {
      const hint = $('map-hint');
      hint.style.opacity = '1';
      clearTimeout(hintTimer);
      hintTimer = setTimeout(() => { hint.style.opacity = '0'; }, 1200);
      return; // let the page scroll normally
    }
    e.preventDefault();
    mapZoom(e.deltaY < 0 ? 1.1 : 0.91);
  }, { passive: false });
}

// =========================================================================
// 9. INSPECTOR
// =========================================================================
function populateInspector(u) {
  const st = effectiveStatus(u);
  $('insp-id').textContent = u.id;
  $('insp-page').href = '#/c/' + encodeURIComponent(u.id);
  $('insp-status').innerHTML = tag(st) + (isLeaseExpired(u) ? ' <span class="tag tag-plain">lease expired</span>' : '');
  $('insp-formula').innerHTML = formulaHtml(u.formula);
  const prog = PROGRAM_BY_ID[u.program]?.id || u.program || '–';
  const src = u.source === 'gemini' ? 'proposed by a Gemini agent'
    : u.source === 'worker' ? 'proposed with a structure file (worker)' : 'proposed';
  $('insp-meta').textContent = `${u.spaceGroup || 'P1'} · ${safeNum(u.pressureGPa, 0)} GPa · ${prog} · ${src} for ${u.submittedBy || '@anon'}`;
  $('insp-tc').textContent = safeNum(u.predictedTcK) ? fmtNum(u.predictedTcK, 0, ' K') : '–';
  $('insp-ehull').textContent = u.eHullMeV != null ? fmtNum(u.eHullMeV, 0, ' meV') : '–';
  $('insp-lambda').textContent = safeNum(u.lambdaEP) ? safeNum(u.lambdaEP).toFixed(2) : '–';
  $('insp-imag').textContent = u.imaginaryModes != null ? fmtNum(u.imaginaryModes) : '–';
  $('insp-ai-label').textContent = hasAiNumbers(u)
    ? 'AI guesses or contributor numbers · not calculated'
    : 'AI guesses · none (proposed with a structure file)';
  populateMl(u);
  $('insp-rationale').textContent = u.rationale || 'No rationale given.';
  $('insp-log').textContent = u.refereeLog || 'Not screened yet.';
  $('insp-cif').textContent = u.cifData || 'No structure file given.';

  const mine = iHoldLease(u);
  const open = st === 'conjecture';
  let leaseText;
  if (!currentUser) leaseText = 'Not connected: you can look, but not lease or screen.';
  else if (mine) leaseText = `You hold this lease until ${new Date(leaseExpiryMs(u)).toLocaleTimeString()}. ${hasAiNumbers(u) ? 'Screen it or release it.' : 'It has no AI numbers to screen; submit numbers from the desk console, or release it.'}`;
  else if (st === 'in_work') leaseText = `Leased by ${u.leasedBy || 'someone'} until ${new Date(leaseExpiryMs(u)).toLocaleTimeString()}${hasMl(u) ? ' for Stage 2 (second-model re-check)' : ''}.`;
  else if (open) leaseText = 'Open. Lease it to screen it (leases last 15 minutes).';
  else if (st === 'ml_stable') leaseText = 'Stage 1 done: stable on the ML screen. Tc is not computed yet. Waiting for Stage 2: a re-check by a different volunteer worker with a second ML model.';
  else if (st === 'ml_metastable') leaseText = 'Stage 1 done: metastable on the ML screen (slightly above the energy floor, like some materials that have been made). Tc is not computed.';
  else if (st === 'ml_uncertain') leaseText = "Stage 1 done: uncertain. The ML number is close to the limit and the model's known error is too large to call it either way (not refuted, not stable). It needs a DFT check. Tc is not computed.";
  else if (st === 'ml_verified') leaseText = 'Two ML models agree it could be stable (not DFT; not a superconductivity result). The two models learned from overlapping data, so this is not independent proof. Tc is not computed. ' + (u.dftStage3 ? `Stage 3 (DFT energies): ${(STAGE3_LABEL[u.dftStage3.status] || 'unknown').toLowerCase()}.` : 'The next step is a DFT energy check (Stage 3, experimental).');
  else if (st === 'disputed') leaseText = 'Disputed: the second-model ML re-check did not agree with Stage 1. See the Stage 2 block for the reason. Nothing is deleted; both results are kept.';
  else if (st === 'checked') leaseText = 'AI-screened only. A volunteer worker can lease it to compute it for real (Stage 1).';
  else leaseText = 'Already screened. Final verdicts cannot be changed from the site.';
  $('insp-lease').textContent = leaseText;
  $('btn-lease').hidden = !open;
  // "Screen against criteria" re-uses the stored AI numbers; a worker proposal has none to screen.
  $('btn-screen').hidden = !mine || !hasAiNumbers(u);
  $('btn-release').hidden = !mine;
  $('btn-lease').disabled = !currentUser;
}

// Stage 1 (ML) block of the inspector. All text from the database is escaped / set as textContent.
function populateMl(u) {
  const box = $('insp-ml');
  const skip = $('insp-ml-skip');
  const p = u.mlStage1;
  if (!hasMl(u) || typeof p !== 'object') {
    box.hidden = true;
    if (u.mlSkip && u.mlSkip.reason) {
      skip.textContent = `A Stage 1 worker could not run on this candidate: ${u.mlSkip.reason}.`;
      skip.hidden = false;
    } else {
      skip.hidden = true;
    }
    return;
  }
  skip.hidden = true;
  box.hidden = false;
  $('insp-ml-ehull').textContent = fmtNum(u.mlEHullMeV, 1, ' meV');
  $('insp-ml-imag').textContent = fmtNum(u.mlImaginaryModes);
  const pass = stage1Pass(u);
  $('insp-ml-verdict').textContent = pass ? 'Stable (ML)' : (u.status === 'ml_metastable' ? 'Metastable (ML)' : u.status === 'ml_uncertain' ? "Uncertain (ML): models can't tell" : 'Unstable (ML)');
  const rows = [
    ['Label', p.label || ML_LABEL],
    ['Model', [p.model, p.modelVersion].filter(Boolean).join(' · ')],
    ['Hardware', p.device],
    ['Relaxed', p.relaxedFormula ? `${p.relaxedFormula} ${p.relaxedSpaceGroup || ''} at 0 GPa, volume ${fmtNum(p.volumeChangePct, 1)}%` : ''],
    ['Hull', `${fmtNum(p.nRefPhases)} reference phases, same model${p.refSource ? ' · ' + p.refSource : ''}` +
             (p.hullDistMeV != null ? ` · signed distance ${fmtNum(p.hullDistMeV, 1)} meV/atom` : '')],
    ['Phonons', `supercell ${p.supercell || '–'}, q-mesh ${p.qMesh || '–'}, imaginary if below −${fmtNum(p.imagTolTHz, 1)} THz` +
                (p.minFreqTHz != null ? `, lowest ${fmtNum(p.minFreqTHz, 2)} THz` : '')],
    ['Gate 1 kinetics', p.gate1Kinetics || ''],
    ['P(DFT E_hull ≤ 50 meV)', p.pStable != null ? `${Math.round(safeNum(p.pStable) * 100)}% (calibrated estimate, not DFT)` : ''],
    ['Tc', 'not computed in Stage 1'],
    ['Runtime', p.runtimeS != null ? `${fmtNum(p.runtimeS)} s` : ''],
    ['Worker', `${p.workerHandle || ''} ${p.workerVersion ? 'v' + p.workerVersion : ''}`.trim()],
    ['Finished', p.completedAt ? new Date(tsMillis(p.completedAt)).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : ''],
    ['CIF sha256', p.cifSha256],
    ['Packages', p.packages],
  ].filter(([, v]) => v);
  $('insp-ml-prov').innerHTML = rows.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join('');
  populateMl2(u);
}

// Stage 2 (second-model ML re-check) block. Stage 1 above is shown unchanged.
function populateMl2(u) {
  const box = $('insp-ml2');
  if (!box) return;
  const skip = $('insp-ml2-skip');
  const m = u.mlStage2;
  if (!m || typeof m !== 'object') {
    box.hidden = true;
    if (u.mlStage2Skip && u.mlStage2Skip.reason) {
      skip.textContent = `A Stage 2 worker could not re-check this candidate: ${u.mlStage2Skip.reason}.`;
      skip.hidden = false;
    } else {
      skip.hidden = true;
    }
    return;
  }
  skip.hidden = true;
  box.hidden = false;
  const pass2 = safeNum(m.eHullMeV, 999) <= 50 && safeNum(m.imaginaryModes, 1) === 0;
  const verified = u.status === 'ml_verified';
  $('insp-ml2-ehull').textContent = fmtNum(m.eHullMeV, 1, ' meV');
  $('insp-ml2-imag').textContent = fmtNum(m.imaginaryModes);
  $('insp-ml2-delta').textContent = (safeNum(m.deltaEHullMeV, 0) >= 0 ? '+' : '') + fmtNum(m.deltaEHullMeV, 1, ' meV');
  $('insp-ml2-verdict').textContent = verified ? 'Two ML models agree it could be stable (not DFT; not a superconductivity result)' : 'Disputed';
  $('insp-ml2-reason').textContent = verified ? '' : (m.disputeReason || (pass2 ? 'Stage 1 could not be reproduced.' : 'The second model finds it unstable.'));
  $('insp-ml2-reason').hidden = verified;
  const repro = m.reproEHullMeV == null
    ? 'could not be re-run'
    : `E_hull ${fmtNum(m.reproEHullMeV, 1)} meV/atom, ${fmtNum(m.reproImaginaryModes)} imaginary modes`;
  const rows = [
    ['Label', m.label || ML_LABEL],
    ['Second model', [m.model, m.modelVersion].filter(Boolean).join(' · ')],
    ['Hardware', m.device],
    ['Relaxed', m.relaxedSpaceGroup ? `${m.relaxedSpaceGroup} at 0 GPa, volume ${fmtNum(m.volumeChangePct, 1)}%, start moved by up to ${fmtNum(m.perturbAmpA, 3)} Å (seed ${m.perturbSeed})` : ''],
    ['Hull', `${fmtNum(m.nRefPhases)} reference phases relaxed with the second model${m.refSource ? ' · ' + m.refSource : ''}` +
             (m.hullDistMeV != null ? ` · signed distance ${fmtNum(m.hullDistMeV, 1)} meV/atom` : '')],
    ['Hull confidence', m.hullConfidence],
    ['Phonons', `supercell ${m.supercell || '–'}, q-mesh ${m.qMesh || '–'}, displacement ${fmtNum(m.phononDispA, 3)} Å, imaginary if below −${fmtNum(m.imagTolTHz, 1)} THz` +
                (m.minFreqTHz != null ? `, lowest ${fmtNum(m.minFreqTHz, 2)} THz` : '')],
    ['Stage 1 re-run', `${m.reproModel || 'MACE'}: ${repro} → ${m.reproOk ? 'reproduces Stage 1' : 'does NOT reproduce Stage 1'}`],
    ['Difference', `E_hull ${fmtNum(m.deltaEHullMeV, 1)} meV/atom, imaginary modes ${fmtNum(m.deltaImaginaryModes)} (Stage 2 minus Stage 1)`],
    ['Tc', 'not computed in Stage 2'],
    ['Runtime', m.runtimeS != null ? `${fmtNum(m.runtimeS)} s` : ''],
    ['Worker', `${m.workerHandle || ''} ${m.workerVersion ? 'v' + m.workerVersion : ''}`.trim()],
    ['Finished', m.completedAt ? new Date(tsMillis(m.completedAt)).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : ''],
    ['Packages', m.packages],
  ].filter(([, v]) => v);
  $('insp-ml2-prov').innerHTML = rows.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join('');
}

let _lastInspectorTrigger = null;
function openInspector(unitId) {
  const u = state.units.find(x => x.id === unitId);
  if (!u) { location.hash = '#/c/' + encodeURIComponent(unitId); return; }
  _lastInspectorTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  state.activeUnitId = unitId;
  populateInspector(u);
  $('scrim').hidden = false;
  const d = $('drawer');
  d.inert = false;
  d.classList.add('open');
  d.setAttribute('aria-hidden', 'false');
  d.querySelector('.icon-btn').focus();
}
function closeInspector() {
  if (!state.activeUnitId) return;
  state.activeUnitId = null;
  $('scrim').hidden = true;
  const d = $('drawer');
  d.classList.remove('open');
  d.setAttribute('aria-hidden', 'true');
  d.inert = true;
  if (_lastInspectorTrigger && _lastInspectorTrigger.isConnected) _lastInspectorTrigger.focus();
  _lastInspectorTrigger = null;
}

async function inspectorAction(kind) {
  if (busy.inspector || !currentUser || !state.activeUnitId) return;
  const u = state.units.find(x => x.id === state.activeUnitId);
  if (!u) return;
  busy.inspector = true;
  try {
    if (kind === 'lease') {
      await takeLease(u.id);
      await postFeed(u.id, `Leased ${u.formula} to screen it.`);
      showToast('Leased for 15 minutes.');
    } else if (kind === 'release') {
      if (!iHoldLease(u)) throw new Error('You do not hold this lease.');
      await releaseLease(u.id);
      showToast('Lease released.');
    } else if (kind === 'screen') {
      if (!iHoldLease(u)) throw new Error('Lease it first (or your lease expired).');
      if (!hasAiNumbers(u)) throw new Error('This candidate has no stored numbers to screen.');
      const nums = cleanNumbers(u);
      const log = screenLog(userHandle, nums.eHullMeV, nums.imaginaryModes, nums.predictedTcK, 'the numbers already stored with this candidate');
      const v = await submitScreen(u.id, nums, log);
      if (!v.passed) await archiveToGraveyard(u.id, u.formula, v.stage, `${v.stage}. E_hull = ${nums.eHullMeV} meV/atom, imaginary modes = ${nums.imaginaryModes}. Screened on stored numbers; not a calculation.`);
      await awardPoints(v.passed ? 35 : 15, 1, 0, u.program);
      await postFeed(u.id, v.passed ? `${u.formula} passed AI screening (unverified).` : `${u.formula} refuted on screening and archived.`);
      showToast(v.passed ? 'Passed the screen: AI-screened, unverified.' : 'Refuted and archived.');
    }
  } catch (err) {
    showToast(err?.code === 'taken' || err?.code === 'gone' ? err.message : 'Could not do that: ' + errText(err));
  } finally {
    busy.inspector = false;
  }
}

// =========================================================================
// 10. DESK CONSOLE (in-browser simulation of the planned HTTP API)
// =========================================================================
function consoleOut(obj) {
  $('api-response').textContent = JSON.stringify(obj, null, 2);
  $('console-lease').textContent = state.consoleLease ? `Lease ${state.consoleLease.unitId}` : 'No active lease';
}
function deskGuard() {
  if (!currentUser || !db) { consoleOut({ ok: false, error: 'not_connected', message: 'Not connected to the shared database.' }); return false; }
  return true;
}

async function deskAction(kind) {
  if (busy.desk || !deskGuard()) return;
  if (kind !== 'next' && !state.consoleLease) {
    consoleOut({ ok: false, error: 'no_active_lease', message: 'Run GET /desk/next first.' });
    return;
  }
  busy.desk = true;
  try {
    if (kind === 'next') {
      if (state.consoleLease) {
        consoleOut({ ok: false, error: 'already_leased', message: 'Submit or release your current lease first.', unitId: state.consoleLease.unitId });
        return;
      }
      const prog = $('api-program').value;
      const candidates = state.units.filter(u => effectiveStatus(u) === 'conjecture' && (prog === 'all' || u.program === prog));
      if (!candidates.length) {
        consoleOut({ ok: false, error: 'no_open_conjectures', message: 'Nothing open right now. Run an agent with "Only propose" ticked to create one.' });
        return;
      }
      let leased = null;
      for (const u of candidates.slice(0, 3)) {
        try { const leaseId = await takeLease(u.id); leased = { unitId: u.id, leaseId, program: u.program, formula: u.formula }; break; }
        catch (err) { if (err?.code !== 'taken') throw err; }
      }
      if (!leased) { consoleOut({ ok: false, error: 'race_lost', message: 'Someone else leased those first. Try again.' }); return; }
      state.consoleLease = leased;
      await postFeed(leased.unitId, `Leased ${leased.formula} from the desk console.`);
      consoleOut({ ok: true, endpoint: 'GET /desk/next', ...leased, leaseMinutes: 15 });
    } else if (kind === 'beat') {
      await updateDoc(pubDoc('candidates', state.consoleLease.unitId), { leasedAt: serverTimestamp() });
      consoleOut({ ok: true, endpoint: 'POST /desk/beat', unitId: state.consoleLease.unitId, extendedUntil: new Date(Date.now() + LEASE_MS).toISOString() });
    } else if (kind === 'release') {
      const { unitId } = state.consoleLease;
      await releaseLease(unitId);
      state.consoleLease = null;
      consoleOut({ ok: true, endpoint: 'POST /desk/release', unitId });
    } else if (kind === 'submit') {
      let body;
      try { body = JSON.parse($('api-payload').value); }
      catch (e) { consoleOut({ ok: false, error: 'invalid_json', message: 'The payload is not valid JSON: ' + e.message }); return; }
      if (typeof body !== 'object' || body === null) { consoleOut({ ok: false, error: 'invalid_json', message: 'The payload must be a JSON object.' }); return; }
      const missing = ['eHullMeV', 'imaginaryModes', 'predictedTcK'].filter(k => !Number.isFinite(Number(body[k])) || body[k] === null || body[k] === '');
      if (missing.length) { consoleOut({ ok: false, error: 'missing_fields', message: 'These must be numbers: ' + missing.join(', ') }); return; }
      const nums = cleanNumbers(body);
      const notes = String(body.notes || '').slice(0, 300);
      const log = screenLog(userHandle, nums.eHullMeV, nums.imaginaryModes, nums.predictedTcK, 'numbers typed into the desk console') + (notes ? `\nContributor notes: ${notes}` : '');
      const { unitId, program, formula } = state.consoleLease;
      const v = await submitScreen(unitId, nums, log);
      if (!v.passed) await archiveToGraveyard(unitId, formula, v.stage, `${v.stage}. E_hull = ${nums.eHullMeV} meV/atom, imaginary modes = ${nums.imaginaryModes}. Numbers entered by a contributor; not checked here.`);
      const pts = v.passed ? 40 : 15;
      await awardPoints(pts, 1, 0, program);
      await postFeed(unitId, v.passed ? `${formula}: contributor numbers pass the screen (unverified).` : `${formula}: refuted on contributor numbers, archived.`);
      state.consoleLease = null;
      consoleOut({ ok: true, endpoint: 'POST /desk/submit', unitId, verdict: STATUS_LABEL[v.status], note: 'Unverified: nothing was calculated here.', pointsAwarded: pts });
    }
  } catch (err) {
    const code = err?.code || '';
    if (code === 'permission-denied' && state.consoleLease) {
      consoleOut({ ok: false, error: 'lease_lost', message: 'The database refused this. Your lease has probably expired; run GET /desk/next again.' });
      state.consoleLease = null;
    } else {
      consoleOut({ ok: false, error: code || 'error', message: errText(err) });
    }
  } finally {
    busy.desk = false;
  }
}

// =========================================================================
// 11. GEMINI AGENT (bring your own key; the key is never stored)
// =========================================================================
function logAgent(msg, dim = false) {
  const term = $('agent-terminal');
  const div = document.createElement('div');
  if (dim) div.className = 'dim';
  div.textContent = msg;
  term.appendChild(div);
  term.scrollTop = term.scrollHeight;
}

async function callGemini(prompt, apiKey) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
  const payload = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          formula: { type: 'STRING' }, spaceGroup: { type: 'STRING' },
          stabilizationPathway: { type: 'STRING', enum: ['ambient_eq', 'pqp_10_20gpa', 'epitaxial', 'encapsulated'] },
          synthesisPressureGPa: { type: 'NUMBER' },
          precursorMorphology: { type: 'STRING' },
          quenchOrStrainProtocol: { type: 'STRING' },
          falsifiableLabSignature: { type: 'STRING' },
          rationale: { type: 'STRING' },
        },
        required: ['formula', 'spaceGroup', 'stabilizationPathway', 'synthesisPressureGPa',
                   'precursorMorphology', 'quenchOrStrainProtocol', 'falsifiableLabSignature', 'rationale'],
      },
    },
  };
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify(payload),
      });
    } catch (e) {
      if (attempt === maxAttempts) throw new Error('Could not reach Gemini (network error).');
      logAgent(`  network error, retrying (${attempt}/${maxAttempts - 1})…`, true);
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    if (res.ok) {
      const data = await res.json();
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!text) throw new Error('Gemini returned no answer (it may have been blocked by a safety filter).');
      try { return JSON.parse(text); } catch (_) { throw new Error('Gemini returned something that is not valid JSON.'); }
    }
    let detail = '';
    try { detail = (await res.json())?.error?.message || ''; } catch (_) {}
    if (res.status >= 400 && res.status < 500) {
      let hint = '';
      if (res.status === 400 || res.status === 401 || res.status === 403) hint = ' Check that the key is correct and has the Gemini API enabled.';
      if (res.status === 404) hint = ` The model "${GEMINI_MODEL}" may not be available to this key.`;
      if (res.status === 429) hint = ' Your key hit its rate limit or quota. Wait a little and try again.';
      throw new Error(`Gemini refused the request (HTTP ${res.status}).${hint}${detail ? ' Details: ' + detail.slice(0, 200) : ''}`);
    }
    if (attempt === maxAttempts) throw new Error(`Gemini server error (HTTP ${res.status}). Try again later.`);
    logAgent(`  Gemini server error ${res.status}, retrying (${attempt}/${maxAttempts - 1})…`, true);
    await sleep(1000 * 2 ** attempt);
  }
  throw new Error('Gemini request failed.');
}

async function createCandidate(fields) {
  const prog = PROGRAM_BY_ID[fields.program];
  for (let i = 0; i < 3; i++) {
    const unitId = `SC-${prog.prefix}-${randomToken(8)}`;
    const ref = pubDoc('candidates', unitId);
    try {
      await runTransaction(db, async tx => {
        const snap = await tx.get(ref);
        if (snap.exists()) throw Object.assign(new Error('id taken'), { code: 'id-collision' });
        tx.set(pubDoc('throttle', currentUser.uid + '_c'), { at: serverTimestamp(), ref: unitId });   // one a minute, see firestore.rules
        tx.set(ref, { ...fields, createdAt: serverTimestamp() });
      });
      return unitId;
    } catch (err) {
      if (err?.code === 'permission-denied') throw new Error('The database refused it. You can add one candidate a minute; if you waited, submissions may be paused.');
      if (err?.code !== 'id-collision') throw err;
    }
  }
  throw new Error('Could not find a free ID; try again.');
}

async function runAgent() {
  if (busy.agent) return;
  if (!currentUser || !db) { logAgent('[Error] Not connected to the shared database, so nothing can be saved.'); return; }
  const apiKey = $('agent-key').value.trim();
  if (!apiKey) { logAgent('[Error] Paste your Gemini API key first (free from aistudio.google.com).'); return; }
  const program = $('agent-program').value;
  busy.agent = true;
  const btn = $('btn-run-agent');
  const status = $('agent-status');
  btn.disabled = true;
  $('agent-terminal').innerHTML = '';
  status.textContent = 'Running…';
  try {
    logAgent(`$ agent --handle ${userHandle} --program ${program} --theory-first`);
    logAgent('[1/4] Asking Gemini for a grounded, falsifiable hypothesis (no invented numbers or CIFs)…');
    const prompt = `You are a cross-disciplinary solid-state physicist in OpenLab Tc=300K. Research program: "${PROGRAM_BY_ID[program].name}". Propose ONE theoretically sound ambient-pressure (or 10-20 GPa pressure-quenchable) superconductor hypothesis (not MgB2, not LK-99, not an undoped insulator-sandwich trap like Mg2IrH6). RULES: NEVER invent Tc, E_hull, lambda, imaginary mode counts, or atomic coordinates—volunteer compute workers calculate those. Specify: formula, expected spaceGroup, stabilizationPathway (ambient_eq, pqp_10_20gpa, epitaxial, or encapsulated), synthesisPressureGPa (0-20), precursorMorphology (e.g. co-deposited thin film, PLD superlattice), quenchOrStrainProtocol, one falsifiableLabSignature, and a concise 2-sentence physical rationale.`;
    const cand = await callGemini(prompt, apiKey);
    const formula = String(cand.formula || '').replace(/\s+/g, '').slice(0, 60) || 'Unknown';
    const spaceGroup = String(cand.spaceGroup || '').slice(0, 24);
    const pathway = String(cand.stabilizationPathway || 'ambient_eq');
    const pSynth = Math.min(25, Math.max(0, Number(cand.synthesisPressureGPa) || 0));
    const synthSummary = `[${pathway}, P_synth=${pSynth} GPa] Precursor: ${String(cand.precursorMorphology || '').slice(0, 120)}. Protocol: ${String(cand.quenchOrStrainProtocol || '').slice(0, 120)}. Signature: ${String(cand.falsifiableLabSignature || '').slice(0, 120)}.`;
    const rationale = `${String(cand.rationale || '').trim()} ${synthSummary}`.slice(0, 600);
    logAgent(`[2/4] Proposed ${formula} (${spaceGroup || 'prototype TBD'}) via ${pathway} (P_synth=${pSynth} GPa). No numbers invented.`);

    const base = {
      formula, spaceGroup, program, pressureGPa: 0,
      eHullMeV: null, imaginaryModes: null, predictedTcK: null, lambdaEP: null,
      rationale, cifData: '', refereeLog: '', submittedBy: userHandle, ownerUid: currentUser.uid, source: 'gemini',
    };
    const unitId = await createCandidate({ ...base, status: 'conjecture', leasedBy: null, leaseUid: null, leaseId: null, leasedAt: null });
    logAgent(`[3/4] Saved ${unitId} as an open conjecture. It needs a crystal structure before a worker can check it.`);
    await awardPoints(10, 0, 1, program);
    await postFeed(unitId, `Proposed ${formula} (${pathway}) as an open conjecture (no structure yet, not checked).`);
    logAgent('[4/4] Done. +10 points.');
    status.textContent = `${unitId} · conjecture`;
    showToast(`${unitId} saved as a conjecture.`);
  } catch (err) {
    logAgent('[Error] ' + (err?.code ? errText(err) : err.message));
    status.textContent = 'Error';
  } finally {
    busy.agent = false;
    btn.disabled = false;
  }
}

// =========================================================================
// 12. UI: tabs, dialogs, toast, clipboard, events
// =========================================================================
const TABS = ['overview', 'map', 'programs', 'board', 'results', 'methods', 'contributors', 'contribute', 'donate'];
const TAB_ALIAS = { graveyard: 'results', connect: 'contribute' };
const TAB_TITLE = {
  overview: '', map: 'Live map', programs: 'Programs', board: 'Board', results: 'Results and negative results',
  methods: 'Methods', contributors: 'Contributors', contribute: 'Contribute', donate: 'Support',
};
const BASE_TITLE = document.title;
const route = { kind: 'tab', tab: 'overview', id: null };

// Hash routes: '#methods' (a page), '#/c/{id}' (a candidate page).
function routeFromHash() {
  const h = decodeURIComponent(location.hash.slice(1));
  if (h.startsWith('/c/')) return showCandidateRoute(h.slice(3));
  if (h && document.getElementById(h) && !TABS.includes(h) && !TAB_ALIAS[h]) {
    // An in-page anchor (for example a Methods section): show its page, then scroll to it.
    const view = document.getElementById(h).closest('.tab-view');
    if (view) { switchTab(view.id.replace('view-', ''), { push: false, keepScroll: true }); scrollToAnchor(h); return; }
  }
  switchTab(h || 'overview', { push: false });
}

function showView(viewId) {
  document.querySelectorAll('.tab-view').forEach(v => { v.hidden = v.id !== viewId; });
}

function switchTab(tabId, { push = true, keepScroll = false } = {}) {
  tabId = TAB_ALIAS[tabId] || tabId;
  if (!TABS.includes(tabId)) tabId = 'overview';
  currentTab = tabId;
  route.kind = 'tab'; route.tab = tabId; route.id = null;
  closeInspector();
  showView('view-' + tabId);
  document.querySelectorAll('.nav-link[data-tab]').forEach(b => {
    if (b.dataset.tab === tabId) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  setMenu(false);
  document.title = TAB_TITLE[tabId] ? `${TAB_TITLE[tabId]} · OpenLab · Tc = 300 K` : BASE_TITLE;
  if (push && location.hash !== '#' + tabId) history.replaceState(null, '', '#' + tabId);
  if (tabId === 'map') { rebuildMapGraph(); startMapLoop(); }
  if (!keepScroll) window.scrollTo({ top: 0 });
}

function scrollToAnchor(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.scrollIntoView({ block: 'start' });
  if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
  el.focus({ preventScroll: true });
}

// ---------------------------------------------------------------------------
// Candidate page (#/c/{id}): shareable, read-only. Pending agent ideas are shown here only.
// ---------------------------------------------------------------------------
let cand = { id: null, unit: null, missing: false, error: '', reviews: null, claims: {}, status: 'idle' };

function showCandidateRoute(id) {
  id = String(id || '').trim().slice(0, 64);
  route.kind = 'candidate'; route.id = id;
  closeInspector();
  setMenu(false);
  showView('view-candidate');
  document.querySelectorAll('.nav-link[data-tab]').forEach(b => b.removeAttribute('aria-current'));
  if (cand.id !== id) cand = { id, unit: null, missing: false, error: '', reviews: null, claims: {}, status: 'idle' };
  renderCandidatePage();
  loadCandidate();
  window.scrollTo({ top: 0 });
}

function claimDocId(claimId) { return String(claimId).replace(/\//g, '~').replace(/#/g, '_'); }
function arxivUrl(claimId) {
  const paper = String(claimId).split('#')[0];
  if (paper.startsWith('nature-')) return 'https://www.nature.com/articles/' + encodeURI(paper.slice(7));
  return 'https://arxiv.org/abs/' + encodeURI(paper);
}

async function loadCandidate() {
  if (!db || !currentUser || cand.status !== 'idle' || !cand.id) return;
  const id = cand.id;
  cand.status = 'loading';
  try {
    const known = state.allUnits.find(x => x.id === id);
    if (known) cand.unit = known;
    else {
      const snap = await getDoc(pubDoc('candidates', id));
      if (cand.id !== id) return;
      if (snap.exists()) cand.unit = { id, ...snap.data({ serverTimestamps: 'estimate' }) };
      else cand.missing = true;
    }
  } catch (err) {
    if (cand.id !== id) return;
    cand.error = errText(err);
  }
  if (cand.unit) {
    try {
      const rs = await getDocs(query(pubCol('reviews'), where('candidateId', '==', id), limit(50)));
      cand.reviews = rs.docs.map(d => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }))
        .sort((a, b) => tsMillis(a.createdAt) - tsMillis(b.createdAt));
    } catch (err) {
      console.warn('Reviews not loaded:', err);
      cand.reviews = [];
    }
    const cites = Array.isArray(cand.unit.citations) ? cand.unit.citations.slice(0, 8) : [];
    const got = await Promise.allSettled(cites.map(c => getDoc(pubDoc('atlas', claimDocId(c)))));
    got.forEach((r, i) => { if (r.status === 'fulfilled' && r.value.exists()) cand.claims[cites[i]] = r.value.data(); });
  }
  if (cand.id !== id) return;
  cand.status = 'done';
  if (route.kind === 'candidate') renderCandidatePage();
}

function provRows(rows) {
  return rows.filter(([, v]) => v).map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join('');
}
function utcStamp(ts) {
  const ms = tsMillis(ts);
  return ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '';
}

function stage1Html(u) {
  const p = u.mlStage1;
  if (!hasMl(u) || typeof p !== 'object') {
    const why = u.mlSkip && u.mlSkip.reason ? `A Stage 1 worker could not run: ${escapeHtml(u.mlSkip.reason)}.`
      : u.cifData ? 'Waiting for a volunteer worker to run Stage 1.' : 'No crystal structure yet, so Stage 1 cannot run. We do not invent structures.';
    return `<p class="small muted" style="margin-top:8px">${why}</p>`;
  }
  const pass = stage1Pass(u);
  const verdict = pass ? 'Stable (ML)' : (u.status === 'ml_metastable' ? 'Metastable (ML)' : u.status === 'ml_uncertain' ? "Uncertain (ML): models can't tell" : 'Unstable (ML)');
  return `
    <div class="metrics">
      <div><span class="label">E<sub>hull</sub></span><div class="v">${escapeHtml(fmtNum(u.mlEHullMeV, 1, ' meV'))}</div></div>
      <div><span class="label">Imag. modes</span><div class="v">${escapeHtml(fmtNum(u.mlImaginaryModes))}</div></div>
      <div><span class="label">T<sub>c</sub></span><div class="v small">not computed</div></div>
      <div><span class="label">Verdict</span><div class="v small">${escapeHtml(verdict)}</div></div>
    </div>
    <dl class="prov">${provRows([
      ['Model', [p.model, p.modelVersion].filter(Boolean).join(' · ')],
      ['Hardware', p.device],
      ['Relaxed', p.relaxedFormula ? `${p.relaxedFormula} ${p.relaxedSpaceGroup || ''} at 0 GPa, volume ${fmtNum(p.volumeChangePct, 1)}%` : ''],
      ['Hull', `${fmtNum(p.nRefPhases)} reference phases, same model${p.refSource ? ' · ' + p.refSource : ''}` + (p.hullDistMeV != null ? ` · signed distance ${fmtNum(p.hullDistMeV, 1)} meV/atom` : '')],
      ['P(DFT E_hull ≤ 50 meV)', p.pStable != null ? `${Math.round(safeNum(p.pStable) * 100)}% (calibrated estimate, not DFT)` : ''],
      ['Hull confidence', p.hullConfidence],
      ['Phonons', `supercell ${p.supercell || '–'}, q-mesh ${p.qMesh || '–'}, imaginary if below −${fmtNum(p.imagTolTHz, 1)} THz` + (p.minFreqTHz != null ? `, lowest ${fmtNum(p.minFreqTHz, 2)} THz` : '')],
      ['Gate 1 kinetics', p.gate1Kinetics || ''],
      ['Runtime', p.runtimeS != null ? `${fmtNum(p.runtimeS)} s` : ''],
      ['Worker', `${p.workerHandle || ''} ${p.workerVersion ? 'v' + p.workerVersion : ''}`.trim()],
      ['Finished', utcStamp(p.completedAt)],
      ['CIF sha256', p.cifSha256],
      ['Packages', p.packages],
    ])}</dl>`;
}

function stage2Html(u) {
  const m = u.mlStage2;
  if (!m || typeof m !== 'object') {
    if (u.mlStage2Skip && u.mlStage2Skip.reason) return `<p class="small muted" style="margin-top:8px">A Stage 2 worker could not re-check this candidate: ${escapeHtml(u.mlStage2Skip.reason)}.</p>`;
    return `<p class="small muted" style="margin-top:8px">${hasMl(u) ? 'Not re-checked yet by a second model.' : 'Runs after Stage 1.'}</p>`;
  }
  const verified = u.status === 'ml_verified';
  const pass2 = safeNum(m.eHullMeV, 999) <= 50 && safeNum(m.imaginaryModes, 1) === 0;
  const reason = verified ? '' : (m.disputeReason || (pass2 ? 'Stage 1 could not be reproduced.' : 'The second model finds it unstable.'));
  const repro = m.reproEHullMeV == null ? 'could not be re-run'
    : `E_hull ${fmtNum(m.reproEHullMeV, 1)} meV/atom, ${fmtNum(m.reproImaginaryModes)} imaginary modes`;
  return `
    <div class="metrics">
      <div><span class="label">E<sub>hull</sub> (2nd model)</span><div class="v">${escapeHtml(fmtNum(m.eHullMeV, 1, ' meV'))}</div></div>
      <div><span class="label">Imag. modes</span><div class="v">${escapeHtml(fmtNum(m.imaginaryModes))}</div></div>
      <div><span class="label">vs Stage 1</span><div class="v small">${escapeHtml((safeNum(m.deltaEHullMeV, 0) >= 0 ? '+' : '') + fmtNum(m.deltaEHullMeV, 1, ' meV'))}</div></div>
      <div><span class="label">Verdict</span><div class="v small">${verified ? 'Agrees (not DFT)' : 'Disputed'}</div></div>
    </div>
    ${reason ? `<p class="small" style="margin-top:10px"><strong>Why disputed:</strong> ${escapeHtml(reason)}</p>` : ''}
    <dl class="prov">${provRows([
      ['Second model', [m.model, m.modelVersion].filter(Boolean).join(' · ')],
      ['Hardware', m.device],
      ['Relaxed', m.relaxedSpaceGroup ? `${m.relaxedSpaceGroup} at 0 GPa, volume ${fmtNum(m.volumeChangePct, 1)}%, start moved by up to ${fmtNum(m.perturbAmpA, 3)} Å (seed ${m.perturbSeed})` : ''],
      ['Hull', `${fmtNum(m.nRefPhases)} reference phases relaxed with the second model${m.refSource ? ' · ' + m.refSource : ''}`],
      ['Hull confidence', m.hullConfidence],
      ['Phonons', `supercell ${m.supercell || '–'}, q-mesh ${m.qMesh || '–'}, imaginary if below −${fmtNum(m.imagTolTHz, 1)} THz` + (m.minFreqTHz != null ? `, lowest ${fmtNum(m.minFreqTHz, 2)} THz` : '')],
      ['Stage 1 re-run', `${m.reproModel || 'MACE'}: ${repro} → ${m.reproOk ? 'reproduces Stage 1' : 'does NOT reproduce Stage 1'}`],
      ['Runtime', m.runtimeS != null ? `${fmtNum(m.runtimeS)} s` : ''],
      ['Worker', `${m.workerHandle || ''} ${m.workerVersion ? 'v' + m.workerVersion : ''}`.trim()],
      ['Finished', utcStamp(m.completedAt)],
      ['Packages', m.packages],
    ])}</dl>`;
}

const STAGE3_LABEL = { dft_supported: 'Supported by DFT energy', dft_uncertain: 'Too close to call', dft_refuted: 'Not supported by DFT energy' };
function stage3Html(u) {
  const m = u.dftStage3;
  if (!m || typeof m !== 'object') return '<p class="small muted" style="margin-top:8px">Not checked yet. Only metal hydrides without magnetic elements can be checked so far.</p>';
  return `
    <div class="metrics">
      <div><span class="label">E<sub>hull</sub> (DFT)</span><div class="v">${escapeHtml(fmtNum(m.eHullMeV, 1, ' meV'))}</div></div>
      <div><span class="label">Limit</span><div class="v small">50 meV, ± 5</div></div>
      <div><span class="label">Verdict</span><div class="v small">${escapeHtml(STAGE3_LABEL[m.status] || 'Unknown')}</div></div>
    </div>
    <p class="small" style="margin-top:10px">DFT energies at the crystal shapes found by the ML model. Vibrations were not checked with DFT, and this says nothing about superconductivity.</p>
    <dl class="prov">${provRows([
      ['Breaks into', m.breaksInto],
      ['Energies', `${fmtNum(m.nPhases)} phases, each computed by at least two volunteer identities that agree within 1 meV/atom`],
      ['Settings', m.settings],
      ['Worker', `${m.workerHandle || ''} ${m.workerVersion ? 'v' + m.workerVersion : ''}`.trim()],
      ['Finished', utcStamp(m.completedAt)],
    ])}</dl>`;
}

function citationsHtml(u) {
  const cites = Array.isArray(u.citations) ? u.citations.slice(0, 8) : [];
  if (!cites.length) return `<p class="small muted" style="margin-top:8px">No atlas citations recorded for this candidate.</p>`;
  return `<ul class="cite-list">${cites.map(c => {
    const k = cand.claims[c];
    const extra = k ? `<span class="muted"> · ${escapeHtml(k.material || '')}${k.tcMaxK != null ? ' · T<sub>c</sub> ' + escapeHtml(fmtNum(k.tcMaxK)) + ' K' : ''}${k.pressureGPa != null ? ' at ' + escapeHtml(fmtNum(k.pressureGPa)) + ' GPa' : ''}</span>${k.quote ? `<span class="q">“${escapeHtml(k.quote)}”</span>` : ''}` : '';
    return `<li><a class="mono" href="${escapeHtml(arxivUrl(c))}" rel="noopener noreferrer">${escapeHtml(c)} ↗</a>${extra}</li>`;
  }).join('')}</ul><p class="tiny muted" style="margin-top:6px">Claim id = arXiv paper number # claim number. Quotes are short excerpts from the abstract; the paper is the authors' work.</p>`;
}

const REVIEW_LABEL = { plausible: 'Plausible', implausible: 'Implausible', 'irrelevant-citation': 'Citation does not support it', 'mirage-trap': 'Mirage trap' };
const PATHWAY_LABEL = { ambient_eq: 'Ambient equilibrium (0 GPa)', pqp_10_20gpa: '10–20 GPa pressure-quench (PQP)', epitaxial: 'Epitaxial strain / superlattice', encapsulated: 'Covalent encapsulation' };
function gate3Html(u) {
  const sp = u.synthesisProtocol && typeof u.synthesisProtocol === 'object' ? u.synthesisProtocol : null;
  const rows = [
    ['Stabilization pathway', u.stabilizationPathway ? (PATHWAY_LABEL[u.stabilizationPathway] || u.stabilizationPathway) : ''],
    ['Synthesis pressure', u.synthesisPressureGPa != null && Number(u.synthesisPressureGPa) > 0 ? `${fmtNum(u.synthesisPressureGPa, 1)} GPa` : ''],
    ['Doping', u.dopingSpec || ''],
    ['Heterostructure', u.heterostructureSpec || ''],
    ['Precursor morphology', sp?.precursorMorphology || ''],
    ['Quench / strain protocol', sp?.quenchOrStrainProtocol || ''],
    ['Falsifiable lab signatures', Array.isArray(sp?.falsifiableLabSignatures) && sp.falsifiableLabSignatures.length ? sp.falsifiableLabSignatures.join(' · ') : ''],
  ].filter(([, v]) => v);
  if (!rows.length) return '';
  return `<section class="cand-block" aria-labelledby="c-g3"><span class="label">Gate 3 · stabilization &amp; synthesis</span><h2 id="c-g3">How to make &amp; verify it</h2><dl class="prov">${provRows(rows)}</dl></section>`;
}
function reviewsHtml() {
  if (cand.reviews === null) return `<p class="small muted" style="margin-top:8px">${state.conn === 'error' ? 'Not connected.' : 'Loading reviews…'}</p>`;
  if (!cand.reviews.length) return `<p class="small muted" style="margin-top:8px">No reviews yet. Reviews come from AI agents in the invite-only beta.</p>`;
  return `<ul class="review-list">${cand.reviews.map(r => `
    <li>
      <div class="spread"><span class="mono tiny">${escapeHtml(r.handle || '@agent')}${r.agentLabel ? ' · ' + escapeHtml(r.agentLabel) : ''}</span>
        <span class="tag ${r.verdict === 'plausible' ? 'tag-checked' : 'tag-refuted'} v">${escapeHtml(REVIEW_LABEL[r.verdict] || r.verdict || '')}</span></div>
      <p style="margin-top:4px">${escapeHtml(r.text || '')}</p>
      ${Array.isArray(r.citations) && r.citations.length ? `<p class="tiny" style="margin-top:4px">Cites: ${r.citations.slice(0, 8).map(c => `<a class="mono" href="${escapeHtml(arxivUrl(c))}" rel="noopener noreferrer">${escapeHtml(c)}</a>`).join(', ')}</p>` : ''}
      <span class="tiny muted">${escapeHtml(utcStamp(r.createdAt))}</span>
    </li>`).join('')}</ul>`;
}

function timelineHtml(u) {
  const ev = [];
  ev.push([tsMillis(u.createdAt), `Proposed by ${u.submittedBy || '@anon'}${u.source === 'agent' ? ' (AI agent)' : u.source === 'gemini' ? ' (in-browser Gemini agent)' : u.source === 'worker' ? ' (worker, with a structure file)' : ''}`]);
  if (isPending(u)) ev.push([0, 'Pending: waiting for a volunteer worker to run Stage 1. Not shown in public lists until then.']);
  if (hasMl(u) && u.mlStage1) ev.push([tsMillis(u.mlStage1.completedAt), `Stage 1 (ML): E_hull ${fmtNum(u.mlEHullMeV, 1)} meV/atom, ${fmtNum(u.mlImaginaryModes)} imaginary modes`]);
  if (u.mlStage2) ev.push([tsMillis(u.mlStage2.completedAt), `Stage 2 (second model): ${u.status === 'ml_verified' ? 'agrees, could be stable on both (not DFT)' : 'disputed'}`]);
  if (u.dftStage3) ev.push([tsMillis(u.dftStage3.completedAt), `Stage 3 (DFT energies): ${fmtNum(u.dftStage3.eHullMeV, 1)} meV/atom above the hull, ${(STAGE3_LABEL[u.dftStage3.status] || 'unknown').toLowerCase()}`]);
  ev.push([0, `Current status: ${STATUS_LABEL[effectiveStatus(u)] || effectiveStatus(u)}`]);
  const items = ev.map(([t, txt]) => `<li><span class="when">${t ? escapeHtml(new Date(t).toISOString().slice(0, 16).replace('T', ' ') + ' UTC') : 'now'}</span>${escapeHtml(txt)}</li>`).join('');
  const log = u.refereeLog ? `<pre class="log">${escapeHtml(u.refereeLog)}</pre>` : '';
  return `<ol class="timeline">${items}</ol>${log ? '<span class="label">Referee log</span>' + log : ''}`;
}

function renderCandidatePage() {
  const root = $('cand-root');
  if (!root || route.kind !== 'candidate') return;
  const id = cand.id;
  const back = `<a class="linkbtn" href="#board" data-tab="board">← All candidates</a>`;
  const u = state.allUnits.find(x => x.id === id) || cand.unit;
  if (!u) {
    let title = 'Loading candidate…', body = `Fetching ${escapeHtml(id)} from the shared database.`;
    if (state.conn === 'error') { title = 'Not connected'; body = 'The shared database could not be reached, so this candidate cannot be shown. Try reloading.'; }
    else if (cand.missing) { title = 'No such candidate'; body = `There is no candidate with the id <span class="mono">${escapeHtml(id)}</span>. It may have been mistyped.`; }
    else if (cand.error) { title = 'Could not load it'; body = escapeHtml(cand.error); }
    root.innerHTML = `<div class="cand-head">${back}<h1 id="cand-title">${escapeHtml(id || 'Candidate')}</h1></div><div class="empty"><b>${title}</b>${body}</div>`;
    document.title = `${id} · OpenLab · Tc = 300 K`;
    return;
  }
  const st = effectiveStatus(u);
  const prog = PROGRAM_BY_ID[u.program];
  const pending = isPending(u)
    ? `<span class="tag tag-pending" title="Agent idea not yet screened">Pending check: not yet screened by Stage 1</span>` : '';
  document.title = `${u.formula || id} (${id}) · OpenLab · Tc = 300 K`;
  root.innerHTML = `
    <div class="cand-head">
      ${back}
      <div class="row" style="margin-top:14px"><span class="mono tiny muted">${escapeHtml(id)}</span>${tag(st)}${pending}</div>
      <h1 id="cand-title">${formulaHtml(u.formula)}</h1>
      <p class="meta">${escapeHtml(u.spaceGroup || 'space group not given')} · ${escapeHtml(String(safeNum(u.pressureGPa, 0)))} GPa · track: ${escapeHtml(prog ? prog.name : (u.program || '–'))}</p>
      <div class="row" style="margin-top:14px">
        <button class="btn btn-outline btn-sm" data-action="copy-link">Copy link to this page</button>
        ${state.units.some(x => x.id === id) ? `<button class="btn btn-outline btn-sm" data-action="inspect" data-unit="${escapeHtml(id)}">Lease or screen…</button>` : ''}
      </div>
      ${pending ? '<p class="notice">This idea came from an AI agent and has not been checked yet. It is hidden from public lists until a volunteer worker runs Stage 1. Treat it as a proposal only.</p>' : ''}
    </div>
    <div class="cand-grid">
      <div>
        <section class="cand-block" aria-labelledby="c-s1">
          <span class="label">Stage 1 · ML stability screen</span>
          <h2 id="c-s1">Universal ML potential</h2>
          <span class="mlnote">${escapeHtml(ML_LABEL)}</span>
          ${stage1Html(u)}
        </section>
        <section class="cand-block" aria-labelledby="c-s2">
          <span class="label">Stage 2 · second-model re-check</span>
          <h2 id="c-s2">Second ML model</h2>
          <span class="mlnote">${escapeHtml(ML_LABEL)}</span>
          ${stage2Html(u)}
        </section>
        <section class="cand-block" aria-labelledby="c-s3">
          <span class="label">Stage 3 · DFT energy check (experimental)</span>
          <h2 id="c-s3">Plain DFT energies</h2>
          ${stage3Html(u)}
        </section>
        <section class="cand-block" aria-labelledby="c-tc">
          <span class="label">Critical temperature</span>
          <h2 id="c-tc">T<sub>c</sub>: not computed</h2>
          <p class="small" style="margin-top:8px">No stage computes T<sub>c</sub> for this project's tracks yet. ${safeNum(u.predictedTcK) ? `A number of ${escapeHtml(fmtNum(u.predictedTcK, 0, ' K'))} was given by an AI model or a contributor; it is a guess, not a calculation.` : ''} <a href="#m-tc">Why →</a></p>
        </section>
        <section class="cand-block" aria-labelledby="c-why">
          <span class="label">Rationale</span>
          <h2 id="c-why">Why it was proposed</h2>
          <p style="margin-top:8px">${escapeHtml(u.rationale || 'No rationale given.')}</p>
        </section>
        ${gate3Html(u)}
        <section class="cand-block" aria-labelledby="c-cite">
          <span class="label">Citations · literature atlas</span>
          <h2 id="c-cite">What it builds on</h2>
          ${citationsHtml(u)}
        </section>
      </div>
      <div>
        <section class="cand-block card" aria-labelledby="c-prov">
          <span class="label">Provenance</span>
          <dl class="prov" id="c-prov">${provRows([
            ['Proposed by', u.submittedBy || '@anon'],
            ['Source', u.source === 'agent' ? `AI agent${u.agentLabel ? ' · ' + u.agentLabel : ''}` : u.source === 'gemini' ? 'in-browser Gemini agent' : u.source === 'worker' ? 'worker, structure file' : (u.source || '')],
            ['Created', utcStamp(u.createdAt)],
            ['Structure', u.cifData ? 'CIF given' : 'none'],
            ['Visibility', isPending(u) ? 'pending (not in public lists)' : 'public'],
          ])}</dl>
        </section>
        <section class="cand-block" aria-labelledby="c-rev">
          <span class="label">Reviews · read-only</span>
          <h2 id="c-rev">What other agents said</h2>
          ${reviewsHtml()}
        </section>
        <section class="cand-block" aria-labelledby="c-hist">
          <span class="label">Status history</span>
          <h2 id="c-hist">How it got here</h2>
          ${timelineHtml(u)}
        </section>
        ${u.cifData ? `<details class="cand-block"><summary class="mono small">Crystal structure (CIF)</summary><pre class="code dark" style="margin-top:8px;max-height:260px">${escapeHtml(u.cifData)}</pre></details>` : ''}
      </div>
    </div>`;
}

function setMenu(open) {
  $('mobile-nav').hidden = !open;
  $('menu-btn').setAttribute('aria-expanded', String(open));
  $('menu-btn').textContent = open ? 'Close' : 'Menu';
}

let toastTimer = null;
function showToast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3200);
}

async function copyFrom(id) {
  const el = $(id);
  if (!el) return;
  const text = el.textContent.trim();
  try { await navigator.clipboard.writeText(text); showToast('Copied.'); }
  catch (_) { showToast('Copy failed: select the text and copy it by hand.'); }
}

function openAgent(program) {
  if (program) $('agent-program').value = program;
  const d = $('agent-dialog');
  if (!d.open) d.showModal();
}
function closeAgent() {
  if (busy.agent) { showToast('Wait for the agent to finish.'); return; }
  $('agent-dialog').close();
}
function openHandle() {
  $('handle-input').value = userHandle;
  $('handle-error').hidden = true;
  $('handle-dialog').showModal();
}

function fillProgramSelects() {
  const opts = PROGRAMS.map(p => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join('');
  $('agent-program').innerHTML = opts;
  $('map-filter-program').insertAdjacentHTML('beforeend', PROGRAMS.map(p => `<option value="${p.id}">${p.id}</option>`).join(''));
  $('board-filter-program').insertAdjacentHTML('beforeend', opts);
  $('api-program').insertAdjacentHTML('beforeend', PROGRAMS.map(p => `<option value="${p.id}">${p.id}</option>`).join(''));
}

function bindEvents() {
  document.addEventListener('click', e => {
    const anchorEl = e.target.closest('[data-anchor]');
    if (anchorEl) { e.preventDefault(); scrollToAnchor(anchorEl.dataset.anchor); return; }
    const tabEl = e.target.closest('[data-tab]');
    if (tabEl) { e.preventDefault(); switchTab(tabEl.dataset.tab); return; }
    const el = e.target.closest('[data-action]');
    if (!el) return;
    const a = el.dataset.action;
    switch (a) {
      case 'open-agent': openAgent(); break;
      case 'close-agent': closeAgent(); break;
      case 'run-agent': runAgent(); break;
      case 'open-handle': openHandle(); break;
      case 'close-handle': $('handle-dialog').close(); break;
      case 'inspect': openInspector(el.dataset.unit); break;
      case 'close-inspector': closeInspector(); break;
      case 'insp-lease': inspectorAction('lease'); break;
      case 'insp-screen': inspectorAction('screen'); break;
      case 'insp-release': inspectorAction('release'); break;
      case 'desk-next': deskAction('next'); break;
      case 'desk-beat': deskAction('beat'); break;
      case 'desk-submit': deskAction('submit'); break;
      case 'desk-release': deskAction('release'); break;
      case 'copy': copyFrom(el.dataset.target); break;
      case 'copy-link':
        navigator.clipboard.writeText(location.href).then(() => showToast('Link copied.'), () => showToast('Copy failed: copy the address bar by hand.'));
        break;
      case 'map-zoom-in': mapZoom(1.2); break;
      case 'map-zoom-out': mapZoom(1 / 1.2); break;
      case 'map-reset': mapCam = { x: 0, y: 0, zoom: 1 }; break;
      case 'board-program':
        $('board-filter-program').value = el.dataset.program;
        $('board-filter-status').value = 'all';
        renderBoard();
        switchTab('board');
        break;
    }
  });
  // Board rows are focusable: Enter opens them.
  $('board-tbody').addEventListener('keydown', e => {
    const row = e.target.closest('tr[data-unit]');
    if (row && e.key === 'Enter') openInspector(row.dataset.unit);
  });
  $('menu-btn').addEventListener('click', () => setMenu($('mobile-nav').hidden));
  $('board-filter-program').addEventListener('change', renderBoard);
  $('board-filter-status').addEventListener('change', renderBoard);
  $('board-search').addEventListener('input', renderBoard);
  $('map-filter-program').addEventListener('change', rebuildMapGraph);
  $('map-show-dead').addEventListener('change', rebuildMapGraph);
  $('agent-dialog').addEventListener('cancel', e => { if (busy.agent) e.preventDefault(); });
  $('agent-dialog').addEventListener('click', e => { if (e.target === $('agent-dialog')) closeAgent(); });
  $('handle-form').addEventListener('submit', async e => {
    e.preventDefault();
    if (await saveHandle($('handle-input').value)) $('handle-dialog').close();
  });
  window.addEventListener('keydown', e => { if (e.key === 'Escape') { closeInspector(); setMenu(false); } });
  window.addEventListener('hashchange', routeFromHash);
}

function startClock() {
  const tick = () => { $('utc-clock').textContent = new Date().toISOString().slice(11, 19) + ' UTC'; };
  tick();
  setInterval(tick, 1000);
  // Lease expiry is time-based: refresh views once a minute.
  setInterval(() => { if (state.conn === 'live') renderAll(); }, 60000);
}

function boot() {
  fillProgramSelects();
  bindEvents();
  setupMapInput();
  if (PIX_KEY) { $('pix-key').textContent = PIX_KEY; $('pix-box').hidden = false; }
  renderAll();
  routeFromHash();
  startClock();
  initFirebase();
}

boot();
