// Klokkeslett på oppgaver. En oppgave kan ha `time` ('HH:MM') og eventuelt
// `until` ('HH:MM', sluttid hvis du skrev et tidsrom). Klokkeslett kan settes
// i eget felt, eller plukkes ut av teksten: «Trening kl 18», «Møte 14:30»,
// «kl. 9.15 tannlege», «Jobb 08:00-16:00». Tidspunktet fjernes da fra
// teksten, så oppgaven bare heter «Trening», «Møte» osv.

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function normalizeTime(value) {
  if (value == null || value === '') return null;
  const s = String(value).trim();
  const m = s.match(/^(\d{1,2})[:.](\d{2})$/) || s.match(/^(\d{1,2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = m[2] == null ? 0 : Number(m[2]);
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

function isValidTime(value) {
  return typeof value === 'string' && TIME_RE.test(value);
}

const END = '(?=$|[\\s,;!?)])';
const RANGE = '(?:\\s*[-–]\\s*(?:kl\\.?\\s*)?(\\d{1,2})(?:[:.](\\d{2}))?)?';
// «kl 18», «kl. 18.30», «klokka 9», «kl 18-20»
const KL_RE = new RegExp(`(^|[\\s(])(?:kl\\.?|klokka|klokken)\\s*(\\d{1,2})(?:[:.](\\d{2}))?${RANGE}\\.?${END}`, 'i');
// «18:30», «08:00-16:00» (kolon kreves, så datoer som 18.12 ikke tas)
const COLON_RE = new RegExp(`(^|[\\s(])(\\d{1,2}):(\\d{2})(?:\\s*[-–]\\s*(\\d{1,2}):(\\d{2}))?${END}`);

function tidy(title, startedWithTime) {
  let t = title
    .replace(/\(\s*\)/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([!?.,])/g, '$1')
    .trim()
    .replace(/^[\s,;:@\-–]+/, '')
    .replace(/[\s,;:@\-–]+$/, '')
    .replace(/\s+(fra|på|ved|rundt|ca\.?|cirka)$/i, '')
    .trim();
  if (startedWithTime && t) t = t.charAt(0).toUpperCase() + t.slice(1);
  return t;
}

// Finner et klokkeslett i teksten. Returnerer { title, time, until } med
// tidspunktet fjernet fra teksten, eller null hvis ingenting ble funnet.
function extractTime(title) {
  if (!title) return null;
  for (const re of [KL_RE, COLON_RE]) {
    const m = title.match(re);
    if (!m) continue;
    const time = normalizeTime(`${m[2]}:${m[3] || '00'}`);
    if (!time) continue;
    const until = m[4] != null ? normalizeTime(`${m[4]}:${m[5] || '00'}`) : null;
    const start = m.index + m[1].length;
    const rest = tidy(title.slice(0, start) + ' ' + title.slice(m.index + m[0].length), start === 0);
    if (!rest) return null; // bare et klokkeslett - la teksten stå
    return { title: rest, time, until };
  }
  return null;
}

module.exports = { normalizeTime, isValidTime, extractTime };
