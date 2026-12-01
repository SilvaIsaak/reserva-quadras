-- Reversão da migração 2026-12-01 (ETAPA 01b). Não apaga dados: só remove as
-- funções e devolve a ordem anterior da view da TV.
-- ANTES de rodar: publique a versão do app sem as chamadas RPC OU confirme que
-- o app da 01b está no ar (ele detecta a ausência das funções e volta ao
-- caminho anterior — ver js/supabase/persistence.js, _rpc01b).
begin;
drop function if exists public.revert_session(uuid, text, uuid, jsonb);
drop function if exists public.set_manual_status(uuid, uuid, jsonb, uuid, jsonb, jsonb);
drop function if exists public.swap_courts(uuid, uuid, uuid, uuid);
drop function if exists public.create_session(uuid, jsonb, jsonb);
drop function if exists public.promote_to_court(uuid, uuid, jsonb, text);
drop function if exists public.reorder_waitlist(uuid[]);
drop function if exists public._rq_renumber_waitlist(uuid);
drop function if exists public._rq_waitlist_rows();
drop function if exists public._rq_players_canon(jsonb);
drop function if exists public._rq_players_of(uuid);
drop function if exists public._rq_require_esportes();
create or replace view public.v_public_waitlist as
select s.id as session_id, s.registration_time, s.activity,
  (select count(*) from public.session_players sp where sp.session_id = s.id) as player_count
from public.sessions s
where s.status = 'waitlist'
order by coalesce(s.queue_position, 999999), s.registration_time;
grant select on public.v_public_waitlist to anon;
commit;
notify pgrst, 'reload schema';
