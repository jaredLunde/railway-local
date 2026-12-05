-- Candidate fix 2: delete the newer account of each pair, then add the index.
-- Other tables point at users and posts, so what hangs off those accounts goes first.

-- step: delete the newer accounts and everything that points at them
begin;
create temporary table doomed_users on commit drop as
  select id from (select id, first_value(id) over (partition by lower(handle) order by created_at, id) as kept from users) ranked where id <> kept;
create temporary table doomed_posts on commit drop as
  with recursive thread as (
    select id from posts where user_id in (select id from doomed_users)
    union
    select replies.id from posts replies join thread on replies.reply_to = thread.id
  ) select id from thread;
delete from likes where post_id in (select id from doomed_posts) or user_id in (select id from doomed_users);
delete from follows where follower_id in (select id from doomed_users) or followee_id in (select id from doomed_users);
delete from posts where id in (select id from doomed_posts);
delete from users where id in (select id from doomed_users);
commit;

-- step: unique index on lower(handle)
create unique index users_handle_lower_key on users (lower(handle));
