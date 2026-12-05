-- sweep: Rename the newer account (_2), then change users.handle to citext so the existing unique constraint ignores case (its index is rebuilt under an exclusive lock).

-- step: a table that records each rename
create table handle_renames (
  user_id bigint primary key references users (id),
  old_handle text not null,
  new_handle text not null,
  renamed_at timestamptz not null default now()
);

-- step: rename the newer account of each pair
begin;
insert into handle_renames (user_id, old_handle, new_handle)
  select ranked.id, ranked.handle,
         (select lower(ranked.handle) || '_' || n
            from generate_series(2, 1000) n
           where not exists (select 1 from users taken where lower(taken.handle) = lower(ranked.handle) || '_' || n)
           offset ranked.place - 2 limit 1)
  from (select id, handle, row_number() over (partition by lower(handle) order by created_at, id) as place from users) ranked
  where ranked.place >= 2;
update users set handle = renames.new_handle from handle_renames renames where users.id = renames.user_id;
commit;

-- step: citext column
create extension if not exists citext;
alter table users alter column handle type citext;
