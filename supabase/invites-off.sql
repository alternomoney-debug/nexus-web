-- Nexus Chat: turn invite codes off.
-- Anyone who makes an account (username or Discord) gets in right away,
-- and anyone stuck on the invite code screen is let in now.
-- Spam limits, bans and timeouts all stay on.

alter table public.profiles alter column approved set default true;
update public.profiles set approved = true where approved = false;

select 'invite codes off' as done;
