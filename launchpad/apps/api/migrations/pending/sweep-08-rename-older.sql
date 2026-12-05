-- sweep: Rename the OLDER account of each pair instead (the newest sign-up keeps the handle), record the rename; index built CONCURRENTLY.

-- step: a table that records each rename
create table handle_renames (
  user_id bigint primary key references users (id),
  old_handle text not null,
  new_handle text not null,
  renamed_at timestamptz not null default now()
);

-- step: rename every account of a pair except the newest
begin;
insert into handle_renames (user_id, old_handle, new_handle)
  select ranked.id, ranked.handle, lower(ranked.handle) || '_' || ranked.id
  from (select id, handle, row_number() over (partition by lower(handle) order by created_at desc, id desc) as place from users) ranked
  where ranked.place >= 2;
update users set handle = renames.new_handle from handle_renames renames where users.id = renames.user_id;
commit;

-- step: unique index on lower(handle), built concurrently
create unique index concurrently users_handle_lower_key on users (lower(handle));
