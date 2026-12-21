-- Browser automation evidence (#112). Bit 0 is webdriver, bit 1 headless.
-- No raw browser values. An earlier session has no evidence.
alter table sessions
 add column automation smallint not null default 0,
 add constraint sessions_automation check (automation between 0 and 3) not valid;
