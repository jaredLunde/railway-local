-- Candidate fix 1: make every address lower case first, then add the index.

-- step: lower-case every address, then index
begin;
update customers set email = lower(email);
create unique index customers_email_lower_key on customers (lower(email));
commit;
