-- Existing journeys stay generic. Only an explicit edit assigns a purpose.
alter table funnels add column purpose text
 check (purpose in ('signup', 'activation', 'purchase', 'engagement', 'custom'));
