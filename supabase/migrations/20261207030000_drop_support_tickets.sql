-- Remove support tickets (user decision 2026-12-07: "remove the ticketing";
-- conversations are the only support channel, resolved ones are transcripts).
--
-- ORDER: apply only AFTER the backend without ticket code is deployed. The old
-- backend reads support_tickets for the staff dashboard and the inbound email
-- webhook, and would fail once the tables are gone.
--
-- BACKUP FIRST: node scripts/backup-support-tickets.mjs (writes backups/).
-- On 2026-12-07 production had 2 tickets, 0 replies, 1 conversation linked to a
-- ticket and 14 ticket notifications.
--
-- Drops: support_conversations.ticket_id (the old "Turn into ticket" link) and
-- its FK, support_ticket_replies, support_tickets (its ticket_number sequence
-- and live_signal triggers go with it), and the bell notifications that point
-- at tickets (support.ticket_*), whose links would lead nowhere.

alter table public.support_conversations drop constraint if exists support_conversations_ticket_id_fkey;
alter table public.support_conversations drop column if exists ticket_id;

drop table if exists public.support_ticket_replies;
drop table if exists public.support_tickets;

delete from public.notifications where type like 'support.ticket\_%';
