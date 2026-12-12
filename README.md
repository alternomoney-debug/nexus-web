# Nexus Chat (web)

The browser version of Nexus Chat. It's a plain static site: open `index.html` from any web host.
It uses the same Supabase project and accounts as the desktop app, so people on either one
can chat with each other, see who's online and DM friends.

- `config.js` holds the Supabase URL and publishable key (safe to be public; the database rules protect the chats).
- `vendor/supabase.js` is supabase-js 2.120.0 (MIT license, in `vendor/supabase-LICENSE`).
- `CNAME` tells GitHub Pages to serve the site at chat.raddwastaken.art.

Not built yet: screen sharing and voice.
