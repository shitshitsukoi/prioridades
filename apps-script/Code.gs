/**
 * Prioridades — API da planilha (Google Apps Script)
 *
 * Como instalar (uma vez):
 * 1. Abra a planilha "Prioridades — Base de dados" > Extensões > Apps Script.
 * 2. Apague o conteúdo de Code.gs, cole este arquivo inteiro e salve.
 * 3. Implantar > Nova implantação > tipo "App da Web".
 *    Executar como: Eu. Quem pode acessar: Qualquer pessoa.
 * 4. Autorize, copie a URL que termina em /exec e cole no app.
 *
 * O acesso é protegido pelo token da aba Config (o app manda o token em cada chamada).
 */

const TZ = 'America/Sao_Paulo';

const COLS = {
  Tarefas: ['id', 'tarefa', 'prioridade', 'classe', 'status', 'criada_em', 'prazo', 'adiamentos',
    'local_rota', 'notas', 'prioridade_manual', 'horario', 'esforco_min', 'atualizada_em', 'concluida_em', 'origem'],
  Plano: ['data', 'ordem', 'tarefa_id', 'tarefa', 'prioridade', 'classe', 'inicio', 'fim', 'esforco_min',
    'tipo', 'status', 'notas', 'gerado_em', 'gerado_por'],
  Log: ['registrado_em', 'data', 'tarefa_id', 'tarefa', 'prioridade', 'acao', 'origem'],
  Rotina: ['id', 'tarefa', 'prioridade', 'horario', 'duracao_min', 'dias', 'ativa', 'ate', 'notas'],
  Historia: ['arco', 'capitulo', 'de', 'ate', 'titulo', 'quadros', 'numeros', 'prompt_capa', 'gerado_em', 'imagem'],
};
const SHEET = { Tarefas: 'Tarefas', Plano: 'Plano do dia', Log: 'Log', Rotina: 'Rotina', Config: 'Config', Historia: 'História' };

/* ---------- HTTP ---------- */

function doGet(e) {
  return handle_(() => {
    const p = e.parameter || {};
    checkToken_(p.token);
    if (p.action === 'ping') return { ok: true, hoje: today_(), planilha: SpreadsheetApp.getActiveSpreadsheet().getUrl() };
    if (p.action === 'today') return { ok: true, ...buildToday_(today_()) };
    if (p.action === 'tasks') return { ok: true, tarefas: readTable_('Tarefas'), rotinas: readTable_('Rotina') };
    if (p.action === 'historia') { // capítulos semanais em mangá (gerados pelo Claude todo domingo)
      const cfg = readConfig_();
      const arcos = String(cfg.arcos || '').split(';').map(a => a.trim()).filter(Boolean).map(a => {
        const [n, titulo, inicio, fim] = a.split('|'); return { n, titulo, inicio, fim };
      });
      return { ok: true, arcoAtual: cfg.arco_atual || '1', arcos, capitulos: readTable_('Historia') };
    }
    if (p.action === 'backup') { // o app reconstrói XP, sequência, água, nome e foto a partir daqui
      const cfg = readConfig_();
      return { ok: true,
        log: readTable_('Log').map(l => ({ data: l.data, id: l.tarefa_id, prioridade: l.prioridade, acao: l.acao })),
        perfil: { nome: cfg.perfil_nome || '', foto: cfg.perfil_foto || '' } };
    }
    throw new Error('Ação desconhecida');
  });
}

function doPost(e) {
  return handle_(() => {
    const body = JSON.parse(e.postData.contents || '{}');
    checkToken_(body.token);
    const lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try {
      const results = (body.ops || []).map(op => {
        try { return { opId: op.opId, ok: true, ...applyOp_(op) }; }
        catch (err) { return { opId: op.opId, ok: false, erro: String(err.message || err) }; }
      });
      return { ok: true, results };
    } finally {
      lock.releaseLock();
    }
  });
}

function handle_(fn) {
  let out;
  try { out = fn(); } catch (err) { out = { ok: false, erro: String(err.message || err) }; }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function checkToken_(token) {
  const cfg = readConfig_();
  if (!token || token !== cfg.token) throw new Error('Token inválido');
}

/* ---------- Operações (fila do app) ---------- */

function applyOp_(op) {
  const now = nowIso_();
  const hoje = today_();
  switch (op.type) {
    case 'add': {
      const t = op.task || {};
      const found = findRow_('Tarefas', 'id', t.id);
      if (found) return { duplicado: true };
      appendRow_('Tarefas', {
        id: t.id || Utilities.getUuid(),
        tarefa: t.tarefa,
        prioridade: t.prioridade || '',
        classe: t.classe || 'backlog',
        status: 'aberta',
        criada_em: t.criada_em || now,
        prazo: t.prazo || '',
        adiamentos: '0',
        local_rota: t.local_rota || '',
        notas: t.notas || '',
        prioridade_manual: t.prioridade ? 'sim' : 'não',
        horario: t.horario || '',
        esforco_min: t.esforco_min || '',
        atualizada_em: now,
        concluida_em: '',
        origem: 'app',
      });
      return {};
    }
    case 'done':
    case 'undo': {
      const feito = op.type === 'done';
      const id = op.id;
      let nome = op.tarefa || '', prio = op.prioridade || '';
      if (!String(id).startsWith('R-')) {
        const f = findRow_('Tarefas', 'id', id);
        if (f) {
          nome = f.obj.tarefa; prio = f.obj.prioridade;
          updateRow_('Tarefas', f.row, {
            status: feito ? 'feita' : 'aberta',
            concluida_em: feito ? now : '',
            atualizada_em: now,
          });
        }
      }
      const data = op.data || hoje;
      updatePlanStatus_(data, id, feito ? 'feita' : 'aberta');
      appendRow_('Log', { registrado_em: now, data, tarefa_id: id, tarefa: nome, prioridade: prio,
        acao: feito ? 'feito' : 'desfeito', origem: 'app' });
      return {};
    }
    case 'postpone': {
      const f = findRow_('Tarefas', 'id', op.id);
      if (!f) throw new Error('Tarefa não encontrada');
      const n = (parseInt(f.obj.adiamentos, 10) || 0) + 1;
      updateRow_('Tarefas', f.row, { adiamentos: String(n), atualizada_em: now });
      updatePlanStatus_(op.data || hoje, op.id, 'adiada');
      appendRow_('Log', { registrado_em: now, data: op.data || hoje, tarefa_id: op.id, tarefa: f.obj.tarefa,
        prioridade: f.obj.prioridade, acao: 'adiado', origem: 'app' });
      return { adiamentos: n };
    }
    case 'update': {
      if (String(op.id).startsWith('R-')) { // rank de uma rotina ("todo dia")
        const fr = findRow_('Rotina', 'id', op.id);
        if (!fr) throw new Error('Rotina não encontrada');
        if (op.fields && 'prioridade' in op.fields) { updateRow_('Rotina', fr.row, { prioridade: op.fields.prioridade }); setPlanPrio_(op.id, op.fields.prioridade); }
        return {};
      }
      const f = findRow_('Tarefas', 'id', op.id);
      if (!f) throw new Error('Tarefa não encontrada');
      const allowed = ['tarefa', 'prioridade', 'classe', 'prazo', 'local_rota', 'notas', 'horario', 'esforco_min', 'status'];
      const patch = { atualizada_em: now };
      allowed.forEach(k => { if (op.fields && k in op.fields) patch[k] = op.fields[k]; });
      if (op.fields && 'prioridade' in op.fields) { patch.prioridade_manual = 'sim'; setPlanPrio_(op.id, op.fields.prioridade); }
      updateRow_('Tarefas', f.row, patch);
      return {};
    }
    case 'rotina': { // "todo dia" criado ou parado pelo app (aba Rotina; o plano das 6h lê as ativas)
      const r = op.rotina || {};
      if (!/^R-/.test(String(r.id || ''))) throw new Error('Rotina sem id');
      const f = findRow_('Rotina', 'id', r.id);
      if (f) {
        const patch = {};
        ['tarefa', 'prioridade', 'horario', 'duracao_min', 'notas', 'ativa'].forEach(k => { if (k in r) patch[k] = r[k]; });
        updateRow_('Rotina', f.row, patch);
      } else {
        if (!r.tarefa) throw new Error('Rotina sem nome');
        appendRow_('Rotina', { id: r.id, tarefa: r.tarefa, prioridade: r.prioridade || 'P1', horario: r.horario || '',
          duracao_min: r.duracao_min || '', dias: 'todos', ativa: r.ativa || 'sim', ate: '', notas: r.notas || ('Criada no app em ' + hoje) });
      }
      appendRow_('Log', { registrado_em: now, data: hoje, tarefa_id: r.id, tarefa: r.tarefa || '', prioridade: r.prioridade || '',
        acao: r.ativa === 'não' ? 'rotina parada' : 'rotina ativa', origem: 'app' });
      return {};
    }
    case 'capa': { // ilustração que o Gabriel gerou pro capítulo (JPEG base64, cabe numa célula)
      const img = String(op.img || '');
      if (img.length > 49000) throw new Error('Imagem grande demais');
      const rows = readTable_('Historia');
      const i = rows.findIndex(r => String(r.arco) === String(op.arco) && String(r.capitulo) === String(op.capitulo));
      if (i < 0) throw new Error('Capítulo não encontrado');
      sheet_('Historia').getRange(rows[i]._row, COLS.Historia.indexOf('imagem') + 1).setNumberFormat('@').setValue(img);
      return {};
    }
    case 'perfil': {
      const f = op.fields || {};
      if ('nome' in f) setConfig_('perfil_nome', String(f.nome || '').slice(0, 40), 'Nome na licença (app)');
      if ('foto' in f) {
        const foto = String(f.foto || '');
        if (foto.length > 49000) throw new Error('Foto grande demais');
        setConfig_('perfil_foto', foto, 'Foto da licença (app, JPEG em base64)');
      }
      return {};
    }
    default:
      throw new Error('Operação desconhecida: ' + op.type);
  }
}

/** Troca o rank também na linha do plano de hoje (senão o app voltaria ao rank antigo). */
function setPlanPrio_(id, prio) {
  const hoje = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const sh = sheet_('Plano');
  readTable_('Plano').forEach(r => {
    if (r.data === hoje && r.tarefa_id === id) sh.getRange(r._row, COLS.Plano.indexOf('prioridade') + 1).setValue(prio);
  });
}

function updatePlanStatus_(data, id, status) {
  const sh = sheet_('Plano');
  const rows = readTable_('Plano');
  rows.forEach(r => {
    if (r.data === data && r.tarefa_id === id) {
      sh.getRange(r._row, COLS.Plano.indexOf('status') + 1).setValue(status);
    }
  });
}

/* ---------- Tela Hoje ---------- */

function buildToday_(hoje) {
  const tarefas = readTable_('Tarefas');
  const byId = {};
  tarefas.forEach(t => byId[t.id] = t);
  const logHoje = readTable_('Log').filter(l => l.data === hoje);
  const ultimoEstado = {};
  logHoje.forEach(l => ultimoEstado[l.tarefa_id] = l.acao);

  const planoRows = readTable_('Plano').filter(r => r.data === hoje);
  let itens, fonte;
  if (planoRows.length) {
    fonte = 'plano';
    itens = planoRows.map(r => {
      const t = byId[r.tarefa_id] || {};
      return {
        id: r.tarefa_id || ('plano-' + r.ordem),
        tarefa: r.tarefa || t.tarefa,
        prioridade: r.prioridade || t.prioridade || 'P4',
        obrigatoria: (r.classe || t.classe) === 'hoje',
        inicio: r.inicio, fim: r.fim,
        esforco_min: Number(r.esforco_min || t.esforco_min) || null,
        tipo: r.tipo || 'tarefa',
        notas: r.notas || t.notas || '',
        local_rota: t.local_rota || '',
        ordem: Number(r.ordem) || 999,
        status: r.status || 'aberta',
      };
    });
  } else {
    fonte = 'auto';
    itens = autoPlan_(hoje, tarefas);
  }

  // estado real: log de hoje e status da tarefa vencem o status do plano
  itens.forEach(it => {
    const t = byId[it.id];
    if (ultimoEstado[it.id] === 'feito') it.status = 'feita';
    else if (ultimoEstado[it.id] === 'desfeito') it.status = 'aberta';
    else if (ultimoEstado[it.id] === 'adiado') it.status = 'adiada';
    if (t && t.status === 'feita') it.status = 'feita';
  });

  const aClassificar = tarefas
    .filter(t => t.status === 'aberta' && !t.prioridade)
    .map(t => ({ id: t.id, tarefa: t.tarefa, criada_em: t.criada_em, classe: t.classe }));

  return { hoje, fonte, itens, aClassificar, geradoEm: nowIso_(), planilha: SpreadsheetApp.getActiveSpreadsheet().getUrl() };
}

/** Plano provisório, usado enquanto o Claude das 6h não gravou o plano do dia. */
function autoPlan_(hoje, tarefas) {
  const cfg = readConfig_();
  const antesDaProva = !cfg.fim_suseme || hoje <= cfg.fim_suseme;
  const itens = [];

  readTable_('Rotina').forEach((r, i) => {
    if (String(r.ativa).toLowerCase() !== 'sim') return;
    if (r.ate && hoje > r.ate) return;
    itens.push({
      id: r.id, tarefa: r.tarefa, prioridade: r.prioridade || 'P1', obrigatoria: false,
      inicio: r.horario || '', fim: '', esforco_min: Number(r.duracao_min) || null,
      tipo: 'rotina', notas: r.notas || '', local_rota: '', ordem: i, status: 'aberta',
    });
  });

  tarefas.forEach(t => {
    const feitaHoje = t.status === 'feita' && String(t.concluida_em).slice(0, 10) === hoje;
    if ((t.status !== 'aberta' && !feitaHoje) || !t.prioridade) return;
    let p = t.prioridade;
    if (t.prioridade_manual !== 'sim' && p !== 'P4') { // rank C não sobe sozinho
      const dias = t.prazo ? daysBetween_(hoje, t.prazo) : null;
      if ((dias !== null && dias <= 7 || (parseInt(t.adiamentos, 10) || 0) >= 2) && rank_(p) > 2) p = 'P2';
    }
    if (p === 'P5' && antesDaProva) return; // congelado até a prova
    itens.push({
      id: t.id, tarefa: t.tarefa, prioridade: p, obrigatoria: t.classe === 'hoje',
      inicio: t.horario || '', fim: '', esforco_min: Number(t.esforco_min) || null,
      tipo: 'tarefa', notas: t.notas || '', local_rota: t.local_rota || '', ordem: 100,
      status: feitaHoje ? 'feita' : 'aberta',
    });
  });
  return itens;
}

/* ---------- Planilha: utilitários ---------- */

function sheet_(key) {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET[key]);
  if (!sh) throw new Error('Aba não encontrada: ' + SHEET[key]);
  return sh;
}

function readTable_(key) {
  const sh = sheet_(key);
  const last = sh.getLastRow();
  if (last < 2) return [];
  const cols = COLS[key];
  const vals = sh.getRange(2, 1, last - 1, cols.length).getValues();
  return vals.map((row, n) => {
    const o = {};
    cols.forEach((c, i) => o[c] = norm_(row[i]));
    Object.defineProperty(o, '_row', { value: n + 2 }); // linha real na planilha (linhas vazias no meio não desalinham)
    return o;
  }).filter(o => Object.values(o).some(v => v !== ''));
}

function findRow_(key, col, value) {
  if (!value) return null;
  const rows = readTable_(key);
  const i = rows.findIndex(r => r[col] === String(value));
  return i < 0 ? null : { row: rows[i]._row, obj: rows[i] };
}

function appendRow_(key, obj) {
  const sh = sheet_(key);
  const cols = COLS[key];
  const r = sh.getLastRow() + 1;
  const range = sh.getRange(r, 1, 1, cols.length);
  range.setNumberFormat('@');
  range.setValues([cols.map(c => obj[c] == null ? '' : String(obj[c]))]);
}

function updateRow_(key, row, patch) {
  const sh = sheet_(key);
  const cols = COLS[key];
  Object.keys(patch).forEach(k => {
    const c = cols.indexOf(k);
    if (c >= 0) sh.getRange(row, c + 1).setNumberFormat('@').setValue(String(patch[k]));
  });
}

function readConfig_() {
  const vals = sheet_('Config').getDataRange().getValues();
  const cfg = {};
  vals.slice(1).forEach(r => { if (r[0]) cfg[String(r[0]).trim()] = norm_(r[1]); });
  return cfg;
}

function setConfig_(key, value, desc) {
  const sh = sheet_('Config');
  const vals = sh.getDataRange().getValues();
  const i = vals.findIndex((r, n) => n > 0 && String(r[0]).trim() === key);
  const row = i > 0 ? i + 1 : vals.length + 1;
  sh.getRange(row, 1, 1, 3).setNumberFormat('@').setValues([[key, value, desc]]);
}

function norm_(v) {
  if (v instanceof Date) {
    const hasTime = v.getHours() || v.getMinutes();
    // datas digitadas à mão na planilha viram Date; volta para texto ISO
    if (v.getFullYear() < 1900) return Utilities.formatDate(v, TZ, 'HH:mm');
    return Utilities.formatDate(v, TZ, hasTime ? "yyyy-MM-dd'T'HH:mm" : 'yyyy-MM-dd');
  }
  return v == null ? '' : String(v).trim();
}

function today_() { return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd'); }
function nowIso_() { return Utilities.formatDate(new Date(), TZ, "yyyy-MM-dd'T'HH:mm:ss"); }
function rank_(p) { return parseInt(String(p).replace('P', ''), 10) || 9; }
function daysBetween_(a, b) {
  const d1 = new Date(a + 'T12:00:00'), d2 = new Date(String(b).slice(0, 10) + 'T12:00:00');
  return Math.round((d2 - d1) / 86400000);
}

/** Rode uma vez no editor para testar: Executar > testar */
function testar() {
  Logger.log(JSON.stringify(buildToday_(today_()), null, 2));
}
