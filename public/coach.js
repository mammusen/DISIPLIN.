// «Coach»-fanen: Mat (skann tallerkenen → kalorier og protein), Trening
// (det som før var Trening-fanen) og Progresjon (krypterte progresjonsbilder).
// Lastes etter app.js og bruker state, api, setState, render, showToast og
// showTab derfra.
//
// Progresjonsbildene krypteres her i nettleseren (AES-GCM, nøkkel avledet fra
// koden din med PBKDF2) før de sendes til serveren. Serveren lagrer bare
// kryptert data og ser aldri koden eller bildene.

(function () {
  const $ = (id) => document.getElementById(id);
  const fmt = (n) => Math.round(n).toLocaleString('no-NO');
  const fmt1 = (n) => (Math.round(n * 10) / 10).toLocaleString('no-NO');

  /* ------------------------------------------------------------------ */
  /* Undermeny: Mat · Trening · Progresjon                               */
  /* ------------------------------------------------------------------ */

  const SECTION_KEY = 'disiplin.coachSection';
  let section = 'food';
  try {
    const saved = localStorage.getItem(SECTION_KEY);
    if (['food', 'training', 'progress'].includes(saved)) section = saved;
  } catch (e) {
    // ikke tilgjengelig
  }

  function showSection(name) {
    section = name;
    try {
      localStorage.setItem(SECTION_KEY, name);
    } catch (e) {
      // huskes bare ikke
    }
    document.querySelectorAll('#coach-nav .seg-btn').forEach((b) => {
      const on = b.dataset.section === name;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    document.querySelectorAll('.coach-section').forEach((s) => {
      s.hidden = s.dataset.section !== name;
    });
    if (name === 'progress') vaultRender();
  }

  $('coach-nav').addEventListener('click', (e) => {
    const b = e.target.closest('.seg-btn');
    if (b) showSection(b.dataset.section);
  });
  showSection(section);

  /* ------------------------------------------------------------------ */
  /* Bilder: skaler ned og gjør om til JPEG (fjerner også posisjonsdata)  */
  /* ------------------------------------------------------------------ */

  async function loadImage(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return img;
    } catch (e) {
      throw new Error('Klarte ikke å lese bildet.');
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }

  function toJpeg(img, maxSide, quality) {
    const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    return new Promise((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Klarte ikke å behandle bildet.'))), 'image/jpeg', quality)
    );
  }

  function bytesToB64(bytes) {
    let s = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    return btoa(s);
  }

  function b64ToBytes(b64) {
    const raw = atob(b64.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  }

  /* ------------------------------------------------------------------ */
  /* Mat                                                                 */
  /* ------------------------------------------------------------------ */

  let scan = null; // { meal, imageB64 }

  function coachState() {
    return (state && state.coach) || null;
  }

  function renderFood() {
    const c = coachState();
    if (!c) return;
    const meals = c.today || [];
    const kcal = meals.reduce((s, m) => s + (m.kcal || 0), 0);
    const protein = meals.reduce((s, m) => s + (m.protein || 0), 0);
    const g = c.goals;

    $('coach-goal-pill').textContent = '🎯 Endre mål';
    $('coach-kcal').textContent = fmt(kcal);
    $('coach-kcal-goal').textContent = fmt(g.kcal);
    $('coach-protein').textContent = fmt1(protein);
    $('coach-protein-goal').textContent = fmt(g.protein);
    setBar('kcal', kcal, g.kcal, (left) => (left >= 0 ? `${fmt(left)} kcal igjen` : `${fmt(-left)} kcal over målet`));
    setBar('protein', protein, g.protein, (left) => (left > 0 ? `${fmt1(left)} g igjen` : 'Målet er nådd 💪'));

    $('coach-ai-off').hidden = !!c.aiEnabled;
    $('coach-scan-btn').classList.toggle('disabled-look', !c.aiEnabled);

    const ul = $('coach-meals');
    ul.innerHTML = '';
    [...meals].reverse().forEach((m) => {
      const li = document.createElement('li');
      li.className = 'coach-meal';
      const time = document.createElement('span');
      time.className = 'coach-meal-time';
      time.textContent = m.time || '';
      const body = document.createElement('div');
      body.className = 'coach-meal-body';
      const name = document.createElement('strong');
      name.textContent = (m.source === 'ai' ? '📷 ' : '') + m.name;
      body.appendChild(name);
      if (m.items && m.items.length) {
        const items = document.createElement('span');
        items.className = 'coach-meal-items';
        items.textContent = m.items.map((it) => it.name).join(', ');
        body.appendChild(items);
      }
      const nums = document.createElement('span');
      nums.className = 'coach-meal-nums';
      nums.innerHTML = `<b>${fmt(m.kcal)}</b> kcal · ${fmt1(m.protein)} g`;
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'remove';
      rm.textContent = '✕';
      rm.title = 'Fjern måltidet';
      rm.addEventListener('click', async () => {
        try {
          setState(await api(`/api/coach/meals/${state.today.date}/${m.id}`, { method: 'DELETE' }));
          render();
        } catch (err) {
          showToast(err.message);
        }
      });
      li.append(time, body, nums, rm);
      ul.appendChild(li);
    });
    $('coach-meals-empty').hidden = meals.length > 0;

    renderWeek(c);
  }

  function setBar(kind, value, goal, leftText) {
    const pct = goal > 0 ? Math.min(100, (value / goal) * 100) : 0;
    $(`coach-${kind}-fill`).style.width = `${pct}%`;
    $(`cstat-${kind}`).classList.toggle('over', kind === 'kcal' && value > goal);
    $(`cstat-${kind}`).classList.toggle('reached', kind === 'protein' && value >= goal && goal > 0);
    $(`coach-${kind}-left`).textContent = leftText(goal - value);
  }

  // Siste 7 dager: én søyle per dag, stiplet linje for målet.
  const SVGNS = 'http://www.w3.org/2000/svg';
  function svgEl(tag, attrs, parent) {
    const n = document.createElementNS(SVGNS, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    if (parent) parent.appendChild(n);
    return n;
  }

  function renderWeek(c) {
    const box = $('coach-week');
    const width = box.clientWidth;
    if (!width) return;
    const days = c.week || [];
    const goal = c.goals.kcal;
    const height = 190;
    const pad = { t: 22, b: 26, l: 4, r: 4 };
    const plotH = height - pad.t - pad.b;
    const max = Math.max(goal * 1.15, ...days.map((d) => d.kcal), 1);
    const y = (v) => pad.t + plotH - (v / max) * plotH;
    const slot = (width - pad.l - pad.r) / days.length;
    const bw = Math.min(28, slot * 0.55);

    box.innerHTML = '';
    const svg = svgEl('svg', { viewBox: `0 0 ${width} ${height}`, width, height, class: 'coach-week-svg', role: 'img' }, box);
    svg.setAttribute('aria-label', 'Kalorier siste 7 dager: ' + days.map((d) => `${d.date} ${fmt(d.kcal)} kcal`).join(', '));
    svgEl('line', { x1: pad.l, x2: width - pad.r, y1: pad.t + plotH + 0.5, y2: pad.t + plotH + 0.5, class: 'axis' }, svg);

    days.forEach((d, i) => {
      const cx = pad.l + slot * i + slot / 2;
      const isToday = i === days.length - 1;
      if (d.kcal > 0) {
        const top = y(d.kcal);
        const h = pad.t + plotH - top;
        const r = Math.min(4, h, bw / 2);
        const x0 = cx - bw / 2;
        const x1 = cx + bw / 2;
        const yb = pad.t + plotH;
        svgEl('path', {
          d: `M${x0},${yb} V${top + r} Q${x0},${top} ${x0 + r},${top} H${x1 - r} Q${x1},${top} ${x1},${top + r} V${yb} Z`,
          class: 'bar' + (isToday ? ' today' : '') + (d.kcal > goal ? ' over' : ''),
        }, svg).appendChild(document.createElementNS(SVGNS, 'title')).textContent = `${fmt(d.kcal)} kcal · ${fmt(d.protein)} g protein`;
        const v = svgEl('text', { x: cx, y: top - 6, class: 'val' + (isToday ? ' today' : ''), 'text-anchor': 'middle' }, svg);
        v.textContent = fmt(d.kcal);
      }
      const lbl = svgEl('text', { x: cx, y: height - 7, class: 'day' + (isToday ? ' today' : ''), 'text-anchor': 'middle' }, svg);
      lbl.textContent = isToday ? 'I dag' : new Date(d.date + 'T12:00:00').toLocaleDateString('no-NO', { weekday: 'short' }).replace('.', '');
    });

    const gy = Math.round(y(goal)) + 0.5;
    svgEl('line', { x1: pad.l, x2: width - pad.r, y1: gy, y2: gy, class: 'goal' }, svg);
    const gl = svgEl('text', { x: width - pad.r, y: gy - 5, class: 'goal-label', 'text-anchor': 'end' }, svg);
    gl.textContent = `Mål ${fmt(goal)}`;
  }

  if (window.ResizeObserver) {
    let lastW = 0;
    new ResizeObserver(() => {
      const w = $('coach-week').clientWidth;
      if (w && w !== lastW && coachState()) {
        lastW = w;
        renderWeek(coachState());
      }
    }).observe($('coach-week'));
  }

  // Dagsmål
  $('coach-goal-pill').addEventListener('click', () => {
    const form = $('coach-goals');
    form.hidden = !form.hidden;
    if (!form.hidden) {
      $('coach-goal-kcal').value = coachState().goals.kcal;
      $('coach-goal-protein').value = coachState().goals.protein;
      $('coach-goal-kcal').focus();
    }
  });

  $('coach-goals').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      setState(await api('/api/coach/goals', {
        method: 'PATCH',
        body: JSON.stringify({ kcal: Number($('coach-goal-kcal').value), protein: Number($('coach-goal-protein').value) }),
      }));
      $('coach-goals').hidden = true;
      render();
    } catch (err) {
      showToast(err.message);
    }
  });

  // Legg inn selv
  $('coach-manual-btn').addEventListener('click', () => {
    const f = $('coach-manual');
    f.hidden = !f.hidden;
    if (!f.hidden) $('coach-manual-name').focus();
  });

  $('coach-manual').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('coach-manual-name').value.trim();
    if (!name) return $('coach-manual-name').focus();
    try {
      setState(await api('/api/coach/meals', {
        method: 'POST',
        body: JSON.stringify({ name, kcal: Number($('coach-manual-kcal').value) || 0, protein: Number($('coach-manual-protein').value) || 0 }),
      }));
      $('coach-manual').reset();
      $('coach-manual').hidden = true;
      render();
    } catch (err) {
      showToast(err.message);
    }
  });

  // Skanning
  $('coach-scan-btn').addEventListener('click', () => {
    const c = coachState();
    if (c && !c.aiEnabled) {
      showToast('Skanning er ikke slått på enda – legg inn GEMINI_API_KEY i Render.');
      return;
    }
    $('coach-scan-input').click();
  });

  $('coach-scan-input').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const img = await loadImage(file);
      const blob = await toJpeg(img, 1024, 0.8);
      const bytes = new Uint8Array(await blob.arrayBuffer());
      scan = { imageB64: bytesToB64(bytes), meal: null };
      $('coach-scan-img').src = URL.createObjectURL(blob);
      $('coach-hint').value = '';
      $('coach-scan').hidden = false;
      $('coach-manual').hidden = true;
      $('coach-scan').scrollIntoView({ behavior: 'smooth', block: 'center' });
      await analyze();
    } catch (err) {
      showToast(err.message);
    }
  });

  async function analyze() {
    if (!scan) return;
    const box = $('coach-scan');
    box.classList.add('loading');
    $('coach-scan-status').textContent = 'Analyserer måltidet …';
    $('coach-scan-save').disabled = true;
    $('coach-rescan').disabled = true;
    try {
      const res = await api('/api/coach/scan', {
        method: 'POST',
        body: JSON.stringify({ image: scan.imageB64, hint: $('coach-hint').value.trim() }),
      });
      scan.meal = res.meal;
      $('coach-scan-name').value = res.meal.name;
      $('coach-scan-status').textContent = res.meal.items.length ? 'AI-anslag – rett opp tallene om noe ser feil ut.' : 'Fant ingen mat på bildet.';
      const note = $('coach-scan-note');
      note.textContent = res.meal.note || '';
      note.hidden = !res.meal.note;
      renderItems();
    } catch (err) {
      $('coach-scan-status').textContent = err.message;
      if (!scan.meal) {
        scan.meal = { name: '', items: [] };
        renderItems();
      }
    } finally {
      box.classList.remove('loading');
      $('coach-scan-save').disabled = false;
      $('coach-rescan').disabled = false;
    }
  }

  function numInput(value, label, step) {
    const i = document.createElement('input');
    i.type = 'number';
    i.min = '0';
    i.step = step;
    i.inputMode = step === '1' ? 'numeric' : 'decimal';
    i.value = value;
    i.setAttribute('aria-label', label);
    return i;
  }

  function renderItems() {
    const ul = $('coach-items');
    ul.innerHTML = '';
    scan.meal.items.forEach((it, idx) => {
      const li = document.createElement('li');
      li.className = 'coach-item';
      const name = document.createElement('input');
      name.type = 'text';
      name.className = 'coach-item-name';
      name.value = it.name;
      name.maxLength = 60;
      name.setAttribute('aria-label', 'Matvare');
      name.addEventListener('input', () => { it.name = name.value; });
      const grams = document.createElement('span');
      grams.className = 'coach-item-grams';
      grams.textContent = it.grams ? `ca. ${fmt(it.grams)} g` : '';
      const kcal = numInput(it.kcal, `Kalorier for ${it.name}`, '1');
      kcal.addEventListener('input', () => { it.kcal = Number(kcal.value) || 0; updateTotal(); });
      const prot = numInput(it.protein, `Protein for ${it.name}`, '0.1');
      prot.addEventListener('input', () => { it.protein = Number(prot.value) || 0; updateTotal(); });
      const kl = document.createElement('label');
      kl.className = 'coach-num';
      kl.append(kcal, ' kcal');
      const pl = document.createElement('label');
      pl.className = 'coach-num';
      pl.append(prot, ' g');
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'remove';
      rm.textContent = '✕';
      rm.title = 'Fjern';
      rm.addEventListener('click', () => {
        scan.meal.items.splice(idx, 1);
        renderItems();
      });
      const nameWrap = document.createElement('div');
      nameWrap.className = 'coach-item-main';
      nameWrap.append(name, grams);
      li.append(nameWrap, kl, pl, rm);
      ul.appendChild(li);
    });
    updateTotal();
  }

  function updateTotal() {
    const items = scan.meal.items;
    const kcal = items.reduce((s, it) => s + (Number(it.kcal) || 0), 0);
    const prot = items.reduce((s, it) => s + (Number(it.protein) || 0), 0);
    $('coach-scan-total').innerHTML = `Totalt <b>${fmt(kcal)} kcal</b> · ${fmt1(prot)} g protein`;
  }

  $('coach-add-item').addEventListener('click', () => {
    if (!scan) return;
    if (!scan.meal) scan.meal = { name: '', items: [] };
    scan.meal.items.push({ name: '', grams: 0, kcal: 0, protein: 0 });
    renderItems();
    const inputs = document.querySelectorAll('#coach-items .coach-item-name');
    inputs[inputs.length - 1].focus();
  });

  $('coach-rescan').addEventListener('click', analyze);

  function closeScan() {
    $('coach-scan').hidden = true;
    const src = $('coach-scan-img').src;
    if (src.startsWith('blob:')) URL.revokeObjectURL(src);
    scan = null;
  }

  $('coach-scan-cancel').addEventListener('click', closeScan);

  $('coach-scan-save').addEventListener('click', async () => {
    if (!scan || !scan.meal) return;
    const items = scan.meal.items.filter((it) => it.name.trim() || it.kcal);
    const name = $('coach-scan-name').value.trim() || scan.meal.name || 'Måltid';
    if (!items.length) {
      showToast('Legg til minst én matvare, eller avbryt.');
      return;
    }
    try {
      setState(await api('/api/coach/meals', {
        method: 'POST',
        body: JSON.stringify({ name, items: items.map((it) => ({ ...it, name: it.name.trim() || 'Ukjent' })), source: 'ai' }),
      }));
      closeScan();
      render();
      showToast(`🍽️ ${name} lagret`);
    } catch (err) {
      showToast(err.message);
    }
  });

  /* ------------------------------------------------------------------ */
  /* Progresjon: kryptert bildearkiv                                     */
  /* ------------------------------------------------------------------ */

  const subtle = window.crypto && window.crypto.subtle;
  const te = new TextEncoder();
  const td = new TextDecoder();
  const CHECK_TEXT = 'disiplin-vault-v1';
  const PBKDF2_ITERATIONS = 310000;

  let vaultKey = null;
  let photos = null; // [{ id, takenOn, info }]
  const thumbUrls = new Map();
  const infoCache = new Map();
  let compareMode = false;
  let compareSel = [];
  let pendingFile = null;

  async function deriveKey(pass, saltB64) {
    const base = await subtle.importKey('raw', te.encode(pass), 'PBKDF2', false, ['deriveKey']);
    return subtle.deriveKey(
      { name: 'PBKDF2', salt: b64ToBytes(saltB64), iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  async function encrypt(key, bytes) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes));
    const out = new Uint8Array(12 + ct.length);
    out.set(iv);
    out.set(ct, 12);
    return out;
  }

  async function decrypt(key, bytes) {
    return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12) }, key, bytes.subarray(12)));
  }

  async function checkKey(key, checkB64) {
    try {
      return td.decode(await decrypt(key, b64ToBytes(checkB64))) === CHECK_TEXT;
    } catch (e) {
      return false;
    }
  }

  // «Husk på denne enheten»: nøkkelen lagres i nettleserens database som en
  // ikke-eksporterbar nøkkel (selve koden lagres aldri).
  function idb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('disiplin-vault', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('keys');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function storeKey(salt, key) {
    try {
      const db = await idb();
      await new Promise((res, rej) => {
        const tx = db.transaction('keys', 'readwrite');
        tx.objectStore('keys').put(key, salt);
        tx.oncomplete = res;
        tx.onerror = () => rej(tx.error);
      });
    } catch (e) {
      // ikke støttet - må skrive koden neste gang
    }
  }

  async function loadStoredKey(salt) {
    try {
      const db = await idb();
      return await new Promise((res) => {
        const r = db.transaction('keys').objectStore('keys').get(salt);
        r.onsuccess = () => res(r.result || null);
        r.onerror = () => res(null);
      });
    } catch (e) {
      return null;
    }
  }

  async function forgetStoredKey(salt) {
    try {
      const db = await idb();
      db.transaction('keys', 'readwrite').objectStore('keys').delete(salt);
    } catch (e) {
      // ingenting å glemme
    }
  }

  function vault() {
    const c = coachState();
    return c ? c.vault : null;
  }

  let triedStored = null;

  async function vaultRender() {
    if (!state || section !== 'progress') return;
    const v = vault();
    if (!subtle) {
      $('vault-setup').hidden = true;
      $('vault-locked').hidden = true;
      $('vault-open').hidden = true;
      if (!$('vault-nosecure')) $('vault-card').querySelector('h2').insertAdjacentHTML('afterend', '<p class="hint" id="vault-nosecure">Krever en sikker tilkobling (https).</p>');
      return;
    }
    if (v && !vaultKey && triedStored !== v.salt) {
      triedStored = v.salt;
      const stored = await loadStoredKey(v.salt);
      if (stored && (await checkKey(stored, v.check))) vaultKey = stored;
    }
    $('vault-setup').hidden = !!v;
    $('vault-locked').hidden = !v || !!vaultKey;
    $('vault-open').hidden = !v || !vaultKey;
    if (v && vaultKey && photos === null) await loadPhotos();
  }

  $('vault-setup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const a = $('vault-new').value;
    const b = $('vault-new2').value;
    if (a.length < 6) return showToast('Koden må være minst 6 tegn.');
    if (a !== b) return showToast('Kodene er ikke like.');
    try {
      const salt = bytesToB64(crypto.getRandomValues(new Uint8Array(16)));
      const key = await deriveKey(a, salt);
      const check = bytesToB64(await encrypt(key, te.encode(CHECK_TEXT)));
      setState(await api('/api/coach/vault', { method: 'POST', body: JSON.stringify({ salt, check }) }));
      vaultKey = key;
      if ($('vault-remember-new').checked) await storeKey(salt, key);
      $('vault-setup-form').reset();
      photos = [];
      render();
      vaultRender();
      showToast('🔒 Bildearkivet er klart.');
    } catch (err) {
      showToast(err.message);
    }
  });

  $('vault-unlock-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const v = vault();
    const pass = $('vault-pass').value;
    if (!v || !pass) return;
    const btn = e.target.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      const key = await deriveKey(pass, v.salt);
      if (!(await checkKey(key, v.check))) {
        showToast('Feil kode.');
        $('vault-pass').select();
        return;
      }
      vaultKey = key;
      if ($('vault-remember').checked) await storeKey(v.salt, key);
      $('vault-pass').value = '';
      vaultRender();
    } finally {
      btn.disabled = false;
    }
  });

  $('vault-forgot').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (!btn.dataset.armed) {
      btn.dataset.armed = '1';
      btn.textContent = 'Slett alle bildene og lag ny kode? Trykk igjen for å bekrefte.';
      setTimeout(() => {
        delete btn.dataset.armed;
        btn.textContent = 'Glemt koden?';
      }, 6000);
      return;
    }
    try {
      const old = vault();
      setState(await api('/api/coach/vault', { method: 'DELETE' }));
      if (old) forgetStoredKey(old.salt);
      lockVault();
      render();
      vaultRender();
      showToast('Bildearkivet er tømt. Lag en ny kode.');
    } catch (err) {
      showToast(err.message);
    }
  });

  function lockVault() {
    vaultKey = null;
    photos = null;
    triedStored = null;
    for (const url of thumbUrls.values()) URL.revokeObjectURL(url);
    thumbUrls.clear();
    infoCache.clear();
    $('vault-grid').innerHTML = '';
    closeLightbox();
  }

  $('vault-lock-btn').addEventListener('click', () => {
    const v = vault();
    if (v) forgetStoredKey(v.salt);
    lockVault();
    triedStored = v ? v.salt : null; // ikke lås opp automatisk igjen
    vaultRender();
  });

  async function loadPhotos() {
    try {
      const res = await api('/api/coach/photos');
      photos = res.photos;
      renderGrid();
    } catch (err) {
      showToast(err.message);
    }
  }

  async function fetchDecrypted(id, kind) {
    const res = await fetch(`/api/coach/photos/${id}/${kind}`, { credentials: 'same-origin' });
    if (!res.ok) throw new Error('Fikk ikke hentet bildet.');
    const bytes = new Uint8Array(await res.arrayBuffer());
    return new Blob([await decrypt(vaultKey, bytes)], { type: 'image/jpeg' });
  }

  async function photoInfo(p) {
    if (infoCache.has(p.id)) return infoCache.get(p.id);
    let info = {};
    try {
      if (p.info) info = JSON.parse(td.decode(await decrypt(vaultKey, b64ToBytes(p.info))));
    } catch (e) {
      info = {};
    }
    infoCache.set(p.id, info);
    return info;
  }

  function fmtDay(date) {
    return new Date(date + 'T12:00:00').toLocaleDateString('no-NO', { day: 'numeric', month: 'short', year: 'numeric' });
  }

  function renderGrid() {
    const grid = $('vault-grid');
    grid.innerHTML = '';
    $('vault-empty').hidden = photos.length > 0;
    $('vault-compare-btn').hidden = photos.length < 2;
    photos.forEach((p) => {
      const tile = document.createElement('button');
      tile.type = 'button';
      tile.className = 'vault-tile' + (compareSel.includes(p.id) ? ' selected' : '');
      tile.dataset.id = p.id;
      const img = document.createElement('img');
      img.alt = `Progresjonsbilde ${fmtDay(p.takenOn)}`;
      const cap = document.createElement('span');
      cap.className = 'vault-tile-cap';
      cap.textContent = fmtDay(p.takenOn);
      tile.append(img, cap);
      grid.appendChild(tile);
      (async () => {
        try {
          if (!thumbUrls.has(p.id)) thumbUrls.set(p.id, URL.createObjectURL(await fetchDecrypted(p.id, 'thumb')));
          img.src = thumbUrls.get(p.id);
          const info = await photoInfo(p);
          if (info.weight) cap.textContent = `${fmtDay(p.takenOn)} · ${fmt1(info.weight)} kg`;
        } catch (e) {
          tile.classList.add('broken');
        }
      })();
      tile.addEventListener('click', () => (compareMode ? pickCompare(p.id) : openPhoto(p)));
    });
  }

  // Legg til bilde
  $('vault-add-btn').addEventListener('click', () => $('vault-file').click());

  $('vault-file').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    pendingFile = file;
    const prev = $('vault-add-preview');
    if (prev.src.startsWith('blob:')) URL.revokeObjectURL(prev.src);
    prev.src = URL.createObjectURL(file);
    $('vault-add-date').value = state.today.date;
    $('vault-add-weight').value = '';
    $('vault-add-note').value = '';
    $('vault-add-form').hidden = false;
  });

  function closeAdd() {
    $('vault-add-form').hidden = true;
    const prev = $('vault-add-preview');
    if (prev.src.startsWith('blob:')) URL.revokeObjectURL(prev.src);
    prev.removeAttribute('src');
    pendingFile = null;
  }

  $('vault-add-cancel').addEventListener('click', closeAdd);

  $('vault-add-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!pendingFile || !vaultKey) return;
    const btn = $('vault-add-save');
    btn.disabled = true;
    btn.textContent = 'Krypterer …';
    try {
      const img = await loadImage(pendingFile);
      const full = new Uint8Array(await (await toJpeg(img, 1600, 0.85)).arrayBuffer());
      const thumb = new Uint8Array(await (await toJpeg(img, 360, 0.75)).arrayBuffer());
      const weight = Number($('vault-add-weight').value) || null;
      const note = $('vault-add-note').value.trim();
      const info = { weight, note };
      const body = {
        takenOn: $('vault-add-date').value || state.today.date,
        data: bytesToB64(await encrypt(vaultKey, full)),
        thumb: bytesToB64(await encrypt(vaultKey, thumb)),
        info: bytesToB64(await encrypt(vaultKey, te.encode(JSON.stringify(info)))),
      };
      const res = await api('/api/coach/photos', { method: 'POST', body: JSON.stringify(body) });
      infoCache.set(res.photo.id, info);
      thumbUrls.set(res.photo.id, URL.createObjectURL(new Blob([thumb], { type: 'image/jpeg' })));
      photos = [res.photo, ...photos].sort((a, b) => (a.takenOn < b.takenOn ? 1 : a.takenOn > b.takenOn ? -1 : 0));
      closeAdd();
      renderGrid();
      showToast('📸 Bildet er kryptert og lagret.');
    } catch (err) {
      showToast(err.message || 'Klarte ikke å lagre bildet.');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Krypter og lagre';
    }
  });

  // Visning i fullskjerm
  const lightbox = document.createElement('div');
  lightbox.className = 'vault-lightbox';
  lightbox.hidden = true;
  lightbox.setAttribute('role', 'dialog');
  lightbox.setAttribute('aria-modal', 'true');
  document.body.appendChild(lightbox);
  const fullUrls = [];

  function closeLightbox() {
    lightbox.hidden = true;
    lightbox.innerHTML = '';
    while (fullUrls.length) URL.revokeObjectURL(fullUrls.pop());
    document.body.classList.remove('vault-noscroll');
  }

  lightbox.addEventListener('click', (e) => {
    if (e.target === lightbox) closeLightbox();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !lightbox.hidden) closeLightbox();
  });

  function lbFrame() {
    lightbox.innerHTML = '';
    lightbox.hidden = false;
    document.body.classList.add('vault-noscroll');
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'vault-lb-close';
    close.setAttribute('aria-label', 'Lukk');
    close.textContent = '✕';
    close.addEventListener('click', closeLightbox);
    lightbox.appendChild(close);
  }

  async function figure(p) {
    const fig = document.createElement('figure');
    fig.className = 'vault-fig';
    const img = document.createElement('img');
    img.alt = `Progresjonsbilde ${fmtDay(p.takenOn)}`;
    const cap = document.createElement('figcaption');
    const info = await photoInfo(p);
    cap.textContent = [fmtDay(p.takenOn), info.weight ? `${fmt1(info.weight)} kg` : '', info.note || ''].filter(Boolean).join(' · ');
    fig.append(img, cap);
    fetchDecrypted(p.id, 'full')
      .then((blob) => {
        const url = URL.createObjectURL(blob);
        fullUrls.push(url);
        img.src = url;
      })
      .catch(() => {
        img.src = thumbUrls.get(p.id) || '';
      });
    return { fig, info };
  }

  async function openPhoto(p) {
    lbFrame();
    const { fig } = await figure(p);
    lightbox.appendChild(fig);
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'ghost vault-lb-delete';
    del.textContent = 'Slett bildet';
    del.addEventListener('click', async () => {
      if (!del.dataset.armed) {
        del.dataset.armed = '1';
        del.textContent = 'Trykk igjen for å slette for godt';
        return;
      }
      try {
        await api(`/api/coach/photos/${p.id}`, { method: 'DELETE' });
        photos = photos.filter((x) => x.id !== p.id);
        if (thumbUrls.has(p.id)) URL.revokeObjectURL(thumbUrls.get(p.id));
        thumbUrls.delete(p.id);
        closeLightbox();
        renderGrid();
      } catch (err) {
        showToast(err.message);
      }
    });
    fig.appendChild(del);
  }

  // Sammenlign to bilder side om side
  $('vault-compare-btn').addEventListener('click', () => {
    compareMode = !compareMode;
    compareSel = [];
    $('vault-compare-btn').classList.toggle('active', compareMode);
    $('vault-compare-btn').textContent = compareMode ? 'Avbryt' : 'Sammenlign';
    $('vault-compare-hint').hidden = !compareMode;
    renderGrid();
  });

  async function pickCompare(id) {
    compareSel = compareSel.includes(id) ? compareSel.filter((x) => x !== id) : [...compareSel, id].slice(-2);
    document.querySelectorAll('.vault-tile').forEach((t) => t.classList.toggle('selected', compareSel.includes(t.dataset.id)));
    if (compareSel.length < 2) return;
    const pair = compareSel
      .map((x) => photos.find((p) => p.id === x))
      .sort((a, b) => (a.takenOn < b.takenOn ? -1 : 1));
    lbFrame();
    const wrap = document.createElement('div');
    wrap.className = 'vault-compare';
    const [a, b] = await Promise.all(pair.map(figure));
    wrap.append(a.fig, b.fig);
    lightbox.appendChild(wrap);
    const days = Math.round((new Date(pair[1].takenOn) - new Date(pair[0].takenOn)) / 86400000);
    const sum = document.createElement('p');
    sum.className = 'vault-compare-sum';
    let text = days > 0 ? `${days} dager mellom bildene` : 'Samme dag';
    if (a.info.weight && b.info.weight) {
      const d = b.info.weight - a.info.weight;
      text += ` · ${d >= 0 ? '+' : '−'}${fmt1(Math.abs(d))} kg`;
    }
    sum.textContent = text;
    lightbox.appendChild(sum);
    compareMode = false;
    compareSel = [];
    $('vault-compare-btn').classList.remove('active');
    $('vault-compare-btn').textContent = 'Sammenlign';
    $('vault-compare-hint').hidden = true;
    renderGrid();
  }

  /* ------------------------------------------------------------------ */
  /* Koble inn i app.js                                                  */
  /* ------------------------------------------------------------------ */

  const renderBase = render;
  render = function renderWithCoach() {
    renderBase();
    if (!state) return;
    renderFood();
    if (section === 'progress') vaultRender();
  };

  // Ny innlogging: lås arkivet (en annen profil kan ha logget inn).
  $('logout-btn').addEventListener('click', () => {
    lockVault();
    closeScan();
  });
})();
