-- Session evidence (#113). Earlier sessions are left alone (null version).
-- Store the sentences at decision time so a rule edit cannot alter them.
alter table sessions
 add column bot_version smallint,
 add column bot_reasons text[] not null default '{}',
 add column bot_protected boolean not null default false,
 add column saw_script boolean not null default false;
