-- ============================================================
-- Migração 2026-12-01 — ETAPA 01b: movimentações de sessão transacionais
-- (STB-006, 009, 020, 109, 110, 112, 113, 121, 125)
--
-- Cria uma RPC por operação de negócio. Cada uma roda numa transação, trava
-- as linhas envolvidas, confere o estado esperado e é idempotente quando
-- repetida com os mesmos argumentos.
--
-- Contrato comum: todas devolvem jsonb
--   { "status": "applied" | "already" | "conflict" | "mismatch",
--     "reason": text|null, "row": sessão|null, "rows": [sessões]|null, ... }
--   applied  → a mudança foi gravada agora;
--   already  → a mesma mudança já estava gravada (repetição segura);
--   conflict → o estado esperado não vale mais; NADA foi gravado;
--   mismatch → (create_session) o id já existe com outra composição; nada gravado.
-- Erros de permissão (42501) e de entrada (22023) abortam com exceção.
--
-- Segurança: SECURITY INVOKER (padrão do projeto) — o RLS continua valendo.
-- Além disso cada função recusa quem não é 'esportes' (42501) antes de tocar
-- em qualquer linha. EXECUTE só para `authenticated` (revogado de PUBLIC/anon).
--
-- Ordem global de travas (evita deadlock entre as funções):
--   1. trava consultiva da fila (pg_advisory_xact_lock 726011201);
--   2. linhas de courts, em ordem de id;
--   3. linhas de sessions, em ordem de id.
--
-- Ordem determinística da fila (STB-112), igual no Admin e na TV:
--   queue_position (nulos por último), created_at, id.
--
-- Compatibilidade: não altera tabelas nem colunas. O app publicado antes
-- desta migração continua funcionando (não chama estas funções); o app da
-- 01b detecta a ausência delas (PGRST202) e usa o caminho anterior.
-- Aplicar no SQL Editor DEPOIS de 2026-11-19-session-players-on-delete.sql.
-- Reversão: supabase/migrations/rollback/2026-12-01-etapa01b-rpcs-transacionais.down.sql
-- ============================================================

begin;

-- ------------------------------------------------------------
-- utilitários internos
-- ------------------------------------------------------------
create or replace function public._rq_require_esportes()
returns void
language plpgsql stable
set search_path = public, pg_temp
as $$
begin
  if not coalesce(public.is_esportes(), false) then
    raise exception 'operação permitida só ao perfil esportes' using errcode = '42501';
  end if;
end;
$$;

-- Jogadores de uma sessão no formato canônico de comparação.
create or replace function public._rq_players_of(p_session uuid)
returns jsonb
language sql stable
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(jsonb_build_array(sp.position, sp.name_snapshot, coalesce(sp.title_snapshot, ''))
                            order by sp.position, sp.name_snapshot), '[]'::jsonb)
  from public.session_players sp where sp.session_id = p_session;
$$;

-- Normaliza a lista de jogadores recebida do cliente (valida e põe no formato canônico).
create or replace function public._rq_players_canon(p_players jsonb)
returns jsonb
language plpgsql immutable
set search_path = public, pg_temp
as $$
declare v jsonb := '[]'::jsonb; e jsonb; i int := 0;
begin
  if p_players is null then return v; end if;
  if jsonb_typeof(p_players) <> 'array' then
    raise exception 'p_players deve ser uma lista' using errcode = '22023';
  end if;
  for e in select x from jsonb_array_elements(p_players) as x loop
    if coalesce(btrim(e->>'name_snapshot'), '') = '' then
      raise exception 'jogador sem nome na posição %', i using errcode = '22023';
    end if;
    v := v || jsonb_build_array(jsonb_build_array(coalesce((e->>'position')::int, i), e->>'name_snapshot', coalesce(e->>'title_snapshot', '')));
    i := i + 1;
  end loop;
  select coalesce(jsonb_agg(x order by (x->>0)::int, x->>1), '[]'::jsonb) into v from jsonb_array_elements(v) as x;
  return v;
end;
$$;

create or replace function public._rq_waitlist_rows()
returns jsonb
language sql stable
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(to_jsonb(s) order by s.queue_position nulls last, s.created_at, s.id), '[]'::jsonb)
  from public.sessions s where s.status = 'waitlist';
$$;

-- Renumera a fila 0..n-1 na ordem determinística, opcionalmente com uma
-- sessão forçada na frente. Supõe a trava da fila já obtida.
create or replace function public._rq_renumber_waitlist(p_first uuid default null)
returns void
language plpgsql
set search_path = public, pg_temp
as $$
begin
  perform public._rq_require_esportes();
  perform 1 from public.sessions where status = 'waitlist' order by id for update;
  with ranked as (
    select s.id, (row_number() over (order by (s.id is distinct from p_first), s.queue_position nulls last, s.created_at, s.id) - 1)::int as pos
    from public.sessions s where s.status = 'waitlist'
  )
  update public.sessions s set queue_position = r.pos
  from ranked r where s.id = r.id and s.queue_position is distinct from r.pos;
end;
$$;

-- ------------------------------------------------------------
-- reorder_waitlist(p_ids) — STB-009/112/113
-- Grava a ordem pedida numa transação. Só reposiciona quem AINDA está na
-- fila; nunca muda status. Ids que saíram da fila são ignorados (`left`).
-- Grupos na fila que não vieram na lista (inscritos em outro computador)
-- vão para o fim, na ordem determinística (`arrived`).
-- ------------------------------------------------------------
create or replace function public.reorder_waitlist(p_ids uuid[])
returns jsonb
language plpgsql
set search_path = public, pg_temp
as $$
declare v_left jsonb; v_arrived jsonb;
begin
  perform public._rq_require_esportes();
  perform pg_advisory_xact_lock(726011201);
  perform 1 from public.sessions where status = 'waitlist' order by id for update;

  with req as (
    select distinct on (u.id) u.id, u.ord
    from unnest(coalesce(p_ids, '{}'::uuid[])) with ordinality as u(id, ord)
    where u.id is not null
    order by u.id, u.ord
  ), cur as (
    select s.id, r.ord, s.queue_position, s.created_at
    from public.sessions s left join req r on r.id = s.id
    where s.status = 'waitlist'
  ), ranked as (
    select c.id, (row_number() over (order by (c.ord is null), c.ord, c.queue_position nulls last, c.created_at, c.id) - 1)::int as pos
    from cur c
  )
  update public.sessions s set queue_position = r.pos
  from ranked r where s.id = r.id and s.queue_position is distinct from r.pos;

  select coalesce(jsonb_agg(u.id order by u.ord), '[]'::jsonb) into v_left
  from unnest(coalesce(p_ids, '{}'::uuid[])) with ordinality as u(id, ord)
  where u.id is not null and not exists (select 1 from public.sessions s where s.id = u.id and s.status = 'waitlist');

  select coalesce(jsonb_agg(s.id order by s.queue_position), '[]'::jsonb) into v_arrived
  from public.sessions s where s.status = 'waitlist' and not (s.id = any (coalesce(p_ids, '{}'::uuid[])));

  return jsonb_build_object('status', 'applied', 'reason', null, 'rows', public._rq_waitlist_rows(),
                            'left', v_left, 'arrived', v_arrived);
end;
$$;

-- ------------------------------------------------------------
-- promote_to_court(p_session, p_court, p_patch, p_expected_status) — STB-006/020
-- Move um grupo da fila para uma quadra livre. p_patch aceita só
-- start_time, end_time, registration_time, promoted_from (os horários
-- continuam calculados no cliente, como hoje); chave ausente = coluna intacta.
-- ------------------------------------------------------------
create or replace function public.promote_to_court(p_session uuid, p_court uuid, p_patch jsonb default '{}'::jsonb,
                                                   p_expected_status text default 'waitlist')
returns jsonb
language plpgsql
set search_path = public, pg_temp
as $$
declare s public.sessions; p jsonb := coalesce(p_patch, '{}'::jsonb);
begin
  perform public._rq_require_esportes();
  if p_session is null or p_court is null then
    raise exception 'sessão e quadra são obrigatórias' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(726011201);
  perform 1 from public.courts where id = p_court for update;
  if not found then return jsonb_build_object('status', 'conflict', 'reason', 'court_missing', 'row', null); end if;
  select * into s from public.sessions where id = p_session for update;
  if not found then return jsonb_build_object('status', 'conflict', 'reason', 'missing', 'row', null); end if;
  if s.status = 'court' and s.court_id = p_court then
    return jsonb_build_object('status', 'already', 'reason', null, 'row', to_jsonb(s));
  end if;
  if s.status is distinct from coalesce(p_expected_status, 'waitlist') then
    return jsonb_build_object('status', 'conflict', 'reason', 'status', 'row', to_jsonb(s));
  end if;
  if exists (select 1 from public.sessions o where o.status = 'court' and o.court_id = p_court and o.id <> p_session) then
    return jsonb_build_object('status', 'conflict', 'reason', 'court_occupied', 'row', to_jsonb(s));
  end if;
  begin
    update public.sessions set
      status = 'court', court_id = p_court,
      start_time        = case when p ? 'start_time'        then p->>'start_time'        else start_time end,
      end_time          = case when p ? 'end_time'          then p->>'end_time'          else end_time end,
      registration_time = case when p ? 'registration_time' then p->>'registration_time' else registration_time end,
      promoted_from     = case when p ? 'promoted_from'     then p->>'promoted_from'     else promoted_from end
    where id = p_session
    returning * into s;
  exception when unique_violation then
    -- outro escritor (fora destas funções) ocupou a quadra no mesmo instante
    return jsonb_build_object('status', 'conflict', 'reason', 'court_occupied', 'row', null);
  end;
  return jsonb_build_object('status', 'applied', 'reason', null, 'row', to_jsonb(s));
end;
$$;

-- ------------------------------------------------------------
-- create_session(p_id, p_row, p_players) — STB-109/110/112
-- Sessão + jogadores numa transação. p_id vem do cliente: repetir com o
-- mesmo id devolve 'already' se os jogadores são EXATAMENTE os mesmos
-- (posição, nome, título) e 'mismatch' se não são — nunca cria outra linha
-- nem confirma uma composição divergente. Status permitido: court|waitlist.
-- Na fila, queue_position é atribuído pelo servidor (fim da fila), sob a
-- trava da fila: duas inscrições simultâneas nunca empatam (STB-112).
-- court_id na fila é a quadra pedida (quadra ocupada → fila), como no
-- caminho anterior; o índice único só vale para status 'court'.
-- ------------------------------------------------------------
create or replace function public.create_session(p_id uuid, p_row jsonb, p_players jsonb default '[]'::jsonb)
returns jsonb
language plpgsql
set search_path = public, pg_temp
as $$
declare
  r public.sessions;
  s public.sessions;
  v_status text := p_row->>'status';
  v_canon jsonb;
  v_pos int;
begin
  perform public._rq_require_esportes();
  if p_id is null or p_row is null then
    raise exception 'id e dados da sessão são obrigatórios' using errcode = '22023';
  end if;
  if v_status is null or v_status not in ('court', 'waitlist') then
    raise exception 'status inválido para criação: %', v_status using errcode = '22023';
  end if;
  v_canon := public._rq_players_canon(p_players);
  r := jsonb_populate_record(null::public.sessions, p_row);

  if v_status = 'waitlist' then
    perform pg_advisory_xact_lock(726011201);
  else
    if r.court_id is null then
      raise exception 'sessão em quadra sem court_id' using errcode = '22023';
    end if;
    perform 1 from public.courts where id = r.court_id for update;
    if not found then return jsonb_build_object('status', 'conflict', 'reason', 'court_missing', 'row', null); end if;
  end if;

  -- Repetição: o id já existe (tentativa anterior chegou ao banco).
  select * into s from public.sessions where id = p_id;
  if found then
    if public._rq_players_of(p_id) = v_canon then
      return jsonb_build_object('status', 'already', 'reason', null, 'row', to_jsonb(s));
    end if;
    return jsonb_build_object('status', 'mismatch', 'reason', 'players', 'row', to_jsonb(s));
  end if;

  if v_status = 'court' and exists (select 1 from public.sessions o where o.status = 'court' and o.court_id = r.court_id) then
    return jsonb_build_object('status', 'conflict', 'reason', 'court_occupied', 'row', null);
  end if;

  if v_status = 'waitlist' then
    select coalesce(max(queue_position) + 1, 0) into v_pos from public.sessions where status = 'waitlist';
  else
    v_pos := r.queue_position;
  end if;

  begin
    insert into public.sessions (id, status, court_id, type, activity, start_time, end_time, registration_time,
                                 registration_date, observation, repeat, promoted_from, queue_position)
    values (p_id, v_status, r.court_id, r.type, r.activity,
            r.start_time, r.end_time, r.registration_time, r.registration_date, r.observation,
            coalesce(r.repeat, false), r.promoted_from, v_pos)
    on conflict (id) do nothing
    returning * into s;
  exception when unique_violation then
    return jsonb_build_object('status', 'conflict', 'reason', 'court_occupied', 'row', null);
  end;
  if not found then
    -- inserção concorrente com o mesmo id venceu: compara como repetição
    select * into s from public.sessions where id = p_id;
    if public._rq_players_of(p_id) = v_canon then
      return jsonb_build_object('status', 'already', 'reason', null, 'row', to_jsonb(s));
    end if;
    return jsonb_build_object('status', 'mismatch', 'reason', 'players', 'row', to_jsonb(s));
  end if;

  -- member_id inexistente (título excluído) vira null: o nome e o título
  -- seguem em name_snapshot/title_snapshot, sem abortar a inscrição.
  insert into public.session_players (session_id, name_snapshot, title_snapshot, member_id, position)
  select p_id, e->>'name_snapshot', nullif(e->>'title_snapshot', ''),
         (select m.id from public.members m where m.id = nullif(e->>'member_id', '')::uuid),
         coalesce((e->>'position')::int, (o - 1)::int)
  from jsonb_array_elements(coalesce(p_players, '[]'::jsonb)) with ordinality as x(e, o);

  return jsonb_build_object('status', 'applied', 'reason', null, 'row', to_jsonb(s));
end;
$$;

-- ------------------------------------------------------------
-- swap_courts(p_a, p_court_a, p_b, p_court_b) — STB-020/125
-- Troca dois jogos de quadra numa transação: A (em court_a) ↔ B (em court_b).
-- ------------------------------------------------------------
create or replace function public.swap_courts(p_a uuid, p_court_a uuid, p_b uuid, p_court_b uuid)
returns jsonb
language plpgsql
set search_path = public, pg_temp
as $$
declare a public.sessions; b public.sessions;
begin
  perform public._rq_require_esportes();
  if p_a is null or p_b is null or p_court_a is null or p_court_b is null or p_a = p_b or p_court_a = p_court_b then
    raise exception 'troca inválida' using errcode = '22023';
  end if;
  perform 1 from public.courts where id in (p_court_a, p_court_b) order by id for update;
  perform 1 from public.sessions where id in (p_a, p_b) order by id for update;
  select * into a from public.sessions where id = p_a;
  select * into b from public.sessions where id = p_b;
  if a.id is null or b.id is null then
    return jsonb_build_object('status', 'conflict', 'reason', 'missing', 'rows', jsonb_build_array(to_jsonb(a), to_jsonb(b)));
  end if;
  if a.status = 'court' and a.court_id = p_court_b and b.status = 'court' and b.court_id = p_court_a then
    return jsonb_build_object('status', 'already', 'reason', null, 'rows', jsonb_build_array(to_jsonb(a), to_jsonb(b)));
  end if;
  if not (a.status = 'court' and a.court_id = p_court_a and b.status = 'court' and b.court_id = p_court_b) then
    return jsonb_build_object('status', 'conflict', 'reason', 'status', 'rows', jsonb_build_array(to_jsonb(a), to_jsonb(b)));
  end if;
  update public.sessions set court_id = null where id = p_a;
  update public.sessions set court_id = p_court_a where id = p_b returning * into b;
  update public.sessions set court_id = p_court_b where id = p_a returning * into a;
  return jsonb_build_object('status', 'applied', 'reason', null, 'rows', jsonb_build_array(to_jsonb(a), to_jsonb(b)));
end;
$$;

-- ------------------------------------------------------------
-- set_manual_status(p_court, p_expected_existing, p_archive, p_new_id, p_new_row, p_players)
-- Status manual (bloqueio/chuva/torneio/aula): arquiva a sessão ativa da
-- quadra (se houver) e cria a nova, numa transação. p_expected_existing é a
-- sessão que a tela viu na quadra (null = quadra livre); se mudou, conflito.
-- p_archive: colunas de histórico (history_date, weekday, end_time,
-- play_duration_min, wait_duration_min, encerrado_por).
-- ------------------------------------------------------------
create or replace function public.set_manual_status(p_court uuid, p_expected_existing uuid, p_archive jsonb,
                                                    p_new_id uuid, p_new_row jsonb, p_players jsonb default '[]'::jsonb)
returns jsonb
language plpgsql
set search_path = public, pg_temp
as $$
declare cur public.sessions; n public.sessions; r public.sessions; arch public.sessions; v_archived jsonb := null;
begin
  perform public._rq_require_esportes();
  if p_court is null or p_new_id is null or p_new_row is null then
    raise exception 'quadra, id e dados do status são obrigatórios' using errcode = '22023';
  end if;
  perform public._rq_players_canon(p_players); -- valida antes de tocar em qualquer linha
  r := jsonb_populate_record(null::public.sessions, p_new_row);
  perform 1 from public.courts where id = p_court for update;
  if not found then return jsonb_build_object('status', 'conflict', 'reason', 'court_missing'); end if;

  select * into n from public.sessions where id = p_new_id;
  if found then
    if n.status = 'court' and n.court_id = p_court and n.type is not distinct from r.type
       and public._rq_players_of(p_new_id) = public._rq_players_canon(p_players) then
      return jsonb_build_object('status', 'already', 'reason', null, 'row', to_jsonb(n));
    end if;
    return jsonb_build_object('status', 'mismatch', 'reason', 'id', 'row', to_jsonb(n));
  end if;

  select * into cur from public.sessions where status = 'court' and court_id = p_court for update;
  if (cur.id) is distinct from p_expected_existing then
    return jsonb_build_object('status', 'conflict', 'reason', 'court_changed', 'row', to_jsonb(cur));
  end if;
  if cur.id is not null then
    arch := jsonb_populate_record(null::public.sessions, coalesce(p_archive, '{}'::jsonb));
    update public.sessions set status = 'history',
      history_date = arch.history_date, weekday = arch.weekday, end_time = arch.end_time,
      play_duration_min = arch.play_duration_min, wait_duration_min = arch.wait_duration_min,
      encerrado_por = arch.encerrado_por
    where id = cur.id returning * into cur;
    v_archived := to_jsonb(cur);
  end if;

  insert into public.sessions (id, status, court_id, type, activity, start_time, end_time, registration_time,
                               registration_date, observation, repeat)
  values (p_new_id, 'court', p_court, r.type, r.activity, r.start_time, r.end_time, r.registration_time,
          r.registration_date, r.observation, coalesce(r.repeat, false))
  returning * into n;
  insert into public.session_players (session_id, name_snapshot, title_snapshot, member_id, position)
  select p_new_id, e->>'name_snapshot', nullif(e->>'title_snapshot', ''), null, coalesce((e->>'position')::int, (o - 1)::int)
  from jsonb_array_elements(coalesce(p_players, '[]'::jsonb)) with ordinality as x(e, o);

  return jsonb_build_object('status', 'applied', 'reason', null, 'row', to_jsonb(n), 'archived', v_archived);
end;
$$;

-- ------------------------------------------------------------
-- revert_session(p_id, p_target, p_court, p_patch) — reversão do histórico
-- p_target = 'court'   → volta para p_court (precisa estar livre);
-- p_target = 'waitlist'→ volta para a FRENTE da fila e a fila é renumerada
--                        na mesma transação (p_patch.registration_time).
-- Só reverte quem AINDA está em 'history'.
-- ------------------------------------------------------------
create or replace function public.revert_session(p_id uuid, p_target text, p_court uuid default null,
                                                 p_patch jsonb default '{}'::jsonb)
returns jsonb
language plpgsql
set search_path = public, pg_temp
as $$
declare s public.sessions; p jsonb := coalesce(p_patch, '{}'::jsonb);
begin
  perform public._rq_require_esportes();
  if p_id is null or p_target not in ('court', 'waitlist') or (p_target = 'court' and p_court is null) then
    raise exception 'reversão inválida' using errcode = '22023';
  end if;
  if p_target = 'waitlist' then
    perform pg_advisory_xact_lock(726011201);
  else
    perform 1 from public.courts where id = p_court for update;
    if not found then return jsonb_build_object('status', 'conflict', 'reason', 'court_missing'); end if;
  end if;
  select * into s from public.sessions where id = p_id for update;
  if not found then return jsonb_build_object('status', 'conflict', 'reason', 'missing', 'row', null); end if;

  if p_target = 'court' then
    if s.status = 'court' and s.court_id = p_court then
      return jsonb_build_object('status', 'already', 'reason', null, 'row', to_jsonb(s));
    end if;
    if s.status <> 'history' then
      return jsonb_build_object('status', 'conflict', 'reason', 'status', 'row', to_jsonb(s));
    end if;
    if exists (select 1 from public.sessions o where o.status = 'court' and o.court_id = p_court) then
      return jsonb_build_object('status', 'conflict', 'reason', 'court_occupied', 'row', to_jsonb(s));
    end if;
    begin
      update public.sessions set status = 'court', court_id = p_court where id = p_id returning * into s;
    exception when unique_violation then
      return jsonb_build_object('status', 'conflict', 'reason', 'court_occupied', 'row', null);
    end;
    return jsonb_build_object('status', 'applied', 'reason', null, 'row', to_jsonb(s));
  end if;

  if s.status = 'waitlist' then
    return jsonb_build_object('status', 'already', 'reason', null, 'row', to_jsonb(s), 'rows', public._rq_waitlist_rows());
  end if;
  if s.status <> 'history' then
    return jsonb_build_object('status', 'conflict', 'reason', 'status', 'row', to_jsonb(s));
  end if;
  update public.sessions set status = 'waitlist', start_time = null, queue_position = -1,
    registration_time = case when p ? 'registration_time' then p->>'registration_time' else registration_time end
  where id = p_id;
  perform public._rq_renumber_waitlist(p_id);
  select * into s from public.sessions where id = p_id;
  return jsonb_build_object('status', 'applied', 'reason', null, 'row', to_jsonb(s), 'rows', public._rq_waitlist_rows());
end;
$$;

-- ------------------------------------------------------------
-- TV: mesma ordem determinística do Admin (STB-112). Colunas inalteradas.
-- ------------------------------------------------------------
create or replace view public.v_public_waitlist as
select
  s.id as session_id,
  s.registration_time,
  s.activity,
  (select count(*) from public.session_players sp where sp.session_id = s.id) as player_count
from public.sessions s
where s.status = 'waitlist'
order by s.queue_position nulls last, s.created_at, s.id;
grant select on public.v_public_waitlist to anon;

-- ------------------------------------------------------------
-- Permissões: só authenticated executa; o corpo ainda exige 'esportes'.
-- ------------------------------------------------------------
revoke all on function public._rq_require_esportes() from public, anon;
revoke all on function public._rq_players_of(uuid) from public, anon;
revoke all on function public._rq_players_canon(jsonb) from public, anon;
revoke all on function public._rq_waitlist_rows() from public, anon;
revoke all on function public._rq_renumber_waitlist(uuid) from public, anon;
revoke all on function public.reorder_waitlist(uuid[]) from public, anon;
revoke all on function public.promote_to_court(uuid, uuid, jsonb, text) from public, anon;
revoke all on function public.create_session(uuid, jsonb, jsonb) from public, anon;
revoke all on function public.swap_courts(uuid, uuid, uuid, uuid) from public, anon;
revoke all on function public.set_manual_status(uuid, uuid, jsonb, uuid, jsonb, jsonb) from public, anon;
revoke all on function public.revert_session(uuid, text, uuid, jsonb) from public, anon;

grant execute on function public._rq_require_esportes() to authenticated;
grant execute on function public._rq_players_of(uuid) to authenticated;
grant execute on function public._rq_players_canon(jsonb) to authenticated;
grant execute on function public._rq_waitlist_rows() to authenticated;
grant execute on function public._rq_renumber_waitlist(uuid) to authenticated;
grant execute on function public.reorder_waitlist(uuid[]) to authenticated;
grant execute on function public.promote_to_court(uuid, uuid, jsonb, text) to authenticated;
grant execute on function public.create_session(uuid, jsonb, jsonb) to authenticated;
grant execute on function public.swap_courts(uuid, uuid, uuid, uuid) to authenticated;
grant execute on function public.set_manual_status(uuid, uuid, jsonb, uuid, jsonb, jsonb) to authenticated;
grant execute on function public.revert_session(uuid, text, uuid, jsonb) to authenticated;

commit;

-- PostgREST recarrega o cache de esquema (no Supabase também há gatilho automático).
notify pgrst, 'reload schema';
