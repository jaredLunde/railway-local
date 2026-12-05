-- Launchpad seed: synthetic people and posts, generated on the server.
--
-- Deterministic: every "random" choice is a hash of the row number and a salt
-- (pg_temp.r), so the same parameters give the same rows on any Postgres, in
-- any order of execution. Timestamps are relative to now(), so a fresh seed
-- always has a busy last hour; ids, text and relationships never vary.
--
-- Parameters (replaced by run.ts): :users :posts :follows :likes
-- Everything is invented: example.com addresses, made-up handles and names.

create or replace function pg_temp.r(n bigint, salt int) returns int
  language sql immutable parallel safe
  as $$ select (('x' || substr(md5(n::text || ':' || salt::text), 1, 7))::bit(28)::int) $$;

-- A skewed pick in [1, max]: most picks land on low numbers (the popular accounts and posts).
create or replace function pg_temp.skew(n bigint, salt int, max_value bigint, power float8) returns bigint
  language sql immutable parallel safe
  as $$ select 1 + floor(max_value * power(pg_temp.r(n, salt) / 268435456.0, power))::bigint $$;

create temp table words on commit drop as select
  array['quiet','amber','north','slow','bright','paper','salt','copper','late','tidal','hollow','plain','silver','mossy','brisk','faint','little','odd','soft','stray','wild','warm','pale','deep','kind','lucid','merry','nimble','rustic','sunny','velvet','wry','early','gentle','idle','keen','lone','mellow','open','proud','rapid','steady','tall','urban','vivid','wise','young','zesty','calm','dusty','eager','fuzzy','glad','hazy','ivory','jolly','lofty','misty','noble','olive','plum','rosy','sandy','teal'] as adj,
  array['fern','harbor','lantern','meadow','otter','pebble','quill','river','sparrow','thistle','willow','anchor','birch','comet','dune','ember','finch','grove','heron','inlet','juniper','kettle','larch','marsh','nettle','orchard','pine','quartz','reed','stone','tulip','vale','wren','yarrow','acorn','brook','cedar','delta','elm','fjord','garnet','hazel','iris','jasper','kelp','lichen','maple','nook','oak','petal','ridge','sage','tarn','umber','violet','walnut','yew','zephyr','atlas','bramble','cove','drift','eddy','flint','glade','heath','isle','jetty','knoll','loom','mill','notch','opal','pier','quay','rook','spruce','tide'] as noun,
  array['Mara','Idris','Noor','Tobin','Elke','Soren','Priya','Anselm','Wren','Kofi','Linnea','Dario','Yuki','Bram','Odile','Tavi','Reza','Calla','Emeka','Fenna','Ilan','Juno','Kasimir','Leda','Milo','Nadia','Oskar','Petra','Quill','Rosalind','Sami','Thea','Ulric','Vesna','Wim','Xanthe','Yara','Zeno','Amaya','Bodhi'] as first_name,
  array['Ellisar','Varrow','Quenby','Hollin','Marsh','Tarnow','Okafor-Reed','Lindqvist','Abara','Castellan','Dunmore','Everly','Fenwick','Galloway','Harrow','Iverson','Jessop','Kestrel','Lowry','Merrin','Northam','Orrin','Pascoe','Quarry','Redfern','Sorrel','Thackery','Underhill','Vantongeren','Wexley','Yarden','Zeller','Ashdown','Brightwater','Coldwell','Darrow','Elmhurst','Fairbairn','Greaves','Hartwell'] as last_name,
  array['Writes about','Thinking about','Collecting notes on','Learning','Mostly here for','Building things with','Always reading about','Slowly getting better at','Part-time student of','Weekend tinkerer:'] as bio_open,
  array['sourdough','night trains','type design','tide tables','small tools','field recording','container gardens','old maps','bike repair','public libraries','river swimming','letterpress','home servers','bird counts','long walks','film cameras','open data','woodworking','slow cooking','local history'] as topic,
  array['Opinions are drafts.','Replies welcome.','Here for the long version.','Posting from the quiet carriage.','Probably making tea.','Ask me about my backlog.','Notes to self, mostly.','Currently offline somewhere.'] as bio_close,
  array['Finally','This morning I','Today I','Over the weekend I','Last night I','After three tries I','Somehow I','Quietly,','For the first time I','Against all advice I','With some help I','Between meetings I'] as opener,
  array['finished','started','fixed','rewrote','planted','measured','sketched','repaired','tested','shipped','sorted','rebuilt','photographed','catalogued','tuned','baked','mapped','sanded','soldered','translated'] as verb,
  array['the garden bench','my reading list','a tiny weather station','the bike I found','a batch of rye bread','the neighbourhood map','our shared spreadsheet','a paper prototype','the back fence','my old film scanner','a week of meal plans','the tool wall','a set of linocuts','the home network','a stack of library books','the compost system','an index of local trails','the kitchen shelves','a field recording rig','the seed catalogue'] as thing,
  array['It took far longer than planned.','Would do it again.','The second attempt was the charm.','Notes to follow.','Nobody warned me about the sanding.','Small wins count.','Still not sure it is level.','Now for the hard part.','The before photo is embarrassing.','Tea was involved.','Much easier with a friend.','Lesson: measure twice.','I have learned nothing and regret nothing.','It works, which is suspicious.','Ten out of ten, mildly sore.','Next: documentation.'] as closer,
  array['Does anyone have a good method for','Unpopular opinion:','Reminder to self:','Small tip:','Question for people who know','Three things I learned about','A short thread on','Looking for recommendations on','Today in','Still thinking about'] as lead,
  array['keeping notes you actually reread','labelling cables','proofing dough in a cold flat','choosing a first lens','planning a route without a phone','sharpening hand tools','backing up family photos','starting seeds indoors','reading more slowly','writing things down before fixing them','sorting a shared calendar','running a meeting nobody dreads','fixing a wobbly table','keeping a workshop tidy','naming things well'] as subject,
  array['It changed how I work.','More on this soon.','Replies open.','Curious what others do.','Took me years to notice.','Worth the afternoon.','Your mileage may vary.','Tell me I am wrong.','That is the whole post.','Filed under obvious in hindsight.'] as tail,
  array['makers','gardening','bread','cycling','fieldnotes','typography','maps','repair','reading','homelab','birds','film','woodwork','weeknotes','slowweb','opendata','walks','printmaking','tools','kitchen','tinyprojects','learninpublic','libraries','rivers'] as tag,
  array['Agreed.','Same here.','This is the way.','How long did it take?','Saving this.','Did not expect that to work.','Photos, please.','I tried this last year and gave up, so well done.','What would you do differently?','Counterpoint: it is fine as it is.','Adding this to my list.','That last line is too real.','Can confirm.','Following along.','Tell me more about the second part.','This made my morning.'] as reply;

-- A handle for user n: adjective_noun, all lower case, the combinations visited
-- in a scrambled order (1289 is prime and does not divide their number); a
-- number is appended once every combination has been used.
create or replace function pg_temp.handle(n bigint) returns text
  language sql stable
  as $$ select w.adj[1 + ((n - 1) * 1289 % c.total) % c.adjs] || '_' || w.noun[1 + ((n - 1) * 1289 % c.total) / c.adjs] || case when n > c.total then ((n - 1) / c.total + 1)::text else '' end
        from words w, lateral (select array_length(w.adj, 1) as adjs, array_length(w.adj, 1) * array_length(w.noun, 1) as total) c $$;

-- ---------------------------------------------------------------- users
insert into users (id, handle, email, display_name, bio, created_at)
select i,
       h.handle,
       h.handle || '@example.com',
       w.first_name[1 + pg_temp.r(i, 3) % array_length(w.first_name, 1)] || ' ' || w.last_name[1 + pg_temp.r(i, 4) % array_length(w.last_name, 1)],
       case when pg_temp.r(i, 5) % 10 < 8 then
         w.bio_open[1 + pg_temp.r(i, 6) % array_length(w.bio_open, 1)] || ' ' ||
         w.topic[1 + pg_temp.r(i, 7) % array_length(w.topic, 1)] || ' and ' ||
         w.topic[1 + (pg_temp.r(i, 7) + 1 + pg_temp.r(i, 8) % (array_length(w.topic, 1) - 1)) % array_length(w.topic, 1)] || '. ' ||
         w.bio_close[1 + pg_temp.r(i, 9) % array_length(w.bio_close, 1)]
       end,
       -- Accounts opened over the last two years, the oldest first.
       now() - interval '730 days' * (1 - (i - 1)::float8 / :users) - interval '1 day' - interval '1 second' * (pg_temp.r(i, 10) % 3600)
from generate_series(1, :users) as i
cross join words w
cross join lateral (select pg_temp.handle(i) as handle) h
order by i;
select setval('users_id_seq', (select max(id) from users));

-- ---------------------------------------------------------------- posts
-- Post ids rise with time. The author is skewed (some accounts post a lot);
-- about one post in five replies to a recent earlier post.
insert into posts (id, user_id, body, reply_to, created_at)
select i,
       pg_temp.skew(i, 11, :users, 1.6),
       case
         when reply.id is not null then
           w.reply[1 + pg_temp.r(i, 20) % array_length(w.reply, 1)] ||
           case when pg_temp.r(i, 21) % 4 = 0 then ' ' || w.tail[1 + pg_temp.r(i, 22) % array_length(w.tail, 1)] else '' end
         when pg_temp.r(i, 13) % 5 < 3 then
           w.opener[1 + pg_temp.r(i, 14) % array_length(w.opener, 1)] || ' ' ||
           w.verb[1 + pg_temp.r(i, 15) % array_length(w.verb, 1)] || ' ' ||
           w.thing[1 + pg_temp.r(i, 16) % array_length(w.thing, 1)] || '. ' ||
           w.closer[1 + pg_temp.r(i, 17) % array_length(w.closer, 1)]
         else
           w.lead[1 + pg_temp.r(i, 14) % array_length(w.lead, 1)] || ' ' ||
           w.subject[1 + pg_temp.r(i, 15) % array_length(w.subject, 1)] ||
           case when w.lead[1 + pg_temp.r(i, 14) % array_length(w.lead, 1)] like 'Does%' or w.lead[1 + pg_temp.r(i, 14) % array_length(w.lead, 1)] like 'Question%' then '? ' else '. ' end ||
           w.tail[1 + pg_temp.r(i, 17) % array_length(w.tail, 1)]
       end ||
       -- A third of posts carry a tag (skewed, so some tags trend), a few carry two.
       case when reply.id is null and pg_temp.r(i, 23) % 3 = 0 then ' #' || w.tag[pg_temp.skew(i, 24, array_length(w.tag, 1), 2.0)] else '' end ||
       case when reply.id is null and pg_temp.r(i, 23) % 12 = 0 then ' #' || w.tag[1 + pg_temp.r(i, 25) % array_length(w.tag, 1)] else '' end ||
       -- One post in twelve mentions someone.
       case when pg_temp.r(i, 26) % 12 = 0 then ' cc @' || pg_temp.handle(pg_temp.skew(i, 27, :users, 2.0)) else '' end,
       reply.id,
       -- Two thirds of all posts fall in the last 90 days; the newest is seconds old.
       now() - interval '1 second' * (15 + floor(15552000 * power((:posts - i)::float8 / :posts, 1.7)))
from generate_series(1, :posts) as i
cross join words w
cross join lateral (
  select case when i > 50 and pg_temp.r(i, 12) % 5 = 0 then i - 1 - pg_temp.r(i, 18) % least(i - 1, 400) end as id
) reply
order by i;
select setval('posts_id_seq', (select max(id) from posts));

-- ---------------------------------------------------------------- follows
-- Anyone may follow anyone; who gets followed is heavily skewed.
insert into follows (follower_id, followee_id, created_at)
select follower, followee, now() - interval '1 second' * (60 + min(seed) % 31536000)
from (
  select 1 + pg_temp.r(i, 31) % :users as follower, pg_temp.skew(i, 32, :users, 2.6) as followee, pg_temp.r(i, 33) as seed
  from generate_series(1, (:follows * 1.12)::int) as i
) pairs
where follower <> followee
group by follower, followee
order by min(seed), follower, followee
limit :follows;

-- ---------------------------------------------------------------- likes
-- A few posts collect most of the likes; which ones is unrelated to their age
-- (7919 is prime, so the multiplication visits every post once).
insert into likes (user_id, post_id, created_at)
select liker, post, now() - interval '1 second' * (5 + min(seed) % 600)
from (
  select 1 + pg_temp.r(i, 41) % :users as liker,
         1 + (pg_temp.skew(i, 42, :posts, 1.8) * 7919) % :posts as post,
         pg_temp.r(i, 43) as seed
  from generate_series(1, (:likes * 1.04)::int) as i
) pairs
group by liker, post
order by min(seed), liker, post
limit :likes;
-- A like cannot be older than its post.
update likes set created_at = greatest(likes.created_at, posts.created_at + interval '1 second') from posts where posts.id = likes.post_id and likes.created_at < posts.created_at;

analyze users;
analyze posts;
analyze follows;
analyze likes;
