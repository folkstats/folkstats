-- #398. Staging from the public endpoint commits the target and expected
-- batches up front. Revisions predating the endpoint have neither field.
alter table history_datasets
 add column target varchar(63),
 add column manifest_hash bytea,
 add constraint history_receipt check (
  (target is null) = (manifest_hash is null)
  and octet_length(manifest_hash) = 32
 );

-- A single durable receipt also covers a client that lost the begin response.
create unique index history_receipt_plan on history_datasets(site_id,plan)
 where manifest_hash is not null;

alter table history_slices
 add column digests text[],
 add constraint history_digests check (
  digests is null or (cardinality(digests) = (expected + 499) / 500
   and array_position(digests,null) is null)
 );
