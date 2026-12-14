/* Prioridades — PWA (Fase 1)
 * Dados: Google Sheets via Apps Script. Offline: fila em IndexedDB + cache do último plano.
 */
const VERSION = '1.0.0';
const LS = {
  cfg: 'prio.cfg',
  today: 'prio.today',
  recent: 'prio.recent',
  lastSync: 'prio.lastSync',
  failed: 'prio.failed',
};
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

const store = {
  get(k, d = null) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { localStorage.setItem(k, JSON.stringify(v)); },
};

/* ---------- Fila offline (IndexedDB) ---------- */
const queue = (() => {
  let dbp;
  const db = () => dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open('prioridades', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('ops', { keyPath: 'opId' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  const tx = async (mode, fn) => {
    const d = await db();
    return new Promise((res, rej) => {
      const t = d.transaction('ops', mode);
      const out = fn(t.objectStore('ops'));
      t.oncomplete = () => res(out?.result ?? out);
      t.onerror = () => rej(t.error);
    });
  };
  return {
    add: op => tx('readwrite', s => s.put({ attempts: 0, ...op, opId: op.opId || uid(), at: Date.now() })),
    all: async () => (await tx('readonly', s => s.getAll())).sort((a, b) => a.at - b.at),
    remove: ids => tx('readwrite', s => ids.forEach(id => s.delete(id))),
    put: op => tx('readwrite', s => s.put(op)),
  };
})();

function uid() {
  return (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
}

/* ---------- API ---------- */
const api = {
  cfg: () => store.get(LS.cfg, {}),
  async get(action, cfg = api.cfg()) {
    if (!cfg.url) throw new Error('Sem URL configurada');
    const u = new URL(cfg.url);
    u.searchParams.set('action', action);
    u.searchParams.set('token', cfg.token || '');
    const r = await fetchTimeout(u.toString(), { method: 'GET' });
    const j = await r.json();
    if (!j.ok) throw new Error(j.erro || 'Erro na API');
    return j;
  },
  async post(ops, cfg = api.cfg()) {
    // text/plain evita preflight CORS no Apps Script
    const r = await fetchTimeout(cfg.url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ token: cfg.token, ops }),
    });
    const j = await r.json();
    if (!j.ok) throw new Error(j.erro || 'Erro na API');
    return j;
  },
};

function fetchTimeout(url, opts, ms = 20000) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  return fetch(url, { ...opts, signal: c.signal, redirect: 'follow' }).finally(() => clearTimeout(t));
}

/* ---------- Sincronização ---------- */
let syncing = false;
async function sync({ quiet = true } = {}) {
  if (syncing || !navigator.onLine || !api.cfg().url) { renderNet(); return; }
  syncing = true;
  try {
    const ops = await queue.all();
    if (ops.length) {
      const res = await api.post(ops.map(({ opId, type, task, id, data, fields, tarefa, prioridade }) =>
        ({ opId, type, task, id, data, fields, tarefa, prioridade })));
      const okIds = [], failed = store.get(LS.failed, []);
      for (const r of res.results) {
        const op = ops.find(o => o.opId === r.opId);
        if (r.ok) okIds.push(r.opId);
        else if (op) {
          op.attempts = (op.attempts || 0) + 1;
          if (op.attempts >= 5) { okIds.push(op.opId); failed.push({ op, erro: r.erro, em: new Date().toISOString() }); }
          else await queue.put(op);
        }
      }
      await queue.remove(okIds);
      store.set(LS.failed, failed.slice(-20));
      markRecentSynced(okIds);
    }
    const today = await api.get('today');
    store.set(LS.today, today);
    store.set(LS.lastSync, Date.now());
    await applyPendingToToday();
    renderToday();
    if (!quiet) toast('Sincronizado ✓');
  } catch (e) {
    if (!quiet) toast('Não deu pra sincronizar: ' + e.message);
    console.warn(e);
  } finally {
    syncing = false;
    renderNet();
    renderSettings();
  }
}

/** Reaplica no cache local as operações que ainda estão na fila (estado otimista). */
async function applyPendingToToday() {
  const t = store.get(LS.today);
  if (!t) return;
  const ops = await queue.all();
  const pend = new Set();
  for (const op of ops) {
    if (op.type === 'add') {
      const task = op.task;
      if (!t.itens.some(i => i.id === task.id)) {
        if (task.prioridade && task.prioridade !== 'P5') {
          t.itens.push({ id: task.id, tarefa: task.tarefa, prioridade: task.prioridade, obrigatoria: task.classe === 'hoje',
            inicio: task.horario || '', esforco_min: Number(task.esforco_min) || null, tipo: 'tarefa', notas: task.notas || '',
            local_rota: task.local_rota || '', ordem: 100, status: 'aberta' });
        } else if (!task.prioridade) {
          t.aClassificar = t.aClassificar || [];
          if (!t.aClassificar.some(i => i.id === task.id)) t.aClassificar.push({ id: task.id, tarefa: task.tarefa, classe: task.classe });
        }
      }
      pend.add(task.id);
    }
    const it = t.itens.find(i => i.id === op.id);
    if (it) {
      if (op.type === 'done') it.status = 'feita';
      if (op.type === 'undo') it.status = 'aberta';
      if (op.type === 'postpone') it.status = 'adiada';
      pend.add(op.id);
    }
    if (op.type === 'update' && op.fields?.prioridade) {
      const c = (t.aClassificar || []).findIndex(i => i.id === op.id);
      if (c >= 0) {
        const [x] = t.aClassificar.splice(c, 1);
        if (op.fields.prioridade !== 'P5') t.itens.push({ id: x.id, tarefa: x.tarefa, prioridade: op.fields.prioridade,
          obrigatoria: x.classe === 'hoje', tipo: 'tarefa', ordem: 100, status: 'aberta' });
      }
      const it2 = t.itens.find(i => i.id === op.id);
      if (it2) it2.prioridade = op.fields.prioridade;
      pend.add(op.id);
    }
  }
  t._pending = [...pend];
  store.set(LS.today, t);
}

async function enqueue(op) {
  await queue.add(op);
  await applyPendingToToday();
  renderToday();
  renderSettings();
  navigator.serviceWorker?.ready.then(r => r.sync?.register('fila')).catch(() => {});
  sync();
}

/* ---------- Tela Hoje ---------- */
const rank = p => parseInt(String(p || 'P9').slice(1), 10) || 9;
const byTime = (a, b) => (a.ordem ?? 999) - (b.ordem ?? 999) || (a.inicio || '99:99').localeCompare(b.inicio || '99:99');

function renderHeader() {
  const now = new Date();
  const h = now.getHours();
  $('#greeting').textContent = (h < 12 ? 'Bom dia' : h < 18 ? 'Boa tarde' : 'Boa noite') + ', Gabriel';
  $('#dateLabel').textContent = now.toLocaleDateString('pt-BR', { weekday: 'long', day: 'numeric', month: 'long' });
}

function renderToday() {
  renderHeader();
  const t = store.get(LS.today);
  const list = $('#todayList');
  list.innerHTML = '';
  const hasItems = t && (t.itens?.length || t.aClassificar?.length);
  $('#emptyToday').classList.toggle('hidden', !!hasItems);
  if (!t) { setRing(0); return; }

  const stale = t.hoje && t.hoje !== isoDate(new Date());
  const note = $('#planNote');
  if (stale) { note.textContent = `Mostrando o plano de ${fmtDate(t.hoje)}. Conecte-se para carregar o de hoje.`; note.classList.remove('hidden'); }
  else if (t.fonte === 'auto') { note.textContent = 'Plano provisório, montado pelas regras. O plano do Claude das 6h substitui este quando estiver ativo.'; note.classList.remove('hidden'); }
  else note.classList.add('hidden');

  const pend = new Set(t._pending || []);
  const itens = (t.itens || []).filter(i => i.status !== 'adiada');
  const core = itens.filter(i => rank(i.prioridade) <= 3);
  const coreDone = core.filter(i => i.status === 'feita').length;
  setRing(core.length ? coreDone / core.length : 0);

  const urg = itens.filter(i => i.obrigatoria && i.status !== 'feita').sort((a, b) => rank(a.prioridade) - rank(b.prioridade) || byTime(a, b));
  const urgIds = new Set(urg.map(i => i.id));
  const rest = itens.filter(i => !urgIds.has(i.id));

  if (core.length && coreDone === core.length) {
    list.insertAdjacentHTML('beforeend', `<div class="allclear"><b>P1 a P3 concluídas 🎉</b><span class="small">O bônus abaixo está liberado. Ou descanse, também conta.</span></div>`);
  }
  if (urg.length) list.append(section('s-urg', '🔴 Obrigatórias hoje', urg, pend));
  const groups = [
    ['P1', 's-p1', 'Inegociáveis'],
    ['P2', 's-p2', 'Importantes'],
    ['P3', 's-p3', 'Crescimento'],
  ];
  for (const [p, cls, label] of groups) {
    const g = rest.filter(i => i.prioridade === p).sort(byTime);
    if (g.length) list.append(section(cls, label, g, pend, p));
  }
  const p4 = rest.filter(i => i.prioridade === 'P4')
    .sort((a, b) => (a.esforco_min ?? 999) - (b.esforco_min ?? 999) || a.tarefa.localeCompare(b.tarefa));
  if (p4.length) {
    const unlocked = core.length === 0 || coreDone === core.length;
    const s = section('s-p4' + (unlocked ? '' : ' p4-locked'), 'Bônus', p4, pend, 'P4',
      unlocked ? 'Escolha uma, da mais fácil pra mais difícil.' : '🔒 Depois de fechar P1 a P3. Menu da mais fácil pra mais difícil.');
    list.append(s);
  }
  if (t.aClassificar?.length) list.append(classifySection(t.aClassificar));
}

function section(cls, label, items, pend, tag, sub) {
  const s = document.createElement('div');
  s.className = 'section ' + cls;
  const done = items.filter(i => i.status === 'feita').length;
  s.innerHTML = `<div class="section-head"><h2>${tag ? `<span class="tag">${tag}</span>` : ''}${label}</h2><span class="count">${done}/${items.length}</span></div>${sub ? `<p class="section-sub">${sub}</p>` : ''}`;
  items.forEach(i => s.append(itemEl(i, pend.has(i.id))));
  return s;
}

function itemEl(i, pending) {
  const el = document.createElement('div');
  const c = { P1: 'var(--p1)', P2: 'var(--p2)', P3: 'var(--p3)', P4: 'var(--p4)' }[i.prioridade] || 'var(--p5)';
  el.className = 'item' + (i.status === 'feita' ? ' done' : '') + (i.obrigatoria && i.status !== 'feita' ? ' urg' : '') + (pending ? ' pending' : '');
  el.style.setProperty('--c', c);
  const meta = [];
  if (i.inicio) meta.push(`<i class="time">${esc(i.inicio)}${i.fim ? '–' + esc(i.fim) : ''}</i>`);
  if (i.esforco_min) meta.push(`<i>${i.esforco_min} min</i>`);
  if (i.local_rota) meta.push(`<i>📍 ${esc(i.local_rota)}</i>`);
  if (i.tipo === 'agenda') meta.push('<i>📅 agenda</i>');
  if (i.notas) meta.push(`<i>${esc(i.notas)}</i>`);
  const canPostpone = i.tipo === 'tarefa' && i.status !== 'feita';
  el.innerHTML = `<button class="check" aria-label="Marcar como feito"></button>
    <div class="body"><div class="title">${esc(i.tarefa)}</div>${meta.length ? `<div class="meta">${meta.join('')}</div>` : ''}</div>
    ${canPostpone ? '<button class="act">Adiar</button>' : ''}`;
  $('.check', el).onclick = () => {
    const feito = i.status !== 'feita';
    el.classList.add('pop');
    if (feito && navigator.vibrate) navigator.vibrate(18);
    enqueue({ type: feito ? 'done' : 'undo', id: i.id, data: store.get(LS.today)?.hoje || isoDate(new Date()), tarefa: i.tarefa, prioridade: i.prioridade });
  };
  const act = $('.act', el);
  if (act) act.onclick = () => {
    enqueue({ type: 'postpone', id: i.id, data: store.get(LS.today)?.hoje || isoDate(new Date()) });
    toast('Adiada. Duas adiadas viram P2.');
  };
  return el;
}

function classifySection(items) {
  const s = document.createElement('div');
  s.className = 'section s-cls';
  s.innerHTML = `<div class="section-head"><h2><span class="tag">?</span>A classificar</h2><span class="count">${items.length}</span></div>
    <p class="section-sub">O Claude classifica às 6h. Se quiser decidir agora, toque na prioridade.</p>`;
  items.forEach(i => {
    const el = document.createElement('div');
    el.className = 'item';
    el.innerHTML = `<div class="body"><div class="title">${esc(i.tarefa)}${i.classe === 'hoje' ? ' 🔴' : ''}</div>
      <div class="prio-chips">${['P1', 'P2', 'P3', 'P4', 'P5'].map(p => `<button class="${p.toLowerCase()}" data-p="${p}">${p}</button>`).join('')}</div></div>`;
    $$('.prio-chips button', el).forEach(b => b.onclick = () => enqueue({ type: 'update', id: i.id, fields: { prioridade: b.dataset.p } }));
    s.append(el);
  });
  return s;
}

function setRing(f) {
  $('#ringBar').style.strokeDashoffset = String(119.4 * (1 - f));
  $('#ringText').textContent = Math.round(f * 100) + '%';
}

/* ---------- Inbox ---------- */
function setupInbox() {
  $$('.seg').forEach(seg => seg.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    $$('button', seg).forEach(x => x.classList.toggle('on', x === b));
  }));
  $('#captureForm').addEventListener('submit', async e => {
    e.preventDefault();
    const text = $('#capText').value.trim();
    if (!text) return;
    const task = {
      id: uid(),
      tarefa: text,
      prioridade: $('#capPrio .on')?.dataset.v || '',
      classe: $('#capClasse .on')?.dataset.v || 'backlog',
      prazo: $('#capPrazo').value,
      horario: $('#capHora').value,
      local_rota: $('#capLocal').value.trim(),
      esforco_min: $('#capEsforco').value,
      notas: $('#capNotas').value.trim(),
      criada_em: localIso(new Date()),
    };
    const recent = store.get(LS.recent, []);
    recent.unshift({ id: task.id, tarefa: text, prioridade: task.prioridade, classe: task.classe, synced: false, at: Date.now() });
    store.set(LS.recent, recent.slice(0, 30));
    e.target.reset();
    $$('.seg').forEach(seg => $$('button', seg).forEach((x, idx) => x.classList.toggle('on', idx === 0)));
    renderRecent();
    toast(navigator.onLine ? 'Capturada ✓' : 'Capturada offline ⚡ vai sincronizar depois');
    await enqueue({ type: 'add', task });
    $('#capText').focus();
  });
}

function markRecentSynced(opIdsOrTaskIds) {
  // tarefas da fila saem quando sincronizam; marca tudo que não está mais pendente
  queue.all().then(ops => {
    const pendingTaskIds = new Set(ops.filter(o => o.type === 'add').map(o => o.task.id));
    const recent = store.get(LS.recent, []).map(r => ({ ...r, synced: !pendingTaskIds.has(r.id) }));
    store.set(LS.recent, recent);
    renderRecent();
  });
}

function renderRecent() {
  const ul = $('#recentList');
  const recent = store.get(LS.recent, []);
  ul.innerHTML = recent.length ? recent.map(r =>
    `<li><span>${r.classe === 'hoje' ? '🔴 ' : ''}${esc(r.tarefa)}${r.prioridade ? ` <b style="color:var(--${r.prioridade.toLowerCase()})">${r.prioridade}</b>` : ''}</span><small>${r.synced ? '✓ na planilha' : '⏳ na fila'}</small></li>`
  ).join('') : '<li><span class="small">Nada ainda. O que está na sua cabeça agora?</span></li>';
}

/* ---------- Ajustes ---------- */
async function renderSettings() {
  const cfg = api.cfg();
  $('#ver').textContent = VERSION;
  $('#setConn').textContent = !cfg.url ? 'não configurada' : navigator.onLine ? 'online' : 'offline';
  $('#setQueue').textContent = String((await queue.all()).length);
  const ls = store.get(LS.lastSync);
  $('#setLastSync').textContent = ls ? new Date(ls).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '—';
  const sheet = store.get(LS.today)?.planilha;
  const a = $('#setSheet');
  if (sheet) { a.href = sheet; a.classList.remove('hidden'); }
  $('#notifState').textContent = !('Notification' in window) ? 'indisponível' : { granted: 'ativas', denied: 'bloqueadas', default: 'desativadas' }[Notification.permission];
  const failed = store.get(LS.failed, []);
  $('#failedOps').textContent = failed.length ? `${failed.length} operação(ões) falharam 5 vezes e foram descartadas. Última: ${failed.at(-1).erro}` : '';
}

function setupSettings() {
  $('#setSync').onclick = () => sync({ quiet: false });
  $('#setSave').onclick = async () => {
    const cfg = { url: $('#setUrl').value.trim(), token: $('#setToken').value.trim() };
    const st = $('#setStatus');
    st.className = 'status-line'; st.textContent = 'Testando…';
    try { await api.get('ping', cfg); store.set(LS.cfg, { ...api.cfg(), ...cfg }); st.className = 'status-line ok'; st.textContent = 'Conectado ✓'; sync(); }
    catch (e) { st.className = 'status-line err'; st.textContent = 'Falhou: ' + e.message; }
  };
  $('#setNotif').onclick = askNotif;
  $('#setOnboarding').onclick = () => showOnboarding(0);
}

/* ---------- Onboarding ---------- */
let obIndex = 0;
function showOnboarding(start = 0) {
  $('#app').classList.add('hidden');
  $('#onboarding').classList.remove('hidden');
  const cfg = api.cfg();
  $('#obUrl').value = cfg.url || '';
  $('#obToken').value = cfg.token || '';
  const slides = $$('.ob-slide');
  $('#obDots').innerHTML = slides.map(() => '<i></i>').join('');
  goSlide(start);
}

function goSlide(i) {
  const slides = $$('.ob-slide');
  obIndex = Math.max(0, Math.min(i, slides.length - 1));
  $('#obTrack').scrollTo({ left: obIndex * $('#obTrack').clientWidth, behavior: 'smooth' });
  updateObUi();
}

function updateObUi() {
  const n = $$('.ob-slide').length;
  $$('#obDots i').forEach((d, k) => d.classList.toggle('on', k === obIndex));
  $('#obNext').textContent = obIndex === 0 ? 'Começar' : obIndex === n - 1 ? 'Entrar no app' : obIndex === 3 && !api.cfg().url ? 'Pular por agora' : 'Continuar';
}

function setupOnboarding() {
  const track = $('#obTrack');
  let t;
  track.addEventListener('scroll', () => {
    clearTimeout(t);
    t = setTimeout(() => { obIndex = Math.round(track.scrollLeft / track.clientWidth); updateObUi(); }, 80);
  });
  $('#obNext').onclick = () => {
    const n = $$('.ob-slide').length;
    if (obIndex < n - 1) return goSlide(obIndex + 1);
    store.set(LS.cfg, { ...api.cfg(), onboarded: true });
    $('#onboarding').classList.add('hidden');
    $('#app').classList.remove('hidden');
    renderAll();
    sync();
  };
  $('#obTest').onclick = async () => {
    const cfg = { url: $('#obUrl').value.trim(), token: $('#obToken').value.trim() };
    const st = $('#obStatus');
    st.className = 'status-line'; st.textContent = 'Testando…';
    try {
      await api.get('ping', cfg);
      store.set(LS.cfg, { ...api.cfg(), ...cfg });
      st.className = 'status-line ok'; st.textContent = 'Conectado à sua planilha ✓';
      updateObUi();
    } catch (e) { st.className = 'status-line err'; st.textContent = 'Não conectou: ' + e.message; }
  };
  $('#obNotif').onclick = askNotif;
  $('#obInstall').onclick = async () => {
    if (!deferredInstall) return;
    deferredInstall.prompt();
    await deferredInstall.userChoice;
    deferredInstall = null;
    $('#obInstall').classList.add('hidden');
  };
}

let deferredInstall = null;
window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault();
  deferredInstall = e;
  $('#obInstall').classList.remove('hidden');
});

async function askNotif() {
  if (!('Notification' in window)) return toast('Este navegador não suporta notificações');
  const p = await Notification.requestPermission();
  renderSettings();
  if (p === 'granted') {
    const reg = await navigator.serviceWorker?.ready;
    reg?.showNotification('Prioridades', { body: 'Notificações ativas ✓', icon: 'icons/icon-192.png', badge: 'icons/badge-96.png' });
    $('#obNotif').textContent = 'Notificações ativas ✓';
  } else toast('Notificações não permitidas');
}

/* ---------- Navegação e rede ---------- */
function setupTabs() {
  $$('.tabbar button').forEach(b => b.onclick = () => {
    const v = b.dataset.view;
    $$('.tabbar button').forEach(x => x.classList.toggle('on', x === b));
    $$('.view').forEach(x => x.classList.toggle('hidden', x.id !== 'view-' + v));
    if (v === 'inbox') setTimeout(() => $('#capText').focus(), 50);
    if (v === 'ajustes') { const c = api.cfg(); $('#setUrl').value = c.url || ''; $('#setToken').value = c.token || ''; renderSettings(); }
    window.scrollTo({ top: 0 });
  });
}

async function renderNet() {
  const b = $('#netBanner');
  const n = (await queue.all()).length;
  if (!navigator.onLine) { b.textContent = `Offline. ${n ? n + ' alteração(ões) na fila; ' : ''}tudo sincroniza quando a conexão voltar.`; b.classList.remove('hidden'); }
  else if (!api.cfg().url) { b.textContent = 'Planilha não conectada. Configure em Ajustes.'; b.classList.remove('hidden'); }
  else b.classList.add('hidden');
}

function renderAll() { renderToday(); renderRecent(); renderSettings(); renderNet(); }

/* ---------- Utilidades ---------- */
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function pad(n) { return String(n).padStart(2, '0'); }
function isoDate(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function localIso(d) { return `${isoDate(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; }
function fmtDate(iso) { const [y, m, d] = iso.split('-'); return `${d}/${m}`; }
let toastT;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 2600);
}

/* ---------- Início ---------- */
window.addEventListener('online', () => { renderNet(); sync(); });
window.addEventListener('offline', renderNet);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') sync(); });

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js');
  navigator.serviceWorker.addEventListener('message', e => { if (e.data === 'sync') sync(); });
}

setupTabs();
setupInbox();
setupSettings();
setupOnboarding();

if (!api.cfg().onboarded) showOnboarding(0);
else {
  $('#app').classList.remove('hidden'); renderAll(); sync();
  if (location.hash === '#inbox') $('.tabbar [data-view=inbox]').click();
}
