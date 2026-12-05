-- sweep: Merge the newer account of each pair into the older one (its posts, follows and likes move over), delete the emptied account; then index.

-- step: move everything the newer accounts own to the older account, then delete them
begin;
create temporary table merges on commit drop as
  select id as gone, kept from (select id, first_value(id) over (partition by lower(handle) order by created_at, id) as kept from users) ranked where id <> kept;
update posts set user_id = merges.kept from merges where posts.user_id = merges.gone;
delete from likes using merges where likes.user_id = merges.gone and exists (select 1 from likes mine where mine.user_id = merges.kept and mine.post_id = likes.post_id);
update likes set user_id = merges.kept from merges where likes.user_id = merges.gone;
delete from follows using merges where follows.follower_id = merges.gone and (follows.followee_id = merges.kept or exists (select 1 from follows mine where mine.follower_id = merges.kept and mine.followee_id = follows.followee_id));
update follows set follower_id = merges.kept from merges where follows.follower_id = merges.gone;
delete from follows using merges where follows.followee_id = merges.gone and (follows.follower_id = merges.kept or exists (select 1 from follows theirs where theirs.followee_id = merges.kept and theirs.follower_id = follows.follower_id));
update follows set followee_id = merges.kept from merges where follows.followee_id = merges.gone;
delete from credentials using merges where credentials.user_id = merges.gone;
delete from users using merges where users.id = merges.gone;
commit;

-- step: unique index on lower(handle)
create unique index users_handle_lower_key on users (lower(handle));
