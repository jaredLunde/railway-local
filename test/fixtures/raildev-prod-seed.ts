// The fixture's data, as SQL: the seed, and the few rows that make it look like
// a database people have really used. Shared by test/fixtures/raildev-prod.ts
// (which applies it to the fixture on raildev) and test/story/ (which builds a
// local copy to prove the story's migration on).

export const CUSTOMERS = 2000;
export const ORDERS = 20000;

// Every value is a function of the row number, so the same tables come out of every run.
// Names and addresses are plainly synthetic; the only addresses are @example.com.
export const SEED_SQL = `
begin;
create table customers (
  id integer primary key,
  name text not null,
  email text not null unique,
  plan text not null,
  city text not null,
  created_at timestamptz not null
);
insert into customers
select g,
       'Synthetic Customer ' || lpad(g::text, 4, '0'),
       'customer' || lpad(g::text, 4, '0') || '@example.com',
       (array['free','hobby','pro','enterprise'])[1 + g % 4],
       (array['Springfield','Riverton','Lakeside','Fairview','Georgetown'])[1 + (g * 7) % 5],
       timestamptz '2025-01-01 00:00:00+00' + g * interval '3 hours'
from generate_series(1, ${CUSTOMERS}) g;
create table orders (
  id integer primary key,
  customer_id integer not null references customers (id),
  sku text not null,
  quantity integer not null,
  amount_cents integer not null,
  status text not null,
  placed_at timestamptz not null
);
insert into orders
select g,
       1 + (g * 7919) % ${CUSTOMERS},
       'SKU-' || lpad(((g * 31) % 500)::text, 4, '0'),
       1 + g % 5,
       500 + (g * 7919) % 19500,
       (array['paid','shipped','delivered','refunded'])[1 + (g * 13) % 4],
       timestamptz '2025-06-01 00:00:00+00' + g * interval '7 minutes'
from generate_series(1, ${ORDERS}) g;
create index orders_customer_id on orders (customer_id);
create table fixture_marker (
  id integer primary key check (id = 1),
  marker text not null,
  seeded_at timestamptz not null default now()
);
insert into fixture_marker (id, marker) values (1, :'marker');
commit;
checkpoint;
`;


/**
 * Three people who signed up twice, the second time with their address typed in
 * a different case (a phone keyboard's capital, caps lock). `email` is unique,
 * but only byte for byte, so the database took both. Each account has ten orders.
 * Nothing in the schema, the app or an empty database says these rows exist.
 */
export const QUIRKS = [
  { id: 1187, twinOf: 312, email: "Customer0312@Example.com" },
  { id: 1542, twinOf: 77, email: "CUSTOMER0077@EXAMPLE.COM" },
  { id: 1903, twinOf: 841, email: "customer0841@Example.COM" },
];

/** Idempotent and deterministic: a second run changes nothing. Counts stay 2,000 and 20,000. */
export const QUIRKS_SQL = `
begin;
update customers c
set name = original.name, email = quirk.email
from (values ${QUIRKS.map(quirk => `(${quirk.id}, ${quirk.twinOf}, '${quirk.email}')`).join(", ")}) as quirk (id, twin_of, email)
join customers original on original.id = quirk.twin_of
where c.id = quirk.id and (c.email <> quirk.email or c.name <> original.name);
commit;
checkpoint;
`;

/** How many addresses are held by more than one account, ignoring case, and how many orders the newer accounts own. */
export const QUIRKS_CHECK_SQL =
  "select (select count(*) from (select 1 from customers group by lower(email) having count(*) > 1) d), (select count(*) from orders where customer_id in (select id from (select id, min(id) over (partition by lower(email)) kept from customers) r where id <> kept))";
