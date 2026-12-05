-- sweep: A unique index on lower(handle), nothing else (the change as first written).

-- step: unique index on lower(handle)
create unique index users_handle_lower_key on users (lower(handle));
