-- Closed support conversations are final (user 2026-12-07, Zendesk messaging):
-- a resolved conversation becomes a read-only transcript and never reopens.
-- When the client asks again from a closed conversation, or answers a closed
-- conversation's email, a NEW conversation starts; follows_id links it back so
-- staff see the history ("Follows CHT-…").
--
-- Safe to apply before the backend deploy: the old backend never reads it.
-- Self-reference only (support_conversations is not embedded into itself), so
-- no existing PostgREST embed becomes ambiguous.

alter table public.support_conversations
  add column if not exists follows_id uuid;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'support_conversations_follows_id_fkey') then
    alter table public.support_conversations
      add constraint support_conversations_follows_id_fkey
      foreign key (follows_id) references public.support_conversations(conversation_id) on delete set null;
  end if;
end $$;

create index if not exists support_conversations_follows_idx
  on public.support_conversations (follows_id) where follows_id is not null;
