-- Background jobs (issue #63).
--
-- The jobs run inside the server process, on this table, with no broker. A
-- job is a schedule declared in the server's code, and its row here is both
-- its next run and the outcome of its last ones. There is one row per
-- schedule and no payload, so the table never grows with time. See
-- "Background jobs" in docs/architecture.md.
--
-- A server claims a due row with `for update skip locked` and holds it with a
-- random token and a lease, so two servers do not start one job together, and
-- a server that died mid-job loses its claim when the lease passes. A job must
-- still be safe to run twice, also at the same time (see docs/architecture.md).
--
-- Stored fields, and why each is stored.
--   jobs.name              the schedule's name, written in the server's code.
--                          A row whose name no server declares is left alone
--   jobs.state             pending, running or dead. Dead means the last run
--                          failed as often as its limit allows, and it waits
--                          for its next slot
--   jobs.run_at            when the next attempt is due. Also how lateness is
--                          seen from outside
--   jobs.attempts          the attempts of the current run, for the retry limit
--                          and the backoff
--   jobs.claim             a random token of the server that holds the job, so
--                          a server whose claim was taken over cannot write
--                          the outcome. Null when no one holds it
--   jobs.locked_until      the end of the holder's lease. Null when no one
--                          holds it
--   jobs.last_started_at   when an attempt last started
--   jobs.last_success_at   when an attempt last succeeded, for the health route
--   jobs.last_failure_at   when an attempt last failed, for the health route
--   jobs.last_error_class  the class name of the last failure's error, such as
--                          PartitionStrayRowsError, checked against a pattern
--   jobs.last_error_code   the driver or system code of that error, such as
--                          57P01, checked against a pattern
--
-- No message of an error is stored, because a driver's message can quote a
-- value. The class and the code are the two things a log line may hold. No
-- site, visitor, address or secret is stored, because no job has a payload.
--
-- job_runner, one row for the whole install.
--   job_runner.seen_at     when a server that runs jobs last ticked, written
--                          at most about once a minute and never moved back.
--                          The rows of jobs cannot tell a runner that stopped
--                          from one with nothing due, because every run_at is
--                          in the future either way, so the health route reads
--                          this. Nothing else is stored, not even which server
--
-- Locks. New tables, which no running query reads.

create table jobs (
	name text primary key check (name ~ '^[a-z][a-z0-9_]{0,47}$'),
	state text not null default 'pending'
		check (state in ('pending', 'running', 'dead')),
	run_at timestamptz not null,
	attempts integer not null default 0 check (attempts >= 0),
	claim uuid,
	locked_until timestamptz,
	last_started_at timestamptz,
	last_success_at timestamptz,
	last_failure_at timestamptz,
	last_error_class text check (last_error_class ~ '^[A-Za-z][A-Za-z0-9_$]{0,63}$'),
	last_error_code text check (last_error_code ~ '^[A-Za-z0-9_]{1,32}$'),
	-- A running job has a holder and a lease, and no other job has either.
	constraint jobs_claim_held check (
		(state = 'running') = (claim is not null and locked_until is not null)
	)
);

-- One row at most. The key can only be true.
create table job_runner (
	id boolean primary key default true check (id),
	seen_at timestamptz not null
);
