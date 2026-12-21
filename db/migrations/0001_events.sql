-- A placeholder. The partitioned events table in issue #21 replaces this one.
-- It exists so that the EventStore has a table to write to and so that the
-- import boundary test has a table to guard.
--
-- It stores three things per event and nothing a visitor wrote.
--   id           the database's own number for the row
--   received_at  when the server received the event, set by the server
--   type         the event type, such as a page view
create table events (
	id bigint generated always as identity primary key,
	received_at timestamptz not null,
	type text not null
);
