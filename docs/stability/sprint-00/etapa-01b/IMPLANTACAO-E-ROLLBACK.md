# ETAPA 01b — Implantação, validação pós-deploy e reversão

Estado em 01/12/2026: **nenhuma migração foi aplicada em produção.** As duas migrações foram validadas só num PostgreSQL 16 local isolado (ver `RELATORIO-01B.md`).

## O que existe e em que ordem entra

| Ordem | Entrega | Efeito em produção | Depende de |
|---|---|---|---|
| 1 | PR da 01b (código com `RPC01B_ENABLED = false`) | Nenhuma mudança de comportamento, exceto a fila do Admin com desempate determinístico (STB-112). Os arquivos SQL entram no repositório, mas não rodam sozinhos. | — |
| 2 | Migração `2026-11-19-session-players-on-delete.sql` | Excluir título com jogos passa a funcionar (`member_id` vira `null`) | Backup |
| 3 | Migração `2026-12-01-etapa01b-rpcs-transacionais.sql` | Cria as 6 RPCs e muda a ordem da view da TV (mesmas colunas) | 2 |
| 4 | PR de ativação (`RPC01B_ENABLED = true`) | O app passa a usar as RPCs; se alguma faltar, volta sozinho ao caminho da 01a.2 | 3 validada |

**Não inverta 3 e 4.** O app ligado sem as funções continua funcionando (volta ao caminho anterior após uma tentativa por aba), mas isso só existe como rede de segurança.

## Passo a passo

### 0. Antes de começar

- Horário de baixo movimento (as 22h e as aulas fixas rodam nos computadores do Esportes; evite 21:45–22:15).
- Backup: Supabase → Database → Backups (ou `pg_dump` do projeto). Anote o horário.
- Confirme que está no projeto de produção certo: o `SUPABASE_URL` de `js/config.js`.

### 1. Conferência do banco real (somente leitura)

Rode no SQL Editor. Todas as respostas precisam bater com o esperado; se alguma divergir, **pare** e registre (as hipóteses H1–H3 do relatório dependem disso).

```sql
-- H1a: colunas de sessions usadas pelas RPCs e pelo cliente
select column_name, data_type from information_schema.columns
where table_schema='public' and table_name='sessions'
  and column_name in ('updated_at','created_at','queue_position','court_id','status') order by 1;
-- esperado: 5 linhas (court_id uuid, created_at/updated_at timestamptz, queue_position integer, status text)

-- H1b: trigger de versão e índice único
select tgname from pg_trigger where tgrelid='public.sessions'::regclass and not tgisinternal;      -- sessions_set_updated_at
select indexname from pg_indexes where tablename='sessions' and indexname='sessions_court_active_unique'; -- 1 linha

-- H1c: helpers de RLS e perfis
select proname from pg_proc where pronamespace='public'::regnamespace and proname in ('is_staff','is_esportes');  -- 2 linhas
select role, count(*) from public.profiles group by role;  -- esportes ≥ 1, diretora ≥ 0

-- H1d: FK atual (antes da migração 2)
select confdeltype from pg_constraint where conname='session_players_member_id_fkey';  -- 'a' (no action) hoje

-- H1e: nenhuma função com o mesmo nome já existe
select proname from pg_proc where pronamespace='public'::regnamespace
  and proname in ('reorder_waitlist','promote_to_court','create_session','swap_courts','set_manual_status','revert_session'); -- 0 linhas

-- H1f: integridade atual (deve ser 0 antes; se não for, corrija antes de seguir)
select court_id, count(*) from sessions where status='court' and court_id is not null group by 1 having count(*)>1;
```

### 2. Migração da FK

Cole e rode `supabase/migrations/2026-11-19-session-players-on-delete.sql` inteiro. Depois:

```sql
select confdeltype from pg_constraint where conname='session_players_member_id_fkey';  -- 'n'
select count(*) from session_players;  -- igual ao de antes
```

### 3. Migração das RPCs

Cole e rode `supabase/migrations/2026-12-01-etapa01b-rpcs-transacionais.sql` inteiro (tem `begin/commit`; falhando, nada fica pela metade). Depois:

```sql
-- 6 RPCs + 5 utilitários, nenhuma SECURITY DEFINER, nenhuma executável por anon
select p.proname, p.prosecdef, has_function_privilege('anon', p.oid, 'execute') anon_exec,
       has_function_privilege('authenticated', p.oid, 'execute') auth_exec
from pg_proc p where p.pronamespace='public'::regnamespace
  and (p.proname like '\_rq\_%' or p.proname in ('reorder_waitlist','promote_to_court','create_session','swap_courts','set_manual_status','revert_session'))
order by 1;   -- 11 linhas; prosecdef=false; anon_exec=false; auth_exec=true

-- a TV continua com as mesmas colunas
select * from v_public_waitlist limit 3;

-- sem efeito colateral nos dados
select status, count(*) from sessions group by 1;  -- igual ao de antes
```

Confira também em Database → Functions que as funções aparecem. Se o app (ainda com a chave desligada) for usado nesse meio-tempo, nada muda para ele.

### 4. Ativação

1. Faça o merge do PR de ativação. Ele muda **só** `RPC01B_ENABLED` para `true` (e `supabase/schema.sql`, para documentar o estado novo).
2. Aguarde o Vercel publicar e recarregue as abas dos computadores do Esportes, da Diretoria e da TV. Uma aba antiga continua no caminho da 01a.2 até ser recarregada; isso é compatível.
3. Validação no app (com um grupo fictício, removido depois):
   - inscreva um grupo na fila → aparece com a posição certa nos dois computadores e na TV;
   - arraste para reordenar → a ordem é a mesma no Admin dos dois computadores e na TV;
   - mova para uma quadra livre → um único aviso de sucesso;
   - libere a quadra e remova o grupo de teste.
4. No console do navegador (F12) **não** pode aparecer `[01b] … não existe no banco`. Se aparecer, a migração 3 não está visível para o PostgREST: rode `notify pgrst, 'reload schema';` e recarregue.
5. Conferência no banco:

```sql
select status, count(*) from sessions group by 1;
select court_id, count(*) from sessions where status='court' and court_id is not null group by 1 having count(*)>1;  -- 0 linhas
select queue_position, count(*) from sessions where status='waitlist' group by 1 having count(*)>1;                  -- 0 linhas
```

## Reversão

| Situação | Ação | Dados |
|---|---|---|
| Problema depois da ativação (passo 4) | Reverter o PR de ativação (`git revert` + push, ou "Instant Rollback" do Vercel para o deploy anterior). O app volta ao caminho da 01a.2 e ignora as funções. | Nenhuma reversão necessária: as RPCs gravam as mesmas colunas que o caminho antigo. |
| Problema nas funções (passo 3) | Primeiro garanta o app com a chave desligada (ou confie na volta automática). Depois rode `supabase/migrations/rollback/2026-12-01-etapa01b-rpcs-transacionais.down.sql`. | Não apaga dados. A view da TV volta à ordem antiga. |
| Problema na FK (passo 2) | `supabase/migrations/rollback/2026-11-19-session-players-on-delete.down.sql` | Linhas com `member_id` já anulado continuam com `null` (o nome e o título seguem em `name_snapshot`/`title_snapshot`). Não há como religar automaticamente. |
| Código da 01b (passo 1) | `git revert <merge>` sem force push | Nenhum. |

## O que esta implantação não muda

- O fechamento das 22h e o fechamento retroativo continuam no cliente (UPDATE condicional por linha da 01a.2). `pg_cron`, `close_day` e a automação de aulas fixas continuam na ETAPA 03.
- Sócios, configurações e quadras continuam com os helpers atuais (ETAPA 02).
