-- A way to tell demo sites from real ones (issue #19). The demo data commands
-- (`pnpm demo:seed` and `pnpm demo:reset`) make sites of their own, and two of
-- their rules need to know which sites those are. Reset deletes demo sites and
-- their rows and nothing else. Seeding refuses to write into a site that is
-- not a demo site and holds events.
--
-- Stored field, and why it is stored.
--   sites.is_demo   true for a site that the demo data commands made. False
--                   for every other site, and for every site that existed
--                   before this file. The API shows it as `demo` and can
--                   never set it. Only the demo commands write true. Every
--                   row of events and sessions that belongs to a demo site is
--                   found through its site, so no event or session table
--                   needs a mark of its own
alter table sites
	add column is_demo boolean not null default false;
