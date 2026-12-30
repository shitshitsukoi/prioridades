/**
 * Backup diário da planilha no Drive, sem usar o Claude.
 * Rode ativarBackupDiario() uma vez. Depois o Google roda backupDiario() sozinho.
 * Guarda as 7 cópias mais recentes; as mais antigas vão para a lixeira.
 * Só mexe em arquivos "Prioridades — backup AAAA-MM-DD" dentro da pasta de backup.
 */
const BACKUP_PASTA_ID = '1_E1yKrLDLQ1gTFCavtpQWpQthSWL-fzV';
const BACKUP_PREFIXO = 'Prioridades — backup ';
const BACKUP_TITULO = /^Prioridades — backup \d{4}-\d{2}-\d{2}$/;
const BACKUP_GUARDAR = 7;

function ativarBackupDiario() {
  ScriptApp.getProjectTriggers()
    .filter(function (t) { return t.getHandlerFunction() === 'backupDiario'; })
    .forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('backupDiario').timeBased()
    .everyDays(1).atHour(3).inTimezone('America/Sao_Paulo').create();
  backupDiario();
  Logger.log('Backup diário ativado (entre 3h e 4h).');
}

function backupDiario() {
  const original = SpreadsheetApp.getActiveSpreadsheet();
  const pasta = DriveApp.getFolderById(BACKUP_PASTA_ID);
  const titulo = BACKUP_PREFIXO + Utilities.formatDate(new Date(), 'America/Sao_Paulo', 'yyyy-MM-dd');

  if (pasta.getFilesByName(titulo).hasNext()) {
    Logger.log('Já existe: ' + titulo);
  } else {
    // contagem ANTES de copiar: o app pode gravar linhas durante a cópia
    const antes = original.getSheets().map(function (s) {
      return { nome: s.getName(), linhas: s.getLastRow() };
    });
    const arquivo = DriveApp.getFileById(original.getId()).makeCopy(titulo, pasta);
    const copia = SpreadsheetApp.openById(arquivo.getId());
    const faltou = antes.filter(function (a) {
      const s = copia.getSheetByName(a.nome);
      return !s || s.getLastRow() < a.linhas;
    });
    if (faltou.length) {
      arquivo.setTrashed(true);
      // erro em gatilho faz o Google mandar e-mail de falha
      throw new Error('Cópia incompleta nas abas: ' + faltou.map(function (a) { return a.nome; }).join(', '));
    }
    Logger.log('Criado e conferido: ' + titulo);
  }
  limparBackups_(pasta);
}

function limparBackups_(pasta) {
  const copias = [];
  const arquivos = pasta.getFiles();
  while (arquivos.hasNext()) {
    const f = arquivos.next();
    if (BACKUP_TITULO.test(f.getName())) copias.push(f);
  }
  copias.sort(function (a, b) { return b.getName().localeCompare(a.getName()); });
  copias.slice(BACKUP_GUARDAR).forEach(function (f) { f.setTrashed(true); });
}
