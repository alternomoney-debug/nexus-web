-- Nexus Chat: turn invite codes back on.
-- New accounts wait at the invite code screen until they enter a code.
-- People already in stay in. Also set invites: true in config.js.

alter table public.profiles alter column approved set default false;

select 'invite codes on' as done;
