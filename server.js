// Ren Node.js HTTP-server - ingen eksterne avhengigheter utover "pg" (kun i skyen).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const db = require('./lib/db');
const auth = require('./lib/auth');
const { todayStr, tomorrow, yesterday, daysBetween, addDays, weekStartStr, isoWeekNumber } = require('./lib/dates');
const {
  levelInfo,
  petStage,
  petMood,
  computeDayClose,
  applyInactivityPenalty,
  refundInactivityPenalty,
  adjustClosedDayTaskXp,
  streakEndingAt,
} = require('./lib/gamification');
const { THEME_KEYS } = require('./lib/themes');
const hevy = require('./lib/hevy');
const goals = require('./lib/goals');
const { normalizeTime, extractTime } = require('./lib/tasktime');
const reminders = require('./lib/reminders');
const coach = require('./lib/coach');

const HEVY_SYNC_WEEKS_BACK = 8; // hvor mange uker tilbake vi henter/viser belastning for
const HEVY_TEMPLATE_CACHE_DAYS = 7; // hvor lenge øvelsesbiblioteket caches før det hentes på nytt

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const PIN_RE = /^\d{4}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

// --- Autentisering -------------------------------------------------------

function getUserIdFromRequest(req) {
  const cookies = auth.parseCookies(req);
  return auth.verifySessionToken(cookies.session);
}

// --- Spilltilstand ---------------------------------------------------

function historySlice(data, days = 14) {
  const today = todayStr();
  const out = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const date = addDays(today, -i);
    const day = data.days[date];
    if (day && (day.tasks.length > 0 || day.reflection)) {
      const completed = day.tasks.filter((t) => t.done).length;
      const total = day.tasks.length;
      out.push({
        date,
        total,
        completed,
        closed: !!day.reflection,
        rating: day.reflection ? day.reflection.rating : null,
        completionRate: total > 0 ? completed / total : day.reflection ? 1 : 0,
      });
    } else {
      out.push({ date, total: 0, completed: 0, closed: false, rating: null, completionRate: 0 });
    }
  }
  return out;
}

// Sidekolonnen: hver dag som har oppgaver og/eller er avsluttet, gruppert
// som uke-"faner". Nyeste dag/uke først. Sjekklisten (oppgaver) og
// stjernevurderingen for dagen tas med, samt et snitt av stjernene for uken:
// (sum av alle dagers vurdering) / (antall vurderte dager).
function weeklyOverview(data, today) {
  // Bare til og med i dag - planer fram i tid hører hjemme i kalenderen.
  const days = Object.entries(data.days)
    .filter(([date, day]) => date <= today && (day.tasks.length > 0 || day.reflection))
    .map(([date, day]) => ({
      date,
      tasks: day.tasks.map((t) => ({ title: t.title, done: t.done, goal: !!t.goalId })),
      rating: day.reflection ? day.reflection.rating : null,
      notes: day.reflection ? day.reflection.notes : '',
      closed: !!day.reflection,
    }))
    .sort((a, b) => (a.date < b.date ? 1 : -1));

  const byWeek = new Map();
  for (const d of days) {
    const ws = weekStartStr(d.date);
    if (!byWeek.has(ws)) byWeek.set(ws, []);
    byWeek.get(ws).push(d);
  }

  const weeks = Array.from(byWeek.entries())
    .map(([weekStart, weekDays]) => {
      const { isoYear, isoWeek } = isoWeekNumber(weekStart);
      const rated = weekDays.filter((d) => d.rating != null);
      const sum = rated.reduce((s, d) => s + d.rating, 0);
      return {
        weekStart,
        isoYear,
        isoWeek,
        days: weekDays,
        ratedDayCount: rated.length,
        avgRating: rated.length > 0 ? Math.round((sum / rated.length) * 10) / 10 : null,
      };
    })
    .sort((a, b) => (a.weekStart < b.weekStart ? 1 : -1))
    .slice(0, 12);

  return { weeks };
}

// Kalender: alle dager med oppgaver og/eller avslutning, fra noen måneder
// tilbake og hele veien fremover. Klienten tegner månedsrutenettet selv.
const CALENDAR_MONTHS_BACK = 3;

function calendarData(data, today) {
  const [y, m] = today.split('-').map(Number);
  const minDate = new Date(Date.UTC(y, m - 1 - CALENDAR_MONTHS_BACK, 1)).toISOString().slice(0, 10);
  const days = {};
  for (const [date, day] of Object.entries(data.days)) {
    if (date < minDate) continue;
    if (day.tasks.length === 0 && !day.reflection) continue;
    days[date] = {
      tasks: day.tasks.map((t) => {
        const out = { id: t.id, title: t.title, done: t.done };
        if (t.goalId) out.goalId = t.goalId;
        if (t.time) out.time = t.time;
        if (t.until) out.until = t.until;
        return out;
      }),
      closed: !!day.reflection,
      rating: day.reflection ? day.reflection.rating : null,
    };
  }
  return { minMonth: minDate.slice(0, 7), days };
}

// Oppgaver i dag og fremover der klokkeslettet står i teksten («Trening kl
// 18») får det flyttet ut til et eget felt, så det kan varsles om. Ukemål
// røres ikke (teksten deres kommer fra målet).
function extractTaskTimes(data, today) {
  let changed = false;
  for (const [date, day] of Object.entries(data.days)) {
    if (date < today || day.reflection) continue;
    for (const t of day.tasks) {
      if (t.time || t.goalId) continue;
      const found = extractTime(t.title);
      if (!found) continue;
      t.title = found.title;
      t.time = found.time;
      if (found.until) t.until = found.until;
      changed = true;
    }
  }
  return changed;
}

// --- Hevy-integrasjon -----------------------------------------------------
// Alt lagres inni det samme per-profil JSON-objektet som resten av
// tilstanden (data.hevy) - ingen egen databasetabell eller miljøvariabel
// trengs, siden hver profil kobler til sin egen Hevy-konto fra appen selv.

// Hvor langt tilbake økter hentes: nok til ukesgrafen for muskelgrupper, de
// siste ~6 månedene og hele inneværende år (grafene i «Trening»-fanen).
const HEVY_TRAINING_WEEKS = 26;

function hevyHistoryStart(today) {
  const thisWeek = weekStartStr(today);
  const candidates = [
    addDays(thisWeek, -7 * (HEVY_SYNC_WEEKS_BACK - 1)),
    addDays(thisWeek, -7 * (HEVY_TRAINING_WEEKS - 1)),
    `${today.slice(0, 4)}-01-01`,
  ];
  return candidates.sort()[0];
}

function defaultHevyState() {
  return {
    apiKey: null,
    connectedAt: null,
    lastSyncAt: null,
    lastSyncError: null,
    templates: {},
    templatesFetchedAt: null,
    weeklyLoad: {},
  };
}

function getHevy(data) {
  if (!data.hevy) data.hevy = defaultHevyState();
  return data.hevy;
}

async function refreshHevyTemplates(h) {
  const templates = await hevy.fetchAllExerciseTemplates(h.apiKey);
  h.templates = {};
  for (const t of templates) {
    h.templates[t.id] = {
      title: t.title,
      primary_muscle_group: t.primary_muscle_group,
      secondary_muscle_groups: t.secondary_muscle_groups || [],
    };
  }
  h.templatesFetchedAt = new Date().toISOString();
}

// Henter nylige økter fra Hevy og regner ut ukentlig løftevolum per
// muskelgruppe. Feil her kastes aldri videre - de lagres som
// h.lastSyncError slik at appen kan vise en tydelig melding uten at
// resten av tilstanden blir utilgjengelig.
async function runHevySync(userId, data) {
  const h = getHevy(data);
  try {
    const today = todayStr();
    const sinceDate = hevyHistoryStart(today);

    const templatesAge = h.templatesFetchedAt ? daysBetween(h.templatesFetchedAt.slice(0, 10), today) : 999;
    if (!h.templatesFetchedAt || templatesAge > HEVY_TEMPLATE_CACHE_DAYS || Object.keys(h.templates || {}).length === 0) {
      await refreshHevyTemplates(h);
    }

    const workouts = await hevy.fetchWorkoutsSince(h.apiKey, sinceDate);

    const hasMissingTemplate = workouts
      .flatMap((w) => w.exercises || [])
      .some((ex) => ex.exercise_template_id && !h.templates[ex.exercise_template_id]);
    if (hasMissingTemplate) {
      await refreshHevyTemplates(h);
    }

    h.weeklyLoad = hevy.computeWeeklyLoad(workouts, h.templates, weekStartStr);
    h.dailyLoad = hevy.computeDailyLoad(workouts);
    h.lastSyncAt = new Date().toISOString();
    h.lastSyncError = null;
  } catch (e) {
    h.lastSyncError = e.message || 'Synkronisering mot Hevy feilet';
  }
  await db.saveState(userId, data);
}

async function publicState(userId, username, theme) {
  const data = await db.loadState(userId);
  const today = todayStr();
  const tmrw = tomorrow(today);

  // Trekk fra XP for eventuelle hele dager siden sist som ikke ble avsluttet
  // med en kveldsrefleksjon. Lat evaluering - kjøres her fordi publicState()
  // er siste steg for absolutt alle endepunkter som returnerer tilstand.
  const penalty = applyInactivityPenalty(data, today);
  // Hverdagsmål legges inn som oppgaver i i går og i dag.
  const goalTasksAdded = goals.ensureGoalTasks(data, today);
  const timesExtracted = extractTaskTimes(data, today);
  if (penalty || goalTasksAdded || timesExtracted) {
    await db.saveState(userId, data);
  }

  const li = levelInfo(data.profile.totalXp);
  const stage = petStage(li.level);

  const daysSinceActivity = data.profile.lastClosedDate
    ? daysBetween(data.profile.lastClosedDate, today)
    : 999;
  const mood = petMood({ streak: data.profile.streak, daysSinceActivity });

  const todayDay = data.days[today] || { plannedDate: null, tasks: [], reflection: null };
  const tomorrowDay = data.days[tmrw] || { plannedDate: null, tasks: [], reflection: null };

  // "I går"-kortet: vises når gårsdagen hadde oppgaver og enten ikke ble
  // avsluttet, eller fortsatt har vanlige oppgaver som ikke er krysset av
  // (ukemål som mangler kan krysses av fra "Uka"-fanen).
  const yDate = yesterday(today);
  const yDay = data.days[yDate];
  const yesterdayCard =
    yDay &&
    yDay.tasks.length > 0 &&
    (!yDay.reflection || yDay.tasks.some((t) => !t.done && !t.goalId))
      ? { date: yDate, tasks: yDay.tasks, reflection: yDay.reflection || null }
      : null;

  const h = getHevy(data);
  const thisWeekStart = weekStartStr(today);

  return {
    date: today,
    user: { username, theme },
    profile: {
      ...data.profile,
      level: li.level,
      xpIntoLevel: li.xpIntoLevel,
      xpForNextLevel: li.xpForNextLevel,
      pet: { ...stage, mood },
    },
    today: { date: today, tasks: todayDay.tasks, reflection: todayDay.reflection },
    yesterday: yesterdayCard,
    tomorrow: { date: tmrw, tasks: tomorrowDay.tasks },
    history: historySlice(data),
    weekly: weeklyOverview(data, today),
    weekGoals: goals.buildWeekGoals(data, today),
    calendar: calendarData(data, today),
    hevy: {
      connected: !!h.apiKey,
      lastSyncAt: h.lastSyncAt,
      lastSyncError: h.lastSyncError,
      week: h.weeklyLoad[thisWeekStart] || { totalVolume: 0, muscleGroups: {} },
      // Løftet vekt (kg) per dag til «Trening»-fanen. null = ikke hentet enda.
      daily: h.dailyLoad || null,
    },
    coach: coach.publicCoach(data, today),
    penalty,
  };
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let chunks = '';
    req.on('data', (c) => {
      chunks += c;
      if (chunks.length > 1e6) req.destroy(); // 1MB safety cap
    });
    req.on('end', () => {
      if (!chunks) return resolve({});
      try {
        resolve(JSON.parse(chunks));
      } catch (e) {
        reject(new Error('Ugyldig JSON'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  let filePath = pathname === '/' ? '/index.html' : pathname;
  filePath = path.normalize(filePath).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(PUBLIC_DIR, filePath);
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(fullPath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Fant ikke siden');
    }
    const ext = path.extname(fullPath);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(content);
  });
}

// --- Profil-handlers (Netflix-stil velger, åpen registrering: navn + personlig kode) ---

async function handleListProfiles(req, res) {
  const profiles = await db.listProfiles();
  sendJson(res, 200, { profiles });
}

async function handleCreateProfile(req, res) {
  const body = await readJsonBody(req);
  const name = (body.name || '').trim();
  const pin = body.pin || '';

  if (name.length < 1 || name.length > 20) {
    return sendJson(res, 400, { error: 'Navnet må være 1-20 tegn' });
  }
  if (!PIN_RE.test(pin)) {
    return sendJson(res, 400, { error: 'Koden må være nøyaktig 4 siffer' });
  }

  let profile;
  try {
    profile = await db.createProfile({ name, pinHash: auth.hashPassword(pin) });
  } catch (e) {
    if (e.code === 'NAME_TAKEN') return sendJson(res, 409, { error: 'Navnet er allerede i bruk' });
    throw e;
  }

  const token = auth.createSessionToken(profile.id);
  auth.setSessionCookie(res, token);
  sendJson(res, 200, { username: profile.name, theme: profile.theme });
}

async function handleUnlockProfile(req, res, id) {
  const body = await readJsonBody(req);
  const pin = body.pin || '';
  if (!PIN_RE.test(pin)) {
    return sendJson(res, 400, { error: 'Koden må være 4 siffer' });
  }

  const ok = await db.verifyProfilePin(id, pin, auth.verifyPassword);
  if (!ok) {
    return sendJson(res, 401, { error: 'Feil kode' });
  }

  const token = auth.createSessionToken(id);
  auth.setSessionCookie(res, token);
  const user = await db.findUserById(id);
  sendJson(res, 200, { username: user.username, theme: user.theme });
}

function handleLogout(req, res) {
  auth.clearSessionCookie(res);
  sendJson(res, 200, { ok: true });
}

async function handleMe(req, res) {
  const userId = getUserIdFromRequest(req);
  if (!userId) return sendJson(res, 401, { error: 'Ikke innlogget' });
  const user = await db.findUserById(userId);
  if (!user) return sendJson(res, 401, { error: 'Ikke innlogget' });
  sendJson(res, 200, { username: user.username, theme: user.theme });
}

async function handleSetTheme(req, res) {
  const userId = getUserIdFromRequest(req);
  if (!userId) return sendJson(res, 401, { error: 'Ikke innlogget' });
  const body = await readJsonBody(req);
  if (!THEME_KEYS.includes(body.theme)) {
    return sendJson(res, 400, { error: 'Ukjent tema' });
  }
  await db.setUserTheme(userId, body.theme);
  sendJson(res, 200, { theme: body.theme });
}

// --- Spill-handlers (krever innlogging) -----------------------------------

async function handleGetState(req, res, user) {
  sendJson(res, 200, await publicState(user.id, user.username, user.theme));
}

async function handleLeaderboard(req, res, user) {
  const entries = await db.listUsersWithStates();
  const rows = entries.map((entry) => {
    const li = levelInfo(entry.state.profile.totalXp);
    const stage = petStage(li.level);
    return {
      username: entry.username,
      isYou: entry.id === user.id,
      level: li.level,
      totalXp: entry.state.profile.totalXp,
      streak: entry.state.profile.streak,
      longestStreak: entry.state.profile.longestStreak,
      petEmoji: stage.emoji,
    };
  });
  rows.sort((a, b) => b.totalXp - a.totalXp || b.streak - a.streak);
  sendJson(res, 200, { leaderboard: rows });
}

async function handlePostTask(req, res, user) {
  const body = await readJsonBody(req);
  const { date, title } = body || {};
  if (!date || !title || !title.trim()) {
    return sendJson(res, 400, { error: 'date og title er påkrevd' });
  }
  if (!DATE_RE.test(date) || Number.isNaN(Date.parse(date + 'T00:00:00Z'))) {
    return sendJson(res, 400, { error: 'Ugyldig dato' });
  }
  const data = await db.loadState(user.id);
  const day = db.getDay(data, date);
  if (day.reflection) {
    return sendJson(res, 400, { error: 'Denne dagen er allerede avsluttet' });
  }
  if (!day.plannedDate) {
    day.plannedDate = todayStr();
  }
  // Klokkeslett: fra eget felt, ellers fra teksten («Trening kl 18»).
  let time = null;
  if (body.time != null && body.time !== '') {
    time = normalizeTime(body.time);
    if (!time) return sendJson(res, 400, { error: 'Ugyldig klokkeslett' });
  }
  let finalTitle = title.trim();
  let until = null;
  const found = extractTime(finalTitle);
  if (found && (!time || found.time === time)) {
    finalTitle = found.title;
    time = found.time;
    until = found.until;
  }
  const task = {
    id: crypto.randomUUID(),
    title: finalTitle,
    done: false,
    createdAt: new Date().toISOString(),
  };
  if (time) task.time = time;
  if (until) task.until = until;
  day.tasks.push(task);
  await db.saveState(user.id, data);
  sendJson(res, 200, await publicState(user.id, user.username, user.theme));
}

async function handlePatchTask(req, res, user, date, taskId) {
  const body = await readJsonBody(req);
  const data = await db.loadState(user.id);
  const day = data.days[date];
  if (!day) return sendJson(res, 404, { error: 'Fant ikke dagen' });
  const task = day.tasks.find((t) => t.id === taskId);
  if (!task) return sendJson(res, 404, { error: 'Fant ikke oppgaven' });
  if (Object.prototype.hasOwnProperty.call(body, 'time') && !Object.prototype.hasOwnProperty.call(body, 'done')) {
    // Endre eller fjerne klokkeslettet (tom verdi = fjern).
    if (day.reflection) return sendJson(res, 400, { error: 'Dagen er avsluttet' });
    if (date < todayStr()) return sendJson(res, 400, { error: 'Kan ikke endre klokkeslett bakover i tid' });
    const time = body.time ? normalizeTime(body.time) : null;
    if (body.time && !time) return sendJson(res, 400, { error: 'Ugyldig klokkeslett' });
    if (time !== (task.time || null)) delete task.until;
    if (time) task.time = time;
    else delete task.time;
    await db.saveState(user.id, data);
    return sendJson(res, 200, await publicState(user.id, user.username, user.theme));
  }
  if (task.goalId) {
    // Ukemål kan bare krysses av for i dag og i går, og gir XP med en gang.
    const today = todayStr();
    if (date !== today && date !== yesterday(today)) {
      return sendJson(res, 400, { error: 'Ukemål kan bare krysses av for i dag og i går' });
    }
    const wasDone = task.done;
    task.done = !!body.done;
    goals.applyGoalTickXp(data, task.goalId, date, task.done, wasDone);
    await db.saveState(user.id, data);
    return sendJson(res, 200, await publicState(user.id, user.username, user.theme));
  }
  if (day.reflection) {
    // En avsluttet dag kan fortsatt krysses av for i dag og i går - XP-en
    // for oppgavene justeres da etter. Eldre dager er låst.
    const today = todayStr();
    if (date !== today && date !== yesterday(today)) {
      return sendJson(res, 400, { error: 'Dagen er avsluttet' });
    }
    const tasksBefore = day.tasks.map((t) => ({ ...t }));
    task.done = !!body.done;
    adjustClosedDayTaskXp(data, day, tasksBefore);
  } else {
    task.done = !!body.done;
  }
  await db.saveState(user.id, data);
  sendJson(res, 200, await publicState(user.id, user.username, user.theme));
}

async function handleDeleteTask(req, res, user, date, taskId) {
  const data = await db.loadState(user.id);
  const day = data.days[date];
  if (!day) return sendJson(res, 404, { error: 'Fant ikke dagen' });
  if (day.reflection) return sendJson(res, 400, { error: 'Dagen er avsluttet' });
  const task = day.tasks.find((t) => t.id === taskId);
  if (task && task.goalId) {
    return sendJson(res, 400, { error: 'Dette er et ukemål – fjern det under «Uka».' });
  }
  day.tasks = day.tasks.filter((t) => t.id !== taskId);
  await db.saveState(user.id, data);
  sendJson(res, 200, await publicState(user.id, user.username, user.theme));
}

async function handleMoveTask(req, res, user, date, taskId) {
  const body = await readJsonBody(req);
  const direction = body && body.direction;
  // toIndex: ny plass etter dra-og-slipp. direction ("up"/"down") støttes fortsatt.
  const hasIndex = body && Number.isInteger(body.toIndex);
  if (!hasIndex && direction !== 'up' && direction !== 'down') {
    return sendJson(res, 400, { error: 'toIndex eller direction ("up"/"down") er påkrevd' });
  }
  const data = await db.loadState(user.id);
  const day = data.days[date];
  if (!day) return sendJson(res, 404, { error: 'Fant ikke dagen' });
  if (day.reflection) return sendJson(res, 400, { error: 'Dagen er avsluttet' });
  const idx = day.tasks.findIndex((t) => t.id === taskId);
  if (idx === -1) return sendJson(res, 404, { error: 'Fant ikke oppgaven' });
  if (hasIndex) {
    const targetIdx = Math.max(0, Math.min(day.tasks.length - 1, body.toIndex));
    if (targetIdx !== idx) {
      const [moved] = day.tasks.splice(idx, 1);
      day.tasks.splice(targetIdx, 0, moved);
      await db.saveState(user.id, data);
    }
  } else {
    const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (targetIdx >= 0 && targetIdx < day.tasks.length) {
      [day.tasks[idx], day.tasks[targetIdx]] = [day.tasks[targetIdx], day.tasks[idx]];
      await db.saveState(user.id, data);
    }
  }
  sendJson(res, 200, await publicState(user.id, user.username, user.theme));
}

async function handleReflection(req, res, user) {
  const body = await readJsonBody(req);
  const r = Number(body.rating);
  if (!r || r < 1 || r > 10) {
    return sendJson(res, 400, { error: 'rating må være 1-10' });
  }
  const data = await db.loadState(user.id);
  const today = todayStr();
  // Standard er i dag, men gårsdagen kan også avsluttes i etterkant.
  const date = body.date || today;
  if (date !== today && date !== yesterday(today)) {
    return sendJson(res, 400, { error: 'Bare i dag og i går kan avsluttes' });
  }
  const isLate = date !== today;
  const day = db.getDay(data, date);
  if (day.reflection) {
    return sendJson(res, 400, { error: 'Dagen er allerede avsluttet' });
  }

  const plannedOnTime = day.plannedDate === yesterday(date);
  // For i dag: samme regel som før. For en sent avsluttet gårsdag: streaken
  // slik den faktisk sto dagen før.
  const streakBefore = isLate ? streakEndingAt(data, yesterday(date)) : data.profile.streak;
  const result = computeDayClose({
    tasks: day.tasks,
    rating: r,
    plannedOnTime,
    streakBefore,
  });

  day.reflection = {
    rating: r,
    notes: (body.notes || '').trim(),
    closedAt: new Date().toISOString(),
    xpAwarded: result.xp,
    plannedOnTime,
    breakdown: result.breakdown,
  };
  if (isLate) day.reflection.closedLate = true;

  const beforeLevel = levelInfo(data.profile.totalXp).level;
  data.profile.totalXp += result.xp;
  const refunded = isLate ? refundInactivityPenalty(data, date) : 0;
  const afterLevel = levelInfo(data.profile.totalXp).level;

  // Streaken regnes fra den siste avsluttede dagen og bakover, så det blir
  // riktig uansett om gårsdagen avsluttes før eller etter dagens.
  if (!data.profile.lastClosedDate || date > data.profile.lastClosedDate) {
    data.profile.lastClosedDate = date;
  }
  data.profile.streak = streakEndingAt(data, data.profile.lastClosedDate);
  data.profile.longestStreak = Math.max(data.profile.longestStreak, data.profile.streak);

  await db.saveState(user.id, data);

  sendJson(res, 200, {
    ...(await publicState(user.id, user.username, user.theme)),
    lastReflection: {
      xpAwarded: result.xp,
      breakdown: result.breakdown,
      leveledUp: afterLevel > beforeLevel,
      newLevel: afterLevel,
      streak: data.profile.streak,
      plannedOnTime,
      date,
      closedLate: isLate,
      penaltyRefunded: refunded,
    },
  });
}

// --- Ukas mål (krever innlogging) -----------------------------------------

async function handleAddGoal(req, res, user) {
  const body = await readJsonBody(req);
  const title = (body.title || '').trim();
  if (title.length < 1 || title.length > 80) {
    return sendJson(res, 400, { error: 'Målet må være 1-80 tegn' });
  }
  const data = await db.loadState(user.id);
  if (goals.getGoals(data).length >= goals.MAX_GOALS) {
    return sendJson(res, 400, { error: `Maks ${goals.MAX_GOALS} mål om gangen` });
  }
  goals.createGoal(data, { title, daily: !!body.daily, today: todayStr() });
  await db.saveState(user.id, data);
  sendJson(res, 200, await publicState(user.id, user.username, user.theme));
}

async function handleDeleteGoal(req, res, user, goalId) {
  const data = await db.loadState(user.id);
  if (!goals.removeGoal(data, goalId, todayStr())) {
    return sendJson(res, 404, { error: 'Fant ikke målet' });
  }
  await db.saveState(user.id, data);
  sendJson(res, 200, await publicState(user.id, user.username, user.theme));
}

async function handleToggleWeeklyGoal(req, res, user, goalId) {
  const data = await db.loadState(user.id);
  const goal = goals.getGoals(data).find((g) => g.id === goalId);
  if (!goal) return sendJson(res, 404, { error: 'Fant ikke målet' });
  if (goal.daily) return sendJson(res, 400, { error: 'Hverdagsmål krysses av per dag' });
  if (goal.weekStart !== weekStartStr(todayStr())) {
    return sendJson(res, 400, { error: 'Målet gjelder en tidligere uke' });
  }
  goals.toggleWeeklyGoal(data, goal);
  await db.saveState(user.id, data);
  sendJson(res, 200, await publicState(user.id, user.username, user.theme));
}

// --- Hevy-handlers (krever innlogging) ------------------------------------

async function handleSetHevyKey(req, res, user) {
  const body = await readJsonBody(req);
  const apiKey = (body.apiKey || '').trim();
  if (!apiKey) return sendJson(res, 400, { error: 'API-nøkkel mangler' });

  try {
    await hevy.testApiKey(apiKey);
  } catch (e) {
    const msg = e.code === 'HEVY_UNAUTHORIZED'
      ? 'Hevy avviste nøkkelen - sjekk at du kopierte den riktig og at Hevy Pro er aktivt.'
      : (e.message || 'Klarte ikke å verifisere nøkkelen mot Hevy');
    return sendJson(res, 400, { error: msg });
  }

  const data = await db.loadState(user.id);
  const h = getHevy(data);
  h.apiKey = apiKey;
  h.connectedAt = new Date().toISOString();
  h.lastSyncError = null;
  await db.saveState(user.id, data);

  await runHevySync(user.id, data);
  sendJson(res, 200, await publicState(user.id, user.username, user.theme));
}

async function handleClearHevyKey(req, res, user) {
  const data = await db.loadState(user.id);
  data.hevy = defaultHevyState();
  await db.saveState(user.id, data);
  sendJson(res, 200, await publicState(user.id, user.username, user.theme));
}

async function handleHevySync(req, res, user) {
  const data = await db.loadState(user.id);
  const h = getHevy(data);
  if (!h.apiKey) return sendJson(res, 400, { error: 'Ingen Hevy-konto er koblet til' });
  await runHevySync(user.id, data);
  sendJson(res, 200, await publicState(user.id, user.username, user.theme));
}

async function handleHevyRoutines(req, res, user) {
  const data = await db.loadState(user.id);
  const h = getHevy(data);
  if (!h.apiKey) return sendJson(res, 400, { error: 'Ingen Hevy-konto er koblet til' });
  try {
    const routines = await hevy.fetchRoutines(h.apiKey);
    sendJson(res, 200, { routines: routines.map((r) => ({ id: r.id, title: r.title })) });
  } catch (e) {
    sendJson(res, 400, { error: e.message || 'Klarte ikke å hente rutiner fra Hevy' });
  }
}

// --- Push-varsler (krever innlogging) ---------------------------------------

async function handlePushKey(req, res) {
  const key = reminders.publicKey();
  if (!key) return sendJson(res, 503, { error: 'Varsler er ikke klare ennå' });
  sendJson(res, 200, { publicKey: key, leadMinutes: reminders.LEAD_MINUTES });
}

async function handlePushSubscribe(req, res, user) {
  const body = await readJsonBody(req);
  const ok = await reminders.subscribe(user.id, body.subscription);
  if (!ok) return sendJson(res, 400, { error: 'Ugyldig abonnement' });
  sendJson(res, 200, { ok: true });
}

async function handlePushUnsubscribe(req, res, user) {
  const body = await readJsonBody(req);
  if (body.endpoint) await reminders.unsubscribe(user.id, String(body.endpoint));
  sendJson(res, 200, { ok: true });
}

async function handlePushTest(req, res, user) {
  const delivered = await reminders.sendTest(user.id);
  if (!delivered) return sendJson(res, 400, { error: 'Fikk ikke sendt testvarselet. Slå varsler av og på igjen.' });
  sendJson(res, 200, { ok: true, delivered });
}

// --- Router -------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, `http://${req.headers.host}`);

    // Offentlige profil-endepunkter (ingen innlogging krevd - dette ER selve innloggingen)
    if (pathname === '/api/profiles' && req.method === 'GET') {
      return await handleListProfiles(req, res);
    }
    if (pathname === '/api/profiles' && req.method === 'POST') {
      return await handleCreateProfile(req, res);
    }
    let pm = pathname.match(/^\/api\/profiles\/([^/]+)\/unlock$/);
    if (pm && req.method === 'POST') {
      return await handleUnlockProfile(req, res, decodeURIComponent(pm[1]));
    }
    if (pathname === '/api/auth/logout' && req.method === 'POST') {
      return handleLogout(req, res);
    }
    if (pathname === '/api/auth/me' && req.method === 'GET') {
      return await handleMe(req, res);
    }

    // Alt annet under /api/ krever innlogging
    if (pathname.startsWith('/api/')) {
      const userId = getUserIdFromRequest(req);
      if (!userId) return sendJson(res, 401, { error: 'Ikke innlogget' });
      const dbUser = await db.findUserById(userId);
      if (!dbUser) return sendJson(res, 401, { error: 'Ikke innlogget' });
      const user = { id: dbUser.id, username: dbUser.username, theme: dbUser.theme };

      if (pathname === '/api/theme' && req.method === 'PATCH') {
        return await handleSetTheme(req, res);
      }
      if (pathname === '/api/state' && req.method === 'GET') {
        return await handleGetState(req, res, user);
      }
      if (pathname === '/api/leaderboard' && req.method === 'GET') {
        return await handleLeaderboard(req, res, user);
      }
      if (pathname === '/api/tasks' && req.method === 'POST') {
        return await handlePostTask(req, res, user);
      }
      let m = pathname.match(/^\/api\/tasks\/([^/]+)\/([^/]+)$/);
      if (m && req.method === 'PATCH') {
        return await handlePatchTask(req, res, user, decodeURIComponent(m[1]), decodeURIComponent(m[2]));
      }
      if (m && req.method === 'DELETE') {
        return await handleDeleteTask(req, res, user, decodeURIComponent(m[1]), decodeURIComponent(m[2]));
      }
      let mm = pathname.match(/^\/api\/tasks\/([^/]+)\/([^/]+)\/move$/);
      if (mm && req.method === 'POST') {
        return await handleMoveTask(req, res, user, decodeURIComponent(mm[1]), decodeURIComponent(mm[2]));
      }
      if (pathname === '/api/reflection' && req.method === 'POST') {
        return await handleReflection(req, res, user);
      }
      if (pathname === '/api/goals' && req.method === 'POST') {
        return await handleAddGoal(req, res, user);
      }
      let gm = pathname.match(/^\/api\/goals\/([^/]+)$/);
      if (gm && req.method === 'DELETE') {
        return await handleDeleteGoal(req, res, user, decodeURIComponent(gm[1]));
      }
      gm = pathname.match(/^\/api\/goals\/([^/]+)\/toggle$/);
      if (gm && req.method === 'POST') {
        return await handleToggleWeeklyGoal(req, res, user, decodeURIComponent(gm[1]));
      }
      if (pathname === '/api/hevy/key' && req.method === 'POST') {
        return await handleSetHevyKey(req, res, user);
      }
      if (pathname === '/api/hevy/key' && req.method === 'DELETE') {
        return await handleClearHevyKey(req, res, user);
      }
      if (pathname === '/api/hevy/sync' && req.method === 'POST') {
        return await handleHevySync(req, res, user);
      }
      if (pathname === '/api/hevy/routines' && req.method === 'GET') {
        return await handleHevyRoutines(req, res, user);
      }
      if (pathname.startsWith('/api/coach/')) {
        if (await coach.handle(req, res, user, pathname, { sendJson, publicState })) return;
      }
      if (pathname === '/api/push/key' && req.method === 'GET') {
        return await handlePushKey(req, res);
      }
      if (pathname === '/api/push/subscribe' && req.method === 'POST') {
        return await handlePushSubscribe(req, res, user);
      }
      if (pathname === '/api/push/unsubscribe' && req.method === 'POST') {
        return await handlePushUnsubscribe(req, res, user);
      }
      if (pathname === '/api/push/test' && req.method === 'POST') {
        return await handlePushTest(req, res, user);
      }
      return sendJson(res, 404, { error: 'Ukjent endepunkt' });
    }

    return serveStatic(req, res, pathname);
  } catch (err) {
    sendJson(res, 500, { error: err.message || 'Serverfeil' });
  }
});

db.ensureReady()
  .then(() => {
    server.listen(PORT, () => {
      console.log(`DISIPLIN. kjører på http://localhost:${PORT}`);
      console.log(`Lagring: ${db.usingPostgres ? 'Postgres (DATABASE_URL)' : 'lokal fil (data/db.json)'}`);
      if (!process.env.SESSION_SECRET) {
        console.log('Tips: sett SESSION_SECRET i miljøvariabler for at innlogging skal overleve omstart av serveren.');
      }
    });
    // Push-varsler: nøklene hentes/lages i databasen, så starter timeren.
    reminders
      .init()
      .then(() => reminders.start())
      .catch((err) => console.error('Klarte ikke å starte påminnelser:', err.message));
  })
  .catch((err) => {
    console.error('Klarte ikke å klargjøre lagring:', err);
    process.exit(1);
  });
