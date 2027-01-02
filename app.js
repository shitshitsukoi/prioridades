/* Prioridades — PWA (Fase 1)
 * Dados: Google Sheets via Apps Script. Offline: fila em IndexedDB + cache do último plano.
 */
const VERSION = '2.36.0';
const LS = {
  cfg: 'prio.cfg',
  today: 'prio.today',
  recent: 'prio.recent',
  lastSync: 'prio.lastSync',
  failed: 'prio.failed',
  photo: 'prio.photo',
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
      const res = await api.post(ops.map(({ opId, type, task, id, data, fields, tarefa, prioridade, rotina }) =>
        ({ opId, type, task, id, data, fields, tarefa, prioridade, rotina })));
      const okIds = [], failed = store.get(LS.failed, []);
      for (const r of res.results) {
        const op = ops.find(o => o.opId === r.opId);
        if (r.ok) okIds.push(r.opId);
        else if (op) {
          op.attempts = (op.attempts || 0) + 1;
          if (op.attempts >= 5 && op.type !== 'rotina') { okIds.push(op.opId); failed.push({ op, erro: r.erro, em: new Date().toISOString() }); }
          else await queue.put(op);
        }
      }
      await queue.remove(okIds);
      store.set(LS.failed, failed.slice(-20));
      markRecentSynced(okIds);
    }
    const [today, tasksOk, backupOk] = await Promise.all([api.get('today'), loadTasks(), restoreXp()]);
    if (tasksOk && backupOk) await registrarMetas();
    store.set(LS.today, today);
    store.set(LS.lastSync, Date.now());
    await applyPendingToToday();
    renderToday();
    renderPend(); renderObj(); renderEst(); renderGraf();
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
  mergeExtras(t);
  const ops = await queue.all();
  const pend = new Set();
  for (const op of ops) {
    if (op.type === 'rotina' && op.rotina?.ativa === 'sim' && t.hoje === todayIso() && !t.itens.some(i => i.id === op.rotina.id)) {
      t.itens.push(rotinaItem(op.rotina));
      pend.add(op.rotina.id);
    }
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

/**
 * O plano das 6h é uma foto da manhã: tarefa criada depois (ex.: "Mercado" às 10h48) não estava nele e sumia
 * do Hoje assim que sincronizava; marcada como feita, não aparecia em lugar nenhum pra desfazer.
 * Aqui entram no Hoje: obrigatórias de hoje, tarefas criadas hoje, tarefas concluídas hoje e rotinas novas.
 */
function mergeExtras(t) {
  if (!t.hoje || t.hoje !== todayIso()) return;
  t.itens = t.itens || [];
  const have = new Set(t.itens.map(i => i.id));
  const dia = v => String(v || '').slice(0, 10);
  for (const x of store.get('prio.tasks')?.tarefas || []) {
    if (have.has(x.id) || !x.prioridade) continue;
    const feitaHoje = x.status === 'feita' && dia(x.concluida_em) === t.hoje;
    if (x.status !== 'aberta' && !feitaHoje) continue;
    if (x.prioridade === 'P5' && !feitaHoje) continue;
    if (x.classe !== 'hoje' && dia(x.criada_em) !== t.hoje && !feitaHoje) continue;
    t.itens.push({ id: x.id, tarefa: x.tarefa, prioridade: x.prioridade === 'P5' ? 'P4' : x.prioridade, obrigatoria: x.classe === 'hoje',
      inicio: x.horario || '', esforco_min: Number(x.esforco_min) || null, tipo: 'tarefa', notas: x.notas || '',
      local_rota: x.local_rota || '', ordem: 100, status: feitaHoje ? 'feita' : 'aberta', _extra: true });
    have.add(x.id);
  }
  for (const r of Object.values(store.get('prio.rotNovas', {}))) {
    if (r.data === t.hoje && !have.has(r.id)) { t.itens.push(rotinaItem(r)); have.add(r.id); }
  }
}
function rotinaItem(r) {
  return { id: r.id, tarefa: r.tarefa, prioridade: r.prioridade || 'P1', obrigatoria: false, inicio: r.horario || '',
    esforco_min: Number(r.duracao_min) || null, tipo: 'rotina', notas: r.notas || '', local_rota: '', ordem: 50, status: 'aberta' };
}
/** Rotinas (todo dia) que ele parou: somem do Hoje na hora, e o plano das 6h deixa de trazer. */
function rotParadas() {
  const s = new Set(store.get('prio.rotParadas', []));
  (store.get('prio.tasks')?.rotinas || []).forEach(r => { if (String(r.ativa).toLowerCase() !== 'sim') s.add(r.id); });
  return s;
}

async function enqueue(op) {
  if (op.type === 'postpone') { const d = xpDays(); ((d[op.data] ||= { ids: {} }).ad ||= {})[op.id] = 1; store.set('prio.xp', d); } // conta no gráfico já, sem esperar a planilha
  await queue.add(op);
  await applyPendingToToday();
  renderToday();
  renderSettings();
  navigator.serviceWorker?.ready.then(r => r.sync?.register('fila')).catch(() => {});
  sync();
}

/* ---------- Elenco e ranks ---------- */
const RANK = { P1: 'S', P2: 'A', P3: 'B', P4: 'C', P5: '✕' };
const RCOLOR = { P1: 'var(--s)', P2: 'var(--a)', P3: 'var(--b)', P4: 'var(--c4)', P5: '#8b8577' };
const CHAR = { ryo: 'chars/ryo.webp', nara: 'chars/nara.webp', boru: 'chars/boru.webp', vik: 'chars/vik.webp', duque: 'chars/duque.webp', furia: 'chars/furia.webp' };
const LINES = {
  ryo: ['Missão S fechada!! Ninguém segura!', 'Isso! Mais uma no bolso!', 'É assim que caçador treina!'],
  nara: ['Bloco feito. Respira e segue.', 'Foco é treino. Mandou bem.', 'Constância vence talento.'],
  boru: ['Corpo cuidado, cabeça funciona.', 'Boa! Hidratado é outro nível.', 'Descansar também é missão.'],
  vik: ['Carta coletada! Próxima rota?', 'Bônus no bolso!', 'Caminho otimizado!'],
  duque: ['Adiou de novo? Que decepcionante…', 'Hm… eu vou lembrar disso.', 'Fugir também cansa, caçador.'],
  furia: ['Adiou de novo… AGORA NÃO TEM MAIS FUGA.', 'Essa missão estourou. Resolve HOJE.', 'Chega de adiar. FAZ.'],
  all: ['P1 a P3 fechadas!! Descansa ou pega uma carta bônus!'],
};
const pick = a => a[Math.floor(Math.random() * a.length)];

function whoFor(i) {
  const t = (i.tarefa || '').toLowerCase();
  if (i.prioridade === 'P4') return 'vik';
  if (/água|agua|aliment|comida|sono|dormir|deitar|remédio|remedio|dor/.test(t) || /R-(alimentacao|sono)/.test(i.id)) return 'boru';
  if (/estud|suseme|aula|revis|questõ|questo|inglês|ingles|leitura|ler/.test(t)) return 'nara';
  return 'ryo';
}

let cutT;
function cutin(who, text) {
  const el = $('#cutin');
  $('#cutinImg').src = CHAR[who];
  $('#cutinTxt').textContent = text || pick(LINES[who]);
  el.classList.add('show');
  clearTimeout(cutT);
  cutT = setTimeout(() => el.classList.remove('show'), 2600);
}

/* Missão estourada: o agente das 6h escreve "ESTOUROU" nas notas (P2 não feita que virou P1 ou adiada 3x). */
const taskById = id => (store.get('prio.tasks')?.tarefas || []).find(t => t.id === id);
/* Rank C e seladas (P4/P5) não são cobradas pelo contador de adiamentos.
 * A C só estoura quando o plano das 6h marca (30 dias parada, sem data limite). */
const cobra = p => p !== 'P4' && p !== 'P5';
const isFuria = i => i.prioridade === 'P4' ? /estourou/i.test(i.notas || '') : cobra(i.prioridade) && (/estourou/i.test(i.notas || '') || (store.get('prio.adiadas', {})[i.id] || 0) >= 3 || (parseInt(taskById(i.id)?.adiamentos, 10) || 0) >= 3);
/** Canceladas: as marcadas neste celular + as que a planilha já mostra como canceladas. */
const canceladas = () => new Set([...store.get('prio.canceladas', []), ...(store.get('prio.tasks')?.tarefas || []).filter(t => t.status === 'cancelada').map(t => t.id)]);

/* ---------- Estudo da SUSEME fica só na aba Estudo ----------
 * Tema, questões e Anki gravados como tarefa avulsa por outro projeto do Claude não entram no Hoje (continuam em Pendências).
 * Só vale para origem "claude" sem rank escolhido por ele: o que ele criou no app ou no WhatsApp, ou trocou de rank, aparece.
 * O plano das 6h segue a mesma regra: ao mudar aqui, mudar lá. */
const EST_MATERIAL = /\b(questao|questoes|anki|flashcards?|simulados?)\b/;
const EST_VERBO = /\b(estudar|revisar|rever|revisao|ler|assistir|aulas?)\b/;
const EST_BUROCRACIA = /\b(edital|inscricao|inscrever|taxa|boleto|documentos?|certificado|tcc|artigo|liga)\b/;
function estTermos() {
  const c = store.get('prio.cron');
  return (c?.dias || []).flatMap(d => [d.a, d.t, ...(d.s || []).map(x => x[0]), ...(d.e || []).map(x => x.s)]).concat((c?.previos || []).map(x => x.s))
    .map(x => fold(x).trim()).filter(x => x.length > 1);
}
function estudoAvulso(id) {
  const t = taskById(id);
  if (!t || t.origem !== 'claude' || t.prioridade_manual === 'sim' || rankOv()[id]) return false;
  const nome = fold(t.tarefa), tudo = nome + ' ' + fold(t.notas);
  if (EST_BUROCRACIA.test(nome)) return false;
  const daProva = txt => /\bsuseme\b|estrategia med/.test(txt) || estTermos().some(x => ` ${txt.replace(/[^a-z0-9]+/g, ' ')} `.includes(` ${x.replace(/[^a-z0-9]+/g, ' ').trim()} `));
  return (EST_MATERIAL.test(nome) && daProva(tudo)) || (EST_VERBO.test(nome) && daProva(nome));
}

/* ---------- Tela Hoje ---------- */
/* Sono, água/alimentação e o preparo do sono (telas, WhatsApp) são rank S, mas acontecem ao longo do dia ou à noite:
 * não contam pra comemoração de S, A e B fechados. */
const NAO_TRAVA = /^R-(sono|alimentacao|agua|telas|whats)/;
const naoTrava = i => NAO_TRAVA.test(i.id) || /sono|dormir|deitar|água|agua|telas|whatsapp/i.test(i.tarefa || '');
const rank = p => parseInt(String(p || 'P9').slice(1), 10) || 9;
const byOrder = (a, b) => (a.ordem ?? 999) - (b.ordem ?? 999) || (a.inicio || '99:99').localeCompare(b.inicio || '99:99');
/* Rank trocado pelo usuário (vale já, mesmo antes de sincronizar; plano e planilha recebem a mesma mudança). */
const rankOv = () => store.get('prio.rankOv', {});
const withOv = i => { const p = rankOv()[i.id]; return p && p !== i.prioridade ? { ...i, prioridade: p } : i; };
/* Ordem dentro do rank S (menor = primeiro). Por enquanto: Academia, depois SUSEME; o resto vem depois, na ordem do plano. */
const S_ORDEM = [/academia|smart ?fit|treino|muscula/i, /suseme|susemi|suzane|susem/i];
const sIdx = i => { const k = S_ORDEM.findIndex(re => re.test(i.tarefa || '')); return k < 0 ? S_ORDEM.length : k; };
const byS = (a, b) => sIdx(a) - sIdx(b) || byOrder(a, b);
const nowHM = () => { const d = new Date(); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };

function renderHeader() {
  const d = new Date();
  $('#dDay').textContent = d.getDate();
  $('#dMon').textContent = d.toLocaleDateString('pt-BR', { month: 'short' }).replace('.', '');
  $('#dWk').textContent = d.toLocaleDateString('pt-BR', { weekday: 'short' }).replace('.', '');
  const nome = (api.cfg().nome || '').trim();
  $('#licNo').textContent = nome ? `LICENÇA · ${nome.toUpperCase()}` : 'LICENÇA DE CAÇADOR';
  renderLevel();
}

function pickNow(itens) {
  const open = itens.filter(i => i.status !== 'feita' && rank(i.prioridade) <= 3);
  const t = nowHM();
  const running = open.find(i => i.inicio && i.fim && i.inicio <= t && t < i.fim);
  if (running) return { item: running, label: 'AGORA' };
  const next = open.filter(i => i.inicio && i.inicio >= t).sort((a, b) => a.inicio.localeCompare(b.inicio))[0];
  const firstS = open.filter(i => !i.inicio).sort((a, b) => rank(a.prioridade) - rank(b.prioridade) || (a.prioridade === 'P1' ? byS(a, b) : byOrder(a, b)))[0];
  const mins = hm => { const [h, m] = hm.split(':').map(Number); return h * 60 + m; };
  if (next && mins(next.inicio) - mins(t) <= 60) return { item: next, label: 'PRÓXIMA · ' + next.inicio };
  if (firstS) return { item: firstS, label: 'AGORA' };
  if (next) return { item: next, label: 'PRÓXIMA · ' + next.inicio };
  return null;
}

function renderToday() {
  renderHeader();
  const t = store.get(LS.today);
  const list = $('#todayList');
  list.innerHTML = '';
  const semRank = (t?.aClassificar || []).filter(i => !estudoAvulso(i.id));
  const hasItems = t && (t.itens?.length || semRank.length);
  $('#emptyToday').classList.toggle('hidden', !!hasItems);
  if (!t) { setAura(0); return; }

  const note = $('#planNote');
  const stale = t.hoje && t.hoje !== isoDate(new Date());
  if (stale) { note.textContent = `Mostrando as missões de ${fmtDate(t.hoje)}. Conecte-se para carregar as de hoje.`; note.classList.remove('hidden'); }
  else if (t.fonte === 'auto') { note.textContent = 'Plano provisório, montado pelas regras. Às 6h o Claude manda o plano oficial.'; note.classList.remove('hidden'); }
  else note.classList.add('hidden');

  const pend = new Set(t._pending || []);
  const canc = canceladas(), parou = rotParadas();
  const descanso = folgaUsada(t.hoje);
  const itens = (t.itens || []).filter(i => !(descanso && i.id === 'R-suseme' && i.status !== 'feita') && i.status !== 'adiada' && !canc.has(i.id) && !parou.has(i.id) && !isObj(i.id) && !estudoAvulso(i.id)).map(withOv); // objetivo não é missão: não se marca
  const routes = routeGroups(itens);
  const core = itens.filter(i => rank(i.prioridade) <= 3);
  const coreDone = core.filter(i => i.status === 'feita').length;
  const gate = core.filter(i => !naoTrava(i));
  const tudoFeito = gate.every(i => i.status === 'feita');
  setAura(core.length ? coreDone / core.length : 0);
  const sCore = itens.filter(i => i.prioridade === 'P1');
  if (t.hoje === todayIso()) markSClosed(t.hoje, sCore.length > 0 && sCore.every(i => i.status === 'feita'));
  renderLevel();

  const check = checkinEl(); if (check) list.append(check);
  if (descanso) list.insertAdjacentHTML('beforeend', '<p class="est-desc">★ Folga guardada em uso. Sem estudo da SUSEME hoje.</p>');
  const faixa = objFaixaEl(); if (faixa) list.append(faixa);

  // AGORA
  const now = pickNow(itens);
  if (now) {
    const who = whoFor(now.item);
    const el = document.createElement('div');
    el.className = 'k now';
    el.innerHTML = `<div class="lines"></div><span class="lbl">${esc(now.label)}</span>
      <img class="who" src="${CHAR[who === 'ryo' ? 'nara' : who]}" alt="">
      <h3>${esc(now.item.tarefa)}</h3>
      ${now.item.inicio ? `<span class="when">${esc(now.item.inicio)}${now.item.fim ? '–' + esc(now.item.fim) : ''}</span>` : ''}
      <div class="sfx">FOCO!!</div>`;
    const r = routeFor(now.item, routes);
    if (r) el.insertAdjacentHTML('beforeend', `<div class="route-hint"><img src="${CHAR.vik}" alt=""><span>NO CAMINHO: ${r.itens.map(x => esc(x.tarefa)).join(' · ')}</span></div>`);
    el.onclick = () => toggleDone(now.item, null);
    list.append(el);
  } else if (tudoFeito && core.length) {
    list.insertAdjacentHTML('beforeend', `<div class="k allclear"><img src="${CHAR.ryo}" alt=""><div><b>P1 a P3 fechadas!!</b><span>Pegue uma carta bônus ou descanse, também conta.</span></div></div>`);
  }

  // obrigatórias
  const urg = itens.filter(i => i.obrigatoria && i.tipo === 'tarefa' && i.status !== 'feita') // rotina e agenda já são S; o bloco JÁ!! é só pra pendência obrigatória.sort((a, b) => rank(a.prioridade) - rank(b.prioridade) || byOrder(a, b));
  const urgIds = new Set(urg.map(i => i.id));
  if (urg.length) {
    const box = document.createElement('div');
    box.className = 'k urg';
    box.innerHTML = '<div class="tone"></div><span class="tag">🔴 OBRIGATÓRIA HOJE</span><div class="sfx">JÁ!!</div><div class="grid"></div>';
    urg.forEach(i => $('.grid', box).append(missionEl(i, pend.has(i.id), true)));
    list.append(box);
  }

  list.append(aguaEl());

  const rest = itens.filter(i => !urgIds.has(i.id));
  const groups = [['P1', 'Inegociáveis'], ['P2', 'Importantes'], ['P3', 'Treino']];
  for (const [p, label] of groups) {
    const g = rest.filter(i => i.prioridade === p).sort(p === 'P1' ? byS : byOrder);
    if (!g.length) continue;
    const done = g.filter(i => i.status === 'feita').length;
    list.insertAdjacentHTML('beforeend', `<div class="sec-cap" style="--c:${RCOLOR[p]}"><span class="rank">${RANK[p]}</span><h2>Rank ${RANK[p]} · ${label}</h2><span class="count">${done}/${g.length}</span></div>`);
    const grid = document.createElement('div');
    grid.className = 'grid';
    g.forEach(i => grid.append(missionEl(i, pend.has(i.id))));
    list.append(grid);
  }

  if (routes.length) list.append(rotasEl(routes));

  // cartas bônus
  const p4 = rest.filter(i => i.prioridade === 'P4').sort((a, b) => (a.esforco_min ?? 999) - (b.esforco_min ?? 999) || a.tarefa.localeCompare(b.tarefa));
  if (p4.length) {
    list.insertAdjacentHTML('beforeend', `<div class="sec-cap" style="--c:var(--c4)"><img src="${CHAR.vik}" alt=""><h2>Cartas bônus</h2><span class="count">${p4.filter(i => i.status === 'feita').length}/${p4.length}</span></div>
      <p class="sec-sub">Pra quando der. Da mais fácil pra mais difícil.</p>`);
    const cards = document.createElement('div');
    cards.className = 'cards';
    p4.forEach((i, n) => {
      const c = document.createElement('div');
      c.className = 'card' + (i.status === 'feita' ? ' done' : '');
      c.innerHTML = `<div class="n"><span>No.${String(n + 1).padStart(3, '0')}</span><span>C</span></div><b>${esc(i.tarefa)}</b><small>${i.esforco_min ? i.esforco_min + ' min' : ''}${i.local_rota ? ' · ' + esc(i.local_rota) : ''}</small>`;
      c.onclick = () => toggleDone(i, c);
      cards.append(c);
    });
    list.append(cards);
  }

  if (semRank.length) list.append(classifySection(semRank));

  if (!stale && (new Date().getHours() >= 20 || store.get('prio.fecharDia') === t.hoje)) list.append(fechamentoEl(itens, t.hoje));
  else if (!stale) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'btn ghost full fecha-btn';
    b.innerHTML = `<img src="${CHAR.duque}" alt="">FECHAR O DIA COM O DUQUE`;
    b.onclick = () => { store.set('prio.fecharDia', t.hoje); renderToday(); setTimeout(() => $('.fecha')?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 50); };
    list.append(b);
  }

  const boom = itens.find(i => i.status !== 'feita' && isFuria(i));
  if (boom && store.get('prio.furiaDia') !== t.hoje) {
    store.set('prio.furiaDia', t.hoje);
    setTimeout(() => cutin('furia', `"${boom.tarefa}" estourou. Hoje não tem fuga.`), 600);
  }
}

function missionEl(i, pending, full) {
  const el = document.createElement('div');
  const furia = isFuria(i) && i.status !== 'feita';
  el.className = 'm' + (i.status === 'feita' ? ' done' : '') + (pending ? ' pending' : '') + (full ? ' full' : '') + (furia ? ' furia' : '');
  el.style.setProperty('--c', RCOLOR[i.prioridade] || 'var(--ink)');
  const meta = [];
  if (i.inicio) meta.push(`<i>${esc(i.inicio)}${i.fim ? '–' + esc(i.fim) : ''}</i>`);
  if (i.esforco_min) meta.push(`<i>${i.esforco_min} min</i>`);
  if (i.local_rota) meta.push(`<i>📍 ${esc(i.local_rota)}</i>`);
  if (i.tipo === 'agenda') meta.push('<i>📅 agenda</i>');
  if (furia) meta.push('<i class="boom">ESTOUROU</i>');
  const canPostpone = i.tipo === 'tarefa' && i.status !== 'feita';
  el.innerHTML = `<span class="r">${RANK[i.prioridade] || '?'}</span><div class="t">${esc(i.tarefa)}</div>
    ${meta.length ? `<div class="meta">${meta.join('')}</div>` : ''}
    <div class="row">${canPostpone ? '<button class="post" type="button">ADIAR</button>' : ''}<span class="ck"></span></div>`;
  const rEl = $('.r', el); if (rEl) rEl.onclick = e => { e.stopPropagation(); rankChips(i, el); };
  el.onclick = e => { if (e.target.closest('.post, .rkpick')) return; toggleDone(i, el); };
  if (canPostpone) $('.row', el).insertBefore(removeBtn(i), $('.ck', el));
  const post = $('.post', el);
  if (post) post.onclick = () => {
    const counts = store.get('prio.adiadas', {});
    counts[i.id] = (counts[i.id] || 0) + 1;
    store.set('prio.adiadas', counts);
    enqueue({ type: 'postpone', id: i.id, data: store.get(LS.today)?.hoje || isoDate(new Date()) });
    if (cobra(i.prioridade)) cutin(counts[i.id] >= 3 ? 'furia' : 'duque');
  };
  return el;
}

function toggleDone(i, el) {
  const feito = i.status !== 'feita';
  el?.classList.add('pop');
  if (feito && navigator.vibrate) navigator.vibrate(18);
  const t = store.get(LS.today);
  xpSet(i.id, feito ? (XP_PTS[i.prioridade] || 10) : 0);
  enqueue({ type: feito ? 'done' : 'undo', id: i.id, data: t?.hoje || isoDate(new Date()), tarefa: i.tarefa, prioridade: i.prioridade }).then(() => {
    if (!feito) return;
    setTimeout(() => toast(`"${i.tarefa}" feita`, { label: 'DESFAZER', fn: () => { const it = store.get(LS.today)?.itens?.find(x => x.id === i.id); if (it?.status === 'feita') toggleDone(it, null); } }), 50);
    const t2 = store.get(LS.today);
    const descanso = folgaUsada(t2?.hoje);
    const core = (t2?.itens || []).filter(x => !(descanso && x.id === 'R-suseme') && x.status !== 'adiada' && !isObj(x.id) && rank(x.prioridade) <= 3);
    const gate = core.filter(x => !naoTrava(x));
    if (rank(i.prioridade) <= 3 && !naoTrava(i) && gate.length && gate.every(x => x.status === 'feita')) cutin('ryo', LINES.all[0]);
    else cutin(whoFor(i));
  });
}

function classifySection(items) {
  const wrap = document.createElement('div');
  wrap.innerHTML = `<div class="sec-cap" style="--c:#8b8577"><span class="rank">?</span><h2>Missões sem rank</h2><span class="count">${items.length}</span></div>
    <p class="sec-sub">O Claude ranqueia às 6h. Se quiser decidir agora, toque no rank.</p>`;
  const grid = document.createElement('div');
  grid.className = 'grid';
  items.forEach(i => {
    const el = document.createElement('div');
    el.className = 'm full';
    el.style.setProperty('--c', '#8b8577');
    el.innerHTML = `<div class="t">${esc(i.tarefa)}${i.classe === 'hoje' ? ' 🔴' : ''}</div>
      <div class="chips">${['P1', 'P2', 'P3', 'P4', 'P5'].map(p => `<button type="button" data-p="${p}" style="--c:${RCOLOR[p]}">${RANK[p]}</button>`).join('')}</div>`;
    $$('.chips button', el).forEach(b => b.onclick = () => enqueue({ type: 'update', id: i.id, fields: { prioridade: b.dataset.p } }));
    grid.append(el);
  });
  wrap.append(grid);
  return wrap;
}

function setAura(f) {
  $('#auraFill').style.width = Math.round(f * 100) + '%';
  $('#auraTxt').textContent = Math.round(f * 100) + '%';
}

/* ---------- XP e nível de caçador (guardado no aparelho) ---------- */
const XP_PTS = { P1: 30, P2: 20, P3: 15, P4: 10, P5: 10 };
const LEVELS = [
  ['ASPIRANTE', 0], ['CAÇADOR C', 300], ['CAÇADOR B', 900], ['CAÇADOR A', 1800], ['CAÇADOR S', 3200],
  ['CAÇADOR SS', 5000], ['CAÇADOR ★', 7500], ['CAÇADOR ★★', 11000], ['CAÇADOR ★★★', 16000],
];
const xpDays = () => store.get('prio.xp', {});
function xpTotal() { return Object.values(xpDays()).reduce((s, d) => s + Object.values(d.ids || {}).reduce((a, b) => a + b, 0), 0); }
function levelOf(total) {
  let i = 0; while (i + 1 < LEVELS.length && total >= LEVELS[i + 1][1]) i++;
  const [name, min] = LEVELS[i]; const next = LEVELS[i + 1];
  return { i, name, min, next: next?.[1] ?? null, nextName: next?.[0] ?? null, pct: next ? (total - min) / (next[1] - min) : 1 };
}
function xpSet(key, pts, date = todayIso()) {
  const before = levelOf(xpTotal()).i;
  const d = xpDays(); d[date] ||= { ids: {} };
  if (pts) d[date].ids[key] = pts; else delete d[date].ids[key];
  store.set('prio.xp', d);
  const lv = levelOf(xpTotal());
  renderLevel();
  if (lv.i > before) setTimeout(() => cutin('ryo', `SUBIU DE NÍVEL!! Agora você é ${lv.name}!`), 2700);
}
function markSClosed(date, closed) {
  const d = xpDays(); d[date] ||= { ids: {} };
  if (!!d[date].s !== closed) {
    d[date].s = closed; store.set('prio.xp', d);
    // vai pro Log da planilha: é o que permite reconstruir a sequência em outro celular
    queue.add({ type: closed ? 'done' : 'undo', id: 'R-rank-s', data: date, tarefa: 'Rank S fechado', prioridade: 'P1' }).then(() => sync());
  }
}
/** Backup: XP e sequência são recalculados do Log da planilha (cada feito/desfeito fica lá). */
const xpPtsFor = (id, p) => id === 'R-rank-s' ? 0 : id === 'R-fechamento' ? 15 : /^R-agua-/.test(id) ? 10 : (XP_PTS[p] || 10);
async function restoreXp() {
  if ((await queue.all()).length) return; // só com a fila vazia, pra não perder nada pendente
  let j;
  try { j = await api.get('backup'); } catch (e) { return; } // script antigo sem backup: segue com o que está no celular
  store.set('prio.hasBackup', true);
  // perfil: o que estiver no celular sobe; o que faltar no celular desce
  const cfg = api.cfg(), dirty = store.get('prio.perfilDirty', {});
  const up = {};
  if (dirty.nome || (cfg.nome && !j.perfil.nome)) up.nome = cfg.nome || '';
  if (dirty.foto || (store.get(LS.photo) && !j.perfil.foto)) up.foto = store.get(LS.photo) || '';
  if (Object.keys(up).length) { store.set('prio.perfilDirty', {}); queue.add({ type: 'perfil', fields: up }).then(() => sync()); }
  if (!cfg.nome && j.perfil.nome) store.set(LS.cfg, { ...api.cfg(), nome: j.perfil.nome });
  if (!store.get(LS.photo) && j.perfil.foto) store.set(LS.photo, j.perfil.foto);
  // água de hoje
  const hoje = todayIso(), agua = [false, false];
  j.log.filter(l => l.data === hoje && /^R-agua-[12]$/.test(l.id)).forEach(l => { agua[+l.id.slice(-1) - 1] = l.acao === 'feito'; });
  const all = store.get('prio.agua', {}); all[hoje] = agua; store.set('prio.agua', all);
  renderPhoto(); renderHeader();
  const days = {}, objLog = [], estLog = [];
  for (const l of j.log) {
    if (!l.data || !l.id) continue;
    if (l.id.startsWith(EST)) { estLogAplicar(estLog, l.id, l.data, l.acao === 'feito'); continue; } // estudo não dá XP
    if (l.id.startsWith(OBJ_CK)) { objLogAplicar(objLog, l.id, l.data, l.acao === 'feito'); continue; } // progresso de objetivo não dá XP
    const d = days[l.data] ||= { ids: {} };
    if (l.acao === 'adiado') (d.ad ||= {})[l.id] = 1;
    if (l.acao === 'feito') { if (l.id === 'R-rank-s') d.s = true; else d.ids[l.id] = xpPtsFor(l.id, l.prioridade); }
    if (l.acao === 'desfeito') { if (l.id === 'R-rank-s') d.s = false; else delete d.ids[l.id]; }
  }
  store.set('prio.objLog', objLog);
  if (!(await queue.all()).length) store.set('prio.estLog', estLog); // marcou algo enquanto baixava: o celular está mais novo
  const local = xpDays();
  if (!Object.keys(days).length && Object.keys(local).length) return true;
  store.set('prio.xp', days);
  renderLevel();
  return true;
}
function streak() {
  const d = xpDays(); let n = 0; const day = new Date();
  if (!d[isoDate(day)]?.s) day.setDate(day.getDate() - 1); // hoje ainda em aberto não quebra a sequência
  while (d[isoDate(day)]?.s) { n++; day.setDate(day.getDate() - 1); }
  return n;
}
function renderLevel() {
  const total = xpTotal(), lv = levelOf(total), st = streak();
  const fmt = n => n.toLocaleString('pt-BR');
  $('#lvlName').textContent = lv.name;
  $('#lvlXp').textContent = fmt(total) + ' XP';
  $('#lvlStreak').textContent = st ? `🔥 ${st}` : '';
  $('#licLvl').textContent = lv.name;
  $('#licXpFill').style.width = Math.round(lv.pct * 100) + '%';
  $('#licXpTxt').textContent = lv.next ? `${fmt(total)} / ${fmt(lv.next)} XP · falta ${fmt(lv.next - total)} pra ${lv.nextName}` : `${fmt(total)} XP · nível máximo`;
  $('#licStreak').textContent = st ? `🔥 ${st} dia(s) seguidos com o rank S fechado` : 'Feche todas as missões S hoje pra começar sua sequência.';
  $$('.lic-rank').forEach(el => el.textContent = lv.i ? lv.name.replace('CAÇADOR ', '') : '');
}

/* ---------- Água do Boru: 2 garrafas de 1,5 L ---------- */
function aguaHoje() { return store.get('prio.agua', {})[todayIso()] || [false, false]; }
function toggleGarrafa(n) {
  const all = store.get('prio.agua', {}); const hoje = todayIso();
  const g = all[hoje] || [false, false];
  g[n] = !g[n]; all[hoje] = g; store.set('prio.agua', all);
  const id = 'R-agua-' + (n + 1);
  enqueue({ type: g[n] ? 'done' : 'undo', id, data: hoje, tarefa: `Água: garrafa ${n + 1} (1,5 L)`, prioridade: 'P1' });
  xpSet(id, g[n] ? 10 : 0);
  if (g[n]) { navigator.vibrate?.(18); cutin('boru', g[0] && g[1] ? '3 LITROS!! Hidratado é outro nível.' : 'Metade feita! Mais 1,5 L e fecha.'); }
}
function aguaEl() {
  const g = aguaHoje(); const litros = (g.filter(Boolean).length * 1.5).toLocaleString('pt-BR');
  const el = document.createElement('div');
  el.className = 'k agua';
  el.innerHTML = `<div class="tone blue"></div><img src="${CHAR.boru}" alt="">
    <div class="agua-r"><b>ÁGUA · ${litros} / 3 L</b><div class="bots">${g.map((f, n) =>
      `<button type="button" class="bot${f ? ' full' : ''}" aria-label="Garrafa ${n + 1}"><i></i><span>${n + 1}ª · 1,5 L</span></button>`).join('')}</div></div>`;
  $$('.bot', el).forEach((b, n) => b.onclick = () => { toggleGarrafa(n); renderToday(); });
  return el;
}

/* ---------- Rotas da Vik ---------- */
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const words = s => fold(s).split(/[^a-z0-9]+/).filter(w => w.length >= 4 && !['caminho', 'rota', 'perto', 'antes', 'depois', 'volta'].includes(w));
function routeGroups(itens) {
  const canc = canceladas();
  const seen = new Set(); const out = {};
  const add = (i, fromTasks) => {
    if (!i.local_rota || seen.has(i.id) || canc.has(i.id)) return;
    seen.add(i.id);
    const k = i.local_rota.trim(); const key = fold(k);
    (out[key] ||= { nome: k, itens: [] }).itens.push({ ...i, _fromTasks: fromTasks });
  };
  itens.filter(i => i.status !== 'feita' && i.status !== 'adiada').forEach(i => add(i, false));
  const noHoje = new Set(itens.map(i => i.id)); // feita/adiada no Hoje não volta pelas rotas
  (store.get('prio.tasks')?.tarefas || []).filter(t => t.status === 'aberta' && t.prioridade !== 'P5' && !doneLocal().has(t.id) && !noHoje.has(t.id) && !estudoAvulso(t.id)).forEach(t => add(t, true));
  return Object.values(out);
}
function routeFor(item, groups) {
  const w = new Set(words(item.tarefa));
  return groups.find(g => words(g.nome).some(x => w.has(x)) && !g.itens.some(x => x.id === item.id));
}
function rotasEl(groups) {
  const el = document.createElement('div');
  el.className = 'k rotas';
  el.innerHTML = `<div class="rot-hd"><img src="${CHAR.vik}" alt=""><div><small>VIK</small><h2>ROTAS</h2><span>Já que vai passar por lá, resolve no caminho.</span></div></div>`;
  groups.forEach(g => {
    const box = document.createElement('div');
    box.className = 'rota';
    box.innerHTML = `<b>📍 ${esc(g.nome)}</b><div class="rchips"></div>`;
    g.itens.forEach(i => {
      const c = document.createElement('button');
      c.type = 'button'; c.className = 'rchip'; c.style.setProperty('--c', RCOLOR[i.prioridade] || 'var(--ink)');
      c.innerHTML = `<span>${RANK[i.prioridade] || '?'}</span>${esc(i.tarefa)}`;
      c.onclick = () => i._fromTasks ? doneFromTasks(i) : toggleDone(i, c);
      $('.rchips', box).append(c);
    });
    el.append(box);
  });
  return el;
}

/* ---------- Fechamento do dia com o Duque ---------- */
function fechamentoEl(itens, hoje) {
  const canc = canceladas();
  const sobras = itens.filter(i => i.tipo === 'tarefa' && i.status !== 'feita' && !canc.has(i.id) && (rank(i.prioridade) <= 3 || i.obrigatoria)); // cartas bônus não cobram
  const rotinas = itens.filter(i => i.tipo !== 'tarefa' && i.status !== 'feita' && i.tipo !== 'agenda');
  const el = document.createElement('div');
  el.className = 'k fecha';
  if (!sobras.length) {
    if (!xpDays()[hoje]?.ids?.['R-fechamento']) setTimeout(() => { xpSet('R-fechamento', 15, hoje);
      enqueue({ type: 'done', id: 'R-fechamento', data: hoje, tarefa: 'Dia fechado com o Duque', prioridade: 'P1' }); cutin('duque', 'Contas acertadas. Hm… até que você não decepcionou hoje. +15 XP'); }, 300);
    el.innerHTML = `<img src="${CHAR.duque}" alt=""><div class="fecha-r"><small>FECHAMENTO</small><h2>DIA FECHADO</h2>
      <p>${rotinas.length ? 'Rotinas que ficaram: ' + rotinas.map(r => esc(r.tarefa)).join(', ') + '. Amanhã elas voltam sozinhas.' : 'Nada sobrando. Vai dormir, caçador.'}</p><span class="xpb">+15 XP</span></div>`;
    return el;
  }
  el.innerHTML = `<img src="${CHAR.duque}" alt=""><div class="fecha-r"><small>FECHAMENTO</small><h2>ACERTO DE CONTAS</h2>
    <p>Sobraram ${sobras.length}. Decide uma por uma: fez, fica pra amanhã ou cancela de vez.</p></div><div class="fecha-l"></div>`;
  sobras.forEach(i => {
    const row = document.createElement('div');
    row.className = 'frow';
    row.innerHTML = `<span class="r" style="--c:${RCOLOR[i.prioridade]}">${RANK[i.prioridade] || '?'}</span><b>${esc(i.tarefa)}</b>
      <div class="fbtn"><button data-a="fiz">FIZ</button><button data-a="amanha">AMANHÃ</button><button data-a="cancel">CANCELAR</button></div>`;
    $('[data-a=fiz]', row).onclick = () => toggleDone(i, row);
    $('[data-a=amanha]', row).onclick = () => {
      const counts = store.get('prio.adiadas', {}); counts[i.id] = (counts[i.id] || 0) + 1; store.set('prio.adiadas', counts);
      enqueue({ type: 'postpone', id: i.id, data: hoje });
      toast(`"${i.tarefa}" vai pra amanhã`);
    };
    $('[data-a=cancel]', row).onclick = () => cancelTask(i);
    $('.fecha-l', el).append(row);
  });
  if (rotinas.length) el.insertAdjacentHTML('beforeend', `<p class="small fecha-rot">Rotinas em aberto (voltam amanhã sozinhas): ${rotinas.map(r => esc(r.tarefa)).join(', ')}</p>`);
  return el;
}
/** Trocar o rank de qualquer missão (tarefa ou "todo dia"): toque no rank e escolha. */
function setRank(i, p) {
  const ov = rankOv(); ov[i.id] = p; store.set('prio.rankOv', ov);
  const c = store.get('prio.tasks');
  if (String(i.id).startsWith('R-')) {
    const r = c?.rotinas?.find(y => y.id === i.id); if (r) { r.prioridade = p; store.set('prio.tasks', c); }
    const nv = store.get('prio.rotNovas', {}); if (nv[i.id]) { nv[i.id].prioridade = p; store.set('prio.rotNovas', nv); }
  } else {
    const x = c?.tarefas?.find(y => y.id === i.id); if (x) { x.prioridade = p; store.set('prio.tasks', c); }
  }
  enqueue({ type: 'update', id: i.id, fields: { prioridade: p } });
  toast(`"${i.tarefa}" agora é rank ${RANK[p]}`);
  renderToday(); renderPend();
}
function rankChips(i, host) {
  const old = $('.rkpick', host); if (old) { old.remove(); return; }
  const box = document.createElement('div'); box.className = 'chips rkpick';
  box.innerHTML = ['P1', 'P2', 'P3', 'P4', 'P5'].map(p => `<button type="button" data-p="${p}" class="${(rankOv()[i.id] || i.prioridade) === p ? 'on' : ''}" style="--c:${RCOLOR[p]}">${RANK[p]}</button>`).join('');
  box.onclick = e => { e.stopPropagation(); const b = e.target.closest('button'); if (b) setRank(i, b.dataset.p); };
  host.append(box);
}
/** Botão remover com 2 toques (sem janela de confirmação): 1º toque arma, 2º remove. */
function removeBtn(i, after) {
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'rm'; b.textContent = '✕'; b.setAttribute('aria-label', 'Remover missão');
  let armed;
  b.onclick = e => {
    e.stopPropagation();
    if (!b.classList.contains('armed')) { b.classList.add('armed'); b.textContent = 'REMOVER?'; armed = setTimeout(() => { b.classList.remove('armed'); b.textContent = '✕'; }, 3000); return; }
    clearTimeout(armed); cancelTask(i); after?.();
  };
  return b;
}
function cancelTask(i) {
  const c = new Set(store.get('prio.canceladas', [])); c.add(i.id); store.set('prio.canceladas', [...c]);
  enqueue({ type: 'update', id: i.id, fields: { status: 'cancelada' } });
  toast(`"${i.tarefa}" removida`);
}

/* ---------- Pendências (tudo em aberto) ---------- */
const doneLocal = () => new Set(store.get('prio.doneLocal', []));
function doneFromTasks(t) {
  const s = doneLocal(); s.add(t.id); store.set('prio.doneLocal', [...s].slice(-200));
  enqueue({ type: 'done', id: t.id, data: todayIso(), tarefa: t.tarefa, prioridade: t.prioridade });
  xpSet(t.id, XP_PTS[t.prioridade] || 10);
  cutin(whoFor(t));
  renderPend(); renderToday();
  toast(`"${t.tarefa}" feita`, { label: 'DESFAZER', fn: () => undoFromTasks(t) });
}
function undoFromTasks(t) {
  const s = doneLocal(); s.delete(t.id); store.set('prio.doneLocal', [...s]);
  const cache = store.get('prio.tasks');
  const c = cache?.tarefas?.find(x => x.id === t.id);
  if (c) { c.status = 'aberta'; c.concluida_em = ''; store.set('prio.tasks', cache); }
  xpSet(t.id, 0);
  enqueue({ type: 'undo', id: t.id, data: todayIso(), tarefa: t.tarefa, prioridade: t.prioridade });
  toast(`"${t.tarefa}" voltou pra lista`);
  renderPend(); renderToday();
}
let pendFilter = 'todas';
async function loadTasks() {
  if (!navigator.onLine || !api.cfg().url) return;
  try { const j = await api.get('tasks'); store.set('prio.tasks', { tarefas: j.tarefas, rotinas: j.rotinas || [], em: Date.now() }); store.set('prio.doneLocal', []); await reaplicarObjNaFila(); return true; }
  catch (e) { console.warn(e); }
}
async function renderPend() {
  const box = $('#pendList'); if (!box) return;
  const cache = store.get('prio.tasks');
  const canc = canceladas(), dl = doneLocal();
  let ts = (cache?.tarefas || []).filter(t => t.status === 'aberta' && !canc.has(t.id) && !dl.has(t.id));
  // tarefas novas que ainda estão na fila
  const ops = await queue.all();
  ops.filter(o => o.type === 'add' && !ts.some(t => t.id === o.task.id)).forEach(o => ts.push({ ...o.task, status: 'aberta', adiamentos: '0', _fila: true }));
  ops.filter(o => o.type === 'done').forEach(o => { ts = ts.filter(t => t.id !== o.id); });
  ops.filter(o => o.type === 'update' && o.fields?.prioridade).forEach(o => { const t = ts.find(x => x.id === o.id); if (t) t.prioridade = o.fields.prioridade; });
  const q = fold($('#pendSearch').value.trim());
  if (q) ts = ts.filter(t => fold(t.tarefa + ' ' + (t.notas || '') + ' ' + (t.local_rota || '')).includes(q));
  if (pendFilter === 'hoje') ts = ts.filter(t => t.classe === 'hoje');
  if (pendFilter === 'prazo') ts = ts.filter(t => t.prazo);
  if (pendFilter === 'local') ts = ts.filter(t => t.local_rota);
  $('#pendCount').textContent = `${ts.length} EM ABERTO`;
  $('#pendWhen').textContent = cache?.em ? 'Atualizado ' + new Date(cache.em).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : 'Ainda não carregado';
  const hoje = todayIso();
  const sortT = (a, b) => (a.classe === 'hoje' ? 0 : 1) - (b.classe === 'hoje' ? 0 : 1) || (a.prazo || '9999').localeCompare(b.prazo || '9999') || String(a.criada_em || '').localeCompare(String(b.criada_em || ''));
  const groups = [['P1', 'Rank S'], ['P2', 'Rank A'], ['P3', 'Rank B'], ['P4', 'Rank C · cartas bônus'], ['P5', 'Seladas até a prova'], ['', 'Sem rank']];
  box.innerHTML = '';
  if (!ts.length) box.innerHTML = `<div class="k pend-empty"><img src="${CHAR.vik}" alt=""><p>${cache || q ? 'Nada aqui. Quadro limpo!' : 'Conecte-se pra carregar suas pendências.'}</p></div>`;
  for (const [p, label] of groups) {
    const g = ts.filter(t => (t.prioridade || '') === p).sort(sortT);
    if (!g.length) continue;
    box.insertAdjacentHTML('beforeend', `<div class="sec-cap" style="--c:${RCOLOR[p] || '#8b8577'}"><span class="rank">${RANK[p] || '?'}</span><h2>${label}</h2><span class="count">${g.length}</span></div>`);
    const ul = document.createElement('div'); ul.className = 'plist';
    g.forEach(t => {
      const meta = [];
      if (t.classe === 'hoje') meta.push('<i class="hot">🔴 HOJE</i>');
      if (t.prazo) { const d = Math.round((new Date(t.prazo + 'T12:00') - new Date(hoje + 'T12:00')) / 864e5);
        meta.push(`<i class="${d < 0 ? 'late' : d <= 7 ? 'soon' : ''}">⏰ ${fmtDate(t.prazo)} · ${d < 0 ? 'venceu' : d === 0 ? 'hoje' : d === 1 ? 'amanhã' : 'em ' + d + ' d'}</i>`); }
      const ad = parseInt(t.adiamentos, 10) || 0; if (ad && cobra(p)) meta.push(`<i class="${ad >= 3 ? 'late' : ''}">adiada ${ad}x</i>`);
      if (t.local_rota) meta.push(`<i>📍 ${esc(t.local_rota)}</i>`);
      if (t.horario) meta.push(`<i>${esc(t.horario)}</i>`);
      if (t.esforco_min) meta.push(`<i>${esc(t.esforco_min)} min</i>`);
      if (t._fila) meta.push('<i>⏳ na fila</i>');
      const row = document.createElement('div');
      row.className = 'prow'; row.style.setProperty('--c', RCOLOR[p] || '#8b8577');
      row.innerHTML = `<div class="pt"><b>${esc(t.tarefa)}</b>${meta.length ? `<div class="meta">${meta.join('')}</div>` : ''}${t.notas ? `<small>${esc(t.notas)}</small>` : ''}</div><button type="button" class="ck" aria-label="Marcar como feita"></button>`;
      $('.ck', row).onclick = () => { row.classList.add('pop'); doneFromTasks(t); };
      row.insertBefore(removeBtn(t, () => { renderPend(); renderToday(); }), $('.ck', row));
      const rk = document.createElement('button'); rk.type = 'button'; rk.className = 'rk'; rk.textContent = `RANK ${RANK[p] || '?'}`; rk.setAttribute('aria-label', 'Trocar rank');
      rk.onclick = e => { e.stopPropagation(); rankChips(t, $('.pt', row)); };
      row.insertBefore(rk, $('.rm', row));
      ul.append(row);
    });
    box.append(ul);
  }
  if (!q && pendFilter === 'todas') { feitasHojeEl(box, cache, ops, dl); todoDiaEl(box, cache, ops); }
}
/** Feitas hoje: tudo que ele marcou hoje, com DESFAZER (antes, tarefa fora do plano sumia sem volta). */
function feitasHojeEl(box, cache, ops, dl) {
  const hoje = todayIso();
  const undone = new Set(), doneQ = new Set();
  ops.forEach(o => { if (o.type === 'undo') { undone.add(o.id); doneQ.delete(o.id); } if (o.type === 'done') { doneQ.add(o.id); undone.delete(o.id); } });
  const fs = (cache?.tarefas || []).filter(t => !undone.has(t.id) && ((t.status === 'feita' && String(t.concluida_em).slice(0, 10) === hoje) || dl.has(t.id) || doneQ.has(t.id)));
  if (!fs.length) return;
  box.insertAdjacentHTML('beforeend', `<div class="sec-cap" style="--c:#2e9e5b"><span class="rank">✓</span><h2>Feitas hoje</h2><span class="count">${fs.length}</span></div>
    <p class="sec-sub">Marcou sem querer? Toque em DESFAZER.</p>`);
  const ul = document.createElement('div'); ul.className = 'plist';
  fs.forEach(t => {
    const row = document.createElement('div');
    row.className = 'prow feita'; row.style.setProperty('--c', RCOLOR[t.prioridade] || '#8b8577');
    row.innerHTML = `<div class="pt"><b>${esc(t.tarefa)}</b></div><button type="button" class="mini undo">↩ DESFAZER</button>`;
    $('.undo', row).onclick = () => undoFromTasks(t);
    ul.append(row);
  });
  box.append(ul);
}
/** Todo dia: rotinas ativas (vêm da aba Rotina). PARAR com 2 toques desativa a partir de agora. */
function todoDiaEl(box, cache, ops) {
  const parou = rotParadas();
  const rs = (cache?.rotinas || []).filter(r => String(r.ativa).toLowerCase() === 'sim');
  ops.filter(o => o.type === 'rotina' && o.rotina?.ativa === 'sim' && !rs.some(r => r.id === o.rotina.id)).forEach(o => rs.push({ ...o.rotina, _fila: true }));
  Object.values(store.get('prio.rotNovas', {})).forEach(r => { if (!rs.some(x => x.id === r.id)) rs.push(r); });
  const ativas = rs.filter(r => !parou.has(r.id) && !isObj(r.id)); // objetivos têm aba própria
  if (!ativas.length) return;
  box.insertAdjacentHTML('beforeend', `<div class="sec-cap" style="--c:var(--b)"><span class="rank">🔁</span><h2>Todo dia</h2><span class="count">${ativas.length}</span></div>
    <p class="sec-sub">Entram sozinhas no plano das 6h. Quando não for mais todo dia, toque em PARAR.</p>`);
  const ul = document.createElement('div'); ul.className = 'plist';
  ativas.forEach(r => {
    const meta = [];
    if (r.horario) meta.push(`<i>${esc(r.horario)}</i>`);
    if (r.duracao_min) meta.push(`<i>${esc(r.duracao_min)} min</i>`);
    if (r.ate) meta.push(`<i>até ${fmtDate(r.ate)}</i>`);
    if (r._fila) meta.push('<i>⏳ na fila</i>');
    const row = document.createElement('div');
    row.className = 'prow'; row.style.setProperty('--c', RCOLOR[r.prioridade] || 'var(--ink)');
    row.innerHTML = `<div class="pt"><b>${esc(r.tarefa)}</b>${meta.length ? `<div class="meta">${meta.join('')}</div>` : ''}</div><button type="button" class="mini stop">PARAR</button>`;
    const b = $('.stop', row); let armed;
    b.onclick = () => {
      if (!b.classList.contains('armed')) { b.classList.add('armed'); b.textContent = 'PARAR MESMO?'; armed = setTimeout(() => { b.classList.remove('armed'); b.textContent = 'PARAR'; }, 3000); return; }
      clearTimeout(armed); pararRotina(r);
    };
    ul.append(row);
  });
  box.append(ul);
}
function pararRotina(r) {
  const s = new Set(store.get('prio.rotParadas', [])); s.add(r.id); store.set('prio.rotParadas', [...s]);
  const novas = store.get('prio.rotNovas', {}); delete novas[r.id]; store.set('prio.rotNovas', novas);
  enqueue({ type: 'rotina', rotina: { id: r.id, ativa: 'não' } });
  toast(`"${r.tarefa}" não é mais todo dia`, { label: 'DESFAZER', fn: () => {
    const s2 = new Set(store.get('prio.rotParadas', [])); s2.delete(r.id); store.set('prio.rotParadas', [...s2]);
    const c = store.get('prio.tasks'); const x = c?.rotinas?.find(y => y.id === r.id); if (x) { x.ativa = 'sim'; store.set('prio.tasks', c); }
    enqueue({ type: 'rotina', rotina: { id: r.id, ativa: 'sim' } }); renderPend();
  } });
  renderPend(); renderToday();
}
function setupPend() {
  $('#pendSearch').addEventListener('input', renderPend);
  $('#pendSeg').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    pendFilter = b.dataset.v; $$('#pendSeg button').forEach(x => x.classList.toggle('on', x === b)); renderPend();
  });
  $('#pendRefresh').onclick = async () => { await loadTasks(); renderPend(); toast(navigator.onLine ? 'Pendências atualizadas ✓' : 'Sem sinal: mostrando a última cópia'); };
}

/* ---------- Objetivos (mudança de estilo de vida) ----------
 * Objetivo não é missão: não se marca, não trava carta bônus, não conta no rank S.
 * A meta (horário) mora na aba Rotina. O histórico vai pro Log da planilha com o ID
 *   R-ck|<id da rotina>|<meta HH:MM>|<valor>
 * valor = meta (passou a valer nesse dia), folga / limite / parcial / nao (resposta da semana, Data = domingo) ou conquistado.
 * Assim o backup que já existe traz tudo de volta em outro celular, sem mudar o Apps Script. */
const OBJ_CK = 'R-ck|';
const isObj = id => /^R-(sono|telas|whats|leitura)$|^R-obj-/.test(String(id || ''));
const OBJ_RESP = { folga: ['✓', 'COM FOLGA', '#2e9e5b'], limite: ['~', 'NO LIMITE', '#ffc928'], parcial: ['½', 'PARCIAL', '#ff8a1f'], nao: ['✕', 'NÃO DEU', '#ff4b3e'] };
const OBJ_CEL = 'R-obj-celular'; // usar o mínimo possível, de acordar até o horário
const PASSO_MIN = 15;
const SEMANAS_SUGERIR = 2; // semanas seguidas com folga, na mesma meta, pra sugerir o próximo passo
/* Sono: quem define o horário é o projeto Rotina, direto na aba Rotina (linha R-sono): Horário = deitar (HH:MM) e
 * Tarefa = "Sono: deitar às 22h45 (acordar 6h45)". O app só mostra e registra a mudança; não sugere nem cobra datas. */

const hmMin = hm => { const [h, m] = String(hm).split(':').map(Number); return h * 60 + (m || 0); };
const minHm = n => { n = ((n % 1440) + 1440) % 1440; return pad(Math.floor(n / 60)) + ':' + pad(n % 60); };
const fmtH = hm => { const n = hmMin(hm); return Math.floor(n / 60) + 'h' + (n % 60 ? pad(n % 60) : ''); };
/** Diferença em minutos pelo caminho mais curto do relógio (23:30 → 00:15 = +45). */
const difMin = (de, para) => ((hmMin(para) - hmMin(de) + 2160) % 1440) - 720;

/** Hora de acordar: a que está escrita no nome da rotina de sono; sem ela, 8h depois de deitar. */
function horaAcordar(o) {
  const m = /acordar (?:às )?(\d{1,2})(?:h|:)(\d{2})?/i.exec(o.tarefa || '');
  return m ? pad(+m[1]) + ':' + (m[2] || '00') : minHm(hmMin(o.horario) + 480);
}
function nomeComHora(o, hm) {
  if (o.id === 'R-sono') return `Sono: deitar às ${fmtH(hm)} (acordar ${fmtH(minHm(hmMin(horaAcordar(o)) + difMin(o.horario, hm)))})`;
  if (o.id === 'R-telas') return `Parar com as telas às ${fmtH(hm)}`;
  if (o.id === OBJ_CEL) return `Celular: o mínimo possível até ${fmtH(hm)}`;
  if (o.id === 'R-whats') return `WhatsApp só até ${fmtH(hm)}`;
  return o.tarefa;
}
const objTitulo = o => ({ 'R-sono': 'Dormir e acordar', 'R-telas': 'Telas desligadas', 'R-whats': 'WhatsApp fechado', 'R-leitura': 'Leitura e se arrumar pra dormir', [OBJ_CEL]: 'Celular: o mínimo possível' })[o.id] || o.tarefa;
/** Fim da leitura = início + duração da aba Rotina (inclui escovar os dentes e se arrumar). */
const leituraFim = o => o.id === 'R-leitura' && o.horario && Number(o.duracao_min) ? minHm(hmMin(o.horario) + Number(o.duracao_min)) : '';
const objAtivo = o => String(o.ativa).toLowerCase() === 'sim';
function objetivos() {
  const rs = (store.get('prio.tasks')?.rotinas || []).filter(r => isObj(r.id));
  const lista = rs.length ? rs : (store.get(LS.today)?.itens || []).filter(i => isObj(i.id)).map(i => ({ id: i.id, tarefa: i.tarefa, horario: i.inicio, ativa: 'sim' }));
  return lista.sort((a, b) => (a.horario || '99').localeCompare(b.horario || '99') || (a.id === 'R-leitura') - (b.id === 'R-leitura')); // no empate, a leitura vem depois das telas e do WhatsApp
}

/* histórico */
function objLogAplicar(log, id, data, feito) {
  const [, rid, meta, v] = id.split('|');
  const semanal = v in OBJ_RESP;
  // resposta da semana: a última vale. Metas ficam todas, na ordem, pra saber de onde ele partiu
  const i = semanal ? log.findIndex(x => x.rid === rid && x.data === data && x.v in OBJ_RESP) : -1;
  if (i >= 0 && (feito || log[i].v === v)) log.splice(i, 1);
  if (feito) log.push({ rid, meta, v, data });
}
function objRegistrar(o, v, data = todayIso(), feito = true) {
  const meta = o.horario || '', id = `${OBJ_CK}${o.id}|${meta}|${v}`;
  const log = store.get('prio.objLog', []);
  objLogAplicar(log, id, data, feito);
  store.set('prio.objLog', log);
  const txt = { meta: 'meta em vigor', conquistado: 'conquistado' }[v] || OBJ_RESP[v][1].toLowerCase();
  return enqueue({ type: feito ? 'done' : 'undo', id, data, tarefa: `Objetivo · ${o.tarefa} · ${txt}` });
}
const objHist = rid => store.get('prio.objLog', []).filter(x => x.rid === rid).sort((a, b) => a.data.localeCompare(b.data));
/** Meta nova ou mudada (no app ou direto na planilha) entra no histórico uma vez. */
async function registrarMetas() {
  for (const o of objetivos().filter(objAtivo)) {
    const ult = objHist(o.id).filter(x => x.v === 'meta').at(-1);
    if (!ult || ult.meta !== (o.horario || '')) await objRegistrar(o, 'meta');
  }
}
/** Semanas seguidas com folga desde que a meta atual começou. */
function semanasFolga(o) {
  const h = objHist(o.id), desde = h.filter(x => x.v === 'meta').at(-1)?.data || '';
  const resp = h.filter(x => x.v in OBJ_RESP && x.data >= desde && x.meta === (o.horario || ''));
  let n = 0;
  for (let i = resp.length - 1; i >= 0 && resp[i].v === 'folga'; i--) n++;
  return n;
}

/* mudanças: gravam na aba Rotina, que é o que o plano das 6h lê */
function objSalvar(o, campos) {
  const c = store.get('prio.tasks') || { tarefas: [], rotinas: [] };
  c.rotinas ||= [];
  const x = c.rotinas.find(r => r.id === o.id);
  if (x) Object.assign(x, campos); else c.rotinas.push({ ...o, ...campos });
  store.set('prio.tasks', c);
  return enqueue({ type: 'rotina', rotina: { id: o.id, tarefa: o.tarefa, ativa: 'sim', ...campos } });
}
/** A lista da planilha pode chegar antes de a fila subir: não deixa a mudança recém-feita voltar atrás. */
async function reaplicarObjNaFila() {
  const ops = (await queue.all()).filter(op => op.type === 'rotina' && isObj(op.rotina?.id));
  if (!ops.length) return;
  const c = store.get('prio.tasks');
  ops.forEach(({ rotina }) => { const x = c.rotinas.find(r => r.id === rotina.id); if (x) Object.assign(x, rotina); else c.rotinas.push({ ...rotina }); });
  store.set('prio.tasks', c);
}
function objMudarHora(o, hm) {
  const campos = { horario: hm, tarefa: nomeComHora(o, hm) }, novo = { ...o, ...campos };
  objSalvar(o, campos);
  objRegistrar(novo, 'meta');
  // a leitura começa quando as telas ou o WhatsApp param: se estavam no mesmo horário, andam juntas
  const leitura = /^R-(telas|whats)$/.test(o.id) && objetivos().find(x => x.id === 'R-leitura' && objAtivo(x) && x.horario === o.horario);
  if (leitura) { objSalvar(leitura, { horario: hm }); objRegistrar({ ...leitura, horario: hm }, 'meta'); }
  cutin('boru', `Meta nova: ${fmtH(hm)}. Sem pressa, é estilo de vida.`);
  renderObj(); renderToday();
}
function objConquistar(o) {
  objSalvar(o, { ativa: 'não' });
  objRegistrar(o, 'conquistado');
  cutin('ryo', 'OBJETIVO CONQUISTADO!! Isso já é você.');
  renderObj(); renderToday();
}
function objReativar(o) {
  objSalvar(o, { ativa: 'sim' });
  objRegistrar(o, 'meta');
  toast(`"${objTitulo(o)}" voltou pros objetivos`);
  renderObj(); renderToday();
}

/* Hoje: faixa em destaque, só leitura */
function objFaixaEl() {
  const os = objetivos().filter(objAtivo);
  if (!os.length) return null;
  const agora = nowHM();
  const noite = h => h >= '18:00' && (agora >= h || agora < '05:00');
  const sono = os.find(o => o.id === 'R-sono' && o.horario), acorda = sono && horaAcordar(sono);
  const cel = sono ? [['ACORDAR', fmtH(acorda), false]] : [];
  // telas e WhatsApp no mesmo horário dividem um quadro; se um dos dois mudar, voltam a ser dois (só na faixa: metas e histórico são separados)
  const hora = id => os.find(o => o.id === id)?.horario;
  const juntos = !!hora('R-telas') && hora('R-telas') === hora('R-whats');
  os.forEach(o => {
    if (juntos && o.id === 'R-whats') return;
    const pre = { 'R-sono': 'DEITAR', 'R-telas': juntos ? 'TELAS E WHATSAPP ATÉ' : 'TELAS ATÉ', 'R-whats': 'WHATSAPP ATÉ', 'R-leitura': 'LEITURA', [OBJ_CEL]: 'CELULAR: MÍNIMO ATÉ' }[o.id] || o.tarefa;
    const fim = leituraFim(o);
    const on = !o.horario ? false : o.id === OBJ_CEL ? agora >= (acorda || '05:00') && agora < o.horario
      : fim > o.horario ? agora >= o.horario && agora < fim : noite(o.horario);
    cel.push([pre, !o.horario ? '★' : fim ? `${fmtH(o.horario)}–${fmtH(fim)}` : fmtH(o.horario), on]);
  });
  const el = document.createElement('div');
  el.className = 'k objs';
  el.innerHTML = `<div class="objs-hd"><b>MEUS OBJETIVOS</b><button type="button" class="mini">PROGRESSO →</button></div>
    <div class="objs-g${{ 5: ' g5', 6: ' g6' }[cel.length] || ''}">${cel.map(([l, h, on]) => `<div class="${on ? 'on' : ''}"><small>${esc(l)}</small><strong>${esc(h)}</strong>${on ? '<em>VALENDO</em>' : ''}</div>`).join('')}</div>`;
  $('.mini', el).onclick = () => $('.tabbar [data-view=obj]').click();
  return el;
}

/* Pergunta da semana: aparece no domingo e fica até terça se não for respondida */
function domingoDaSemana() {
  const d = new Date();
  if (d.getDay() > 2) return null;
  d.setDate(d.getDate() - d.getDay());
  return isoDate(d);
}
function checkinEl() {
  const dom = domingoDaSemana();
  if (!dom) return null;
  const falta = objetivos().filter(objAtivo).filter(o => {
    const h = objHist(o.id);
    return h.some(x => x.v === 'meta' && x.data < dom) && !h.some(x => x.data === dom && x.v in OBJ_RESP); // objetivo criado hoje ainda não tem semana
  });
  if (!falta.length) return null;
  const el = document.createElement('div');
  el.className = 'k check';
  el.innerHTML = `<div class="check-hd"><img src="${CHAR.boru}" alt=""><div><small>1 VEZ POR SEMANA</small><h2>Como foi a semana?</h2></div></div>
    <p class="small check-lg"><b>Com folga:</b> fácil. <b>No limite:</b> cumpri, com esforço. <b>Parcial:</b> só alguns dias. <b>Não deu:</b> quase nunca.</p>`;
  falta.forEach(o => {
    const row = document.createElement('div');
    row.className = 'check-r';
    row.innerHTML = `<b>${esc(objTitulo(o))}${o.horario ? ` · ${fmtH(o.horario)}` : ''}</b><div>${Object.entries(OBJ_RESP).map(([v, [ic, l, cor]]) => `<button type="button" data-v="${v}" style="--c:${cor}">${ic} ${l}</button>`).join('')}</div>`;
    row.onclick = e => {
      const v = e.target.closest('button')?.dataset.v; if (!v) return;
      objRegistrar(o, v, dom); renderObj(); renderToday();
      toast(`${objTitulo(o)}: ${OBJ_RESP[v][1].toLowerCase()}`, { label: 'DESFAZER', fn: () => { objRegistrar(o, v, dom, false); renderObj(); renderToday(); } });
    };
    el.append(row);
  });
  return el;
}

/* Aba Objetivos */
let objAberto = null; // {id, hm}: ajuste de horário aberto
function renderObj() {
  const box = $('#objList'); if (!box) return;
  const todos = objetivos();
  box.innerHTML = '';
  const check = checkinEl(); if (check) box.append(check);
  const ativos = todos.filter(objAtivo), fim = todos.filter(o => !objAtivo(o));
  if (!ativos.length) box.insertAdjacentHTML('beforeend', `<div class="k pend-empty"><img src="${CHAR.boru}" alt=""><p>${store.get('prio.tasks') ? 'Nenhum objetivo ativo. Crie um aqui embaixo.' : 'Conecte-se pra carregar seus objetivos.'}</p></div>`);
  ativos.forEach(o => box.append(objCard(o)));
  if (!fim.length) return;
  box.insertAdjacentHTML('beforeend', `<div class="sec-cap" style="--c:var(--a)"><span class="rank">★</span><h2>Conquistados</h2><span class="count">${fim.length}</span></div>`);
  const ul = document.createElement('div'); ul.className = 'plist';
  fim.forEach(o => {
    const q = objHist(o.id).filter(x => x.v === 'conquistado').at(-1);
    const row = document.createElement('div');
    row.className = 'prow'; row.style.setProperty('--c', 'var(--a)');
    row.innerHTML = `<div class="pt"><b>${esc(objTitulo(o))}</b><div class="meta">${o.horario ? `<i>${fmtH(o.horario)}</i>` : ''}${q ? `<i>desde ${fmtDate(q.data)}</i>` : ''}</div></div><button type="button" class="mini">REATIVAR</button>`;
    $('.mini', row).onclick = () => objReativar(o);
    ul.append(row);
  });
  box.append(ul);
}
function objCard(o) {
  const h = objHist(o.id), metas = h.filter(x => x.v === 'meta'), resp = h.filter(x => x.v in OBJ_RESP).slice(-12);
  const ini = metas.find(x => x.meta), atual = metas.at(-1);
  const el = document.createElement('article');
  el.className = 'k objc';
  const horas = !o.horario ? '' : o.id === 'R-sono'
    ? `<div class="objc-h"><span><small>DEITAR</small>${fmtH(o.horario)}</span><span><small>ACORDAR</small>${fmtH(horaAcordar(o))}</span></div>`
    : `<div class="objc-h"><span><small>${o.id === OBJ_CEL || /^R-(telas|whats)$/.test(o.id) ? 'ATÉ' : leituraFim(o) ? 'DAS' : 'ÀS'}</small>${fmtH(o.horario)}</span>${leituraFim(o) ? `<span><small>ATÉ</small>${fmtH(leituraFim(o))}</span>` : ''}</div>`;
  const dif = ini && o.horario ? difMin(ini.meta, o.horario) : 0;
  const caminho = dif ? `Começou em ${fmtH(ini.meta)}. Hoje está ${Math.abs(dif)} min mais ${dif < 0 ? 'cedo' : 'tarde'}.` : '';
  el.innerHTML = `<h3>${esc(objTitulo(o))}</h3>${horas}
    <p class="small">${atual ? `Nesta meta desde ${fmtDate(atual.data)}. ` : ''}${caminho}</p>
    <div class="objc-w" role="img" aria-label="${resp.length ? 'Semanas: ' + resp.map(x => OBJ_RESP[x.v][1].toLowerCase()).join(', ') : 'Sem semanas registradas'}">${
      Array.from({ length: 12 }, (_, i) => { const x = resp[i]; return x ? `<i style="--c:${OBJ_RESP[x.v][2]}">${OBJ_RESP[x.v][0]}</i>` : '<i></i>'; }).join('')}</div>`;
  if (o.id === 'R-sono') el.insertAdjacentHTML('beforeend', '<p class="small">Quem define este horário é o projeto Rotina.</p>');
  const n = o.id === 'R-sono' ? 0 : semanasFolga(o), prox = o.horario && o.id !== 'R-leitura' && o.id !== OBJ_CEL && minHm(hmMin(o.horario) - PASSO_MIN);
  if (n >= SEMANAS_SUGERIR) el.insertAdjacentHTML('beforeend', `<div class="objc-s"><b>${n} ${n > 1 ? 'semanas' : 'semana'} com folga.</b> ${prox ? `Dá pra passar pra ${fmtH(prox)} ou dar como conquistado.` : 'Se já é natural, dê como conquistado.'}</div>`);
  const bt = document.createElement('div'); bt.className = 'objc-b';
  if (o.horario && objAberto?.id === o.id) {
    bt.innerHTML = `<button type="button" data-a="menos">−15 min</button><strong>${fmtH(objAberto.hm)}</strong><button type="button" data-a="mais">+15 min</button>
      <button type="button" data-a="ok" class="ok"${objAberto.hm === o.horario ? ' disabled' : ''}>SALVAR</button><button type="button" data-a="x">VOLTAR</button>`;
  } else bt.innerHTML = `${o.horario ? '<button type="button" data-a="abrir">AJUSTAR HORÁRIO</button>' : ''}<button type="button" data-a="fim">★ CONQUISTEI</button>`;
  bt.onclick = e => {
    const b = e.target.closest('button'); if (!b) return;
    const a = b.dataset.a;
    if (a === 'fim') {
      if (!b.classList.contains('armed')) { b.classList.add('armed'); b.textContent = 'TIRAR DO HOJE?'; setTimeout(() => { b.classList.remove('armed'); b.textContent = '★ CONQUISTEI'; }, 3000); return; }
      return objConquistar(o);
    }
    if (a === 'ok') { const hm = objAberto.hm; objAberto = null; return objMudarHora(o, hm); }
    if (a === 'abrir') objAberto = { id: o.id, hm: prox && n >= SEMANAS_SUGERIR ? prox : o.horario };
    if (a === 'menos' || a === 'mais') objAberto.hm = minHm(hmMin(objAberto.hm) + (a === 'mais' ? PASSO_MIN : -PASSO_MIN));
    if (a === 'x') objAberto = null;
    renderObj();
  };
  el.append(bt);
  return el;
}
function setupObj() {
  $('#objForm').addEventListener('submit', e => {
    e.preventDefault();
    const nome = $('#objNome').value.trim(); if (!nome) return;
    const slug = fold(nome).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'objetivo';
    const o = { id: `R-obj-${slug}-${uid().slice(0, 4)}`, tarefa: nome, prioridade: 'P1', horario: $('#objHora').value, ativa: 'sim', notas: 'Objetivo de estilo de vida (criado no app)' };
    objSalvar(o, { prioridade: o.prioridade, horario: o.horario, notas: o.notas });
    objRegistrar(o, 'meta');
    e.target.reset();
    renderObj(); renderToday();
    toast('Objetivo criado');
  });
}

/* ---------- Estudo (cronograma da SUSEME) ----------
 * Aba separada: não aparece no Hoje, não dá XP e não entra nos Gráficos.
 * O que estudar e quando vem do estudo.json. O que foi feito vai pro Log da planilha com os IDs
 *   R-est|tema|<data original do tema>   R-est|sub|<data original do tema>|<subtema>   R-est|anki   R-est|q|<id do tema>|<nº de questões>   R-est|folga   R-est|troca   R-est|adia|<id do tema>|<dia escolhido>   R-est|prog|<id do tema>|s ou x   R-est|aula|<data original do tema>|s ou n   R-est|extra|<id da aula extra>   R-est|nota|<id do tema>|<0 a 10>   R-est|ac|<id do tema>|<acertos do dia>   R-est|min|<minutos do dia>
 * Atraso: a fila é refeita todo dia a partir de hoje. Nada fica marcado como atrasado; o que não couber até a prova
 * sai do plano, começando pelo que menos cai.
 * Folga guardada: `troca` troca a folga do dia pelo próximo estudo e, com um tema feito nesse dia, vale 1 folga. A `folga` marcada num dia de estudo gasta 1, se houver. */
const EST = 'R-est|';
const EST_DOSE = 15, EST_APOS = 10, EST_MUDOU = '2026-12-30'; // questões por tema: 15 no dia seguinte e 15 a cada dez dias depois, em três rodadas
/** Ciclo encerrado: três rodadas (dia seguinte, +10, +10). Quem começou na dose antiga (5/5/3/3) faz mais duas de 15, a não ser que já tenha feito as 4. */
const EST_MIN = 5; // revisão adiantada: ao menos 5 dias depois da última
/** Dia sem questões: folga, ou data listada em `semQuestoes` no estudo.json. */
const estSemQ = (c, s, d) => s.folgas.has(d) || (c.semQuestoes || []).includes(d);
const estFechou = log => { const antigas = log.filter(l => l.data < EST_MUDOU).length; return antigas ? antigas >= 4 || log.length >= antigas + 2 : log.length >= 3; };
// Regra da residência (`res` no estudo.json, pedida por ele em 02/01): dose pela incidência (USP/ENAMED/UNIFESP) em D1, D2, D7, D14 e D28, depois manutenção sem fim
const EST_RES = { alta: [30, 20, 15, 15, 10], media: [15, 10, 10, 5], baixa: [10, 5, 5, 3] }, EST_RES_MAN = { alta: 5, media: 3, baixa: 3 }, EST_RES_GAP = [1, 5, 7, 14];
/** Próxima rodada na regra da residência: quantas questões e quantos dias depois da última. Acerto = últimas 10 questões anotadas: 80% vira mensal, menos de 60% volta 10 questões. Banco < 30: três partes (D1, D7, D30) e segue no Anki. */
function estRes(res, s, t, log) {
  const k = log.length, faixa = res.alta.includes(t.i) ? 'alta' : res.media.includes(t.i) ? 'media' : 'baixa';
  if (t.b < 30) return k < 3 ? { faixa, n: Math.ceil(t.b / 3), gap: [0, 6, 23][k] } : null;
  let n = EST_RES[faixa][k] ?? EST_RES_MAN[faixa], gap = EST_RES_GAP[k - 1] ?? 14;
  if (k >= 5) {
    let q = 0, c = 0;
    for (const l of [...log].reverse()) { const a = s.ac[t.i]?.[l.data]; if (a !== undefined) { q += l.n; c += a; } if (q >= 10) break; }
    if (q >= 10 && c / q >= .8 && difDias(log.at(-2).data, log.at(-1).data) <= 60) gap = 30; // atrasou o dobro: volta pra quinzenal
    else if (q >= 10 && c / q < .6) n = 10;
  }
  return { faixa, n, gap };
}
const estCron = () => store.get('prio.cron');
async function loadCron() {
  try { const r = await fetch('estudo.json'); if (r.ok) { store.set('prio.cron', await r.json()); renderEst(); } } catch (e) { console.warn(e); }
}
const addDias = (d, n) => { const x = new Date(d + 'T12:00'); x.setDate(x.getDate() + n); return isoDate(x); };
const difDias = (a, b) => Math.round((new Date(b + 'T12:00') - new Date(a + 'T12:00')) / 864e5);
const diaSem = d => new Date(d + 'T12:00').toLocaleDateString('pt-BR', { weekday: 'short' }).replace('.', '');
const maiuscula = s => s ? s[0].toUpperCase() + s.slice(1) : s;

function estLogAplicar(log, id, data, feito) {
  const i = log.findIndex(x => x.id === id && x.data === data);
  if (feito && i >= 0 && /^R-est\|(adia|prog|aula|nota|ac|min)\|/.test(id)) log.push(...log.splice(i, 1)); // vale a última escolha: repetir uma volta pro fim
  else if (feito && i < 0) log.push({ id, data });
  if (!feito && i >= 0) log.splice(i, 1);
}
function estMarcar(id, feito, nome, data = todayIso()) {
  const log = store.get('prio.estLog', []);
  estLogAplicar(log, id, data, feito);
  store.set('prio.estLog', log);
  if (feito) navigator.vibrate?.(18);
  renderEst();
  return enqueue({ type: feito ? 'done' : 'undo', id, data, tarefa: `Estudo · ${nome}` });
}
/** Estado lido do histórico: temas feitos, questões por tema, folgas, folgas guardadas (`saldo`, que começa em `folgasDadas` do estudo.json) e os dias em que uma delas foi gasta (`usadas`). */
function estEstado(c) {
  const s = { tema: {}, sub: {}, q: {}, adia: {}, prog: {}, aula: {}, extra: {}, nota: {}, ac: {}, min: {}, anki: new Set(), folgas: new Set(c.folgas), trocas: new Set(), usadas: new Set(), saldo: c.folgasDadas || 0 }, extras = new Set();
  [...store.get('prio.estLog', [])].sort((a, b) => a.data.localeCompare(b.data)).forEach(({ id, data }) => {
    const [, tipo, ref, n] = id.split('|');
    if (tipo === 'tema') s.tema[ref] = data;
    if (tipo === 'sub') (s.sub[ref] ||= {})[n] = data;
    if (tipo === 'q') (s.q[ref] ||= []).push({ data, n: +n, id });
    if (tipo === 'adia') s.adia[ref] = { para: n, em: data }; // questões que ele passou pra outro dia (`R-est|adia|<tema>|<dia>`)
    if (tipo === 'prog' && n !== 'n') s.prog[ref] = n === 's'; // ligou (`|s`) ou desligou (`|x`) as questões do assunto; o padrão é ligado (`|n` antigo não vale)
    if (tipo === 'aula') s.aula[ref] = n === 's'; // ligou ou desligou a aula do tema (`R-est|aula|<data do tema>|s` ou `|n`)
    if (tipo === 'extra') s.extra[ref] = data; // aula extra vista (`R-est|extra|<id>`, ids em `extras` no estudo.json)
    if (tipo === 'min') s.min[data] = +ref; // minutos estudados no dia: ele digita o total, o último substitui
    if (tipo === 'ac') (s.ac[ref] ||= {})[data] = +n; // quantas ele acertou no bloco do dia (opcional)
    if (tipo === 'nota') (s.nota[ref] ||= {})[data] = +n; // quão fácil foi a revisão no Anki, 0 a 10 (vale a última do dia)
    if (tipo === 'anki') s.anki.add(data);
    if (tipo === 'folga') { s.folgas.add(data); extras.add(data); }
    if (tipo === 'troca') s.trocas.add(data);
  });
  const estudou = new Set(Object.values(s.tema));
  // fez ao menos um bloco do que pediu numa folga: ganha a folga guardada, sem precisar fechar tema
  const ganhou = d => (c.pedido?.[d] || []).some(p => (s.q[p.i] || []).some(x => x.data === d));
  [...new Set([...s.trocas, ...extras, ...Object.keys(c.pedido || {})])].sort().forEach(d => {
    if (s.trocas.has(d)) { s.folgas.delete(d); if (estudou.has(d) || ganhou(d)) s.saldo++; }
    else if (extras.has(d)) { if (s.saldo && !estPausado(c, d)) { s.saldo--; s.usadas.add(d); } }
    else if (c.folgas.includes(d) && ganhou(d)) s.saldo++;
  });
  return s;
}
/** Dia em que uma folga guardada foi usada: o "Estudo SUSEME" sai do Hoje, não conta como não feito e aparece como ★ nos gráficos. */
function folgaUsada(data = todayIso()) {
  const c = estCron();
  return !!c && estEstado(c).usadas.has(data);
}
/** Quem estuda no mesmo dia que `u`: outra matéria, de preferência um médio com um fácil. `g`: 1 fácil, 2 médio, 3 difícil (sozinho no dia). */
function estPar(u, fila) {
  if ((u.g || 3) > 2) return;
  const outros = fila.filter(x => x !== u && x.a !== u.a && (x.g || 3) < 3);
  return outros.find(x => x.g !== u.g) || outros[0];
}
/** Matérias novas pausadas a pedido dele (`livre` no estudo.json; tirar o campo traz o cronograma de volta). */
const estPausado = (c, d) => !!c.livre && d >= c.livre;
/** Dia em que o assunto do card passou a contar como visto. Na pausa, um subtema marcado já basta quando o card tem um assunto só, ou quando ele ligou a chave daquele assunto. */
function estVistoEm(c, s, u, t) {
  if (s.tema[u.d]) return s.tema[u.d];
  if (u.ja) return u.visto || c.baseEstudada;
  const marcas = Object.values(s.sub[u.d] || {}).sort();
  return c.livre && marcas.length && (u.e.length === 1 ? estLigada(s, u, t) : s.prog[t.i] === true) ? marcas[0] : undefined;
}
/** Distribui o que falta pelos dias livres de hoje até a prova: dia -> temas. `ja` no estudo.json = visto antes do app, só entra nas questões. */
function estPlano(c, s, hoje) {
  if (estPausado(c, hoje)) return { dia: {}, fora: [] }; // matérias novas pausadas: nada com data, nada cobrado
  const falta = c.dias.filter(u => !u.ja && !s.tema[u.d]), feitos = c.dias.filter(u => s.tema[u.d] === hoje);
  const revisao = falta.filter(u => u.a === 'Revisão final');
  let fila = falta.filter(u => u.a !== 'Revisão final');
  const fora = [], livres = [];
  for (let d = feitos.length || hoje < c.inicio ? [addDias(hoje, 1), c.inicio].sort()[1] : hoje; d < c.prova; d = addDias(d, 1)) if (!s.folgas.has(d)) livres.push(d);
  const pior = lista => [...lista].sort((a, b) => a.w - b.w || b.d.localeCompare(a.d))[0];
  const tira = (lista, u) => lista.splice(lista.indexOf(u), 1);
  while (revisao.length > livres.length) { const u = pior(revisao); fora.push(u); tira(revisao, u); }
  const corpo = livres.slice(0, livres.length - revisao.length), dia = {};
  // SUS só entra a partir de `sus`. Antes disso, sem outro tema pra juntar, ele fica sozinho.
  // `pausas`: matéria fora da fila de `de` até a véspera de `ate`
  const pausado = (u, d) => (c.pausas || []).some(p => u.a === p.a && d >= p.de && d < p.ate);
  const pode = (lista, d) => lista.filter(u => (u.a !== 'SUS' || d >= c.sus) && !pausado(u, d));
  const montar = () => {
    const resta = [...fila], dias = [];
    // já fez um dos dois de hoje: o par continua valendo pra hoje
    const par = feitos.length === 1 && estPar(feitos[0], pode(resta, hoje));
    if (par) tira(resta, par);
    corpo.forEach(d => {
      const vale = pode(resta, d), u = vale[0], p = u && estPar(u, vale);
      if (u) tira(resta, u);
      if (p) tira(resta, p);
      dias.push(u ? p ? [u, p] : [u] : null);
    });
    return { par, dias, sobra: resta.length };
  };
  let m = montar();
  while (m.sobra) { const u = pior(fila); fora.push(u); tira(fila, u); m = montar(); }
  if (m.par) dia[hoje] = [m.par];
  m.dias.forEach((us, k) => { if (us) dia[corpo[k]] = us; });
  revisao.forEach((u, k) => { dia[livres[corpo.length + k]] = [u]; });
  return { dia, fora };
}
/** Questões do Estratégia de hoje, respeitando o teto do dia. O que não couber fica pros próximos dias. */
function estQuestoes(c, s, hoje, plano) {
  const temas = [...c.previos.map(t => ({ ...t, sd: t.desde || c.baseEstudada })), ...c.dias.flatMap(u => u.e.map(t => ({ ...t, sd: estVistoEm(c, s, u, t), off: !u.qa && !estLigada(s, u, t) })))];
  const feitas = [], pend = [], depois = [], pedidas = [];
  const res = c.res && hoje >= c.res.desde ? c.res : null;
  let usado = 0;
  const pedido = c.pedido?.[hoje] || []; // questões que ele pediu pra um dia (`pedido` no estudo.json): opcionais, valem até em folga
  temas.forEach((t, ord) => {
    const log = s.q[t.i] || [], hj = log.find(l => l.data === hoje);
    const quis = pedido.find(p => p.i === t.i);
    if (hj) { if (!quis) usado += hj.n; feitas.push({ t, ord, k: log.indexOf(hj), n: hj.n, id: hj.id, ok: true, opcional: !!quis, extra: !!quis?.extra }); return; }
    if (quis) { const n = Math.min(EST_DOSE, t.b - log.reduce((a, l) => a + l.n, 0)); if (n > 0) pedidas.push({ t, ord, k: log.length, n, id: `${EST}q|${t.i}|${n}`, opcional: true, extra: !!quis.extra }); return; }
    if (t.off) return; // ele desligou as questões desse assunto
    const k = log.length, resta = t.b - log.reduce((a, l) => a + l.n, 0);
    const normais = log.filter(l => !c.pedido?.[l.data]?.some(p => p.i === t.i && p.extra)), r = res && estRes(res, s, t, normais);
    if ((!t.sd && !k) || (res ? !r : estFechou(normais)) || resta <= 0) return; // rodada extra não encerra o assunto // já fez questões do assunto: a revisão anda mesmo com o tema do dia em aberto
    const vence = k ? addDias(log.at(-1).data, r ? r.gap : EST_APOS) : addDias(t.sd, 1);
    // adiado por escolha: não conta como atraso, e no dia escolhido entra na frente. Fazer depois do adiamento encerra ele.
    const a = s.adia?.[t.i], ad = a && !(log.length && log.at(-1).data > a.em) && a.para > vence ? a.para : '';
    const quando = ad || vence;
    const n = Math.min(r ? r.n : EST_DOSE, resta);
    const x = { t, ord, k, n, id: `${EST}q|${t.i}|${n}`, quando, marcado: ad === hoje, novo: k === 0 && t.w > 0, peso: t.w + .35 * difDias(quando, hoje) };
    if (quando <= hoje) return pend.push(x);
    // ainda não venceu: revisão que pode vir antes (nunca a que ele adiou, nem com menos de EST_MIN dias da última)
    depois.push({ ...x, adiantavel: k > 0 && !ad && difDias(log.at(-1).data, hoje) >= EST_MIN });
  });
  if (estSemQ(c, s, hoje) || (hoje >= c.prova && !res)) return [...feitas, ...pedidas];
  // Não cabe tudo até a prova: entra primeiro o que mais cai (1ª rodada antes da revisão de peso parecido). O resto espera, sem virar atraso.
  const nota = x => x.t.w * (x.k ? .6 : 1);
  pend.sort((a, b) => b.marcado - a.marcado || nota(b) - nota(a) || a.quando.localeCompare(b.quando) || a.ord - b.ord);
  let cabe = c.tetoQuestoes - usado;
  // `ritmo` blocos no dia (um antes e um depois do tema) pra tema novo; o que ele mesmo adiou pra hoje entra a mais
  const ritmo = c.ritmo || 2, hojeQ = [];
  const poe = x => { cabe -= x.n; hojeQ.push(x); };
  // revisão volta na data, mesmo caindo pouco (serve pra residência): passa dos blocos, até o teto. Tema novo só entra enquanto houver bloco.
  pend.forEach(x => { if (x.k && x.n <= cabe) poe(x); });
  pend.forEach(x => { if (!x.k && x.n <= cabe && (x.marcado || feitas.filter(y => !y.opcional).length + hojeQ.length < ritmo)) poe(x); });
  // Todo dia de estudo tem questão: se nada venceu, uma revisão vem adiantada.
  if (!feitas.length && !hojeQ.length && !pedidas.length) {
    const x = depois.filter(x => x.adiantavel && x.n <= cabe).sort((a, b) => a.quando.localeCompare(b.quando) || b.t.w - a.t.w || a.ord - b.ord)[0];
    if (x) hojeQ.push({ ...x, adiantada: true });
  }
  return [...feitas, ...hojeQ, ...pedidas].sort((a, b) => a.k - b.k || b.t.w - a.t.w || a.ord - b.ord); // ordem fixa: marcar não muda a linha de lugar
}
/** Soma das questões que o dia `para` teria se `x` fosse pra lá, supondo tudo o mais feito em dia. Serve pra avisar quando o dia já está cheio. */
function estCarga(c, s, hoje, x, para) {
  const f = { ...s, tema: { ...s.tema }, q: Object.fromEntries(Object.entries(s.q).map(([k, v]) => [k, [...v]])), adia: { ...s.adia, [x.t.i]: { para, em: hoje } } };
  const { dia } = estPlano(c, s, hoje);
  for (let d = hoje; d < para; d = addDias(d, 1)) {
    estQuestoes(c, f, d).filter(q => !q.ok && !q.opcional).forEach(q => (f.q[q.t.i] ||= []).push({ data: d, n: q.n, id: q.id }));
    (dia[d] || []).forEach(u => { f.tema[u.d] = d; });
  }
  return estQuestoes({ ...c, tetoQuestoes: 9999 }, f, para).reduce((a, q) => a + q.n, 0);
}
/** Primeiro dia com questões a partir de `d` (folga não abre questões); '' se cair na prova ou depois. */
function estDiaUtil(c, s, d) {
  while (d < c.prova && estSemQ(c, s, d)) d = addDias(d, 1);
  return d < c.prova ? d : '';
}
/** Aula ligada: o que ele escolheu; sem escolha, ligada em tudo menos o que ele estuda pelo material. */
const estTemAula = (s, u) => s.aula[u.d] ?? !['Infecto', 'Pediatria', 'SUS', 'Revisão final'].includes(u.a);
/** Dias até a revisão voltar, pela nota (escala dele). */
const estIntervalo = v => v === 0 ? 1 : v <= 3 ? 3 : v <= 5 ? 7 : v <= 7 ? 14 : 30;
/** Teoria a revisar no Anki hoje: `revisoes` do estudo.json e todo assunto só de teoria (sem questões) de tema já estudado. */
function estRevisoes(c, s, hoje) {
  const itens = [...(c.revisoes || []), ...c.dias.flatMap(u => !u.qa && s.tema[u.d] ? u.e.filter(t => !estLigada(s, u, t)).map(t => ({ id: t.i, t: t.n.trim(), desde: addDias(s.tema[u.d], 1) })) : [])];
  return itens.flatMap(x => {
    // `reativar` no estudo.json: ele pediu o assunto de volta; as notas de antes não contam pra suspender
    const notas = Object.entries(s.nota[x.id] || {}).sort(([a], [b]) => a.localeCompare(b));
    const hj = s.nota[x.id]?.[hoje], ult = notas.at(-1), de = c.reativar?.[x.id] || '';
    const tres = notas.filter(([d]) => d >= de).slice(-3), suspenso = tres.length === 3 && tres.every(([, v]) => v === 10);
    const volta = ult ? addDias(ult[0], estIntervalo(ult[1])) : x.desde;
    if (hj !== undefined) return [{ ...x, nota: hj, volta, suspenso }];
    return !suspenso && (de > (ult?.[0] || '') ? de : volta) <= hoje ? [{ ...x }] : [];
  });
}
/** Questões do assunto: o que ele tocou; sem toque, só em tema com aula (o que é só pelo material, `mat`, fica no Anki). */
const estLigada = (s, u, t) => s.prog?.[t.i] ?? (!t.mat && estTemAula(s, u));
const estProgramar = (t, sim) => estMarcar(`${EST}prog|${t.i}|${sim ? 's' : 'x'}`, true, `${sim ? 'programar' : 'não programar'} questões de ${t.n.trim()}`);
/** Um botão por assunto: marcado = as questões dele entram no ciclo. */
function estChips(s, temas, ligado = t => estLigada(s, t.u, t)) {
  const d = document.createElement('div');
  d.className = 'est-chips';
  temas.forEach(t => {
    const b = document.createElement('button'), ok = ligado(t);
    b.type = 'button'; b.setAttribute('aria-pressed', ok); b.textContent = (ok ? '✓ ' : '') + t.n.trim();
    b.onclick = () => estProgramar(t, !ok);
    d.append(b);
  });
  return d;
}
/** Dia de uma aula extra: o que ele escolheu (`R-est|adia|x:<id>|<dia>`) ou o `d` do estudo.json. Não vista, ela vai andando. */
const estDiaExtra = (s, x) => s.adia['x:' + x.id]?.para || x.d;
const estPartes = t => t.replace(/\. (Edital: |Do edital, )/, '; $1').split(/;\s*/).map(x => { const m = x.match(/^(.*?)\s*\((\d+)\)$/); return m ? { t: m[1], n: +m[2] } : { t: x, n: 0 }; });
const EST_AREA = { GO: 'Ginecologia e Obstetrícia', Infecto: 'Infectologia', Neuro: 'Neurologia', Cardio: 'Cardiologia', Endócrino: 'Endocrinologia', Pneumo: 'Pneumologia', Nefro: 'Nefrologia', 'Trauma e Orto': 'Trauma e Ortopedia' };
const estArea = u => EST_AREA[u.a] || u.a;
// Tema grande: um quadro com `s`, a lista de subtemas [nome, vezes que caiu], do que mais cai pro que só está no edital. Sem `s`, um quadro por parte do título.
const estQuadros = u => u.s ? [{ t: maiuscula(u.t), subs: u.s }]
  : estPartes(u.t).map(({ t, n }) => { const m = t.match(/^(?:Edital|só uma leitura rápida): (.*)$/i);
    return m ? { t: 'Do edital', nota: maiuscula(m[1]) } : { t: maiuscula(t), nota: n ? `Caiu ${n}x nas últimas 5 provas` : '' }; });
const estSubs = u => (u.s || []).map(x => x[0]).join(', ');
const estTudo = u => (u.s ? maiuscula(u.t) : estPartes(u.t).map(p => maiuscula(p.t)).join(' · '));
const estTitulo = u => u.s ? maiuscula(u.t) : maiuscula(estPartes(u.t)[0].t.replace(/^Edital: /, ''));

/** Tema feito também fecha o "Estudo SUSEME" do Hoje, pra não marcar duas vezes. */
function estTema(u, feito) {
  const hoje = todayIso(), t = store.get(LS.today);
  estMarcar(`${EST}tema|${u.d}`, feito, estTitulo(u));
  const m = t?.hoje === hoje && t.itens?.find(i => i.id === 'R-suseme');
  if (!m) return;
  const outro = store.get('prio.estLog', []).some(x => x.data === hoje && x.id.startsWith(EST + 'tema|'));
  if (feito ? m.status === 'feita' : outro || store.get('prio.estFechou') !== hoje) return;
  store.set('prio.estFechou', feito ? hoje : '');
  xpSet(m.id, feito ? (XP_PTS[m.prioridade] || 10) : 0);
  enqueue({ type: feito ? 'done' : 'undo', id: m.id, data: hoje, tarefa: m.tarefa, prioridade: m.prioridade });
}

/** Toque num subtema. Com todos marcados o tema fecha; desmarcar um reabre o tema e os outros continuam marcados.
 * "Estudei tudo" não grava subtema por subtema: tema feito já mostra todos marcados. O último toque grava só o tema,
 * então o DESFAZER volta pro que estava antes dele. */
function estSub(u, nome) {
  const c = estEstado(estCron()), marcas = c.sub[u.d] || {}, fechado = !!c.tema[u.d];
  const marca = (n, feito, data) => estMarcar(`${EST}sub|${u.d}|${n}`, feito, `${estTitulo(u)}: ${n}`, data);
  const apaga = () => store.get('prio.estLog', []).filter(x => x.id === `${EST}sub|${u.d}|${nome}`).forEach(x => marca(nome, false, x.data));
  const faltam = u.s.map(x => x[0]).filter(n => n !== nome && !marcas[n]);
  if (fechado) { faltam.forEach(n => marca(n, true)); apaga(); estTema(u, false); }
  else if (marcas[nome]) apaga();
  else if (faltam.length) marca(nome, true);
  else estTema(u, true);
}

/** Card da pausa: lista opcional, fechada, pra ele marcar o que estudou por conta. Sem data, sem contador do que falta. */
function estCardLivre(card, c, s, hoje, aberto) {
  const folga = s.folgas.has(hoje), extra = store.get('prio.estLog', []).some(x => x.id === EST + 'folga' && x.data === hoje);
  card.className = 'k est-tema';
  card.innerHTML = `<div class="est-t"><small>${folga ? 'FOLGA' : 'MATÉRIAS NOVAS PAUSADAS'}</small><h3>${folga ? 'Hoje é descanso' : 'Só as questões'}</h3><p>Estudou algo por conta? Marque aqui. Nada é cobrado.</p></div>`;
  const no = (pai, k, titulo) => { const d = document.createElement('details'); d.dataset.k = k; d.open = aberto.has(k); d.innerHTML = `<summary>${esc(titulo)}</summary>`; pai.append(d); return d; };
  const botao = (pai, ok, nome, fn) => { const b = document.createElement('button'); b.type = 'button'; b.className = ok ? 'ok' : ''; b.setAttribute('aria-pressed', ok); b.innerHTML = `<i>${ok ? '✓' : ''}</i><span>${esc(nome)}</span>`; b.onclick = fn; pai.append(b); };
  const lst = document.createElement('div'); lst.className = 'est-l';
  const tudo = no(lst, 'lv', 'ESCOLHER UM ASSUNTO');
  const itens = c.dias.filter(u => u.a !== 'Revisão final' && !u.ja);
  [...new Set(itens.map(u => u.a))].forEach(a => {
    const area = no(tudo, 'lv-' + a, estArea({ a }));
    itens.filter(u => u.a === a).forEach(u => {
      const fechado = !!s.tema[u.d], marcas = s.sub[u.d] || {};
      const g = no(area, 'lv-' + u.d, (fechado ? '✓ ' : '') + estTudo(u));
      if (u.s) u.s.forEach(([n]) => botao(g, fechado || !!marcas[n], n, () => estSub(u, n)));
      else botao(g, fechado, 'Estudei', () => estTema(u, !fechado));
      if (!u.qa && u.e.length && (fechado || Object.keys(marcas).length)) {
        g.insertAdjacentHTML('beforeend', '<p>Questões (marcado = entra):</p>');
        g.append(estChips(s, u.e.map(t => ({ ...t, u })), t => !!estVistoEm(c, s, u, t) && estLigada(s, u, t)));
      }
    });
  });
  if (c.extras?.length) {
    const g = no(tudo, 'lv-extras', 'Aulas extras');
    c.extras.forEach(x => botao(g, !!s.extra[x.id], x.t, () => estMarcar(`${EST}extra|${x.id}`, !s.extra[x.id], `aula extra: ${x.t}`, s.extra[x.id] || hoje)));
  }
  card.append(lst);
  const bts = document.createElement('div'); bts.className = 'est-b';
  const b = document.createElement('button'); b.type = 'button'; b.className = 'leve';
  if (extra) { b.textContent = 'Tirar a folga'; b.onclick = () => estMarcar(EST + 'folga', false, 'folga'); bts.append(b); }
  else if (!folga) { b.textContent = 'Hoje é folga'; b.onclick = () => { estMarcar(EST + 'folga', true, 'folga'); toast('Folga marcada. As questões esperam.'); }; bts.append(b); }
  if (bts.children.length) card.append(bts);
}
/** Quadro da estrela: confirma o uso de 1 folga guardada hoje. Nada é gasto só por abrir. */
function estAbrirFolga(c, s, us, feitos) {
  const hoje = todayIso(), dlg = $('#estFolga'), est = $('#estStar'), pode = us.length && !feitos.length && !s.trocas.has(hoje);
  let volta = addDias(hoje, 1); while (s.folgas.has(volta)) volta = addDias(volta, 1);
  const pl = s.saldo > 1 ? 's' : '';
  dlg.innerHTML = `<div class="k est-dlg"><div class="raios"></div><b class="estrela">${s.saldo}</b>
    <h3>${pode ? 'Usar 1 folga hoje?' : `${s.saldo} folga${pl} guardada${pl}`}</h3>
    <p>${pode ? `O tema de hoje (${esc(us.map(estTitulo).join(' + '))}) passa pra ${volta === addDias(hoje, 1) ? 'amanhã' : fmtDate(volta)} e a fila anda um dia.`
      : feitos.length ? 'O estudo de hoje já está feito. Toque aqui no dia em que quiser descansar.' : 'Hoje já é folga. Toque aqui em um dia de estudo pra descansar.'}</p>
    <div class="est-b">${pode ? '<button type="button" class="ok" data-usar>SIM, QUERO USAR</button>' : ''}<button type="button" data-fecha>${pode ? 'AGORA NÃO' : 'FECHAR'}</button></div></div>`;
  $('[data-fecha]', dlg).onclick = () => dlg.close();
  dlg.onclick = e => { if (e.target === dlg) dlg.close(); };
  if (pode) $('[data-usar]', dlg).onclick = () => { dlg.close(); estMarcar(EST + 'folga', true, 'folga'); toast('Folga usada. Bom descanso!'); };
  navigator.vibrate?.(18);
  est.classList.remove('brilha'); void est.offsetWidth; est.classList.add('brilha');
  setTimeout(() => { est.classList.remove('brilha'); if (!dlg.open) dlg.showModal(); }, matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 420);
}

let estAnotando = '', estAdiando = '', estQuadro = 0, estLista = false, estListaNova = true;
function renderEst() {
  const box = $('#estBox'); if (!box) return;
  const c = estCron(), hoje = todayIso();
  if (!c) { box.innerHTML = `<div class="k pend-empty"><img src="${CHAR.nara}" alt=""><p>Conecte-se pra carregar seu cronograma.</p></div>`; return; }
  const s = estEstado(c), { dia, fora } = estPlano(c, s, hoje), qs = estQuestoes(c, s, hoje);
  const feitos = c.dias.filter(u => s.tema[u.d] === hoje), prox = Object.keys(dia).filter(d => d > hoje || !s.folgas.has(hoje)).sort(), us = dia[hoje] || [];
  const folga = s.folgas.has(hoje), faltam = difDias(hoje, c.prova);
  const min = (store.get('prio.tasks')?.rotinas || []).find(r => r.id === 'R-suseme')?.duracao_min || '150';
  $('#estSub').textContent = faltam > 0 ? `Prova em ${faltam} dia${faltam > 1 ? 's' : ''} (${fmtDate(c.prova)}${c.provaOficial ? '' : ', estimativa'})` : faltam === 0 ? 'É hoje. Boa prova!' : 'A prova já passou.';
  const est = $('#estStar');
  est.classList.toggle('hidden', !s.saldo);
  est.innerHTML = `<b>${s.saldo}</b><small>folga${s.saldo > 1 ? 's' : ''} guardada${s.saldo > 1 ? 's' : ''}</small>`;
  est.onclick = () => estAbrirFolga(c, s, us, feitos);
  const aberto = new Set($$('details[open]', box).map(d => d.dataset.k));
  box.innerHTML = '';
  if (faltam <= 0 && !c.res) return; // a regra da residência segue depois da prova

  // 1. tema do dia
  const pausa = estPausado(c, hoje);
  if (pausa) est.onclick = () => toast('Folgas guardadas ficam salvas até o cronograma voltar.');
  const card = document.createElement('article');
  const mostra = pausa ? [] : [...us, ...feitos].sort((a, b) => c.dias.indexOf(a) - c.dias.indexOf(b));
  card.className = 'k est-tema' + (feitos.length && !us.length ? ' ok' : '');
  const quadros = mostra.flatMap(x => { const ar = c.dias.filter(y => y.a === x.a && !fora.includes(y));
    return estQuadros(x).map((q, i, qs) => ({ ...q, u: x, topo: estArea(x) + (ar.length > 1 ? ` · tema ${ar.indexOf(x) + 1} de ${ar.length}` : ''), feito: feitos.includes(x) })); });
  card.innerHTML = quadros.length
    ? `<div class="est-h"><small>${!us.length ? '✓ ESTUDO FEITO' : feitos.length ? `✓ ${feitos.length} FEITO · FALTA 1` : `${us.length > 1 ? '2 TEMAS' : 'TEMA'} DE HOJE · ${esc(min)} MIN`}</small></div>
      <div class="est-g" tabindex="0" role="group" aria-label="Temas de hoje, passe para o lado">${quadros.map((q, i) => `<section class="est-t"><img src="${CHAR.nara}" alt=""><em>${esc(q.topo)}</em><h3>${esc(q.t)}</h3>${q.nota ? `<p>${esc(q.nota)}</p>` : ''}${q.subs ? `<ul class="est-s">${q.subs.map(([n, x, extra, pag, mat], j) => { const ok = q.feito || !!s.sub[q.u.d]?.[n]; return `<li${x ? ' class="cai"' : ''}><button type="button" aria-pressed="${ok}" data-q="${i}" data-j="${j}"><i>${ok ? '✓' : ''}</i><span>${esc(n)}${pag || mat ? `<small>${[mat && 'pelo material', pag && `apostila ${esc(pag)}`].filter(Boolean).join(' · ')}</small>` : ''}</span><b>${x ? `caiu ${x}x` : extra || 'edital'}</b></button></li>`; }).join('')}</ul>` : ''}${quadros.length > 1 ? `<span class="est-c">${q.feito && us.length ? '✓ ' : ''}TEMA ${i + 1} DE ${quadros.length}</span>` : ''}</section>`).join('')}</div>`
      + (quadros.length > 1 ? `<div class="est-dots">${quadros.map((q, i) => `<button type="button" aria-label="Ver ${esc(q.t)}"${i ? '' : ' class="on"'}></button>`).join('')}</div>` : '')
    : `<img src="${CHAR.nara}" alt=""><div class="est-t"><small>${folga ? 'FOLGA' : hoje < c.inicio ? 'ANTES DO INÍCIO' : 'EM DIA'}</small><h3>${folga ? 'Hoje é descanso' : hoje < c.inicio ? 'Sem tema novo hoje' : 'Todos os temas feitos'}</h3>${prox[0] ? `<em>Próximo, ${diaSem(prox[0])} ${fmtDate(prox[0])}: ${esc(dia[prox[0]].map(estTitulo).join(' + '))}</em>` : ''}</div>`;
  const bts = document.createElement('div');
  bts.className = 'est-b';
  const bt = (txt, fn, cls = '') => { const b = document.createElement('button'); b.type = 'button'; b.className = cls; b.textContent = txt; b.onclick = fn; bts.append(b); };
  const ehFolgaExtra = store.get('prio.estLog', []).some(x => x.id === EST + 'folga' && x.data === hoje);
  us.forEach(u => bt(us.length + feitos.length > 1 ? 'ESTUDEI ' + u.a.split(/,| e /)[0].toUpperCase() : 'ESTUDEI TUDO', () => estTema(u, true), 'ok'));
  const troca = s.trocas.has(hoje);
  if (us.length && !feitos.length) {
    if (troca) bt('Voltar pra folga', () => estMarcar(EST + 'troca', false, 'troca da folga'), 'leve');
    else if (!s.saldo) bt('Hoje é folga', () => { estMarcar(EST + 'folga', true, 'folga'); toast('Folga marcada. A fila anda sozinha.'); }, 'leve'); // com folga guardada, usa pela estrela
  }
  if (feitos.length) {
    const ordem = store.get('prio.estLog', []).filter(x => x.data === hoje).map(x => x.id), pos = x => ordem.indexOf(`${EST}tema|${x.d}`);
    const ult = [...feitos].sort((a, b) => pos(a) - pos(b)).at(-1);
    bt(feitos.length > 1 ? 'DESFAZER: ' + estTitulo(ult) : 'DESFAZER', () => estTema(ult, false));
    bt(estLista ? 'FECHAR A LISTA' : 'FIZ MAIS UM', () => { estLista = !estLista; renderEst(); });
  }
  if (ehFolgaExtra && !feitos.length) bt('Tirar a folga', () => estMarcar(EST + 'folga', false, 'folga'), 'leve');
  else if (folga && !feitos.length && prox[0]) bt(`Trocar pelo estudo de ${prox[0] === addDias(hoje, 1) ? 'amanhã' : fmtDate(prox[0])}`, () => { estMarcar(EST + 'troca', true, 'troca da folga'); toast('Marque o tema como feito e a folga fica guardada.'); }, 'leve');
  else if (!feitos.length && !us.length && prox[0]) bt('ESTUDEI O PRÓXIMO TEMA', () => estTema(dia[prox[0]][0], true));
  if (bts.children.length) card.append(bts);
  if (!pausa && (troca || (folga && !ehFolgaExtra && prox[0]))) card.insertAdjacentHTML('beforeend', `<p class="est-n">${!troca ? (s.saldo && c.pedido?.[hoje] && (c.pedido[hoje].some(p => (s.q[p.i] || []).some(l => l.data === hoje))) ? '★ Folga de hoje guardada na estrela.' : 'Trocar é opcional. Se estudar hoje, esta folga fica guardada na estrela.') : feitos.length ? '★ Folga de hoje guardada. Pra usar, toque na estrela no dia que quiser.' : 'Ao marcar o tema como feito, você ganha 1 folga guardada. Se não estudar, hoje continua sendo folga.'}</p>`);
  // "Fiz mais um": lista por matéria, a de hoje primeiro. Tocar marca; tocar de novo desmarca.
  if (feitos.length && estLista) {
    const itens = c.dias.filter(x => x.a !== 'Revisão final' && !x.ja && (!s.tema[x.d] || s.tema[x.d] === hoje));
    const areas = [...new Set([feitos[0].a, ...Object.keys(dia).sort().flatMap(d => dia[d].map(x => x.a)), ...itens.map(x => x.a)])].filter(ar => itens.some(x => x.a === ar));
    const lst = document.createElement('div');
    lst.className = 'est-l';
    lst.innerHTML = '<p>Toque no que você também estudou hoje.</p>';
    areas.forEach((ar, i) => {
      const g = document.createElement('details'), k = 'l-' + ar;
      g.dataset.k = k; g.open = estListaNova ? i === 0 : aberto.has(k);
      g.innerHTML = `<summary>${esc(estArea({ a: ar }))}</summary>`;
      itens.filter(x => x.a === ar).forEach(x => {
        const ok = s.tema[x.d] === hoje, b = document.createElement('button');
        b.type = 'button'; b.setAttribute('aria-pressed', ok); b.className = ok ? 'ok' : '';
        b.innerHTML = `<i>${ok ? '✓' : ''}</i><span>${esc(estTudo(x))}${x.s ? `<small>${esc(estSubs(x))}</small>` : ''}</span>`;
        b.onclick = () => estTema(x, !ok);
        g.append(b);
      });
      lst.append(g);
    });
    estListaNova = false;
    card.append(lst);
  } else { estLista = false; estListaNova = true; }
  $$('.est-s button', card).forEach(b => { b.onclick = () => { const q = quadros[b.dataset.q]; estSub(q.u, q.subs[b.dataset.j][0]); }; });
  // em cada tema ele decide: o padrão é o material didático, e `Aula` e `Questões` somam
  const quadroEls = $$('.est-g > section', card);
  mostra.forEach(u => {
    const el = quadroEls[quadros.findIndex(q => q.u === u)];
    if (!el || u.a === 'Revisão final') return;
    const m = document.createElement('div'); m.className = 'est-mod';
    m.innerHTML = '<small>Com aula: questões do EM. Só material: Anki.</small>';
    const chave = (nome, on, fn) => { const b = document.createElement('button'); b.type = 'button'; b.setAttribute('aria-pressed', on); b.textContent = (on ? '✓ ' : '+ ') + nome; b.onclick = fn; m.append(b); };
    if (!u.qa && u.e.length) { // o que já estava estudado segue com questões como antes
      const on = u.e.some(t => estLigada(s, u, t));
      chave('Questões', on, () => u.e.forEach(t => estProgramar(t, !on)));
      if (u.e.length > 1) { // escolher por assunto fica recolhido
        const d = document.createElement('details');
        d.dataset.k = 'as-' + u.d; d.open = aberto.has(d.dataset.k);
        d.innerHTML = '<summary>Escolher assuntos</summary>';
        d.append(estChips(s, u.e.map(t => ({ ...t, u })))); m.append(d);
      }
    }
    const aula = estTemAula(s, u);
    chave('Aula', aula, () => estMarcar(`${EST}aula|${u.d}|${aula ? 'n' : 's'}`, true, `${aula ? 'sem' : 'com'} aula: ${estTitulo(u)}`));
    el.append(m);
  });
  if (pausa) estCardLivre(card, c, s, hoje, aberto);
  box.append(card);
  const gal = $('.est-g', card), dots = $$('.est-dots button', card);
  if (dots.length) {
    const ir = (i, behavior) => gal.scrollTo({ left: i * gal.clientWidth, behavior });
    gal.onscroll = () => { const i = Math.round(gal.scrollLeft / (gal.clientWidth || 1)); estQuadro = i; dots.forEach((d, n) => d.classList.toggle('on', n === i)); };
    dots.forEach((d, i) => { d.onclick = () => ir(i, 'smooth'); });
    if (estQuadro && estQuadro < dots.length) ir(estQuadro, 'instant'); // redesenhar a aba não volta pro 1º tema
  }

  // 2. Anki e 3. questões
  const linha = (nome, meta, ok, fn, cor) => {
    const row = document.createElement('div');
    row.className = 'prow est-r' + (ok ? ' feita' : ''); row.style.setProperty('--c', cor);
    row.innerHTML = `<div class="pt"><b>${esc(nome)}</b><small>${esc(meta)}</small></div><button type="button" class="ck" aria-pressed="${ok}" aria-label="${ok ? 'Desmarcar' : 'Marcar'}: ${esc(nome)}">${ok ? '✓' : ''}</button>`;
    row.onclick = fn;
    return row;
  };
  const lista = document.createElement('div'); lista.className = 'plist';
  // aulas extras: não tiram o tema do dia nem programam questões
  (pausa ? [] : c.extras || []).forEach(x => {
    const ok = s.extra[x.id] === hoje, para = estDiaExtra(s, x);
    if (!ok && (folga || s.extra[x.id] || para > hoje)) return;
    lista.append(linha(x.t, ok ? 'Aula extra' : 'Aula extra · toque no nome pra passar pra amanhã', ok, e => {
      if (!ok && !e.target.closest('.ck')) {
        const amanha = estDiaUtil(c, s, addDias(hoje, 1));
        if (amanha && confirm(`Passar "${x.t}" pra ${fmtDate(amanha)}?`)) estMarcar(`${EST}adia|x:${x.id}|${amanha}`, true, `adiar aula ${x.t} para ${fmtDate(amanha)}`);
        return;
      }
      if (ok && !confirm(`Desmarcar a aula ${x.t}?`)) return;
      estMarcar(`${EST}extra|${x.id}`, !ok, `aula extra: ${x.t}`);
    }, 'var(--b)'));
  });
  // estudo leve que ele quis numa folga (`optativo` no estudo.json): marcar não gasta folga nem é cobrado, e o tema fica menor no dia dele
  const op = c.optativo?.[hoje], uo = op && c.dias.find(u => u.d === op.card);
  if (uo) op.subs.forEach(n => {
    const ok = !!s.tema[uo.d] || !!s.sub[uo.d]?.[n];
    lista.append(linha(n, 'Opcional na folga · já sai do tema de ' + estTitulo(uo).split(',')[0].toLowerCase(), ok, () => {
      if (ok && !confirm(`Desmarcar ${n}?`)) return;
      estSub(uo, n);
    }, 'var(--b)'));
  });
  // teoria no Anki: volta no prazo da nota que ele deu. Não é atraso; folga não cobra.
  estRevisoes(c, s, hoje).forEach(x => {
    if (folga && x.nota === undefined) return;
    const row = document.createElement('div');
    row.className = 'prow est-r est-nota' + (x.nota === undefined ? '' : ' feita'); row.style.setProperty('--c', 'var(--sky)');
    row.innerHTML = `<div class="pt"><b>${esc(x.t)}</b><small>${x.nota === undefined ? 'Revisão no Anki · depois dê a nota de quão fácil foi' : `Nota ${x.nota} · ${x.suspenso ? 'suspenso (3 notas 10): só volta se você pedir' : 'volta ' + fmtDate(x.volta)}`}</small></div><div class="est-notas" role="group" aria-label="Nota de 0 a 10"></div>`;
    for (let v = 0; v <= 10; v++) {
      const bt = document.createElement('button'); bt.type = 'button'; bt.textContent = v;
      bt.setAttribute('aria-pressed', x.nota === v);
      bt.onclick = () => estMarcar(`${EST}nota|${x.id}|${v}`, true, `Anki nota ${v}: ${x.t}`);
      $('.est-notas', row).append(bt);
    }
    lista.append(row);
  });
  if (lista.children.length) box.append(lista);
  if (!folga || s.anki.has(hoje)) {
    const ok = s.anki.has(hoje);
    lista.append(linha('Anki', 'Revisões do dia', ok, () => estMarcar(EST + 'anki', !ok, 'Anki'), 'var(--sky)'));
    box.append(lista);
  }
  if (qs.length) {
    const antes = box.children.length;
    const nomeQ = x => `${x.n} questões de ${x.t.n.trim()}`;
    const adiar = (x, para) => {
      const id = `${EST}adia|${x.t.i}|${para}`;
      estAdiando = '';
      estMarcar(id, true, `adiar ${nomeQ(x)} para ${fmtDate(para)}`);
      toast(`Vai pra ${diaSem(para)} ${fmtDate(para)}.`, { label: 'DESFAZER', fn: () => estMarcar(id, false, `adiar ${nomeQ(x)}`, hoje) });
    };
    const faixa = x => { // só aparece embaixo da linha cujo nome ele tocou
      const f = document.createElement('div');
      f.className = 'est-adia';
      const bt = (html, fn) => { const b = document.createElement('button'); b.type = 'button'; b.innerHTML = html; b.onclick = fn; f.append(b); return b; };
      const aviso = txt => { f.querySelector('p')?.remove(); f.insertAdjacentHTML('beforeend', `<p>${txt}</p>`); };
      const escolher = pedido => {
        const para = estDiaUtil(c, s, pedido);
        if (!para) return aviso('Esse dia é a prova ou depois dela.');
        const carga = estCarga(c, s, hoje, x, para);
        if (para === pedido && carga <= c.tetoQuestoes) return adiar(x, para);
        aviso([para !== pedido && `${fmtDate(pedido)} é folga, então vai pra ${diaSem(para)} ${fmtDate(para)}.`,
          carga > c.tetoQuestoes && `${fmtDate(para)} já passa de ${c.tetoQuestoes}: esta entra e outra fica pro dia seguinte.`].filter(Boolean).join(' '));
        const ok = document.createElement('button'); ok.type = 'button'; ok.textContent = 'CONFIRMAR'; ok.onclick = () => adiar(x, para);
        f.querySelector('p').append(ok);
      };
      [['Amanhã', 1], ['+3 dias', 3], ['+7 dias', 7]].forEach(([nome, n]) => {
        const para = estDiaUtil(c, s, addDias(hoje, n));
        const b = bt(`${nome}<small>${para ? fmtDate(para) : '—'}</small>`, () => escolher(addDias(hoje, n)));
        b.disabled = !para;
      });
      const data = document.createElement('input');
      data.type = 'date'; data.min = addDias(hoje, 1); data.max = addDias(c.res && hoje >= addDias(c.prova, -2) ? addDias(hoje, 60) : c.prova, -1); data.setAttribute('aria-label', 'Escolher dia');
      data.onclick = () => { try { data.showPicker(); } catch (e) { /* o toque já abre */ } };
      data.onchange = () => { if (data.value > hoje) escolher(data.value); };
      const l = document.createElement('label'); l.innerHTML = 'Outro dia'; l.append(data); f.append(l);
      return f;
    };
    // bloco feito: quantas fez e quantas acertou. Opcional: o toque na caixinha já valeu com a quantidade sugerida.
    const anotar = x => {
      const f = document.createElement('form'); f.className = 'est-ac';
      const c0 = s.ac[x.t.i]?.[hoje];
      f.innerHTML = `<label>Fiz<input name="n" type="number" inputmode="numeric" min="1" max="200" value="${x.n}" required></label><label>Acertei<input name="c" type="number" inputmode="numeric" min="0" max="200" value="${c0 ?? ''}"></label><button>SALVAR</button>`;
      f.onsubmit = e => {
        e.preventDefault();
        const n = Math.round(+f.n.value), c = f.c.value === '' ? null : Math.round(+f.c.value);
        if (!(n >= 1) || (c !== null && !(c >= 0 && c <= n))) return toast('Acertos não podem passar do número de questões.');
        estAnotando = '';
        const id = `${EST}q|${x.t.i}|${n}`, antigos = store.get('prio.estLog', []).filter(l => l.data === hoje && l.id.startsWith(`${EST}q|${x.t.i}|`));
        if (c !== null) estMarcar(`${EST}ac|${x.t.i}|${c}`, true, `acertou ${c} de ${n} de ${x.t.n.trim()}`);
        if (antigos.length !== 1 || antigos[0].id !== id) { antigos.forEach(l => estMarcar(l.id, false, nomeQ(x))); estMarcar(id, true, nomeQ({ ...x, n })); }
        else renderEst();
        toast(c === null ? 'Salvo.' : `Salvo: ${c} de ${n}.`);
      };
      return f;
    };
    const bloco = (lote, titulo, sub) => {
      const soma = l => l.reduce((a, x) => a + x.n, 0);
      box.insertAdjacentHTML('beforeend', `<div class="sec-cap" style="--c:var(--b)"><span class="rank">Q</span><h2>${titulo}</h2><span class="count">${soma(lote.filter(x => x.ok))}/${soma(lote)}</span></div>${sub ? `<p class="sec-sub">${sub}</p>` : ''}`);
      const ul = document.createElement('div'); ul.className = 'plist';
      lote.forEach(x => {
        const row = linha(x.t.n.trim(), `${!x.ok && x.k ? 'Antes: Anki dos erros · ' : ''}${x.n} questões · ${x.extra ? 'rodada extra' : x.k ? 'revisão' : 'tema novo'}${x.opcional ? ' · opcional' : ''}${x.t.ap ? ' · tema mais próximo de ' + x.t.s : ''}${!x.ok ? '' : s.ac[x.t.i]?.[hoje] !== undefined ? ` · acertou ${s.ac[x.t.i][hoje]}` : ' · toque no nome pra anotar acertos'}`, !!x.ok, e => {
          if (x.ok && !e.target.closest('.ck')) { estAnotando = estAnotando === x.t.i ? '' : x.t.i; renderEst(); return; }
          if (!x.ok && !x.opcional && !e.target.closest('.ck')) { estAdiando = estAdiando === x.t.i ? '' : x.t.i; renderEst(); return; } // caixinha marca; o resto abre a faixa
          if (x.ok && !confirm(`Desmarcar ${nomeQ(x)}?`)) return; // a linha inteira é tocável: sem perguntar, um toque sem querer apagava
          estAnotando = x.ok ? '' : x.t.i; // acabou de marcar: os campos já abrem
          estMarcar(x.id, !x.ok, nomeQ(x));
        }, 'var(--b)');
        if (!x.ok && !x.opcional) row.classList.add('adiavel');
        ul.append(row);
        if (!x.ok && estAdiando === x.t.i) ul.append(faixa(x));
        if (x.ok && estAnotando === x.t.i) ul.append(anotar(x));
      });
      box.append(ul);
    };
    // um bloco antes da aula e outro depois; se for um só, vem antes
    const opc = folga && qs.every(x => x.opcional), meio = opc ? qs.length : Math.ceil(qs.length / 2), dois = !opc && qs.length > 1;
    bloco(qs.slice(0, meio), opc ? 'Questões · opcionais' : dois ? 'Questões · antes' : 'Questões · Estratégia', opc ? 'Folga: sem cobrança. Um bloco já guarda a folga na estrela.' : 'Toque no nome pra passar pra outro dia.');
    box.prepend(...[...box.children].slice(antes));
    if (dois) bloco(qs.slice(meio), 'Questões · depois');
  }

  // consulta
  const det = (k, titulo, html) => box.insertAdjacentHTML('beforeend', `<details class="k settings more est-d" data-k="${k}"${aberto.has(k) ? ' open' : ''}><summary>${titulo}</summary>${html}</details>`);
  // mudar de ideia: os assuntos de todo tema novo já fechado
  const fechados = c.dias.filter(u => !u.qa && s.tema[u.d] && u.e.length);
  if (fechados.length) {
    det('prog', 'QUESTÕES POR TEMA', '<p class="small">Marcado = entra nas questões. Toque pra mudar.</p>');
    $('details[data-k=prog]', box).append(estChips(s, fechados.flatMap(u => u.e.map(t => ({ ...t, u })))));
  }
  const temas = [...c.previos, ...c.dias.flatMap(u => u.e)];
  const adiadas = Object.entries(s.adia).filter(([i, a]) => a.para > hoje && !(s.q[i] || []).some(l => l.data > a.em))
    .map(([i, a]) => ({ i, a, t: temas.find(t => t.i === i) })).filter(x => x.t).sort((x, y) => x.a.para.localeCompare(y.a.para));
  if (adiadas.length) det('adiadas', `ADIADAS (${adiadas.length})`, `<ul class="est-p">${adiadas.map((x, j) => `<li><b>${diaSem(x.a.para)} ${fmtDate(x.a.para)}</b><span>${esc(x.t.n.trim())} <button type="button" class="est-volta" data-v="${j}">TRAZER DE VOLTA</button></span></li>`).join('')}</ul>`);
  $$('.est-volta', box).forEach(b => { b.onclick = () => { const { i, t } = adiadas[b.dataset.v]; // desfaz todos os adiamentos do tema
    store.get('prio.estLog', []).filter(l => l.id.startsWith(`${EST}adia|${i}|`)).forEach(l => estMarcar(l.id, false, `adiar ${t.n.trim()}`, l.data)); }; });
  let pv = '';
  for (let d = addDias(hoje, 1), n = 0; d < c.prova && n < 7; d = addDias(d, 1), n++) pv += `<li><b>${diaSem(d)} ${fmtDate(d)}</b><span>${dia[d] ? dia[d].map(x => `<b>${esc(x.a)}</b>: ${esc(estTudo(x))}${estTemAula(s, x) ? ' (com aula)' : ''}`).join('<br>') : s.folgas.has(d) ? 'Folga' : 'Livre'}${(c.extras || []).filter(x => !s.extra[x.id] && estDiaExtra(s, x) === d).map(x => `<br><b>Aula extra</b>: ${esc(x.t)}`).join('')}</span></li>`;
  if (pv && !pausa) det('prox', 'PRÓXIMOS 7 DIAS', `<ul class="est-p">${pv}</ul>`);
  if (fora.length) det('fora', `GUARDADOS (${fora.length})`, `<p class="small">São os que menos caem e não cabem até a prova. Se você adiantar, voltam sozinhos.</p><ul class="est-p">${fora.map(x => `<li><b>${esc(x.a)}</b><span>${esc(estTudo(x))}</span></li>`).join('')}</ul>`);
  if (pausa) det('regras', 'COMO FUNCIONA', `<p class="small">Matérias novas pausadas: nada tem data nem vira atraso. Ficam só as questões do que você já viu, na regra da residência (dias 1, 2, 7, 14 e 28, depois a cada 15 ou 30; mais questões no que mais cai): a revisão volta na data, até ${c.tetoQuestoes} por dia, e o que passar espera. Folga não tem questão. Estudou algo por conta? Marque em ESCOLHER UM ASSUNTO. Tema com aula entra nas questões; Infecto, Pediatria e SUS só se você ligar a chave Questões.</p>`);
  else det('regras', 'SE EU ATRASAR', `<p class="small">O que ficou passa pra hoje e a fila inteira anda. Nada acumula: o dia nunca passa de dois temas fáceis ou médios, de matérias diferentes. Os difíceis ficam sozinhos. Achou fácil? Marque e puxe outro em FIZ MAIS UM.<br>Se não couber tudo até a prova, sai primeiro o que menos cai. A revisão final fica protegida.<br>Folga guardada: estudar num dia de folga vale 1 estrela. Pra usar, toque na estrela: a fila anda um dia, e as datas voltam a ser as de antes da troca.<br>Todo dia de estudo tem questão (folga não), um bloco antes e um depois do tema. Revisão volta na data, mesmo de assunto que cai pouco, e pode passar dos 2 blocos até o teto. Tema novo entra enquanto houver bloco, o que mais cai primeiro.<br>Tema com aula entra nas questões sozinho. Só pelo material (Infecto, Pediatria, SUS e alguns assuntos curtos): revisão no Anki, sem questões. As chaves no card (e QUESTÕES POR TEMA) mudam isso.<br>Tema repetido (2ª rodada em diante): antes das questões, faça no Anki os cards dos seus erros nele.<br>Questões: teto de ${c.tetoQuestoes} por dia. O resto espera, com o que mais cai na frente.</p>`);
  // tempo de estudo: ele conta no relógio dele e aqui só digita o total do dia, no topo da aba
  const tempo = document.createElement('form');
  tempo.className = 'k est-tempo';
  tempo.innerHTML = `<p><b>${s.min[hoje] === undefined ? 'Tempo de hoje' : 'Hoje ' + estHoras(s.min[hoje])}</b></p><input name="m" type="number" inputmode="numeric" min="0" max="1440" placeholder="minutos" value="${s.min[hoje] ?? ''}" aria-label="Minutos estudados hoje, total" required><button>${s.min[hoje] === undefined ? 'SALVAR' : 'CORRIGIR'}</button>`;
  tempo.onsubmit = e => {
    e.preventDefault();
    const m = Math.round(+tempo.m.value);
    if (!(m >= 0 && m <= 1440)) return toast('Minutos do dia: de 0 a 1440.');
    estMarcar(`${EST}min|${m}`, true, `${estHoras(m)} estudadas`);
    toast(`Hoje: ${estHoras(m)}.`);
  };
  box.prepend(tempo);
}

/* ---------- Gráficos: a semana dia a dia e semana a semana ----------
 * Tudo sai do Log e das Tarefas da planilha, recalculado a cada sincronização (nada é escrito nem gerado à mão).
 * Semana = segunda a domingo. Vale a última ação de cada dia: feito conta, desfeito anula. */
const GRAF_LINHAS = [ // [nome, valor do dia, máximo por dia]
  ['SUSEME', d => +!!d.ids?.['R-suseme'], 1],
  ['Academia', d => +!!d.ids?.['R-academia'], 1],
  ['Inglês', d => +!!d.ids?.['R-ingles'], 1],
  ['Água', d => +!!d.ids?.['R-agua-1'] + +!!d.ids?.['R-agua-2'], 2],
  ['Rank S todo', d => +!!d.s, 1],
  ['Dia fechado', d => +!!d.ids?.['R-fechamento'], 1],
];
const estHoras = m => `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
const GRAF_SEMANAS = 8;
const segunda = iso => addDias(iso, -((new Date(iso + 'T12:00').getDay() + 6) % 7));
const ehTarefa = id => !/^(R-|agenda-|plano-)/.test(id);
let grafDia = ''; // dia do tempo de estudo aberto pra corrigir
let grafSem = null, grafMet = 'SUSEME'; // semana aberta (segunda-feira; null = a atual) e medida do gráfico de semanas

/** Números de uma semana a partir dos dias já somados do Log. */
function grafSemana(seg) {
  const all = xpDays(), datas = Array.from({ length: 7 }, (_, i) => addDias(seg, i)), dias = datas.map(d => all[d] || {});
  const feitas = new Set(dias.flatMap(d => Object.keys(d.ids || {}).filter(ehTarefa)));
  return {
    seg, datas, dias, feitas: [...feitas],
    min: (m => datas.map(d => m[d]))(estCron() ? estEstado(estCron()).min : {}), // minutos que ele digitou; sem registro fica indefinido
    linhas: GRAF_LINHAS.map(([nome, val, max]) => { const v = dias.map(val); return { nome, max, v, total: v.reduce((a, b) => a + b, 0) }; }),
    adiadas: dias.reduce((n, d) => n + Object.keys(d.ad || {}).length, 0),
    canceladas: (store.get('prio.tasks')?.tarefas || []).filter(t => t.status === 'cancelada' && datas.includes(String(t.atualizada_em).slice(0, 10))).length,
    xp: dias.reduce((n, d) => n + Object.values(d.ids || {}).reduce((a, b) => a + b, 0), 0),
  };
}
/** Medidas do gráfico de semanas: [valor, máximo da semana (0 = sem máximo), unidade]. */
const GRAF_MED = {
  SUSEME: s => [s.linhas[0].total, 7, 'dias de estudo'],
  ACADEMIA: s => [s.linhas[1].total, 7, 'dias de academia'],
  'INGLÊS': s => [s.linhas[2].total, 7, 'dias de inglês'],
  'ÁGUA': s => [s.linhas[3].total, 14, 'garrafas de 1,5 L'],
  TAREFAS: s => [s.feitas.length, 0, 'tarefas feitas'],
  XP: s => [s.xp, 0, 'XP'],
  TEMPO: s => [Math.round(s.min.reduce((a, m) => a + (m || 0), 0) / 6) / 10, 0, 'horas de estudo'],
};

function renderGraf() {
  const box = $('#grafBox'); if (!box) return;
  const hoje = todayIso(), atual = segunda(hoje);
  const datas = Object.keys(xpDays()).filter(d => d <= hoje).sort();
  if (!datas.length) { box.innerHTML = `<div class="k pend-empty"><img src="${CHAR.nara}" alt=""><p>${api.cfg().url ? 'Marque a primeira missão e o gráfico começa.' : 'Conecte a planilha pra ver seus gráficos.'}</p></div>`; return; }
  const primeira = segunda(datas[0]);
  if (!grafSem || grafSem < primeira || grafSem > atual) grafSem = atual;
  const s = grafSemana(grafSem), ant = grafSem > primeira ? grafSemana(addDias(grafSem, -7)) : null;
  box.innerHTML = '';

  // a semana, dia a dia
  const card = document.createElement('div');
  card.className = 'k graf';
  const cron = estCron(), usadas = cron ? estEstado(cron).usadas : new Set();
  const cel = (l, v, i) => {
    if (l.nome === 'SUSEME' && !v && usadas.has(s.datas[i])) return '<td><i class="folga" role="img" aria-label="folga guardada usada">★</i></td>';
    const d = s.datas[i], cls = v >= l.max ? 'on' : v ? 'meio' : d > hoje ? 'fut' : d === hoje ? 'hj' : '';
    const txt = v >= l.max ? 'feito' : v ? 'metade' : d > hoje ? 'ainda não chegou' : d === hoje ? 'hoje, em aberto' : 'não feito';
    return `<td><i class="${cls}" role="img" aria-label="${txt}">${v >= l.max ? '✓' : v ? '½' : ''}</i></td>`;
  };
  card.innerHTML = `<div class="graf-nav"><button type="button" data-n="-7" aria-label="Semana anterior"${grafSem > primeira ? '' : ' disabled'}>‹</button>
      <h3><small>${grafSem === atual ? 'ESTA SEMANA' : 'SEMANA'}</small>${fmtDate(s.datas[0])} a ${fmtDate(s.datas[6])}</h3>
      <button type="button" data-n="7" aria-label="Próxima semana"${grafSem < atual ? '' : ' disabled'}>›</button></div>
    <table class="graf-t"><thead><tr><td></td>${s.datas.map((d, i) => `<th scope="col" class="${d === hoje ? 'hj' : ''}">${'STQQSSD'[i]}<b>${+d.slice(8)}</b></th>`).join('')}<td></td></tr></thead>
    <tbody>${s.linhas.map(l => `<tr><th scope="row">${l.nome}</th>${l.v.map((v, i) => cel(l, v, i)).join('')}<td class="tot"><b>${l.total}</b>/${l.max * 7}</td></tr>`).join('')}</tbody></table>
    <div class="graf-leg"><span><i class="on">✓</i>feito</span><span><i class="meio">½</i>1 garrafa</span><span><i></i>não feito</span>${s.datas.some(d => usadas.has(d)) ? '<span><i class="folga">★</i>folga usada</span>' : ''}${grafSem === atual ? '<span><i class="hj"></i>hoje</span>' : ''}</div>`;
  $$('.graf-nav button', card).forEach(b => b.onclick = () => { grafSem = addDias(grafSem, +b.dataset.n); renderGraf(); });
  box.append(card);

  // tempo de estudo por dia; dia sem registro fica sem barra, não conta como zero
  const tetoMin = Math.max(1, ...s.min.map(m => m || 0));
  box.insertAdjacentHTML('beforeend', `<div class="k graf graf-tempo"><h3>Tempo de estudo</h3><p class="graf-u">toque num dia pra corrigir · — é dia sem registro</p>
    <div class="graf-b">${s.min.map((m, i) => `<button type="button" data-d="${s.datas[i]}" class="${s.datas[i] === grafDia ? 'on' : ''}"${s.datas[i] > hoje ? ' disabled' : ''} aria-label="${fmtDate(s.datas[i])}: ${m === undefined ? 'sem registro' : estHoras(m)}"><span class="col"><b>${m === undefined ? '—' : estHoras(m)}</b><i class="${s.datas[i] === hoje ? 'and' : ''}" style="height:${m === undefined ? 0 : Math.round(m / tetoMin * 100)}px"></i></span><small>${'STQQSSD'[i]} ${+s.datas[i].slice(8)}</small></button>`).join('')}</div></div>`);
  const tc = box.lastElementChild;
  $$('.graf-b button', tc).forEach(b => b.onclick = () => { grafDia = grafDia === b.dataset.d ? '' : b.dataset.d; renderGraf(); });
  const iDia = s.datas.indexOf(grafDia);
  if (iDia >= 0) {
    const d = grafDia, tem = s.min[iDia] !== undefined, f = document.createElement('form');
    f.className = 'est-ac';
    f.innerHTML = `<label>Minutos em ${fmtDate(d)}<input name="m" type="number" inputmode="numeric" min="0" max="1440" value="${s.min[iDia] ?? ''}" required></label><button>${tem ? 'CORRIGIR' : 'SALVAR'}</button>${tem ? '<button type="button" name="apaga">APAGAR</button>' : ''}`;
    const fim = msg => { grafDia = ''; renderGraf(); toast(msg); };
    f.onsubmit = e => {
      e.preventDefault();
      const m = Math.round(+f.m.value);
      if (!(m >= 0 && m <= 1440)) return toast('Minutos do dia: de 0 a 1440.');
      estMarcar(`${EST}min|${m}`, true, `${estHoras(m)} estudadas`, d);
      fim(`${fmtDate(d)}: ${estHoras(m)}.`);
    };
    if (tem) f.apaga.onclick = () => {
      if (!confirm(`Apagar o tempo de ${fmtDate(d)}?`)) return;
      store.get('prio.estLog', []).filter(l => l.data === d && l.id.startsWith(`${EST}min|`)).forEach(l => estMarcar(l.id, false, 'tempo de estudo', d));
      fim(`${fmtDate(d)} sem registro.`);
    };
    tc.append(f);
  }

  // números da semana
  const nums = [['Tarefas feitas', s.feitas.length, ant?.feitas.length], ['Adiamentos', s.adiadas, ant?.adiadas], ['Canceladas', s.canceladas, ant?.canceladas], ['XP', s.xp, ant?.xp]];
  box.insertAdjacentHTML('beforeend', `<div class="graf-n">${nums.map(([l, v, a]) => `<div><small>${l}</small><b>${v.toLocaleString('pt-BR')}</b><span>${a == null ? 'primeira semana' : 'anterior: ' + a.toLocaleString('pt-BR')}</span></div>`).join('')}</div>`);
  if (s.feitas.length) box.insertAdjacentHTML('beforeend', `<details class="k settings more graf-d"><summary>VER TAREFAS FEITAS</summary><ul class="graf-l">${s.feitas.map(id => `<li>${esc(taskById(id)?.tarefa || 'Tarefa removida da planilha')}</li>`).join('')}</ul></details>`);

  // semana a semana (tocar numa barra abre a semana lá em cima)
  const sems = [];
  for (let d = atual; d >= primeira && sems.length < GRAF_SEMANAS; d = addDias(d, -7)) sems.unshift(grafSemana(d));
  const med = sems.map(GRAF_MED[grafMet]), teto = med[0][1] || Math.max(1, ...med.map(m => m[0]));
  const sc = document.createElement('div');
  sc.className = 'k graf';
  sc.innerHTML = `<h3>Semana a semana</h3>
    <div class="chips graf-m">${Object.keys(GRAF_MED).map(m => `<button type="button" data-m="${m}" class="${m === grafMet ? 'on' : ''}" aria-pressed="${m === grafMet}">${m}</button>`).join('')}</div>
    <p class="graf-u">${med[0][2]}${med[0][1] ? `, de ${med[0][1]} por semana` : ' por semana'}</p>
    <div class="graf-b">${sems.map((x, i) => `<button type="button" data-s="${x.seg}" class="${x.seg === grafSem ? 'on' : ''}" aria-label="Semana de ${fmtDate(x.seg)}: ${med[i][0]} ${med[i][2]}${x.seg === atual ? ', em andamento' : ''}">
      <span class="col"><b>${med[i][0].toLocaleString('pt-BR')}</b><i class="${x.seg === atual ? 'and' : ''}" style="height:${Math.round(med[i][0] / teto * 100)}px"></i></span><small>${fmtDate(x.seg)}${x.seg === atual ? '<br>agora' : ''}</small></button>`).join('')}</div>`;
  $$('.graf-m button', sc).forEach(b => b.onclick = () => { grafMet = b.dataset.m; renderGraf(); });
  $$('.graf-b button', sc).forEach(b => b.onclick = () => { grafSem = b.dataset.s; renderGraf(); });
  box.append(sc);

  // o que está travado agora (rank C e seladas não são cobradas por adiamento)
  const canc = canceladas();
  const trav = (store.get('prio.tasks')?.tarefas || []).filter(t => t.status === 'aberta' && !canc.has(t.id)).map(withOv)
    .map(t => ({ n: t.tarefa, p: t.prioridade, v: parseInt(t.adiamentos, 10) || 0 })).filter(t => t.p && cobra(t.p) && t.v).sort((a, b) => b.v - a.v).slice(0, 5);
  if (trav.length) box.insertAdjacentHTML('beforeend', `<div class="k graf"><h3>Mais adiadas, ainda abertas</h3><p class="graf-u">vezes que cada uma foi adiada, até hoje</p>
    <ul class="graf-h">${trav.map(t => `<li><span>${esc(t.n)}</span><div><i style="width:${Math.round(t.v / trav[0].v * 100)}%"></i><b>${t.v}</b></div></li>`).join('')}</ul></div>`);

  // objetivos: a resposta de domingo daquela semana
  const objs = objetivos().map(o => ({ o, r: objHist(o.id).find(x => x.data === s.datas[6] && x.v in OBJ_RESP) })).filter(({ o, r }) => r || (objAtivo(o) && objHist(o.id).some(x => x.v === 'meta' && x.data < s.datas[6])));
  if (objs.length) box.insertAdjacentHTML('beforeend', `<div class="k graf"><h3>Objetivos na semana</h3><p class="graf-u">${objs.some(x => x.r) ? 'sua resposta de domingo' : s.datas[6] >= hoje ? 'a pergunta aparece no domingo, no Hoje' : 'sem resposta nesta semana'}</p>
    <ul class="graf-o">${objs.filter(() => objs.some(x => x.r)).map(({ o, r }) => `<li><span>${esc(objTitulo(o))}</span>${r ? `<b style="--c:${OBJ_RESP[r.v][2]}">${OBJ_RESP[r.v][0]} ${OBJ_RESP[r.v][1]}</b>` : '<b class="nd">—</b>'}</li>`).join('')}</ul></div>`);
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
    if ($('#capClasse .on')?.dataset.v === 'diaria') return criarRotina(e.target, text);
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
    cutin('vik', navigator.onLine ? 'Missão pregada no quadro!' : 'Sem sinal, mas anotei! Sobe quando voltar a conexão.');
    if (task.prioridade === 'P4' && !task.prazo) perguntarPrazo(task);
    else $('#prazoAsk')?.remove();
    await enqueue({ type: 'add', task });
    if (!$('#prazoAsk')) $('#capText').focus();
  });
}

/** Rank C sem prazo: a tarefa já foi salva; aqui só pergunta se tem data limite. */
function perguntarPrazo(task) {
  $('#prazoAsk')?.remove();
  const el = document.createElement('div');
  el.id = 'prazoAsk'; el.className = 'k capture';
  el.innerHTML = `<span class="cap-label">TEM DATA LIMITE?</span><p class="small">"${esc(task.tarefa)}" foi salva como rank C.</p>
    <label class="field"><span>Data limite</span><input type="date" min="${todayIso()}"></label>
    <div class="rd-btns"><button type="button" class="btn primary" data-a="ok">SALVAR DATA</button><button type="button" class="btn ghost" data-a="sem">SEM DATA</button></div>`;
  $('[data-a=ok]', el).onclick = async () => {
    const prazo = $('input', el).value;
    if (!prazo) return toast('Escolha a data ou toque em SEM DATA');
    el.remove(); toast(`Data limite: ${fmtDate(prazo)} ✓`);
    await enqueue({ type: 'update', id: task.id, fields: { prazo } });
  };
  $('[data-a=sem]', el).onclick = () => el.remove();
  $('#captureForm').after(el);
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

/** "🔁 TODO DIA" no registro: vira uma linha na aba Rotina (sem período). Para tirar: Pendências > Todo dia > PARAR. */
async function criarRotina(form, text) {
  const slug = fold(text).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'rotina';
  const r = { id: `R-${slug}-${uid().slice(0, 4)}`, tarefa: text, prioridade: $('#capPrio .on')?.dataset.v || 'P1',
    horario: $('#capHora').value, duracao_min: $('#capEsforco').value, notas: $('#capNotas').value.trim(), ativa: 'sim', data: todayIso() };
  const novas = store.get('prio.rotNovas', {}); novas[r.id] = r; store.set('prio.rotNovas', novas);
  const recent = store.get(LS.recent, []);
  recent.unshift({ id: r.id, tarefa: '🔁 ' + text, prioridade: r.prioridade, classe: 'diaria', synced: false, at: Date.now() });
  store.set(LS.recent, recent.slice(0, 30));
  form.reset();
  $$('.seg').forEach(seg => $$('button', seg).forEach((x, idx) => x.classList.toggle('on', idx === 0)));
  renderRecent();
  cutin('vik', 'Todo dia, a partir de hoje! Pra tirar: Pendências › Todo dia › PARAR.');
  await enqueue({ type: 'rotina', rotina: r });
  $('#capText').focus();
}

function markRecentSynced() {
  queue.all().then(ops => {
    const pendingTaskIds = new Set(ops.flatMap(o => o.type === 'add' ? [o.task.id] : o.type === 'rotina' ? [o.rotina.id] : []));
    store.set(LS.recent, store.get(LS.recent, []).map(r => ({ ...r, synced: !pendingTaskIds.has(r.id) })));
    renderRecent();
  });
}

function renderRecent() {
  const recent = store.get(LS.recent, []);
  $('#recentList').innerHTML = recent.length ? recent.map(r =>
    `<li><span>${r.classe === 'hoje' ? '🔴 ' : ''}${esc(r.tarefa)}${r.prioridade ? ` <b style="color:${RCOLOR[r.prioridade]};-webkit-text-stroke:.6px var(--ink)">${RANK[r.prioridade]}</b>` : ''}</span><small>${r.synced ? '✓ NA PLANILHA' : '⏳ NA FILA'}</small></li>`
  ).join('') : '<li><span class="small">Nada ainda. O que está na sua cabeça agora?</span></li>';
}

/* ---------- Licença (ajustes) ---------- */
function renderPhoto() {
  const p = store.get(LS.photo);
  [['#obPhoto', '#obPhotoHint'], ['#setPhoto', '#setPhotoHint']].forEach(([img, hint]) => {
    $(img).classList.toggle('hidden', !p); $(hint).classList.toggle('hidden', !!p);
    if (p) $(img).src = p;
  });
  const nome = api.cfg().nome || '';
  if (document.activeElement !== $('#obName')) $('#obName').value = nome;
  if (document.activeElement !== $('#setName')) $('#setName').value = nome;
}

function photoInput(sel) {
  $(sel).addEventListener('change', e => {
    const f = e.target.files?.[0]; if (!f) return;
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas'); const S = 240;
      c.width = S; c.height = Math.round(S * 1.2);
      const ctx = c.getContext('2d');
      const r = Math.max(c.width / img.width, c.height / img.height);
      const w = img.width * r, h = img.height * r;
      ctx.drawImage(img, (c.width - w) / 2, (c.height - h) / 2, w, h);
      let q = .8, foto = c.toDataURL('image/jpeg', q);
      while (foto.length > 45000 && q > .3) foto = c.toDataURL('image/jpeg', q -= .1); // cabe numa célula da planilha
      store.set(LS.photo, foto);
      pushPerfil({ foto });
      URL.revokeObjectURL(img.src);
      renderPhoto();
    };
    img.src = URL.createObjectURL(f);
  });
}

let nameT;
function saveName(v) {
  store.set(LS.cfg, { ...api.cfg(), nome: v.trim() }); renderHeader();
  clearTimeout(nameT); nameT = setTimeout(() => pushPerfil({ nome: v.trim() }), 1500);
}
/** Nome e foto vão pra aba Config da planilha (backup). Com o script antigo, fica marcado pra subir depois. */
function pushPerfil(fields) {
  if (!store.get('prio.hasBackup')) { store.set('prio.perfilDirty', { ...store.get('prio.perfilDirty', {}), ...Object.fromEntries(Object.keys(fields).map(k => [k, true])) }); return; }
  enqueue({ type: 'perfil', fields });
}

async function renderSettings() {
  const cfg = api.cfg();
  $('#ver').textContent = VERSION;
  $('#setConn').textContent = !cfg.url ? 'não configurada' : navigator.onLine ? 'online' : 'offline';
  $('#setQueue').textContent = String((await queue.all()).length);
  const ls = store.get(LS.lastSync);
  $('#setLastSync').textContent = ls ? new Date(ls).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '—';
  const sheet = store.get(LS.today)?.planilha;
  if (sheet) { $('#setSheet').href = sheet; $('#setSheet').classList.remove('hidden'); }
  $('#notifState').textContent = !('Notification' in window) ? 'INDISPONÍVEIS' : { granted: 'ATIVAS', denied: 'BLOQUEADAS', default: 'DESATIVADAS' }[Notification.permission];
  const failed = store.get(LS.failed, []);
  $('#failedOps').textContent = failed.length ? `${failed.length} operação(ões) falharam 5 vezes e foram descartadas. Última: ${failed.at(-1).erro}` : '';
  renderPhoto();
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
  $('#setName').addEventListener('input', e => saveName(e.target.value));
  photoInput('#setPhotoInput');
}

/* ---------- Onboarding ---------- */
let obIndex = 0;
function showOnboarding(start = 0) {
  $('#app').classList.add('hidden');
  $('#onboarding').classList.remove('hidden');
  const cfg = api.cfg();
  $('#obUrl').value = cfg.url || '';
  $('#obToken').value = cfg.token || '';
  renderPhoto();
  $('#obDots').innerHTML = $$('.ob-slide').map(() => '<i></i>').join('');
  requestAnimationFrame(() => goSlide(start, false));
}

function goSlide(i, smooth = true) {
  const n = $$('.ob-slide').length;
  obIndex = Math.max(0, Math.min(i, n - 1));
  $('#obTrack').scrollTo({ left: obIndex * $('#obTrack').clientWidth, behavior: smooth ? 'smooth' : 'auto' });
  updateObUi();
}

function updateObUi() {
  const n = $$('.ob-slide').length;
  $$('#obDots i').forEach((d, k) => d.classList.toggle('on', k === obIndex));
  $('#obNext').textContent = obIndex === n - 1 ? 'ENTRAR NA GUILDA →' : obIndex === 3 && !api.cfg().url ? 'PULAR POR AGORA →' : 'VIRAR A PÁGINA →';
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
    setTimeout(() => cutin('ryo', `Bem-vindo à guilda${api.cfg().nome ? ', ' + api.cfg().nome : ''}! Bora caçar!!`), 400);
  };
  $('#obTest').onclick = async () => {
    const cfg = { url: $('#obUrl').value.trim(), token: $('#obToken').value.trim() };
    const st = $('#obStatus');
    st.className = 'status-line'; st.textContent = 'Testando…';
    try {
      await api.get('ping', cfg);
      store.set(LS.cfg, { ...api.cfg(), ...cfg });
      st.className = 'status-line ok'; st.textContent = 'Pacto selado. Planilha conectada ✓';
      updateObUi();
    } catch (e) { st.className = 'status-line err'; st.textContent = 'Não conectou: ' + e.message; }
  };
  $('#obName').addEventListener('input', e => saveName(e.target.value));
  photoInput('#obPhotoInput');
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
    $('#obNotif').textContent = 'NOTIFICAÇÕES ATIVAS ✓';
  } else toast('Notificações não permitidas');
}

/* ---------- Navegação e rede ---------- */
function setupTabs() {
  const mais = $('#maisBtn'), menu = $('#maisMenu');
  const abrirMais = on => { menu.classList.toggle('hidden', !on); mais.setAttribute('aria-expanded', on); };
  mais.onclick = () => abrirMais(menu.classList.contains('hidden'));
  document.addEventListener('click', e => { if (!e.target.closest('#maisBtn, #maisMenu')) abrirMais(false); });
  $$('.tabbar [data-view]').forEach(b => b.onclick = () => {
    const v = b.dataset.view;
    $$('.tabbar [data-view]').forEach(x => x.classList.toggle('on', x === b));
    mais.classList.toggle('on', menu.contains(b)); abrirMais(false);
    $$('.view').forEach(x => x.classList.toggle('hidden', x.id !== 'view-' + v));
    if (v === 'inbox') setTimeout(() => $('#capText').focus(), 50);
    if (v === 'pend') { renderPend(); loadTasks().then(renderPend); }
    if (v === 'estudo') { renderEst(); loadCron(); }
    if (v === 'obj') { renderObj(); loadTasks().then(renderObj); }
    if (v === 'graf') { grafSem = null; renderGraf(); sync(); }
    if (v === 'ajustes') { const c = api.cfg(); $('#setUrl').value = c.url || ''; $('#setToken').value = c.token || ''; renderSettings(); }
    window.scrollTo({ top: 0 });
  });
}

async function renderNet() {
  const b = $('#netBanner');
  const n = (await queue.all()).length;
  if (!navigator.onLine) { b.textContent = `SEM SINAL. ${n ? n + ' alteração(ões) na fila; ' : ''}tudo sobe quando a conexão voltar.`; b.classList.remove('hidden'); }
  else if (!api.cfg().url) { b.textContent = 'Planilha não conectada. Configure na aba LICENÇA.'; b.classList.remove('hidden'); }
  else b.classList.add('hidden');
}

function renderAll() { renderToday(); renderRecent(); renderSettings(); renderNet(); renderPend(); renderObj(); renderEst(); renderGraf(); }

/* ---------- Utilidades ---------- */
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function pad(n) { return String(n).padStart(2, '0'); }
function todayIso() { return isoDate(new Date()); }
function isoDate(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function localIso(d) { return `${isoDate(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; }
function fmtDate(iso) { const [, m, d] = iso.split('-'); return `${d}/${m}`; }
let toastT;
function toast(msg, action) {
  const t = $('#toast');
  t.textContent = msg; t.classList.add('show');
  t.classList.toggle('act', !!action);
  if (action) {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = action.label;
    b.onclick = () => { t.classList.remove('show'); clearTimeout(toastT); action.fn(); };
    t.append(b);
  }
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), action ? 6000 : 2600);
}

/* ---------- Início ---------- */
window.addEventListener('online', () => { renderNet(); sync(); });
window.addEventListener('offline', renderNet);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') sync(); });
setInterval(() => { if (document.visibilityState === 'visible' && !$('#app').classList.contains('hidden')) renderToday(); }, 60000);

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(r => r.update()).catch(() => {});
  // versão nova instalada: recarrega uma vez sozinho, sem precisar fechar o app
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (!reloaded && navigator.serviceWorker.controller) { reloaded = true; location.reload(); } });
  navigator.serviceWorker.addEventListener('message', e => { if (e.data === 'sync') sync(); });
}

localStorage.removeItem('prio.hist'); // cache da antiga aba História
setupTabs();
setupInbox();
setupSettings();
setupOnboarding();
setupPend();
setupObj();

if (!api.cfg().onboarded) showOnboarding(0);
else {
  $('#app').classList.remove('hidden'); renderAll(); sync(); loadCron();
  if (location.hash === '#inbox') $('.tabbar [data-view=inbox]').click();
}
