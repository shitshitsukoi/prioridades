# Prioridades

App pessoal (PWA) que mostra as prioridades do dia. Os dados ficam numa planilha Google Sheets no Drive do dono; o app só lê e grava nela via Apps Script. Funciona offline: capturas e marcações vão para uma fila local e sincronizam quando a internet volta.

## Estrutura
- `index.html`, `styles.css`, `app.js`: o app (sem build, JavaScript puro)
- `estudo.json`: cronograma da aba ESTUDO (temas, folgas, data da prova). Em cada tema, `g` é a dificuldade (1 fácil, 2 médio, 3 difícil, sozinho no dia; a aba junta fáceis e médios de matérias diferentes), `s` são os subtemas (`[nome, vezes que caiu, etiqueta, páginas da apostila, 1 = sem aula, pelo material]`), `sus` é a data em que o SUS começa, `pausas` tira uma matéria da fila de `de` até a véspera de `ate` e `ja` marca o que foi visto sem marcação no Log (antes do app, ou na data em `visto`, de onde as questões passam a contar). `folgasDadas` são folgas guardadas de presente, que somam na estrela às ganhas por troca. Editar aqui muda o que a aba mostra; o campo `d` identifica o tema no Log, então não reaproveite nem troque. `qa` marca tema já estudado, cujas questões abrem sozinhas; nos outros, a chave Questões do card já vem ligada (`R-est|prog|<id do tema>|x` desliga) (`R-est|prog|<id do tema>|s` ou `n` no Log). A chave Aula do card vem ligada menos em Infecto, Pediatria e SUS (ele muda: `R-est|aula|<data do tema>|s` ou `n`). As chaves Aula e Questões ficam no card do dia. Questões: `semQuestoes` são datas sem questão além das folgas; `ritmo` é quantos blocos entram por dia, o que mais cai primeiro (o resto espera; se nada vence, uma revisão vem adiantada). `extras` são aulas avulsas (`id`, dia `d`, `t`): aparecem no dia, andam se não forem vistas (`R-est|extra|<id>`). `optativo` mostra, na data, subtemas de um card pra marcar (estudo leve em folga). Cópia de segurança legível: aba "Cronograma SUSEME" da planilha (o app não lê essa aba; ao mudar um, mude o outro). Questões adiadas na aba (tocar no nome do tema) não mexem neste arquivo: ficam no Log como `R-est|adia|<id do tema>|<dia>`, não contam como atraso e as doses seguintes contam do dia em que forem feitas.
- `sw.js`: service worker (offline)
- `apps-script/Code.gs`: API que roda dentro da planilha

## Planilha (schema v1)
- **Tarefas**: ID, Tarefa, Prioridade (P1–P5), Classe (hoje/backlog), Status (aberta/feita/cancelada), Criada em, Prazo, Adiamentos, Local/rota, Notas, Prioridade manual, Horário, Esforço (min), Atualizada em, Concluída em, Origem
- **Plano do dia**: Data, Ordem, ID da tarefa, Tarefa, Prioridade, Classe, Início, Fim, Esforço (min), Tipo (rotina/tarefa/agenda), Status, Notas, Gerado em, Gerado por. O agente das 6h grava aqui; se não houver linhas para hoje, o app monta um plano provisório pelas regras.
- **Log**: cada feito/desfeito/adiado. O histórico dos objetivos também fica aqui, com ID `R-ck|<rotina>|<meta>|<valor>`: `meta` (passou a valer), `folga`/`limite`/`nao` (resposta da semana, Data = domingo) ou `conquistado`. A aba ESTUDO grava com ID `R-est|tema|<d>`, `R-est|sub|<d>|<subtema>` (subtema marcado; vale até ser desmarcado, mesmo que o tema passe pro dia seguinte; com o tema feito, todos contam), `R-est|anki`, `R-est|q|<tema>|<nº>`, `R-est|folga` e `R-est|troca` (folga do dia trocada pelo próximo estudo; com um tema feito nesse dia, guarda 1 folga, que a próxima `folga` gasta): não dá XP e não entra nos Gráficos
- **Rotina**: inegociáveis diários (P1) e hábitos (P3). `R-sono`, `R-telas`, `R-whats`, `R-leitura` (termina em Horário + Duração), `R-obj-celular` (mínimo possível, de acordar até o Horário) e `R-obj-*` são **objetivos**: o app mostra em destaque, sem marcar, e na aba OBJETIVOS. O horário do sono é definido pelo projeto Rotina, que edita a linha `R-sono`: Horário = deitar (`22:45`) e Tarefa = `Sono: deitar às 22h45 (acordar 6h45)`, as duas células juntas
- **História**: capítulos semanais antigos (parou em 25/12/2026). O app não lê mais; fica como arquivo
- **Config**: token, fuso, fim da SUSEME, hora do plano

## Aba GRÁFICOS
Calculada no próprio app a partir do Log e das Tarefas, a cada sincronização: semana dia a dia (segunda a domingo), números da semana, comparação das últimas 8 semanas, tarefas mais adiadas e respostas dos objetivos. Não grava nada na planilha e não usa Claude.

O token não fica no código: está só na aba Config e no celular.
