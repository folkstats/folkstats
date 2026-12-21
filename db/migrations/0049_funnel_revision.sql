-- #92. A pull can adopt only the dashboard definition it read.
-- Allocate a different id to each existing row as well as future inserts.
alter table funnels add column revision uuid not null default gen_random_uuid();
