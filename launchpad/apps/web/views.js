// HTML for every page. Plain functions returning strings; everything that came
// from a person goes through esc() on its way in.

export const esc = value =>
  String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

const number = value => Number(value ?? 0).toLocaleString("en-US");
const plural = (count, one, many = `${one}s`) => `${number(count)} ${Number(count) === 1 ? one : many}`;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "now", "4m", "3h", "2d", then a date. */
export function ago(iso, now = Date.now()) {
  const then = new Date(iso);
  const seconds = Math.max(0, Math.round((now - then.getTime()) / 1000));
  if (seconds < 45) return "now";
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))}m`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h`;
  if (seconds < 86400 * 7) return `${Math.round(seconds / 86400)}d`;
  const sameYear = then.getUTCFullYear() === new Date(now).getUTCFullYear();
  return `${then.getUTCDate()} ${MONTHS[then.getUTCMonth()]}${sameYear ? "" : ` ${then.getUTCFullYear()}`}`;
}

const fullTime = iso => {
  const then = new Date(iso);
  const pad = value => String(value).padStart(2, "0");
  return `${then.getUTCDate()} ${MONTHS[then.getUTCMonth()]} ${then.getUTCFullYear()}, ${pad(then.getUTCHours())}:${pad(then.getUTCMinutes())} UTC`;
};

const time = (iso, className = "") => `<time${className ? ` class="${className}"` : ""} datetime="${esc(new Date(iso).toISOString())}" title="${esc(fullTime(iso))}">${esc(ago(iso))}</time>`;

const TOKEN = /(https?:\/\/[^\s<>"']+)|(^|[^\p{L}\p{N}_&#])#([\p{L}_][\p{L}\p{N}_]{0,39})|(^|[^A-Za-z0-9_@.])@([A-Za-z0-9_]{2,20})(?![A-Za-z0-9_])/gu;

/** A post's text as HTML: escaped, with links, #tags and @mentions made into links. */
export function richText(body) {
  let html = "";
  let last = 0;
  for (const match of body.matchAll(TOKEN)) {
    html += esc(body.slice(last, match.index));
    if (match[1]) {
      // Punctuation that ends a sentence is not part of the address.
      const url = match[1].replace(/[.,;:!?)\]]+$/, "");
      const shown = url.replace(/^https?:\/\//, "").replace(/\/$/, "");
      html += `<a class="link" href="${esc(url)}" rel="noopener nofollow ugc">${esc(shown.length > 48 ? `${shown.slice(0, 47)}…` : shown)}</a>${esc(match[1].slice(url.length))}`;
    } else if (match[3]) {
      html += `${esc(match[2])}<a class="tag" href="/tag/${encodeURIComponent(match[3].toLowerCase())}">#${esc(match[3])}</a>`;
    } else {
      html += `${esc(match[4])}<a class="mention" href="/u/${encodeURIComponent(match[5])}">@${esc(match[5])}</a>`;
    }
    last = match.index + match[0].length;
  }
  return (html + esc(body.slice(last))).replaceAll("\n", "<br>");
}

export const firstLink = body => body.match(/https?:\/\/[^\s<>"']+/)?.[0].replace(/[.,;:!?)\]]+$/, "") ?? null;

// ---------------------------------------------------------------- pieces

const ICON = {
  reply: `<svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M3.5 4.5h13v9h-7l-3.5 3v-3h-2.500z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>`,
  spark: `<svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path class="spark" d="M10 2.2c.5 4 1.8 5.300 5.800 5.800v0c-4 .5-5.300 1.800-5.800 5.800v0c-.5-4-1.800-5.300-5.800-5.800v0c4-.5 5.300-1.800 5.800-5.800zM15.500 12.800c.2 1.500.7 2 2.200 2.200-1.500.2-2 .7-2.200 2.200-.2-1.500-.7-2-2.200-2.200 1.500-.2 2-.7 2.200-2.200z" fill="none" stroke="currentColor" stroke-width="1.400" stroke-linejoin="round"/></svg>`,
  image: `<svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><rect x="2.750" y="3.750" width="14.500" height="12.500" rx="2" fill="none" stroke="currentColor" stroke-width="1.500"/><circle cx="7.250" cy="8" r="1.400" fill="currentColor"/><path d="M3.500 14.500l4-3.800 3 2.600 2.500-2.200 3.500 3.200" fill="none" stroke="currentColor" stroke-width="1.500" stroke-linejoin="round"/></svg>`,
  search: `<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><circle cx="8.750" cy="8.750" r="5.250" fill="none" stroke="currentColor" stroke-width="1.600"/><path d="M12.800 12.800l4 4" stroke="currentColor" stroke-width="1.600" stroke-linecap="round"/></svg>`,
};

const MARK = `<svg class="mark" viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><circle class="mark-flare" cx="12" cy="8.500" r="5.500"/><rect class="mark-pad" x="3" y="18" width="18" height="3" rx="1.500"/></svg>`;

const TINTS = 8;

/** A person's picture, or their initial on one of eight tints chosen by their id. */
export function avatar(user, size = "m") {
  const label = `${user.display_name || user.handle}`;
  if (user.avatar_url) return `<img class="avatar avatar-${size}" src="${esc(user.avatar_url)}?size=thumb" alt="" width="44" height="44" loading="lazy">`;
  const initial = [...label.trim()][0]?.toUpperCase() ?? "?";
  return `<span class="avatar avatar-${size} tint-${Number(user.id) % TINTS}" aria-hidden="true">${esc(initial)}</span>`;
}

function likeForm(post, me) {
  const label = post.liked ? "Liked" : "Like";
  return `<form class="act act-like" method="post" action="/p/${post.id}/${post.liked ? "unlike" : "like"}" data-like>
    <button type="submit" class="act-button${post.liked ? " is-on" : ""}" aria-pressed="${post.liked ? "true" : "false"}" ${me ? "" : `title="Sign in to like posts"`}>
      ${ICON.spark}<span class="act-label">${label}</span><span class="act-count" data-count>${post.like_count ? number(post.like_count) : ""}</span>
    </button>
  </form>`;
}

export function postItem(post, me, options = {}) {
  const focus = options.focus === true;
  const link = firstLink(post.body);
  const author = post.author;
  return `<article class="post${focus ? " post-focus" : ""}${options.ancestor ? " post-ancestor" : ""}" id="p${post.id}" tabindex="-1" data-post="${post.id}" aria-label="Post by ${esc(author.display_name)}">
  <a class="when" href="/p/${post.id}" aria-label="Open post from ${esc(fullTime(post.created_at))}">${time(post.created_at)}</a>
  <a class="post-avatar" href="/u/${encodeURIComponent(author.handle)}" tabindex="-1" aria-hidden="true">${avatar(author)}</a>
  <div class="post-main">
    <header class="byline">
      <a class="name" href="/u/${encodeURIComponent(author.handle)}">${esc(author.display_name)}</a>
      <a class="handle" href="/u/${encodeURIComponent(author.handle)}">@${esc(author.handle)}</a>
      <a class="when-inline" href="/p/${post.id}">${time(post.created_at)}</a>
    </header>
    ${post.reply_to && !options.inThread ? `<p class="context">Replying to <a href="/p/${post.reply_to}">${post.reply_to_handle ? `@${esc(post.reply_to_handle)}` : "a post"}</a></p>` : ""}
    ${post.body ? `<div class="body">${richText(post.body)}</div>` : ""}
    ${post.media_url ? `<a class="media" href="${esc(post.media_url)}"><img src="${esc(focus ? post.media_url : post.thumb_url)}" alt="Image attached by ${esc(author.display_name)}" loading="lazy"></a>` : ""}
    ${link ? `<div class="unfurl" data-unfurl="${esc(link)}" hidden></div>` : ""}
    ${focus ? `<p class="stamp">${esc(fullTime(post.created_at))}</p>` : ""}
    <footer class="actions">
      <a class="act act-button" href="/p/${post.id}#reply" aria-label="Reply, ${plural(post.reply_count, "reply", "replies")}">${ICON.reply}<span class="act-label">Reply</span><span class="act-count">${post.reply_count ? number(post.reply_count) : ""}</span></a>
      ${likeForm(post, me)}
    </footer>
  </div>
</article>`;
}

export function postList(posts, me, more, empty, options = {}) {
  if (!posts.length) return `<div class="empty">${empty}</div>`;
  return `<div class="posts" data-posts>${posts.map(post => postItem(post, me, options)).join("\n")}</div>${more ? `<p class="more"><a class="button button-quiet" href="${esc(more)}" data-more>Show older posts</a></p>` : `<p class="end">That is everything.</p>`}`;
}

export function composer(me, options = {}) {
  const reply = options.replyTo;
  const action = reply ? `/p/${reply.id}/reply` : "/post";
  if (!me) {
    return `<div class="composer composer-guest" id="${reply ? "reply" : "compose"}"><p>${reply ? "Sign in to reply." : "You are reading as a guest."} <a href="/signin">Sign in</a> to post, reply, like and follow.</p></div>`;
  }
  return `<form class="composer" id="${reply ? "reply" : "compose"}" method="post" action="${action}" enctype="multipart/form-data" data-composer>
  <div class="composer-avatar">${avatar(me)}</div>
  <div class="composer-main">
    <label class="sr" for="composer-body">${reply ? `Reply to @${esc(reply.author.handle)}` : "Write a post"}</label>
    <textarea id="composer-body" name="body" rows="${reply ? 2 : 3}" maxlength="500" placeholder="${reply ? `Reply to @${esc(reply.author.handle)}` : "What did you make, fix or notice today?"}" data-body></textarea>
    <figure class="preview" data-preview hidden><img alt="The image you attached"><button type="button" class="button button-quiet button-small" data-remove>Remove image</button></figure>
    <div class="composer-bar">
      <label class="attach" title="Attach a PNG, JPEG, GIF or WebP up to 4 MB">${ICON.image}<span>Add image</span><input class="sr" type="file" name="image" accept="image/png,image/jpeg,image/gif,image/webp" data-file></label>
      <span class="counter" data-counter aria-live="polite">500</span>
      <button class="button button-primary" type="submit">${reply ? "Reply" : "Post"}</button>
    </div>
  </div>
</form>`;
}

function followForm(user, me) {
  if (me && (user.is_viewer || user.id === me.id)) return "";
  const on = Boolean(user.viewer_follows);
  return `<form method="post" action="/u/${encodeURIComponent(user.handle)}/${on ? "unfollow" : "follow"}" data-follow>
    <button type="submit" class="button ${on ? "button-quiet is-on" : "button-ink"} button-small" aria-pressed="${on}">${on ? "Following" : "Follow"}</button>
  </form>`;
}

export function personRow(user, me) {
  return `<li class="person">
    <a class="person-avatar" href="/u/${encodeURIComponent(user.handle)}" tabindex="-1" aria-hidden="true">${avatar(user)}</a>
    <div class="person-main">
      <a class="name" href="/u/${encodeURIComponent(user.handle)}">${esc(user.display_name)}</a>
      <span class="handle">@${esc(user.handle)}</span>
      ${user.bio ? `<p class="person-bio">${esc(user.bio)}</p>` : ""}
    </div>
    ${followForm(user, me)}
  </li>`;
}

function sideRail({ trending, suggestions, me }) {
  const tags = trending?.tags ?? [];
  const computed = trending?.computed_at ? `Counted ${ago(trending.computed_at) === "now" ? "just now" : `${ago(trending.computed_at)} ago`} by the trending job` : "Counted on request; the trending job has not run yet";
  return `<section class="rail-block" aria-labelledby="trending-title">
    <h2 id="trending-title">Trending tags</h2>
    ${tags.length ? `<ol class="trend">${tags.slice(0, 8).map(entry => `<li><a href="/tag/${encodeURIComponent(entry.tag)}"><span class="trend-tag">#${esc(entry.tag)}</span><span class="trend-count">${plural(entry.posts, trending.source === "trending function" ? "person" : "post", trending.source === "trending function" ? "people" : "posts")}</span></a></li>`).join("")}</ol><p class="rail-note" data-trending-source="${esc(trending.source)}">${esc(computed)}.</p>` : `<p class="rail-note">No tags yet. Put a #tag in a post to start one.</p>`}
  </section>
  ${suggestions?.length ? `<section class="rail-block" aria-labelledby="suggest-title">
    <h2 id="suggest-title">${me ? "People to follow" : "Widely followed"}</h2>
    <ul class="people people-compact">${suggestions.map(user => personRow({ ...user, bio: "" }, me)).join("")}</ul>
  </section>` : ""}`;
}

/** The strip at the foot of every page: which services answered, and what the database holds. */
function environment(env) {
  if (!env) return "";
  const rows = [];
  const row = (label, value, note = "") => rows.push(`<div class="env-row"><dt>${esc(label)}</dt><dd>${value}${note ? `<span class="env-note">${note}</span>` : ""}</dd></div>`);
  row("Web", `<b>${esc(env.web.service)}</b> in environment <b data-env="environment">${esc(env.web.environment)}</b>`, `replica ${esc(env.web.replica)}`);
  if (!env.api) {
    row("API", `<b class="bad">not answering</b> at ${esc(env.apiUrl)}`);
  } else {
    const { api } = env;
    row("API", `<b data-env="api">${esc(env.apiUrl)}</b>`, `replica ${esc(api.replica)}${env.apiPublicUrl ? `, public at ${esc(env.apiPublicUrl)}` : ""}`);
    const db = api.database;
    if (db?.ok) {
      row("Database", `<b data-env="db-host">${esc(db.host)}</b> / ${esc(db.name)}`, `Postgres ${esc(db.version)}, system id <span data-env="db-system">${esc(db.system_identifier)}</span>, migration ${esc(db.migration.name ?? db.migration.version)}`);
      row("Holds", `<b data-env="users">${number(db.counts.users)}</b> people, <b data-env="posts">${number(db.counts.posts)}</b> posts, <b data-env="follows">${number(db.counts.follows)}</b> follows, <b data-env="likes">${number(db.counts.likes)}</b> likes`, db.latest_post.id ? `newest post #${db.latest_post.id}, ${ago(db.latest_post.at) === "now" ? "just now" : `${ago(db.latest_post.at)} ago`}` : "");
    } else row("Database", `<b class="bad">unreachable</b>`, esc(db?.error ?? ""));
    const cache = api.cache;
    if (cache?.ok) row("Cache", `<b>${esc(cache.host)}</b>`, `${plural(cache.queue.waiting, "job")} waiting, worker ${cache.worker.heartbeat ? "alive" : "<span class=\"bad\">silent</span>"}, ${plural(cache.worker.jobs_processed, "job")} done${env.timeline ? `; this timeline came from the ${esc(env.timeline)}` : ""}`);
    else row("Cache", `<b class="bad">unreachable</b>`, esc(cache?.error ?? ""));
    const storage = api.storage;
    if (storage?.ok) row("Media", `<b>${esc(storage.bucket)}</b> at ${esc(storage.host)}`, `${storage.truncated ? "1,000+" : number(storage.objects)} objects`);
    else row("Media", `<b class="bad">unavailable</b>`, esc(storage?.error ?? ""));
  }
  return `<section class="env" aria-labelledby="env-title" data-environment>
    <h2 id="env-title">About this environment</h2>
    <dl>${rows.join("")}</dl>
  </section>`;
}

// ---------------------------------------------------------------- layout

export function layout({ title, me, theme, flash, main, rail, env, path, query = "", narrow = false }) {
  const nav = (href, label) => `<a href="${href}"${path === href ? ` aria-current="page"` : ""}>${label}</a>`;
  return `<!doctype html>
<html lang="en"${theme ? ` data-theme="${theme}"` : ""}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${esc(title)}${title === "Launchpad" ? "" : " · Launchpad"}</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Ccircle cx='12' cy='8.500' r='5.500' fill='%23f5b800'/%3E%3Crect x='3' y='18' width='18' height='3' rx='1.500' fill='%2314201d'/%3E%3C/svg%3E">
<link rel="stylesheet" href="/static/app.css">
<script src="/static/app.js" defer></script>
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="top">
  <div class="top-inner">
    <a class="wordmark" href="/" aria-label="Launchpad, home">${MARK}<span>Launchpad</span></a>
    <form class="search" action="/search" role="search">
      <label class="sr" for="q">Search people and tags</label>
      ${ICON.search}<input id="q" name="q" type="search" placeholder="Search people or #tags" value="${esc(query)}" autocomplete="off" data-search>
    </form>
    <nav class="nav" aria-label="Main">
      ${nav("/", "Home")}
      ${me ? nav(`/u/${encodeURIComponent(me.handle)}`, "Profile") : ""}
      ${me ? `<form method="post" action="/signout"><button class="nav-button" type="submit">Sign out</button></form>` : `${nav("/signin", "Sign in")}`}
      <form method="post" action="/theme" class="theme"><button class="nav-button" type="submit" name="to" value="${theme === "dark" ? "light" : "dark"}" data-theme-toggle aria-label="Switch between light and dark">Theme</button></form>
      ${me ? `<a class="me" href="/u/${encodeURIComponent(me.handle)}" aria-label="Signed in as ${esc(me.display_name)}" data-me="${esc(me.handle)}">${avatar(me, "s")}</a>` : ""}
    </nav>
  </div>
</header>
${flash ? `<div class="flash flash-${flash.kind}" role="${flash.kind === "error" ? "alert" : "status"}"><p>${esc(flash.text)}</p></div>` : ""}
<div class="page${narrow || !rail ? " page-narrow" : ""}">
  <main id="main" tabindex="-1">${main}</main>
  ${rail ? `<aside class="rail" aria-label="Trending and people">${sideRail(rail)}</aside>` : ""}
</div>
<footer class="foot">
  ${environment(env)}
  <p class="keys">Keys: <kbd>n</kbd> new post, <kbd>/</kbd> search, <kbd>j</kbd> and <kbd>k</kbd> move between posts, <kbd>l</kbd> like, <kbd>Enter</kbd> open.</p>
</footer>
</body>
</html>`;
}

// ---------------------------------------------------------------- pages

const tabs = items => `<nav class="tabs" aria-label="View">${items.map(item => `<a href="${esc(item.href)}"${item.on ? ` aria-current="page"` : ""}>${esc(item.label)}</a>`).join("")}</nav>`;

export function homePage({ me, view, posts, more }) {
  const following = view === "following";
  return `<h1 class="sr">${following ? "Home" : "Everyone"}</h1>
  ${composer(me)}
  ${me ? tabs([{ href: "/", label: "Following", on: following }, { href: "/everyone", label: "Everyone", on: !following }]) : `<h2 class="section">Latest from everyone</h2>`}
  ${postList(posts, me, more, following ? `<p>Nothing here yet. Your timeline fills with posts from people you follow.</p><p><a class="button button-ink" href="/everyone">See what everyone is posting</a></p>` : `<p>Nobody has posted yet. Be the first.</p>`)}`;
}

export function profilePage({ me, user, posts, more, withReplies }) {
  const base = `/u/${encodeURIComponent(user.handle)}`;
  const joined = new Date(user.created_at);
  return `<section class="profile" aria-labelledby="profile-name" data-profile="${esc(user.handle)}" data-user-id="${user.id}">
    <div class="profile-top">
      ${avatar(user, "xl")}
      <div class="profile-action">${user.is_viewer ? `<a class="button button-quiet button-small" href="/settings">Edit profile</a>` : followForm(user, me)}</div>
    </div>
    <h1 id="profile-name">${esc(user.display_name)}</h1>
    <p class="profile-handle">@${esc(user.handle)}${user.follows_viewer ? ` <span class="chip">Follows you</span>` : ""}</p>
    ${user.bio ? `<p class="profile-bio">${richText(user.bio)}</p>` : ""}
    <p class="profile-facts">
      <span><b>${number(user.posts)}</b> ${user.posts === 1 ? "post" : "posts"}</span>
      <a href="${base}/following"><b>${number(user.following)}</b> following</a>
      <a href="${base}/followers"><b data-followers>${number(user.followers)}</b> ${user.followers === 1 ? "follower" : "followers"}</a>
      <span>Joined ${MONTHS[joined.getUTCMonth()]} ${joined.getUTCFullYear()}</span>
    </p>
  </section>
  ${tabs([{ href: base, label: "Posts", on: !withReplies }, { href: `${base}?tab=replies`, label: "Posts and replies", on: withReplies }])}
  ${postList(posts, me, more, user.is_viewer ? `<p>You have not posted yet.</p><p><a class="button button-ink" href="/#compose">Write your first post</a></p>` : `<p>@${esc(user.handle)} has not posted yet.</p>`)}`;
}

export function peoplePage({ me, user, which, users, more }) {
  const base = `/u/${encodeURIComponent(user.handle)}`;
  return `<p class="back"><a href="${base}">Back to ${esc(user.display_name)}</a></p>
  <h1 class="title">${which === "followers" ? `People following @${esc(user.handle)}` : `People @${esc(user.handle)} follows`}</h1>
  ${users.length ? `<ul class="people">${users.map(person => personRow(person, me)).join("")}</ul>${more ? `<p class="more"><a class="button button-quiet" href="${esc(more)}">Show more people</a></p>` : ""}` : `<div class="empty"><p>${which === "followers" ? "No followers yet." : "Not following anyone yet."}</p></div>`}`;
}

export function threadPage({ me, post, ancestors, replies }) {
  return `<p class="back"><a href="/">Back to the timeline</a></p>
  <h1 class="sr">Post by ${esc(post.author.display_name)}</h1>
  <div class="thread">
    ${ancestors.map(parent => postItem(parent, me, { ancestor: true })).join("\n")}
    ${postItem(post, me, { focus: true, inThread: ancestors.length > 0 })}
  </div>
  ${composer(me, { replyTo: post })}
  <h2 class="section">${replies.length ? plural(replies.length, "reply", "replies") : "No replies yet"}</h2>
  ${replies.length ? `<div class="posts" data-posts>${replies.map(reply => postItem(reply, me, { inThread: true })).join("\n")}</div>` : ""}`;
}

export function tagPage({ me, tag, posts, more }) {
  return `<h1 class="title"><span class="tag-title">#${esc(tag)}</span></h1>
  ${postList(posts, me, more, `<p>No posts carry #${esc(tag)} yet.</p>`)}`;
}

export function searchPage({ me, query, users }) {
  return `<h1 class="title">${query ? `People matching “${esc(query)}”` : "Search"}</h1>
  ${!query ? `<div class="empty"><p>Type a name or a handle. Start with # to open a tag.</p></div>` : users.length ? `<ul class="people">${users.map(person => personRow(person, me)).join("")}</ul>` : `<div class="empty"><p>Nobody matches “${esc(query)}”. Handles are letters, digits and underscores.</p></div>`}`;
}

export function signInPage({ handle, samples, mode }) {
  const join = mode === "join";
  return `<div class="door">
  <h1>${join ? "Join Launchpad" : "Sign in"}</h1>
  <p class="door-lede">${join ? "Pick a handle. You can change your name and picture later." : "A place for short notes about what you are making."}</p>
  <form class="form" method="post" action="${join ? "/join" : "/session"}">
    <label for="handle">Handle</label>
    <input id="handle" name="handle" value="${esc(handle ?? "")}" autocomplete="username" autocapitalize="none" spellcheck="false" required maxlength="21" ${handle ? "" : "autofocus"} data-handle>
    ${join ? `<label for="display_name">Name</label><input id="display_name" name="display_name" autocomplete="name" maxlength="50" required>
    <label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email" required>` : ""}
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="${join ? "new-password" : "current-password"}" required ${join ? `minlength="8"` : ""} ${handle ? "autofocus" : ""}>
    ${join ? `<p class="hint">At least 8 characters.</p>` : ""}
    <button class="button button-primary" type="submit">${join ? "Create account" : "Sign in"}</button>
  </form>
  ${join ? `<p class="door-alt">Already here? <a href="/signin">Sign in</a></p>` : `<p class="door-alt">New here? <a href="/join">Create an account</a>, or <a href="/">keep reading as a guest</a>.</p>`}
  ${!join && samples?.length ? `<section class="samples" aria-labelledby="samples-title">
    <h2 id="samples-title">Sample accounts</h2>
    <p>This environment is seeded with invented people. They all share the demo password (<code>launchpad</code> unless the API was given another).</p>
    <ul>${samples.map(user => `<li><a href="/signin?handle=${encodeURIComponent(user.handle)}" data-sample="${esc(user.handle)}">${avatar(user, "s")}<span><b>${esc(user.display_name)}</b> @${esc(user.handle)}</span></a></li>`).join("")}</ul>
  </section>` : ""}
</div>`;
}

export function settingsPage({ me }) {
  return `<h1 class="title">Edit profile</h1>
  <form class="form form-wide" method="post" action="/settings" enctype="multipart/form-data">
    <div class="form-avatar">${avatar(me, "xl")}<div><label for="avatar">Picture</label><input id="avatar" name="avatar" type="file" accept="image/png,image/jpeg,image/gif,image/webp"><p class="hint">PNG, JPEG, GIF or WebP, up to 4 MB.</p></div></div>
    <label for="display_name">Name</label>
    <input id="display_name" name="display_name" value="${esc(me.display_name)}" maxlength="50" required>
    <label for="bio">Bio</label>
    <textarea id="bio" name="bio" rows="3" maxlength="160">${esc(me.bio)}</textarea>
    <p class="hint">Up to 160 characters.</p>
    <div class="form-actions"><button class="button button-primary" type="submit">Save changes</button><a class="button button-quiet" href="/u/${encodeURIComponent(me.handle)}">Cancel</a></div>
  </form>`;
}

export function messagePage({ heading, text, action }) {
  return `<div class="door"><h1>${esc(heading)}</h1><p class="door-lede">${esc(text)}</p>${action ? `<p><a class="button button-ink" href="${esc(action.href)}">${esc(action.label)}</a></p>` : ""}</div>`;
}
