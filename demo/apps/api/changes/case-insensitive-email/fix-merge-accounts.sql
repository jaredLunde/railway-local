-- Candidate fix 3: the two accounts of a pair are one person. Keep the older
-- account, move the newer account's orders onto it, record the merge, remove
-- the newer account. Then build the index without blocking writes.

-- step: merge each pair into its older account
begin;
create table customer_merges (
  merged_id integer primary key,
  kept_id integer not null references customers (id),
  merged_email text not null,
  orders_moved integer not null,
  merged_at timestamptz not null default now()
);
insert into customer_merges (merged_id, kept_id, merged_email, orders_moved)
  select ranked.id, ranked.kept, ranked.email, (select count(*) from orders where customer_id = ranked.id)
  from (select id, email, first_value(id) over (partition by lower(email) order by created_at, id) as kept from customers) ranked
  where ranked.id <> ranked.kept;
update orders set customer_id = merges.kept_id from customer_merges merges where orders.customer_id = merges.merged_id;
delete from customers using customer_merges merges where customers.id = merges.merged_id;
commit;

-- step: unique index on lower(email), built concurrently
create unique index concurrently customers_email_lower_key on customers (lower(email));
