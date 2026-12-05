-- Candidate fix 1: make every handle lower case first, then add the index.

-- step: lower-case every handle, then index
begin;
update users set handle = lower(handle) where handle <> lower(handle);
create unique index users_handle_lower_key on users (lower(handle));
commit;
