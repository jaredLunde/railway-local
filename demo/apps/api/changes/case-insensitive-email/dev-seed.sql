-- What a developer's own database holds: a few tidy rows. Every address is
-- already lower case, which is why the change looks safe from here.
insert into customers (id, name, email, plan, city, created_at) values
  (1, 'Dev Customer One',   'one@example.com',   'free',  'Springfield', '2026-01-01T00:00:00Z'),
  (2, 'Dev Customer Two',   'two@example.com',   'pro',   'Riverton',    '2026-01-02T00:00:00Z'),
  (3, 'Dev Customer Three', 'three@example.com', 'hobby', 'Lakeside',    '2026-01-03T00:00:00Z'),
  (4, 'Dev Customer Four',  'four@example.com',  'pro',   'Fairview',    '2026-01-04T00:00:00Z'),
  (5, 'Dev Customer Five',  'five@example.com',  'free',  'Georgetown',  '2026-01-05T00:00:00Z')
on conflict (id) do nothing;
insert into orders (id, customer_id, sku, quantity, amount_cents, status, placed_at)
select g, 1 + g % 5, 'SKU-' || lpad(g::text, 4, '0'), 1 + g % 3, 1000 + g * 250, 'paid', timestamptz '2026-02-01T00:00:00Z' + g * interval '1 hour'
from generate_series(1, 12) g
on conflict (id) do nothing;
