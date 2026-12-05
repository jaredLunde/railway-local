-- sweep: Rename the newer accounts (_2) one account per transaction (batch size 1, so no long transaction), record each; index built CONCURRENTLY.

-- step: a table that records each rename
create table handle_renames (
  user_id bigint primary key references users (id),
  old_handle text not null,
  new_handle text not null,
  renamed_at timestamptz not null default now()
);

-- step: rename the newer account of each pair, one transaction each
do $$
declare
  target record;
  free text;
begin
  for target in
    select id, handle from (select id, handle, row_number() over (partition by lower(handle) order by created_at, id) as place from users) ranked where place >= 2 order by id
  loop
    select lower(target.handle) || '_' || n into free
      from generate_series(2, 1000) n
     where not exists (select 1 from users taken where lower(taken.handle) = lower(target.handle) || '_' || n)
     order by n limit 1;
    insert into handle_renames (user_id, old_handle, new_handle) values (target.id, target.handle, free);
    update users set handle = free where id = target.id;
    commit;
  end loop;
end
$$;

-- step: unique index on lower(handle), built concurrently
create unique index concurrently users_handle_lower_key on users (lower(handle));
