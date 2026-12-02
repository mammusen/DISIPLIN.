// Påminnelser: sender et push-varsel 15 minutter før oppgaver med
// klokkeslett. Abonnementene (én per enhet som har slått på varsler) ligger
// i profilens tilstand under data.push.subs. Serveren holdes våken av en
// ekstern ping (UptimeRobot), så en enkel timer her er nok.
const db = require('./db');
const webpush = require('./webpush');
const { todayStr, addDays, TZ, DAY_START_HOUR } = require('./dates');

const LEAD_MINUTES = 15;
const CHECK_EVERY_MS = 30 * 1000;
const MAX_SUBS_PER_PROFILE = 10;
const SUBJECT = process.env.RENDER_EXTERNAL_URL || 'https://disiplin.onrender.com';

let vapid = null;

// VAPID-nøklene lages én gang og lagres i databasen, så abonnementene
// fortsatt virker etter omstart.
async function init() {
  vapid = await db.getSetting('vapid');
  if (!vapid || !vapid.publicKey || !vapid.privateKey) {
    vapid = webpush.generateVapidKeys();
    await db.setSetting('vapid', vapid);
  }
  return vapid.publicKey;
}

function publicKey() {
  return vapid ? vapid.publicKey : null;
}

// --- Tid ------------------------------------------------------------------

const WALL_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

// Norsk «veggklokke» som minutter (sommer-/vintertid spiller ingen rolle).
function wallMinutesNow(now = new Date()) {
  const p = {};
  for (const part of WALL_FMT.formatToParts(now)) p[part.type] = part.value;
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) / 60000;
}

// Appdagen varer til kl. 04, så «01:00» på en dag betyr natt til neste dato.
function wallMinutesFor(date, time) {
  const [h, m] = time.split(':').map(Number);
  const calDate = h < DAY_START_HOUR ? addDays(date, 1) : date;
  const [y, mo, d] = calDate.split('-').map(Number);
  return Date.UTC(y, mo - 1, d, h, m) / 60000;
}

// --- Abonnementer ---------------------------------------------------------

function getSubs(data) {
  if (!data.push || !Array.isArray(data.push.subs)) data.push = { subs: [] };
  return data.push.subs;
}

function cleanSubscription(sub) {
  if (!sub || typeof sub.endpoint !== 'string' || !sub.keys) return null;
  let url;
  try {
    url = new URL(sub.endpoint);
  } catch (e) {
    return null;
  }
  if (url.protocol !== 'https:' || sub.endpoint.length > 1000) return null;
  const { p256dh, auth } = sub.keys;
  if (typeof p256dh !== 'string' || typeof auth !== 'string' || p256dh.length > 200 || auth.length > 100) return null;
  return { endpoint: sub.endpoint, keys: { p256dh, auth } };
}

// Legger enheten til profilen og fjerner den fra alle andre profiler, så en
// delt telefon bare får varsler for den som sist logget inn.
async function subscribe(userId, rawSub) {
  const sub = cleanSubscription(rawSub);
  if (!sub) return false;
  for (const entry of await db.listUsersWithStates()) {
    if (entry.id === userId) continue;
    const subs = (entry.state.push && entry.state.push.subs) || [];
    if (subs.some((s) => s.endpoint === sub.endpoint)) {
      const data = await db.loadState(entry.id);
      data.push.subs = getSubs(data).filter((s) => s.endpoint !== sub.endpoint);
      await db.saveState(entry.id, data);
    }
  }
  const data = await db.loadState(userId);
  const subs = getSubs(data).filter((s) => s.endpoint !== sub.endpoint);
  subs.push({ ...sub, createdAt: new Date().toISOString() });
  data.push.subs = subs.slice(-MAX_SUBS_PER_PROFILE);
  await db.saveState(userId, data);
  return true;
}

async function unsubscribe(userId, endpoint) {
  const data = await db.loadState(userId);
  const before = getSubs(data).length;
  data.push.subs = getSubs(data).filter((s) => s.endpoint !== endpoint);
  if (data.push.subs.length !== before) await db.saveState(userId, data);
}

async function removeDead(userId, endpoints) {
  if (!endpoints.length) return;
  const data = await db.loadState(userId);
  data.push.subs = getSubs(data).filter((s) => !endpoints.includes(s.endpoint));
  await db.saveState(userId, data);
}

async function sendToUser(userId, subs, payload) {
  if (!vapid || !subs.length) return 0;
  const results = await Promise.all(subs.map((s) => webpush.send(s, payload, { vapid, subject: SUBJECT })));
  const dead = subs.filter((s, i) => results[i].gone).map((s) => s.endpoint);
  await removeDead(userId, dead);
  return results.filter((r) => r.ok).length;
}

async function sendTest(userId) {
  const data = await db.loadState(userId);
  return sendToUser(userId, getSubs(data), {
    title: 'Varsler er på ✅',
    body: `Du får beskjed ${LEAD_MINUTES} minutter før oppgaver med klokkeslett.`,
    tag: 'disiplin-test',
    url: '/',
  });
}

// --- Selve påminnelsene ---------------------------------------------------

// Hva som er sendt (bruker|dato|oppgave|tid). Holdes i minnet: blir appen
// startet på nytt midt i et varslingsvindu, kan samme varsel komme to ganger,
// men ingen brukerdata skrives fra timeren (unngår kollisjon med avkrysning).
const sent = new Set();
let sentForDay = null;
let running = false;

function reminderText(task, minutesLeft) {
  const when = task.until ? `${task.time}–${task.until}` : task.time;
  const left = minutesLeft >= LEAD_MINUTES - 1 ? `Om ${LEAD_MINUTES} min` : minutesLeft <= 1 ? 'Om et øyeblikk' : `Om ${minutesLeft} min`;
  return { title: `⏰ ${task.title}`, body: `${left} · kl. ${when}` };
}

async function tick() {
  if (running || !vapid) return;
  running = true;
  try {
    const now = wallMinutesNow();
    const today = todayStr();
    if (sentForDay !== today) {
      sent.clear();
      sentForDay = today;
    }
    for (const entry of await db.listUsersWithStates()) {
      const subs = (entry.state.push && entry.state.push.subs) || [];
      if (!subs.length) continue;
      for (const date of [today, addDays(today, 1)]) {
        const day = entry.state.days && entry.state.days[date];
        if (!day || day.reflection) continue;
        for (const task of day.tasks || []) {
          if (task.done || !task.time) continue;
          const at = wallMinutesFor(date, task.time);
          if (now < at - LEAD_MINUTES || now >= at) continue;
          const key = `${entry.id}|${date}|${task.id}|${task.time}`;
          if (sent.has(key)) continue;
          sent.add(key);
          const text = reminderText(task, at - now);
          await sendToUser(entry.id, subs, { ...text, tag: `task-${task.id}`, url: '/' });
        }
      }
    }
  } catch (e) {
    console.log('Påminnelser feilet:', e.message);
  } finally {
    running = false;
  }
}

function start() {
  setInterval(tick, CHECK_EVERY_MS);
  setTimeout(tick, 5000);
}

module.exports = {
  init,
  start,
  publicKey,
  subscribe,
  unsubscribe,
  sendTest,
  LEAD_MINUTES,
  // for testing
  tick,
  wallMinutesFor,
  wallMinutesNow,
};
