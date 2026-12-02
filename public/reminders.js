// Klokkeslett på oppgaver og påminnelser på telefonen.
// - Eget klokkeslett-felt i «I dag», «Planlegg i morgen» og kalenderen.
//   Skriver du «kl 18» eller «18:30» i teksten, plukker serveren det ut selv.
// - Klokkeslettet vises som en liten etikett foran oppgaven; trykk for å endre.
// - 🔔 øverst slår på push-varsler: 15 min før får du beskjed, også når
//   appen er lukket (på iPhone må appen ligge på hjemskjermen).
// Lastes etter app.js og bruker state, api, setState, render, showToast,
// populateTaskList og buildCalCell derfra.

(function () {
  const $ = (id) => document.getElementById(id);
  const FORMS = ['add-today-task-form', 'add-task-form', 'add-calendar-task-form'];
  const LEAD = 15;
  const DAY_START_HOUR = 4;

  const CLOCK_SVG =
    '<svg class="rm-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';
  const BELL_SVG =
    '<svg class="rm-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20a2 2 0 0 0 4 0"/></svg>';

  /* ------------------------------------------------------------------ */
  /* Tid                                                                 */
  /* ------------------------------------------------------------------ */

  const WALL = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Oslo', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });

  function nowWall() {
    const p = {};
    for (const part of WALL.formatToParts(new Date())) p[part.type] = part.value;
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) / 60000;
  }

  function wallFor(date, time) {
    const [h, m] = time.split(':').map(Number);
    const d = h < DAY_START_HOUR ? addDaysLocal(date, 1) : date;
    const [y, mo, dd] = d.split('-').map(Number);
    return Date.UTC(y, mo - 1, dd, h, m) / 60000;
  }

  const timeLabel = (t) => (t.until ? `${t.time}–${t.until}` : t.time);

  /* ------------------------------------------------------------------ */
  /* Klokkeslett-felt i skjemaene                                        */
  /* ------------------------------------------------------------------ */

  for (const id of FORMS) {
    const form = $(id);
    if (!form) continue;
    const label = document.createElement('label');
    label.className = 'time-field';
    label.title = 'Klokkeslett (valgfritt) – du får varsel 15 min før';
    label.innerHTML = CLOCK_SVG;
    const input = document.createElement('input');
    input.type = 'time';
    input.className = 'task-time-input';
    input.setAttribute('aria-label', 'Klokkeslett (valgfritt)');
    input.addEventListener('input', () => label.classList.toggle('has-value', !!input.value));
    label.appendChild(input);
    form.insertBefore(label, form.querySelector('button[type="submit"]'));
  }

  // Skjemaene i app.js sender bare tittel og dato. Vi husker klokkeslettet
  // idet skjemaet sendes og legger det på forespørselen.
  let pending = null;
  document.addEventListener(
    'submit',
    (e) => {
      if (!FORMS.includes(e.target.id)) return;
      const input = e.target.querySelector('.task-time-input');
      pending = { form: e.target, time: input ? input.value : '' };
      setTimeout(() => {
        pending = null;
      }, 0);
    },
    true
  );

  let nudged = false;
  const apiBase = api;
  api = async function apiWithTime(url, opts) {
    const isNewTask = url === '/api/tasks' && opts && opts.method === 'POST' && opts.body;
    if (!isNewTask) return apiBase(url, opts);
    const job = pending;
    pending = null;
    const body = JSON.parse(opts.body);
    if (job && job.time) body.time = job.time;
    const res = await apiBase(url, { ...opts, body: JSON.stringify(body) });
    if (job) {
      const input = job.form.querySelector('.task-time-input');
      if (input) input.value = '';
      job.form.querySelector('.time-field')?.classList.remove('has-value');
    }
    maybeNudge(res, body.date);
    return res;
  };

  function tasksFor(s, date) {
    if (!s) return [];
    if (s.today && s.today.date === date) return s.today.tasks;
    if (s.tomorrow && s.tomorrow.date === date) return s.tomorrow.tasks;
    const day = s.calendar && s.calendar.days[date];
    return day ? day.tasks : [];
  }

  function maybeNudge(res, date) {
    const list = tasksFor(res, date);
    const added = list[list.length - 1];
    if (!added || !added.time) return;
    if (nudged || notifStatus() === 'on') return;
    nudged = true;
    setTimeout(() => showToast(`⏰ ${added.title} kl. ${added.time}. Trykk på 🔔 øverst for å få varsel ${LEAD} min før.`, 6500), 300);
  }

  /* ------------------------------------------------------------------ */
  /* Klokkeslett i oppgavelistene                                        */
  /* ------------------------------------------------------------------ */

  async function saveTime(date, id, time) {
    try {
      setState(await api(`/api/tasks/${date}/${id}`, { method: 'PATCH', body: JSON.stringify({ time }) }));
    } catch (err) {
      showToast(err.message);
    }
    render();
  }

  function openEditor(anchor, date, task) {
    const input = document.createElement('input');
    input.type = 'time';
    input.className = 'task-time-edit';
    input.value = task.time || '';
    input.setAttribute('aria-label', `Klokkeslett for ${task.title}`);
    anchor.replaceWith(input);
    let done = false;
    const commit = () => {
      if (done) return;
      done = true;
      if ((input.value || '') === (task.time || '')) return render();
      saveTime(date, task.id, input.value || '');
    };
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        commit();
      } else if (e.key === 'Escape') {
        done = true;
        render();
      }
    });
    // På mobil gir hjulet/dialogen et helt klokkeslett om gangen - lagre litt
    // etter siste endring, i tilfelle feltet beholder fokus etterpå.
    if (window.matchMedia('(hover: none)').matches) {
      let timer = null;
      input.addEventListener('change', () => {
        clearTimeout(timer);
        timer = setTimeout(commit, 1500);
      });
    }
    input.focus();
  }

  const populateBase = populateTaskList;
  populateTaskList = function populateWithTimes(ul, tasks, date, locked, checkOnly = false) {
    populateBase(ul, tasks, date, locked, checkOnly);
    const today = state && state.today ? state.today.date : null;
    const editable = !locked && !checkOnly && today && date >= today;
    const now = nowWall();
    tasks.forEach((t, i) => {
      const li = ul.children[i];
      if (!li) return;
      const title = li.querySelector('.title');
      if (t.time) {
        const pill = document.createElement(editable ? 'button' : 'span');
        if (editable) pill.type = 'button';
        pill.className = 'task-time';
        pill.textContent = timeLabel(t);
        markTime(pill, date, t, now);
        pills.set(pill, { date, task: t });
        if (editable) {
          pill.title = 'Endre eller fjern klokkeslett';
          pill.addEventListener('click', () => openEditor(pill, date, t));
        }
        li.insertBefore(pill, title);
        li.classList.add('has-time');
      } else if (editable && !t.goalId && !t.done) {
        const add = document.createElement('button');
        add.type = 'button';
        add.className = 'task-time-add';
        add.title = 'Legg til klokkeslett';
        add.setAttribute('aria-label', `Legg til klokkeslett for ${t.title}`);
        add.innerHTML = CLOCK_SVG;
        add.addEventListener('click', () => openEditor(add, date, t));
        li.insertBefore(add, li.querySelector('.drag-grip, .remove'));
      }
    });
  };

  // Kalenderen: klokkeslett foran titlene i rutene.
  const buildCalCellBase = buildCalCell;
  buildCalCell = function buildCalCellWithTimes(date, cal, today) {
    const cell = buildCalCellBase(date, cal, today);
    const info = cal.days[date];
    if (!info) return cell;
    const tasks = info.tasks.filter((t) => !t.goalId);
    cell.querySelectorAll('.cal-item').forEach((it, i) => {
      const t = tasks[i];
      if (t && t.time) {
        const time = document.createElement('span');
        time.className = 'cal-item-time';
        time.textContent = t.time;
        it.prepend(time, ' ');
      }
    });
    return cell;
  };

  function markTime(pill, date, task, now) {
    const today = state && state.today ? state.today.date : null;
    const at = wallFor(date, task.time);
    const live = !task.done && date === today;
    pill.classList.toggle('past', live && now >= at);
    pill.classList.toggle('soon', live && now < at && at - now <= LEAD);
  }

  // «Snart»/«passert»-merkingen oppdateres hvert minutt uten å tegne alt på nytt.
  const pills = new WeakMap();
  setInterval(() => {
    if (!state) return;
    const now = nowWall();
    document.querySelectorAll('.task-time').forEach((pill) => {
      const info = pills.get(pill);
      if (info) markTime(pill, info.date, info.task, now);
    });
  }, 60 * 1000);

  /* ------------------------------------------------------------------ */
  /* Push-varsler                                                        */
  /* ------------------------------------------------------------------ */

  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;

  let registration = null;
  let subscribed = false;
  let busy = false;

  function notifStatus() {
    if (!supported) return isIOS && !standalone ? 'ios-install' : 'unsupported';
    if (Notification.permission === 'denied') return 'denied';
    return subscribed ? 'on' : 'off';
  }

  function keyBytes(b64) {
    const s = b64.replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  }

  function sameKey(sub, key) {
    const k = sub.options && sub.options.applicationServerKey;
    if (!k) return true;
    const a = new Uint8Array(k);
    if (a.length !== key.length) return false;
    return a.every((v, i) => v === key[i]);
  }

  async function getRegistration() {
    if (registration) return registration;
    await navigator.serviceWorker.register('/sw.js');
    registration = await navigator.serviceWorker.ready;
    return registration;
  }

  // Sørger for at denne enheten har et abonnement med serverens nøkkel og at
  // serveren kjenner det (også etter profilbytte).
  async function ensureSubscription() {
    const { publicKey } = await apiBase('/api/push/key');
    const key = keyBytes(publicKey);
    const reg = await getRegistration();
    let sub = await reg.pushManager.getSubscription();
    if (sub && !sameKey(sub, key)) {
      await sub.unsubscribe();
      sub = null;
    }
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    await apiBase('/api/push/subscribe', { method: 'POST', body: JSON.stringify({ subscription: sub.toJSON() }) });
    subscribed = true;
  }

  async function turnOn() {
    if (busy) return;
    busy = true;
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        showToast(perm === 'denied' ? 'Varsler er blokkert. Slå dem på i innstillingene for DISIPLIN.' : 'Varsler ble ikke slått på.');
        return;
      }
      await ensureSubscription();
      await apiBase('/api/push/test', { method: 'POST' }).catch(() => {});
      showToast(`🔔 Varsler er på! Du får beskjed ${LEAD} min før oppgaver med klokkeslett.`);
    } catch (err) {
      showToast(err.message || 'Klarte ikke å slå på varsler.');
    } finally {
      busy = false;
      renderPanel();
    }
  }

  async function turnOff() {
    if (busy) return;
    busy = true;
    try {
      const reg = await getRegistration();
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        await apiBase('/api/push/unsubscribe', { method: 'POST', body: JSON.stringify({ endpoint: sub.endpoint }) }).catch(() => {});
        await sub.unsubscribe();
      }
      subscribed = false;
      showToast('Varsler er slått av på denne enheten.');
    } catch (err) {
      showToast(err.message || 'Klarte ikke å slå av varsler.');
    } finally {
      busy = false;
      renderPanel();
    }
  }

  async function sendTest() {
    try {
      await apiBase('/api/push/test', { method: 'POST' });
      showToast('Testvarsel sendt – kommer om noen sekunder.');
    } catch (err) {
      showToast(err.message);
    }
  }

  // Ved innlogging: gi beskjed til serveren om at denne enheten skal ha
  // varsler for profilen som er logget inn (hvis de alt er tillatt).
  let synced = false;
  async function syncOnLogin() {
    if (synced || !supported) return;
    synced = true;
    try {
      await getRegistration();
      if (Notification.permission === 'granted') await ensureSubscription();
    } catch (e) {
      subscribed = false;
    }
    renderPanel();
  }

  /* Knapp og panel øverst ----------------------------------------------- */

  const wrap = document.createElement('div');
  wrap.className = 'notif-wrap';
  const bell = document.createElement('button');
  bell.type = 'button';
  bell.className = 'ghost notif-btn';
  bell.id = 'notif-btn';
  bell.setAttribute('aria-haspopup', 'true');
  bell.setAttribute('aria-expanded', 'false');
  bell.innerHTML = BELL_SVG + '<span class="notif-dot" aria-hidden="true"></span>';
  const panel = document.createElement('div');
  panel.className = 'notif-panel';
  panel.id = 'notif-panel';
  panel.hidden = true;
  wrap.append(bell, panel);
  const actions = document.querySelector('.topbar-actions');
  actions.insertBefore(wrap, $('logout-btn'));

  function setPanel(open) {
    panel.hidden = !open;
    bell.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) renderPanel();
  }

  bell.addEventListener('click', () => setPanel(panel.hidden));
  document.addEventListener('click', (e) => {
    if (!panel.hidden && !wrap.contains(e.target)) setPanel(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !panel.hidden) setPanel(false);
  });

  function button(text, cls, onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.textContent = text;
    b.addEventListener('click', onClick);
    return b;
  }

  function renderPanel() {
    const status = notifStatus();
    bell.classList.toggle('on', status === 'on');
    bell.title = status === 'on' ? 'Varsler er på' : 'Varsler';
    bell.setAttribute('aria-label', bell.title);
    if (panel.hidden) return;
    panel.innerHTML = '';
    const head = document.createElement('strong');
    const text = document.createElement('p');
    const row = document.createElement('div');
    row.className = 'notif-actions';
    if (status === 'on') {
      head.textContent = 'Varsler er på 🔔';
      text.textContent = `Du får beskjed ${LEAD} minutter før oppgaver med klokkeslett – også når appen er lukket.`;
      row.append(button('Send testvarsel', 'secondary', sendTest), button('Slå av', 'ghost', turnOff));
    } else if (status === 'off') {
      head.textContent = 'Få varsel før det skjer';
      text.textContent = `Gi oppgaven et klokkeslett, så sier telefonen fra ${LEAD} minutter før.`;
      row.append(button(busy ? 'Slår på …' : 'Slå på varsler', 'primary', turnOn));
    } else if (status === 'denied') {
      head.textContent = 'Varsler er blokkert';
      text.textContent = isIOS
        ? 'Gå til Innstillinger → Varslinger → DISIPLIN. og tillat varsler.'
        : 'Tillat varsler for denne siden i nettleserens innstillinger.';
    } else if (status === 'ios-install') {
      head.textContent = 'Legg appen på hjemskjermen først';
      text.textContent = 'På iPhone kommer varsler bare fra appen på hjemskjermen: trykk Del → «Legg til på Hjem-skjerm», åpne DISIPLIN. derfra og trykk på 🔔 igjen.';
    } else {
      head.textContent = 'Varsler støttes ikke her';
      text.textContent = 'Denne nettleseren kan ikke vise varsler. Prøv appen på telefonen.';
    }
    panel.append(head, text);
    if (row.children.length) panel.appendChild(row);
  }

  /* Koble inn i render() ------------------------------------------------ */

  const renderBase = render;
  render = function renderWithReminders() {
    renderBase();
    if (!state) return;
    syncOnLogin();
    renderPanel();
  };

  // Ny innlogging (annen profil) - synk abonnementet på nytt.
  $('logout-btn').addEventListener('click', () => {
    synced = false;
    subscribed = false;
  });
})();
