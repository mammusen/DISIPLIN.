// «Coach»: måltider med kalorier og protein (AI-anslag fra bilde via Googles
// Gemini-API, gratisnivået), dagsmål, og et kryptert bildearkiv for
// progresjonsbilder. Bildene krypteres i nettleseren med en kode bare du vet
// - serveren lagrer kun kryptert data og kan ikke se dem.
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const db = require('./db');
const { todayStr, yesterday, addDays, TZ } = require('./dates');

const DEFAULT_GOALS = { kcal: 2500, protein: 150 };
const MAX_SCANS_PER_DAY = 60;
const MAX_PHOTOS = 600;
const MAX_THUMB_BYTES = 400 * 1024;
const MAX_PHOTO_BYTES = 6 * 1024 * 1024;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// --- Tilstand -------------------------------------------------------------

function getCoach(data) {
  if (!data.coach || typeof data.coach !== 'object') data.coach = {};
  const c = data.coach;
  if (!c.goals) c.goals = { ...DEFAULT_GOALS };
  if (!c.meals || typeof c.meals !== 'object') c.meals = {};
  if (c.vault === undefined) c.vault = null;
  return c;
}

const sum = (list, key) => Math.round(list.reduce((s, m) => s + (Number(m[key]) || 0), 0));

function publicCoach(data, today) {
  const c = getCoach(data);
  const week = [];
  for (let i = 6; i >= 0; i -= 1) {
    const date = addDays(today, -i);
    const meals = c.meals[date] || [];
    week.push({ date, kcal: sum(meals, 'kcal'), protein: sum(meals, 'protein'), count: meals.length });
  }
  return {
    goals: c.goals,
    today: c.meals[today] || [],
    yesterday: c.meals[yesterday(today)] || [],
    week,
    aiEnabled: !!process.env.GEMINI_API_KEY,
    vault: c.vault ? { salt: c.vault.salt, check: c.vault.check } : null,
  };
}

// --- Hjelpere ---------------------------------------------------------------

function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > max) {
        reject(Object.assign(new Error('For stort bilde'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        reject(Object.assign(new Error('Ugyldig JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function num(v, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.min(max, Math.max(min, n));
}

function cleanText(v, max) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
}

function cleanItems(items) {
  if (!Array.isArray(items)) return [];
  return items.slice(0, 25).map((it) => ({
    name: cleanText(it && it.name, 60) || 'Ukjent',
    grams: Math.round(num(it && it.grams, 0, 3000)),
    kcal: Math.round(num(it && it.kcal, 0, 5000)),
    protein: Math.round(num(it && it.protein, 0, 500) * 10) / 10,
  }));
}

function osloTime() {
  return new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
}

function b64ToBuffer(s, max) {
  if (typeof s !== 'string' || !/^[A-Za-z0-9+/=_-]+$/.test(s)) return null;
  const buf = Buffer.from(s, 'base64');
  if (!buf.length || buf.length > max) return null;
  return buf;
}

// --- Gemini (bilde → måltid) ---------------------------------------------------

const GEMINI_BASE = process.env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com';
const MODELS = [...new Set([process.env.GEMINI_MODEL, 'gemini-2.5-flash', 'gemini-3.5-flash', 'gemini-flash-latest'].filter(Boolean))];
let workingModel = null;

const MEAL_SCHEMA = {
  type: 'OBJECT',
  properties: {
    name: { type: 'STRING', description: 'Kort navn på måltidet, på norsk' },
    items: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING', description: 'Matvare eller rett, på norsk' },
          grams: { type: 'NUMBER', description: 'Anslått mengde i gram' },
          kcal: { type: 'NUMBER', description: 'Kalorier for denne mengden' },
          protein: { type: 'NUMBER', description: 'Gram protein for denne mengden' },
        },
        required: ['name', 'grams', 'kcal', 'protein'],
      },
    },
    note: { type: 'STRING', description: 'Kort kommentar, f.eks. usikkerhet. Tom hvis ikke nødvendig.' },
  },
  required: ['name', 'items'],
};

const PROMPT =
  'Du er en erfaren ernæringsfysiolog. Bildet viser et måltid. Finn hver matvare eller rett på bildet, ' +
  'anslå mengden i gram ut fra størrelsen på tallerken, bestikk, hender og emballasje, og regn ut kalorier (kcal) ' +
  'og protein (gram) for hver del. Ta med saus, dressing, olje, smør og drikke hvis det synes. Bruk norske navn og ' +
  'vanlige norske næringsverdier. Gi måltidet et kort navn. Er du usikker, gi ditt beste realistiske anslag og nevn ' +
  'det kort i note. Viser bildet ikke mat, returner en tom liste og forklar det i note.';

function postJson(url, headers, body, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'http:' ? http : https;
    const payload = Buffer.from(JSON.stringify(body));
    const req = lib.request(
      {
        method: 'POST',
        hostname: u.hostname,
        port: u.port || (u.protocol === 'http:' ? 80 : 443),
        path: u.pathname + u.search,
        headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length, ...headers },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch (e) {
            // ikke JSON
          }
          resolve({ status: res.statusCode, json, text });
        });
      }
    );
    req.on('error', () => reject(new Error('Fikk ikke kontakt med AI-tjenesten')));
    req.setTimeout(timeoutMs, () => req.destroy(new Error('AI-tjenesten brukte for lang tid')));
    req.end(payload);
  });
}

function parseMeal(json) {
  const cand = json && Array.isArray(json.candidates) ? json.candidates[0] : null;
  if (!cand) {
    const reason = json && json.promptFeedback && json.promptFeedback.blockReason;
    throw new Error(reason ? 'AI-tjenesten ville ikke analysere bildet.' : 'Fikk ikke noe svar fra AI-tjenesten.');
  }
  const parts = (cand.content && cand.content.parts) || [];
  let text = parts.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join('').trim();
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error('Skjønte ikke svaret fra AI-tjenesten. Prøv igjen.');
  }
  const items = cleanItems(parsed.items);
  return {
    name: cleanText(parsed.name, 60) || 'Måltid',
    items,
    note: cleanText(parsed.note, 240),
    kcal: sum(items, 'kcal'),
    protein: Math.round(items.reduce((s, it) => s + it.protein, 0) * 10) / 10,
  };
}

async function analyzeMeal(imageB64, hint) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw Object.assign(new Error('Skanning er ikke slått på enda: legg inn GEMINI_API_KEY i Render.'), { status: 503 });
  let prompt = PROMPT;
  if (hint) prompt += ` Brukeren forteller om måltidet: «${hint}». Bruk dette.`;
  const body = {
    contents: [{ role: 'user', parts: [{ inline_data: { mime_type: 'image/jpeg', data: imageB64 } }, { text: prompt }] }],
    generationConfig: { temperature: 0.2, responseMimeType: 'application/json', responseSchema: MEAL_SCHEMA },
  };
  const order = workingModel ? [workingModel, ...MODELS.filter((m) => m !== workingModel)] : MODELS;
  for (const model of order) {
    const r = await postJson(`${GEMINI_BASE}/v1beta/models/${model}:generateContent`, { 'x-goog-api-key': key }, body);
    if (r.status === 404) continue; // modellen finnes ikke (lenger) - prøv neste
    const msg = (r.json && r.json.error && r.json.error.message) || '';
    if (r.status === 429) throw Object.assign(new Error('Gratisgrensen hos Google er nådd for nå. Prøv igjen litt senere.'), { status: 429 });
    if (r.status === 400 && /api key/i.test(msg)) throw Object.assign(new Error('Google avviste API-nøkkelen. Sjekk GEMINI_API_KEY i Render.'), { status: 502 });
    if (r.status === 403) throw Object.assign(new Error('Google avviste forespørselen. Sjekk at API-nøkkelen er riktig og aktiv.'), { status: 502 });
    if (r.status >= 400) {
      console.log(`Gemini-feil (${r.status}) for ${model}: ${msg.slice(0, 200)}`);
      throw Object.assign(new Error(`AI-tjenesten svarte med en feil (${r.status}). Prøv igjen.`), { status: 502 });
    }
    workingModel = model;
    return parseMeal(r.json);
  }
  throw Object.assign(new Error('Fant ingen tilgjengelig Gemini-modell.'), { status: 502 });
}

const scans = new Map(); // brukerId -> { date, count }

function takeScan(userId) {
  const today = todayStr();
  const s = scans.get(userId);
  if (!s || s.date !== today) {
    scans.set(userId, { date: today, count: 1 });
    return true;
  }
  if (s.count >= MAX_SCANS_PER_DAY) return false;
  s.count += 1;
  return true;
}

// --- Endepunkter ------------------------------------------------------------------

// Returnerer true hvis forespørselen ble håndtert.
async function handle(req, res, user, pathname, { sendJson, publicState }) {
  const method = req.method;
  const state = async () => sendJson(res, 200, await publicState(user.id, user.username, user.theme));
  let m;

  try {
    // Skann et måltid (bildet lagres ikke).
    if (pathname === '/api/coach/scan' && method === 'POST') {
      const body = await readBody(req, 4 * 1024 * 1024);
      const image = typeof body.image === 'string' ? body.image.replace(/^data:image\/\w+;base64,/, '') : '';
      if (!b64ToBuffer(image, 3 * 1024 * 1024)) return sendJson(res, 400, { error: 'Mangler bilde' }), true;
      if (!takeScan(user.id)) return sendJson(res, 429, { error: 'Du har skannet mange måltider i dag. Prøv igjen i morgen.' }), true;
      const meal = await analyzeMeal(image, cleanText(body.hint, 200));
      return sendJson(res, 200, { meal }), true;
    }

    if (pathname === '/api/coach/meals' && method === 'POST') {
      const body = await readBody(req, 100 * 1024);
      const today = todayStr();
      const date = body.date || today;
      if (date !== today && date !== yesterday(today)) return sendJson(res, 400, { error: 'Måltider kan bare legges inn for i dag og i går' }), true;
      const name = cleanText(body.name, 60);
      if (!name) return sendJson(res, 400, { error: 'Måltidet må ha et navn' }), true;
      const items = cleanItems(body.items);
      const meal = {
        id: crypto.randomUUID(),
        name,
        time: osloTime(),
        kcal: items.length ? sum(items, 'kcal') : Math.round(num(body.kcal, 0, 10000)),
        protein: items.length
          ? Math.round(items.reduce((s, it) => s + it.protein, 0) * 10) / 10
          : Math.round(num(body.protein, 0, 1000) * 10) / 10,
        source: body.source === 'ai' ? 'ai' : 'manual',
      };
      if (items.length) meal.items = items;
      const data = await db.loadState(user.id);
      const c = getCoach(data);
      if (!c.meals[date]) c.meals[date] = [];
      c.meals[date].push(meal);
      await db.saveState(user.id, data);
      return await state(), true;
    }

    m = pathname.match(/^\/api\/coach\/meals\/(\d{4}-\d{2}-\d{2})\/([^/]+)$/);
    if (m && method === 'DELETE') {
      const data = await db.loadState(user.id);
      const c = getCoach(data);
      const list = c.meals[m[1]] || [];
      c.meals[m[1]] = list.filter((x) => x.id !== decodeURIComponent(m[2]));
      if (!c.meals[m[1]].length) delete c.meals[m[1]];
      await db.saveState(user.id, data);
      return await state(), true;
    }

    if (pathname === '/api/coach/goals' && method === 'PATCH') {
      const body = await readBody(req, 10 * 1024);
      const data = await db.loadState(user.id);
      const c = getCoach(data);
      if (body.kcal != null) c.goals.kcal = Math.round(num(body.kcal, 800, 8000));
      if (body.protein != null) c.goals.protein = Math.round(num(body.protein, 0, 500));
      await db.saveState(user.id, data);
      return await state(), true;
    }

    // --- Kryptert bildearkiv ---

    if (pathname === '/api/coach/vault' && method === 'POST') {
      const body = await readBody(req, 10 * 1024);
      const salt = cleanText(body.salt, 100);
      const check = cleanText(body.check, 400);
      if (!salt || !check) return sendJson(res, 400, { error: 'Mangler nøkkeldata' }), true;
      const data = await db.loadState(user.id);
      const c = getCoach(data);
      if (c.vault) return sendJson(res, 409, { error: 'Bildearkivet har allerede en kode' }), true;
      c.vault = { salt, check, createdAt: new Date().toISOString() };
      await db.saveState(user.id, data);
      return await state(), true;
    }

    if (pathname === '/api/coach/vault' && method === 'DELETE') {
      // Glemt kode: slett alle bildene og start på nytt.
      await db.deleteAllPhotos(user.id);
      const data = await db.loadState(user.id);
      getCoach(data).vault = null;
      await db.saveState(user.id, data);
      return await state(), true;
    }

    if (pathname === '/api/coach/photos' && method === 'GET') {
      return sendJson(res, 200, { photos: await db.listPhotos(user.id) }), true;
    }

    if (pathname === '/api/coach/photos' && method === 'POST') {
      const body = await readBody(req, 10 * 1024 * 1024);
      const data = await db.loadState(user.id);
      if (!getCoach(data).vault) return sendJson(res, 400, { error: 'Lag en kode for bildearkivet først' }), true;
      const takenOn = DATE_RE.test(body.takenOn || '') ? body.takenOn : todayStr();
      const thumb = b64ToBuffer(body.thumb, MAX_THUMB_BYTES);
      const full = b64ToBuffer(body.data, MAX_PHOTO_BYTES);
      const info = cleanText(body.info, 2000);
      if (!thumb || !full) return sendJson(res, 400, { error: 'Bildet mangler eller er for stort' }), true;
      if ((await db.listPhotos(user.id)).length >= MAX_PHOTOS) return sendJson(res, 400, { error: `Maks ${MAX_PHOTOS} bilder` }), true;
      const photo = { id: crypto.randomUUID(), profileId: user.id, takenOn, info, thumb, data: full };
      await db.addPhoto(photo);
      return sendJson(res, 200, { photo: { id: photo.id, takenOn, info, createdAt: new Date().toISOString() } }), true;
    }

    m = pathname.match(/^\/api\/coach\/photos\/([0-9a-f-]{36})\/(thumb|full)$/);
    if (m && method === 'GET') {
      const blob = await db.getPhotoBlob(user.id, m[1], m[2]);
      if (!blob) return sendJson(res, 404, { error: 'Fant ikke bildet' }), true;
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': blob.length,
        'Cache-Control': 'private, max-age=31536000, immutable',
      });
      res.end(blob);
      return true;
    }

    m = pathname.match(/^\/api\/coach\/photos\/([0-9a-f-]{36})$/);
    if (m && method === 'DELETE') {
      await db.deletePhoto(user.id, m[1]);
      return sendJson(res, 200, { ok: true }), true;
    }
  } catch (err) {
    sendJson(res, err.status || 500, { error: err.message || 'Noe gikk galt' });
    return true;
  }
  return false;
}

module.exports = { handle, publicCoach, analyzeMeal, parseMeal, MODELS };
