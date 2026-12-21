-- #53. Null when no lookup was available. A database miss is explicit.
alter table sessions add column country text
 check (country = 'unknown' or country collate "C" ~ '^[A-Z]{2}$');
