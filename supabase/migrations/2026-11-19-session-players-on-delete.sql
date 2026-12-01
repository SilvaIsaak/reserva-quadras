-- ============================================================
-- Migração 2026-11-19 — excluir título de sócio que já jogou
-- Origem: docs/auditoria-2026-11-19.md, achado A-2. Adiada da 01a.2 para a 01b.
--
-- session_players.member_id referenciava members(id) sem ON DELETE, então
-- excluir um título que aparece em qualquer sessão (inclusive no histórico)
-- falhava com violação de FK (23503). O nome do jogador continua preservado
-- em session_players.name_snapshot / title_snapshot, então basta soltar o
-- vínculo.
--
-- Aplicar UMA vez no SQL Editor do Supabase. Não apaga dados. Idempotente:
-- rodar de novo recria a mesma constraint.
-- Reversão: supabase/migrations/rollback/2026-11-19-session-players-on-delete.down.sql
-- ============================================================

begin;

alter table public.session_players
  drop constraint if exists session_players_member_id_fkey;

alter table public.session_players
  add constraint session_players_member_id_fkey
  foreign key (member_id) references public.members(id) on delete set null;

commit;
