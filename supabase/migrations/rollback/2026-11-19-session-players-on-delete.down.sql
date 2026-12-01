-- Reversão da migração 2026-11-19. ATENÇÃO: só funciona se nenhum título foi
-- excluído depois da migração deixando member_id órfão — as linhas com
-- member_id nulo continuam válidas (a FK aceita null), então a reversão em si
-- não falha; ela só volta a impedir a exclusão de títulos com jogos.
begin;
alter table public.session_players drop constraint if exists session_players_member_id_fkey;
alter table public.session_players
  add constraint session_players_member_id_fkey foreign key (member_id) references public.members(id);
commit;
