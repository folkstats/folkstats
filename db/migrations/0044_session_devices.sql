-- #50. Nothing can recover the user agent of a past session.
alter table sessions
 add column device text not null default 'unknown' check (device in ('unknown','desktop','mobile','tablet')),
 add column browser text not null default 'unknown' check (browser in ('unknown','Chrome','Edge','Firefox','Safari','Opera','Samsung Internet')),
 add column browser_major smallint check (browser_major is null or browser_major between 1 and 999 and browser <> 'unknown'),
 add column os text not null default 'unknown' check (os in ('unknown','Windows','macOS','Linux','Chrome OS','Android','iOS')),
 add column os_major smallint check (os_major is null or os_major between 1 and 999 and os <> 'unknown');
