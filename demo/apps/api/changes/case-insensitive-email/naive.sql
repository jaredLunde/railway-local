-- Sign-in should not care about capitals: one account per address, whatever its case.
-- The change as first written. Passes on a developer's database.

-- step: unique index on lower(email)
create unique index customers_email_lower_key on customers (lower(email));
