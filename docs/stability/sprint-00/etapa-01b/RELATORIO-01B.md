# ETAPA 01b — Relatório de execução (01/12/2026)

## Ponto de partida

- `master` remota = `c10bc25` (PR #5, etapa 01a.2). Branch de trabalho `fix/sprint00-etapa01b`, criada a partir dela num clone separado. O checkout original (`fix/sprint00-etapa01a2`, sem remoto e com alterações locais) não foi tocado.
- Baseline em `c10bc25`, no ambiente de nuvem da sessão (Linux, Chrome 158 headless, Node 22): persistência com Supabase simulado **36/36**, runner **7/7**, suíte do Chrome com isolamento de rede **94/94**. O erro `DevToolsActivePort`/`EACCES` não apareceu nesse ambiente.
- Banco de teste: **PostgreSQL 16.15 local** (socket/porta 54329 do contêiner da sessão, sem rede externa), com `tests/db/supabase-shim.sql` (papéis `anon`/`authenticated`, `auth.users`, `auth.uid()` lendo o claim `sub`, publicação `supabase_realtime`), o `supabase/schema.sql` da master e dados fictícios. **O Supabase de produção não recebeu nenhum comando.**
- Docker não está disponível na sessão, e o download do binário do PostgREST foi negado pela política do ambiente. Por isso a camada HTTP do Supabase (PostgREST/GoTrue/Realtime) não foi exercitada (ver hipóteses).

## Decisão de entrega

O código da 01b sai com a chave `RPC01B_ENABLED = false` (`js/supabase/persistence.js`):

- **desligada:** o app faz exatamente o que a 01a.2 faz. A única mudança visível é o desempate determinístico da fila no Admin (STB-112), que não depende de SQL;
- **ligada:** cada movimentação vira uma RPC numa transação. Se a função não existir (PGRST202/42883), nada é gravado e o app volta ao caminho da 01a.2.

Com isso o PR da 01b pode ser publicado antes do SQL. A ativação fica num PR separado, que só deve entrar depois das migrações aplicadas e conferidas (`IMPLANTACAO-E-ROLLBACK.md`).

**Por quê:** a chave permite publicar e testar o código sem depender da ordem de implantação no banco. Ao mesmo tempo, a ativação continua como uma decisão explícita e reversível com um `git revert`.

## Itens do backlog

| ID | Antes | Agora | Evidência |
|---|---|---|---|
| STB-112 | BLOQUEADO | **Admin: CORRIGIDO** (publicável já): fila ordenada por `queue_position`, `created_at` (µs), `id`. **TV e posição na inscrição: IMPLEMENTADO, AGUARDANDO SQL** (`v_public_waitlist` com a mesma ordem; `create_session` atribui o fim da fila sob trava) | CF-03, DB-03, DB-08, CR-04 |
| STB-113 | MITIGADO | **IMPLEMENTADO, AGUARDANDO ATIVAÇÃO**: `reorder_waitlist` numa transação, só reposiciona quem está na fila, inscrições de outro computador vão para o fim. A mitigação da 01a.2 continua ativa até lá | DB-04, DB-05, CR-06 |
| STB-009 | PARCIAL | IMPLEMENTADO, AGUARDANDO ATIVAÇÃO (uma transação por ordem; sem intercalação entre computadores) | DB-05, DB-15 |
| STB-006 / STB-020 | PARCIAL / BLOQUEADO | IMPLEMENTADO, AGUARDANDO ATIVAÇÃO: `promote_to_court` (trava de quadra, estado esperado, repetição = `already`) e `swap_courts` (troca atômica, sem compensação) | DB-06, DB-07, DB-11, CR-01, CR-02, CR-07 |
| STB-109 / STB-110 | BLOQUEADO / MITIGADO | IMPLEMENTADO, AGUARDANDO ATIVAÇÃO: `create_session` grava sessão + jogadores numa transação; mesmo UUID não duplica; composição divergente → `mismatch` (nunca "equivalente") | DB-08, DB-09, DB-10, CR-04, CR-05, CR-11 |
| STB-121 | MITIGADO | IMPLEMENTADO, AGUARDANDO ATIVAÇÃO: resultado desconhecido se resolve repetindo a mesma RPC (idempotente), sem depender da cerca de versão | DB-10, CR-03 |
| STB-125 | IMPLEMENTADO | Troca entre quadras atômica com a chave ligada | CR-07 |
| Status manual / reversão (P5) | 2 chamadas | `set_manual_status` e `revert_session` (reversão para a fila renumera na mesma transação) | DB-12, DB-13, CR-08, CR-09 |
| A-2 (FK `member_id`) | adiado da 01a.2 | Migração validada: excluir título com jogos anula o vínculo; partidas, `name_snapshot` e `title_snapshot` intactos. **Aguardando aplicação** | DB-01, DB-02 (antes da migração: 23503) |
| STB-018 | BLOQUEADO | **Parcial**: concorrência com 3 conexões independentes no PostgreSQL real (promoção simultânea, reordenação × promoção/22h/inscrição, duplo envio, timeout com confirmação tardia, rollback, troca de login). Falta o mesmo teste via PostgREST/Realtime | DB-05, DB-06, DB-08, DB-10, DB-15, CR-02, CR-06, CR-10 |
| STB-084 | BLOQUEADO | **Parcial**: RLS e permissões testadas no banco de teste (diretora só lê; anon só vê as views; RPCs exigem esportes; nenhuma SECURITY DEFINER). O banco real não foi conferido | DB-14, CR-11 |
| STB-019 | BLOQUEADO | Continua bloqueado em produção (sem acesso). O roteiro de conferência está em `IMPLANTACAO-E-ROLLBACK.md` §1 | — |
| STB-074/076/116, P7 | ETAPA 03 | Sem mudança (ver "Fluxo das 22h") | — |

**Achados da revisão (corrigidos e retestados):**
- `set_manual_status` aceitava jogador sem nome (o DB-12 pegou);
- `create_session` descartava a quadra preferida de uma inscrição que caiu na fila por quadra ocupada (a revisão do diff pegou; DB-08 agora cobre).

## Fluxo das 22h (item 7)

- O fechamento das 22h e o retroativo continuam como na 01a.2: um `UPDATE` condicional por linha (`status` esperado), sem upsert, executado em cada computador do Esportes.
- Com as RPCs:
  - uma reordenação concorrente espera o encerramento e não ressuscita ninguém (DB-05 parte 3, CR-06);
  - uma promoção concorrente vence ou perde de forma limpa, e a 2ª passada existente de `_persistClosing` encerra o que foi promovido no último segundo.
- **Nenhuma correção adicional é necessária na 01b.**
- **Risco residual (ETAPA 03):**
  - uma inscrição feita depois que o computador já encerrou a fila (ex.: 22:00:30) fica na fila até o fechamento retroativo do dia seguinte, que usa o cache local (STB-116);
  - a solução prevista continua sendo `close_day` agendado via `pg_cron`, junto com a automação das aulas fixas.

## Testes executados (contagens reais)

| Suíte | Banco | Resultado | Onde |
|---|---|---|---|
| `tests/db/rpc-01b.test.mjs` (DB-01…15) | **PostgreSQL 16.15 real** | **15/15** | `evidencias/db-rpc-pg16.*` |
| `tests/db/client-rpc-01b.test.mjs` CR-01…11 (cliente real ↔ RPCs reais) | **PostgreSQL 16.15 real** | **11/11** | `evidencias/client-rpc-pg16.*` |
| `tests/db/client-rpc-01b.test.mjs` CF-01…03 (volta ao caminho anterior, ordem) | simulado | **3/3** | idem |
| `tests/stability/node/persistence-01a2-fixes.test.mjs` | simulado | **36/36** | `evidencias/node-persistence-mock.*` |
| `tests/stability/node/runner-exit.test.mjs` | — | **7/7** | `evidencias/runner-exit.log` |
| Suíte do Chrome, chave **desligada** (configuração publicada), com capturas | simulado | **94/94** (isolamento aprovado; 5 capturas; `admin.png` anexada) | `evidencias/chrome-flag-off/` |
| Suíte do Chrome, chave **ligada** e banco simulado **sem** as RPCs (rede de segurança da ativação) | simulado | **94/94** (cada aba faz 1 sondagem, recebe 42883 e volta ao caminho anterior) | `evidencias/chrome-flag-on/` |

O DB-15 (estresse) rodou 60 rodadas × 3 conexões: 0 deadlocks, 0 quadras duplicadas, 0 posições repetidas na fila e 0 sessões ativas sem jogadores.

O workflow `.github/workflows/stability.yml` (novo) repete as suítes no GitHub Actions, com o PostgreSQL **15 e 17**, as versões usadas pelo Supabase. O resultado fica registrado no PR.

## Hipóteses de compatibilidade com produção ainda NÃO comprovadas

- **H1.** O banco de produção corresponde ao `schema.sql` da master: `updated_at` + trigger, índice `sessions_court_active_unique`, `is_esportes()`, policies e grants. A conferência é a §1 do roteiro de implantação.
- **H2.** O PostgREST do Supabase:
  - chama as funções com os argumentos nomeados enviados pelo `supabase-js` (`jsonb` como objeto JSON e `uuid[]` como lista JSON);
  - responde `PGRST202` para função ausente;
  - recarrega o cache de esquema após a migração.

  O adaptador de teste reproduz esse contrato, mas não é o PostgREST.
- **H3.** Os privilégios padrão do Supabase não reconcedem `EXECUTE` a `anon`. A migração revoga explicitamente; a §3 confere.
- **H4.** O Realtime publica as mudanças feitas dentro das RPCs como publica as dos `UPDATE`s diretos (mesmas tabelas, mesma publicação).
- **H5.** O PostgREST devolve a `v_public_waitlist` na ordem do `ORDER BY` da view quando o cliente não pede ordem.
- **H6.** As versões 15/17 do PostgreSQL se comportam como a 16 (o CI cobre isso).
- **H7.** A troca de login real (GoTrue) não deixa uma requisição em voo com o JWT antigo depois do logout. O teste cobre a geração no cliente e a recusa no banco, não o GoTrue.

## Bloqueios registrados

- **Testes via PostgREST/Realtime reais:** sem Docker na sessão, e o download do binário do PostgREST foi negado. O próximo passo é um projeto Supabase de teste ou o `supabase start` local, com os mesmos casos DB/CR.
- **Aplicar e conferir as migrações em produção:** fora do escopo autorizado (exige decisão humana; o roteiro está pronto).

## Rastreabilidade

- Código testado: commit `ba0b6c8` (árvore de `js/`, `supabase/`, `tests/` idêntica à do PR; o commit seguinte só adiciona documentação, evidências e o workflow de CI).
- Reproduzir (Linux/macOS):

```bash
npm install --no-save --prefix /tmp/pgmod pg@8
export NODE_PATH=/tmp/pgmod/node_modules RQ_PG_URL=postgres://postgres@localhost:5432/postgres   # PostgreSQL LOCAL descartável
node tests/db/rpc-01b.test.mjs && node tests/db/client-rpc-01b.test.mjs
node tests/stability/node/persistence-01a2-fixes.test.mjs && node tests/stability/run-suite.mjs --screens
```

Os runners de `tests/db` recusam (código 5) um `RQ_PG_URL` que não seja local ou que contenha "supabase".
