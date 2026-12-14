// Supabase project for Nexus Chat. The publishable key is meant to be public;
// the database rules (row level security) are what keep chats private.
window.NEXUS_CONFIG = {
  url: "https://yancvlknxsqxwhswscll.supabase.co",
  key: "sb_publishable_furfuUPK69P7kNsY_fZLhg_H6s7uhIg",
  // Voice rooms shown in the sidebar. Rename or add more here.
  voiceRooms: ["Lounge", "Gaming"],
  // Invite codes for joining Nexus. false lets anyone make an account and get in.
  // To turn them back on, set this to true and run supabase/invites-on.sql.
  invites: false,
};
