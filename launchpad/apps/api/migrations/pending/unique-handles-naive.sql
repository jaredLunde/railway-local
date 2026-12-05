-- @Sam and @sam must not both exist: mentions and profile URLs ignore case.
-- The change as first written. Passes on a developer's database.

-- step: unique index on lower(handle)
create unique index users_handle_lower_key on users (lower(handle));
