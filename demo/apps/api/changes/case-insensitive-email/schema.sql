-- The tables this change touches, as production has them. Idempotent: on a
-- database that already has them (production, or a fork of it) this does nothing.
create table if not exists customers (
  id integer primary key,
  name text not null,
  email text not null unique,
  plan text not null,
  city text not null,
  created_at timestamptz not null
);
create table if not exists orders (
  id integer primary key,
  customer_id integer not null references customers (id),
  sku text not null,
  quantity integer not null,
  amount_cents integer not null,
  status text not null,
  placed_at timestamptz not null
);
create index if not exists orders_customer_id on orders (customer_id);
