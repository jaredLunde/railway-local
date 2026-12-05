-- 002: passwords for accounts created through sign-up, kept out of `users`.
-- Seeded accounts have no row here and sign in with the shared demo password.
create table credentials (
  user_id bigint primary key references users on delete cascade,
  password_hash text not null,
  updated_at timestamptz not null default now()
);
