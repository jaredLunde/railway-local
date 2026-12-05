-- 001: the base schema. Handles are unique byte for byte (users_handle_key).
create table users (
  id bigserial primary key,
  handle text not null unique,
  email text not null,
  display_name text not null,
  bio text,
  avatar_key text,
  created_at timestamptz not null default now()
);

create table posts (
  id bigserial primary key,
  user_id bigint not null references users,
  body text not null,
  reply_to bigint references posts,
  media_key text,
  created_at timestamptz not null default now()
);

create table follows (
  follower_id bigint not null references users,
  followee_id bigint not null references users,
  created_at timestamptz not null default now(),
  primary key (follower_id, followee_id)
);

create table likes (
  user_id bigint not null references users,
  post_id bigint not null references posts,
  created_at timestamptz not null default now(),
  primary key (user_id, post_id)
);

-- A profile's posts and the timeline fallback: one author, newest first.
create index posts_user_id_id_idx on posts (user_id, id desc);
-- A thread: the replies to one post.
create index posts_reply_to_idx on posts (reply_to) where reply_to is not null;
-- Who follows this account (fan-out, follower counts).
create index follows_followee_id_idx on follows (followee_id);
-- How many likes a post has.
create index likes_post_id_idx on likes (post_id);
