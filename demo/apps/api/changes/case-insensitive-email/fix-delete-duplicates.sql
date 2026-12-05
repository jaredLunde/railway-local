-- Candidate fix 2: delete the newer account of each pair, then add the index.
-- Orders point at customers, so the newer account's orders are deleted first.

-- step: delete the newer accounts and their orders
begin;
create temporary table doomed on commit drop as
  select id from (select id, min(id) over (partition by lower(email)) as kept from customers) ranked where id <> kept;
delete from orders where customer_id in (select id from doomed);
delete from customers where id in (select id from doomed);
commit;

-- step: unique index on lower(email)
create unique index customers_email_lower_key on customers (lower(email));
