-- #51. Existing plans do not opt in. A replacement that omits a mark
-- clears it, like an omitted description of a property.
alter table tracking_plan_events add column conversion boolean not null default false;
