# Auditoria — Dashboard, Público, Admin e Ajustes (2026-11-19)

Auditoria estática (leitura de código) das quatro áreas do app. Cada achado foi
conferido no código antes de entrar aqui. Nada foi testado contra o projeto
Supabase real: a análise de RLS assume que o banco está igual a
`supabase/schema.sql`.

Prioridade: **Alta** = perda de dados, função quebrada ou exposição de dados;
**Média** = resultado errado, segurança em profundidade, acessibilidade
relevante; **Baixa** = acabamento, desempenho, código morto.

Status: **Corrigido** (nesta branch) · **Pendente** (motivo na coluna).

## Dashboard (view `home`)

| ID | Prior. | Achado | Evidência | Status |
|---|---|---|---|---|
| D-1 | Alta | KPIs do dia contam Bloqueio/Chuva/Torneio como jogo (quadra bloqueada 08–22h vira "jogo" de 840 min) | `render.js:186`, `analytics.js:921` filtram só por data; 30 dias já exclui (`analytics.js:122`) | Corrigido |
| D-2 | Alta | "Painel ao vivo" não recebe jogos encerrados em outro dispositivo até F5 | `persistence.js` `loadActiveSessions`: "state.history não é tocado aqui de propósito" | Corrigido |
| D-3 | Média | XSS: atividade e nome de quadra em `innerHTML` sem `escapeHtml` | `render.js:261-262, 295, 347, 407` | Corrigido |
| D-4 | Média | Placeholder "0 jogos" onde o JS escreve "X min"; Quadra mais utilizada/Pico/Distribuição são do dia mas ficam sob "Últimos 30 dias" | `index.html:359`, `render.js:242-263` | Corrigido (rótulos "hoje") |
| D-5 | Média | "Taxa média" é média simples de 3 períodos de durações diferentes (360/360/210 min) | `analytics.js:211-217` | Corrigido (média ponderada) |
| D-6 | Média | Botão Exportar sempre só ícone e sem nome acessível — `xs:` não existe no Tailwind CDN sem config | `index.html:173` | Corrigido |
| D-7 | Média | Chip do placar clicável só com mouse e sem efeito para a Diretora (sem acesso ao Admin) | `render.js:553`, `render.js:65-67` | Corrigido |
| D-8 | Baixa | Minuto perdido na borda dos períodos (tarde 359/360) e sessões após meia-noite descartadas | `analytics.js:11-13, 162-166` | Corrigido |
| D-9 | Baixa | Analytics de 30 dias recalculado a cada `render()` mesmo com a home oculta | `render.js:165`, `boot.js:17-22` | Corrigido (só calcula com a home visível) |
| D-10 | Baixa | Código morto: `exportOccupancyHourly`, `exportOccupancyByActivity`, `exportWithdrawals`, `calculateOverlapMinutes`, `renderActivity` (alvo `#home-recent-activity` inexistente) | grep em `js/` e `index.html` | Corrigido (removido) |
| D-11 | Baixa | Injeção de fórmula em CSV (`=`, `+`, `-`, `@`) | `analytics.js:64-70` | Corrigido |

## Público (view `public`)

| ID | Prior. | Achado | Evidência | Status |
|---|---|---|---|---|
| P-1 | Alta | Perfil Público renderiza Admin/Dashboard/Ajustes (DOM oculto com JSON de sócios) e `logout` deixa caches de sócios/histórico no `localStorage` | `render.js:163,177`, `login.js:122` | Corrigido |
| P-2 | Alta | Botão "Status ao Vivo" esconde a "Análise do clube" do Início e lança TypeError (`pub-tab-analytics` não existe) | `analytics.js:514-530`, `index.html:470,668` | Corrigido |
| P-3 | Média | Status de aula fixa no Público depende de um dispositivo do Esportes aberto | `automation.js:210` | **Pendente** — exige regra no banco (pg_cron/view) |
| P-4 | Média | Trocar tema no Público tenta gravar `club_settings` (sem permissão) e mostra "Falha ao salvar na nuvem" | `render.js:19-20`, `schema.sql:206` | Corrigido |
| P-5 | Média | `v_public_courts` expõe `observation` (texto livre da equipe) e nomes completos ao anon | `schema.sql:224-225` | **Pendente** — decisão de negócio sobre o que a TV mostra |
| P-6 | Média | `new Sortable` recriado a cada render no mesmo elemento, sem `destroy` | `crud.js:644`, `render.js:531` | Corrigido |
| P-7 | Baixa | Hora/fuso vêm do aparelho, não de America/Sao_Paulo | `utils.js:167-169, 229` | **Pendente** — mudança transversal de datas |
| P-8 | Baixa | Escapes faltando na grade pública (`title` da quadra, horários) | `analytics.js:430, 471, 476, 494` | Corrigido |
| P-9 | Baixa | Botões tema/sair só com `title`; listas sem `aria-live`; rótulos do bottom nav com ~7,7 px | `index.html:122,133`, `styles.css:739` | Corrigido |
| P-10 | Baixa | Código morto: `updateNavbarStatus`, `toggleMobileMenu`, `theme-icon-mobile` | grep | Corrigido (removido) |
| P-11 | Baixa | `supabase-js@2` sem versão exata nem SRI | `index.html:16` | **Pendente** — fixar versão exige testar o app contra ela |

## Admin (view `admin`)

| ID | Prior. | Achado | Evidência | Status |
|---|---|---|---|---|
| A-1 | Alta | Trocar duas quadras ocupadas por arrastar sempre falha (índice único checado linha a linha) | `crud.js:730`, `schema.sql:137` | Corrigido (troca em 3 passos) |
| A-2 | Alta | Excluir título de sócio que já jogou falha por FK, mas a UI já removeu e diz "Título removido" | `schema.sql:150` (sem `on delete`), `members/crud.js:87-93` | Corrigido no app; **migração SQL pendente de aplicação** |
| A-3 | Alta | Trocar um status manual por outro (Chuva→Bloqueio) sempre falha com "ocupada por outro dispositivo" | `crud.js:520-536` | Corrigido |
| A-4 | Alta | "Limpar tudo" apaga todas as sessões da nuvem com um `confirm()` que fala em "dados locais" | `crud.js:795-802`, `index.html:582,931` | Corrigido |
| A-5 | Média | Primeiro acesso do dia em cada aparelho zera as liberações manuais de aula de todos | `automation.js:221-226` | Corrigido |
| A-6 | Média | = P-6 (Sortable acumulado → `onEnd` múltiplo) | | Corrigido |
| A-7 | Média | Horários fixos sem validação (início = fim vira aula 24h; período sem dias) | `editor.js:176-236`, `automation.js:20-28` | Corrigido (validação ao salvar). Edição ao vivo antes de salvar: **pendente** |
| A-8 | Média | Escritas otimistas sem `await`/rollback em vários fluxos | `crud.js:487,584,775,789,1030`, `members/crud.js` | **Pendente** — mudança ampla; ver nota |
| A-9 | Média | XSS: nomes de sócio/quadra em `innerHTML` e `onclick` sem escape | `crud.js:274,330,363,425,886-887,964-969`, `editor.js:46` | Corrigido |
| A-10 | Média | Edição da fila não valida nº de jogadores; mesmo jogador duas vezes no grupo | `crud.js:1005`, `crud.js:557-567` | Corrigido (parcial: nº de jogadores e duplicado no mesmo grupo) |
| A-11 | Baixa | Horários com `new Date()` em vez de `getAccurateNow()`; fim de aula registrado como `automatico_22h` | `crud.js`, `automation.js:303,308` | **Pendente** — mexe em dados de relatório já gravados |
| A-12 | Baixa | Botões só-ícone sem `aria-label`; Esc não fecha alguns modais | `index.html` (modais), `boot.js:50` | Corrigido |

## Ajustes (view `settings`)

| ID | Prior. | Achado | Evidência | Status |
|---|---|---|---|---|
| S-1 | Alta | Qualquer alteração em Geral (nome, cor, quadras) apaga e regrava toda a base de sócios; falha por FK quando há histórico | `settings.js:71-75`, `persistence.js:560` | Corrigido |
| S-2 | Alta | Troca de senha: TypeError logo após gravar (`pwdTargetUser` zerado antes do toast) | `login.js:230-231` | Corrigido |
| S-3 | Alta | = A-4 (texto "dados locais" apaga a nuvem) | `index.html:931` | Corrigido |
| S-4 | Média | Lista de quadras sem validação (vazia/duplicada) | `settings.js:50` | Corrigido. Renomear quadra com histórico: **pendente** (exige UPDATE por id) |
| S-5 | Média | = A-7 | | Corrigido (ver A-7) |
| S-6 | Média | "Restaurar padrão" de horários recarrega mesmo se a gravação falhar | `editor.js:242-248` | Corrigido |
| S-7 | Média | Importar backup mostra sucesso antes de terminar e sem validar o arquivo | `analytics.js:400-416` | Corrigido |
| S-8 | Média | = A-9 (nome de quadra no editor de horários) | `editor.js:46` | Corrigido |
| S-9 | Média | Sub-abas sempre só ícone (`xs:`), sem `role=tab`/`aria-selected` | `index.html:725-737` | Corrigido (rótulo visível acima de 640px; no celular segue só ícone, como o CSS já previa, agora com `aria-label`) |
| S-10 | Baixa | Labels sem `for`; botões só-ícone sem `aria-label` | `index.html:753-761,1001-1021` | Corrigido |
| S-11 | Baixa | "Modo desempenho" (preferência do aparelho) gravado no banco global; texto diz que senhas ficam "salvas localmente" | `settings.js:84`, `index.html:983` | Corrigido |

## Suspeitas não confirmadas (não alteradas)

- Senha mínima de 4 caracteres na UI vs. mínimo do Supabase Auth (padrão 6) — conferir em Authentication → Policies.
- `JSON.parse(input.replace(/'/g,'"'))` em `settings.js` corrompe nomes com apóstrofo.
- `saveEdit` localiza a reserva pela quadra, não pelo id (risco com tempo real durante a edição).
- `render()` durante um arrasto pode cancelar o drop.
- Contraste de rótulos de 10 px no tema claro (não medido).

## Dados sensíveis no repositório

- `js/config.js` contém a anon key do Supabase (`role: anon`, pública por design, depende do RLS) e os e-mails das contas staff. Ambos já são enviados ao navegador; não há `service_role`, `.env` nem senhas no código.

## Verificação feita (2026-11-19)

- `node --check` em todos os `js/**/*.js`: sem erro de sintaxe.
- Todos os handlers inline (`on*="..."`) apontam para funções definidas.
- Navegador (Vite local, `.claude/launch.json`):
  - Perfil **Público** com dados reais do Supabase (somente leitura): 8 quadras, sem erros no console. Sem JSON de sócios no DOM e sem `rq_pro_members`/`rq_pro_history` no localStorage, mesmo com cache plantado antes. Trocar o tema não mostra mais "Falha ao salvar na nuvem".
  - **Dashboard** simulado como Diretora com dados fictícios só em memória (nada gravado): o bloqueio ficou fora dos KPIs (2 jogos/240 min), a atividade com `<img onerror>` foi exibida como texto e a taxa média ponderada deu 0,4% (240/55.800). O chip do placar ficou estático.
  - Validadores testados no console: `validateGroup`, `validateBackup`, `validateFixedSchedules` (a grade padrão passa), `csvField` (fórmulas prefixadas, números intactos), `aria-selected` das sub-abas e Sortable recriado sem acumular.
- **Não verificado:** fluxos que gravam no banco como Esportes (troca de quadras, status manual, Limpar tudo, salvar sócios/quadras, importar backup, excluir título). Exigem login real e alteram dados de produção; precisam de teste manual num ambiente de teste.

## Pendências que dependem de banco ou decisão

1. **Migração SQL** (`supabase/migrations/2026-11-19-session-players-on-delete.sql`): `session_players.member_id ... on delete set null`. Precisa ser aplicada no SQL Editor do Supabase; até lá, excluir título com histórico continua falhando no banco (o app agora avisa e não remove localmente).
2. **P-3**: mover a abertura/fechamento de aulas fixas para o banco (pg_cron) para não depender de um aparelho do Esportes.
3. **P-5**: decidir se a TV deve mostrar `observation` e nomes completos.
4. **A-8**: tornar todas as escritas aguardadas com rollback — mudança ampla, melhor em PR próprio.
5. **P-7 / A-11**: padronizar fuso America/Sao_Paulo e `getAccurateNow()`.
6. **P-11**: fixar a versão do supabase-js e adicionar SRI.
