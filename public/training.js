// «Trening»-fanen: løftet vekt fra Hevy som graf over uke, 1 måned, 6 måneder
// eller hele året, nøkkeltall for uka/måneden/året, nivå for uka (fra
// «Oppvarming» til «Ronnie Coleman-nivå») og hva vekten tilsvarer i dyr eller
// ting. Serveren sender kg per dag (state.hevy.daily); alt summeres her.
// Lastes etter app.js og bruker state, render, showTab, TABS, api, setState,
// addDaysLocal og fmtShortDate derfra.

(function () {
  const $ = (id) => document.getElementById(id);

  /* ------------------------------------------------------------------ */
  /* Nivåer og sammenligninger                                           */
  /* ------------------------------------------------------------------ */

  const TIERS = [
    { min: 0, emoji: '🛋️', name: 'Hviledag', line: 'Ingen løft logget denne uka enda.' },
    { min: 1, emoji: '🔥', name: 'Oppvarming', line: 'Kroppen våkner. Nå kjører vi.' },
    { min: 5000, emoji: '💪', name: 'Gymgjenger', line: 'Solid innsats – du er i gang.' },
    { min: 15000, emoji: '🏋️', name: 'Seriøs løfter', line: 'Dette er ekte jern.' },
    { min: 30000, emoji: '🦍', name: 'Beast mode', line: 'Folk legger merke til deg når du går inn i gymmen.' },
    { min: 50000, emoji: '🏆', name: 'Arnold-nivå', line: 'Pumpen er ekte. Golden Era-vibber.' },
    { min: 75000, emoji: '👑', name: 'Ronnie Coleman-nivå', line: 'Yeah buddy! Light weight, baby!' },
  ];

  // Omtrentlige vekter, brukt til «det du har løftet tilsvarer …».
  const THINGS = [
    { kg: 7, one: 'bowlingkule', many: 'bowlingkuler', emoji: '🎳' },
    { kg: 30, one: 'golden retriever', many: 'golden retrievere', emoji: '🐕' },
    { kg: 80, one: 'kjøleskap', many: 'kjøleskap', emoji: '🧊' },
    { kg: 100, one: 'kjempepanda', many: 'kjempepandaer', emoji: '🐼' },
    { kg: 450, one: 'isbjørn', many: 'isbjørner', emoji: '🐻‍❄️' },
    { kg: 1500, one: 'personbil', many: 'personbiler', emoji: '🚗' },
    { kg: 2300, one: 'neshorn', many: 'neshorn', emoji: '🦏' },
    { kg: 6000, one: 'afrikansk elefant', many: 'afrikanske elefanter', emoji: '🐘' },
    { kg: 8000, one: 'Tyrannosaurus rex', many: 'T. rex-er', emoji: '🦖' },
    { kg: 12000, one: 'buss', many: 'busser', emoji: '🚌' },
    { kg: 40000, one: 'spermhval', many: 'spermhvaler', emoji: '🐋' },
    { kg: 150000, one: 'blåhval', many: 'blåhvaler', emoji: '🐳' },
  ];

  function tierFor(kg) {
    let t = TIERS[0];
    for (const x of TIERS) if (kg >= x.min) t = x;
    return t;
  }

  function nextTier(kg) {
    return TIERS.find((x) => x.min > kg) || null;
  }

  // Den største tingen du har løftet minst én av, f.eks. «2,1 busser».
  function equivalent(kg) {
    if (kg < THINGS[0].kg) return null;
    let thing = THINGS[0];
    for (const t of THINGS) if (kg >= t.kg) thing = t;
    const n = kg / thing.kg;
    const rounded = n < 10 ? Math.round(n * 10) / 10 : Math.round(n);
    const word = rounded === 1 ? thing.one : thing.many;
    return { text: `${rounded.toLocaleString('no-NO')} ${word}`, emoji: thing.emoji };
  }

  /* ------------------------------------------------------------------ */
  /* Datoer og formatering                                               */
  /* ------------------------------------------------------------------ */

  const fmtKg = (n) => `${Math.round(n).toLocaleString('no-NO')} kg`;

  function fmtCompact(n) {
    if (n >= 10000) return `${Math.round(n / 1000).toLocaleString('no-NO')}k`;
    return Math.round(n).toLocaleString('no-NO');
  }

  function weekStartOf(dateStr) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const dow = (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7; // mandag = 0
    return addDaysLocal(dateStr, -dow);
  }

  function isoWeek(dateStr) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const date = new Date(Date.UTC(y, m - 1, d));
    date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7) + 3);
    const firstThu = new Date(Date.UTC(date.getUTCFullYear(), 0, 4));
    firstThu.setUTCDate(firstThu.getUTCDate() - ((firstThu.getUTCDay() + 6) % 7) + 3);
    return 1 + Math.round((date - firstThu) / (7 * 86400000));
  }

  function monthLabel(ym, style) {
    const [y, m] = ym.split('-').map(Number);
    const s = new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('no-NO', { month: style, timeZone: 'UTC' }).replace('.', '');
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  const WEEKDAYS = ['Man', 'Tir', 'Ons', 'Tor', 'Fre', 'Lør', 'Søn'];

  function sumDays(daily, from, to) {
    let sum = 0;
    for (const [date, kg] of Object.entries(daily)) if (date >= from && date <= to) sum += kg;
    return sum;
  }

  function monthStart(dateStr, offset = 0) {
    const [y, m] = dateStr.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1 + offset, 1)).toISOString().slice(0, 10);
  }

  function monthEnd(dateStr) {
    return addDaysLocal(monthStart(dateStr, 1), -1);
  }

  /* ------------------------------------------------------------------ */
  /* Periodene i grafen                                                  */
  /* ------------------------------------------------------------------ */

  // Hver periode gir en liste søyler: { label, title, value, current, future }.
  function buckets(range, daily, today) {
    const out = [];
    if (range === 'week') {
      const ws = weekStartOf(today);
      for (let i = 0; i < 7; i += 1) {
        const d = addDaysLocal(ws, i);
        out.push({ label: WEEKDAYS[i], title: `${WEEKDAYS[i]} ${fmtShortDate(d)}`, value: daily[d] || 0, current: d === today, future: d > today });
      }
    } else if (range === 'month') {
      for (let i = 29; i >= 0; i -= 1) {
        const d = addDaysLocal(today, -i);
        out.push({ label: String(Number(d.slice(8))), title: fmtShortDate(d), value: daily[d] || 0, current: i === 0, future: false });
      }
    } else if (range === 'half') {
      const ws = weekStartOf(today);
      for (let i = 25; i >= 0; i -= 1) {
        const start = addDaysLocal(ws, -7 * i);
        const end = addDaysLocal(start, 6);
        out.push({
          label: i === 0 ? 'Nå' : `U${isoWeek(start)}`,
          title: `Uke ${isoWeek(start)} · ${fmtShortDate(start)} – ${fmtShortDate(end)}`,
          value: sumDays(daily, start, end),
          current: i === 0,
          future: false,
          isWeek: true,
        });
      }
    } else {
      const year = today.slice(0, 4);
      for (let m = 1; m <= 12; m += 1) {
        const ym = `${year}-${String(m).padStart(2, '0')}`;
        const start = `${ym}-01`;
        out.push({
          label: monthLabel(ym, 'short').slice(0, 3),
          title: monthLabel(ym, 'long') + ` ${year}`,
          value: sumDays(daily, start, monthEnd(start)),
          current: ym === today.slice(0, 7),
          future: start > today,
        });
      }
    }
    return out;
  }

  const RANGE_TEXT = {
    week: { title: 'Løftet vekt denne uka (kg per dag)', sum: 'denne uka' },
    month: { title: 'Løftet vekt siste 30 dager (kg per dag)', sum: 'siste 30 dager' },
    half: { title: 'Løftet vekt siste 6 måneder (kg per uke)', sum: 'siste 6 måneder' },
    year: { title: 'Løftet vekt i år (kg per måned)', sum: 'i år' },
  };

  let range = 'half';
  try {
    const saved = localStorage.getItem('disiplin.trainingRange');
    if (RANGE_TEXT[saved]) range = saved;
  } catch (e) {
    // privat modus o.l.
  }

  /* ------------------------------------------------------------------ */
  /* Grafen (SVG, ingen bibliotek)                                       */
  /* ------------------------------------------------------------------ */

  const SVG = 'http://www.w3.org/2000/svg';
  function el(tag, attrs, parent) {
    const node = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    if (parent) parent.appendChild(node);
    return node;
  }

  // Pene avrundede verdier på y-aksen.
  function niceScale(max, ticks) {
    const rough = max / ticks;
    const mag = 10 ** Math.floor(Math.log10(rough));
    const norm = rough / mag;
    const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
    return { step, top: Math.ceil(max / step) * step };
  }

  const tip = document.createElement('div');
  tip.className = 'training-tip';
  tip.setAttribute('role', 'status');
  tip.hidden = true;

  function showTip(b, x, y) {
    tip.innerHTML = '';
    const head = document.createElement('strong');
    head.textContent = b.title;
    const kg = document.createElement('span');
    kg.className = 'training-tip-kg';
    kg.textContent = b.future ? 'Ikke kommet enda' : fmtKg(b.value);
    tip.append(head, kg);
    if (!b.future) {
      const eq = equivalent(b.value);
      const parts = [];
      if (b.isWeek) {
        const t = tierFor(b.value);
        parts.push(`${t.emoji} ${t.name}`);
      }
      if (eq) parts.push(`≈ ${eq.text} ${eq.emoji}`);
      if (parts.length) {
        const more = document.createElement('span');
        more.textContent = parts.join(' · ');
        tip.appendChild(more);
      }
    }
    tip.hidden = false;
    const box = $('training-chart');
    const maxX = box.clientWidth - tip.offsetWidth - 4;
    tip.style.left = `${Math.max(4, Math.min(maxX, x - tip.offsetWidth / 2))}px`;
    tip.style.top = `${Math.max(0, y - tip.offsetHeight - 10)}px`;
  }

  function drawChart(list) {
    const box = $('training-chart');
    const width = box.clientWidth;
    if (!width) return;
    tip.hidden = true;
    const height = width < 480 ? 210 : 250;
    const pad = { l: 40, r: 6, t: 24, b: 26 };
    const plotW = width - pad.l - pad.r;
    const plotH = height - pad.t - pad.b;
    const max = Math.max(...list.map((b) => b.value), 1000);
    const { step, top } = niceScale(max, 4);
    const y = (v) => pad.t + plotH - (v / top) * plotH;

    box.innerHTML = '';
    const svg = el('svg', { viewBox: `0 0 ${width} ${height}`, width, height, class: 'training-svg' }, box);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', `${RANGE_TEXT[range].title}: ` + list.filter((b) => !b.future).map((b) => `${b.title} ${fmtKg(b.value)}`).join(', '));

    // Rutenett og y-akse: hårfine og diskré.
    for (let v = 0; v <= top + 0.5; v += step) {
      const yy = Math.round(y(v)) + 0.5;
      el('line', { x1: pad.l, x2: width - pad.r, y1: yy, y2: yy, class: v === 0 ? 'axis' : 'grid' }, svg);
      const label = el('text', { x: pad.l - 8, y: yy + 4, class: 'tick', 'text-anchor': 'end' }, svg);
      label.textContent = fmtCompact(v);
    }

    const slot = plotW / list.length;
    const bw = Math.min(24, Math.max(3, slot - 2 < slot * 0.62 ? slot - 2 : slot * 0.62));
    const labelEvery = Math.max(1, Math.ceil(30 / slot));
    const last = list.length - 1;
    // Fremhev siste «nå»-søyle; tall vises bare på den.
    const nowIndex = list.findIndex((b) => b.current);

    list.forEach((b, i) => {
      const cx = pad.l + slot * i + slot / 2;
      const yb = pad.t + plotH;
      if (b.value > 0) {
        const yTop = y(b.value);
        const h = yb - yTop;
        const r = Math.min(4, h, bw / 2);
        const x0 = cx - bw / 2;
        const x1 = cx + bw / 2;
        const d = `M${x0},${yb} V${yTop + r} Q${x0},${yTop} ${x0 + r},${yTop} H${x1 - r} Q${x1},${yTop} ${x1},${yTop + r} V${yb} Z`;
        el('path', { d, class: `bar${b.current ? ' current' : ''}` }, svg);
      } else if (!b.future) {
        el('rect', { x: cx - bw / 2, y: yb - 2, width: bw, height: 2, rx: 1, class: 'bar-empty' }, svg);
      }

      if (i === nowIndex && b.value > 0) {
        const v = el('text', { x: cx, y: y(b.value) - 8, class: 'value', 'text-anchor': 'middle' }, svg);
        v.textContent = fmtCompact(b.value);
      }

      // Etiketter: hver n-te, men alltid den siste/nå.
      if ((last - i) % labelEvery === 0 || i === nowIndex) {
        if (i !== nowIndex && Math.abs(i - nowIndex) < labelEvery && nowIndex >= 0) {
          // Hopp over etiketter som ville kollidert med «nå».
        } else {
          const xl = el('text', { x: cx, y: height - 8, class: `xlabel${b.current ? ' current' : ''}${b.future ? ' future' : ''}`, 'text-anchor': 'middle' }, svg);
          xl.textContent = b.label;
        }
      }

      // Stort treffområde (hele kolonnen) for musepeker og trykk.
      const hit = el('rect', { x: pad.l + slot * i, y: pad.t, width: slot, height: plotH, class: 'hit' }, svg);
      const show = () => showTip(b, cx, y(b.value));
      hit.addEventListener('pointerenter', show);
      hit.addEventListener('pointerdown', show);
      hit.addEventListener('pointerleave', (e) => {
        if (e.pointerType === 'mouse') tip.hidden = true;
      });
    });

    box.appendChild(tip);
  }

  document.addEventListener('pointerdown', (e) => {
    if (!tip.hidden && !e.target.closest('#training-chart')) tip.hidden = true;
  });

  /* ------------------------------------------------------------------ */
  /* Nivå for uka (over nøkkeltallene) og linje i Hevy-kortet            */
  /* ------------------------------------------------------------------ */

  const level = document.createElement('div');
  level.className = 'training-level';
  level.innerHTML =
    '<div class="training-level-emoji" id="tlevel-emoji" aria-hidden="true"></div>' +
    '<div class="training-level-body">' +
    '<span class="training-level-label">Nivå denne uka</span>' +
    '<span class="training-level-name" id="tlevel-name"></span>' +
    '<span class="training-level-line" id="tlevel-line"></span>' +
    '<span class="training-level-eq" id="tlevel-eq"></span>' +
    '<div class="training-level-next">' +
    '<div class="training-level-track"><div class="training-level-fill" id="tlevel-fill"></div></div>' +
    '<span id="tlevel-next"></span>' +
    '</div>' +
    '</div>';
  $('training-connected').prepend(level);

  const hevyLevel = document.createElement('p');
  hevyLevel.className = 'hevy-level';
  hevyLevel.hidden = true;
  $('hevy-connected').prepend(hevyLevel);

  function renderLevel(kg) {
    const t = tierFor(kg);
    const next = nextTier(kg);
    const eq = equivalent(kg);
    $('tlevel-emoji').textContent = t.emoji;
    $('tlevel-name').textContent = t.name;
    $('tlevel-line').textContent = t.line;
    $('tlevel-eq').textContent = eq ? `Det du har løftet denne uka tilsvarer ≈ ${eq.text} ${eq.emoji}` : '';
    $('tlevel-eq').hidden = !eq;
    level.dataset.tier = String(TIERS.indexOf(t));
    if (next) {
      const pct = Math.max(0, Math.min(100, ((kg - t.min) / (next.min - t.min)) * 100));
      $('tlevel-fill').style.width = `${pct}%`;
      $('tlevel-next').textContent = `${fmtKg(next.min - kg)} igjen til ${next.name} ${next.emoji}`;
    } else {
      $('tlevel-fill').style.width = '100%';
      $('tlevel-next').textContent = 'Høyeste nivå. Det finnes ikke mer.';
    }
    hevyLevel.textContent = `${t.emoji} ${t.name} denne uka${eq ? ` · ≈ ${eq.text} ${eq.emoji}` : ''}`;
  }

  // Sammenligner med samme tidspunkt i forrige periode, så en uke/måned som
  // bare er halvveis ikke ser dårlig ut mot en hel.
  function deltaText(cur, prev, what) {
    if (!prev) return cur > 0 ? `Ingen løft på samme tid ${what}` : 'Ingen økter logget enda';
    const pct = Math.round(((cur - prev) / prev) * 100);
    return `${pct >= 0 ? '↑' : '↓'} ${Math.abs(pct)} % mot samme tid ${what}`;
  }

  function renderStats(daily, today) {
    const ws = weekStartOf(today);
    const week = sumDays(daily, ws, addDaysLocal(ws, 6));
    const lastWeek = sumDays(daily, addDaysLocal(ws, -7), addDaysLocal(today, -7));
    $('tstat-week').textContent = fmtKg(week);
    $('tstat-week-sub').textContent = deltaText(week, lastWeek, 'forrige uke');

    const ms = monthStart(today);
    const month = sumDays(daily, ms, monthEnd(ms));
    const prevMs = monthStart(today, -1);
    const sameDay = addDaysLocal(prevMs, Number(today.slice(8)) - 1);
    const prevEnd = monthEnd(prevMs);
    const lastMonth = sumDays(daily, prevMs, sameDay < prevEnd ? sameDay : prevEnd);
    $('tstat-month').textContent = fmtKg(month);
    $('tstat-month-sub').textContent = deltaText(month, lastMonth, `i ${monthLabel(prevMs.slice(0, 7), 'long').toLowerCase()}`);

    const year = today.slice(0, 4);
    const yearKg = sumDays(daily, `${year}-01-01`, `${year}-12-31`);
    $('tstat-year-label').textContent = `I år (${year})`;
    $('tstat-year').textContent = fmtKg(yearKg);
    const eq = equivalent(yearKg);
    $('tstat-year-sub').textContent = eq ? `≈ ${eq.text} ${eq.emoji}` : 'Ingen løft i år enda';
    $('training-year-btn').textContent = year;

    renderLevel(week);
  }

  function renderRange(daily, today) {
    const list = buckets(range, daily, today);
    $('training-chart-title').textContent = RANGE_TEXT[range].title;
    document.querySelectorAll('#training-range-seg .seg-btn').forEach((b) => {
      const on = b.dataset.range === range;
      b.classList.toggle('active', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
    });
    const total = list.reduce((s, b) => s + b.value, 0);
    const eq = equivalent(total);
    $('training-chart-sum').textContent = `Totalt ${RANGE_TEXT[range].sum}: ${fmtKg(total)}${eq ? ` – omtrent ${eq.text} ${eq.emoji}` : ''}`;

    const body = $('training-table-body');
    body.innerHTML = '';
    for (const b of [...list].reverse()) {
      if (b.future) continue;
      const tr = document.createElement('tr');
      const e = equivalent(b.value);
      for (const text of [b.title, fmtKg(b.value), e ? `≈ ${e.text} ${e.emoji}` : '–']) {
        const td = document.createElement('td');
        td.textContent = text;
        tr.appendChild(td);
      }
      body.appendChild(tr);
    }

    drawChart(list);
  }

  $('training-range-seg').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn || !state || !state.hevy || !state.hevy.daily) return;
    range = btn.dataset.range;
    try {
      localStorage.setItem('disiplin.trainingRange', range);
    } catch (err) {
      // huskes bare ikke
    }
    renderRange(state.hevy.daily, state.today.date);
  });

  let lastKey = '';

  function renderTraining(force) {
    const h = state.hevy || {};
    const ready = !!h.connected && !!h.daily;
    $('training-connected').hidden = !ready;
    $('training-empty').hidden = ready || !!h.connected;
    hevyLevel.hidden = !ready;
    if (!h.connected) {
      $('training-range').textContent = 'Ikke koblet til';
      return;
    }
    if (!ready) {
      $('training-range').textContent = 'Henter fra Hevy …';
      return;
    }
    $('training-range').textContent = h.lastSyncAt
      ? `Oppdatert ${new Date(h.lastSyncAt).toLocaleTimeString('no-NO', { hour: '2-digit', minute: '2-digit' })}`
      : 'Fra Hevy';
    const today = state.today.date;
    renderStats(h.daily, today);
    const key = `${range}|${today}|${JSON.stringify(h.daily)}`;
    if (force || key !== lastKey || !$('training-chart').firstChild) {
      lastKey = key;
      renderRange(h.daily, today);
    }
  }

  // Tegn grafen på nytt når bredden endrer seg (eller fanen blir synlig).
  if (window.ResizeObserver) {
    let lastWidth = 0;
    new ResizeObserver(() => {
      const w = $('training-chart').clientWidth;
      if (w && w !== lastWidth && state && state.hevy && state.hevy.daily) {
        lastWidth = w;
        drawChart(buckets(range, state.hevy.daily, state.today.date));
      }
    }).observe($('training-chart'));
  }

  /* ------------------------------------------------------------------ */
  /* Hent ferske tall fra Hevy når fanen åpnes                          */
  /* ------------------------------------------------------------------ */

  let syncing = false;
  let lastAttempt = 0;

  async function maybeSync() {
    const h = state && state.hevy;
    if (!h || !h.connected || syncing) return;
    const age = h.lastSyncAt ? Date.now() - Date.parse(h.lastSyncAt) : Infinity;
    const stale = age > 30 * 60 * 1000 || !h.daily;
    if (!stale || Date.now() - lastAttempt < 2 * 60 * 1000) return;
    syncing = true;
    lastAttempt = Date.now();
    $('training-range').textContent = 'Oppdaterer …';
    try {
      setState(await api('/api/hevy/sync', { method: 'POST' }));
      render();
    } catch (err) {
      // Stille - Hevy-kortet viser eventuelle synkfeil selv.
    } finally {
      syncing = false;
      if (state) renderTraining(true);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Koble inn i app.js                                                  */
  /* ------------------------------------------------------------------ */

  TABS.push('training');

  const showTabBefore = showTab;
  showTab = function showTabWithTraining(name) {
    showTabBefore(name);
    if (name === 'training' && state) {
      renderTraining(true);
      maybeSync();
    }
  };

  const renderBefore = render;
  render = function renderWithTraining() {
    renderBefore();
    if (state) renderTraining();
  };
})();
