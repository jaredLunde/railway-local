// Small improvements on pages that already work without this file: likes and
// follows without a reload, a character count, an image preview, older posts
// appended in place, link previews, and keyboard shortcuts.
(() => {
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const signedIn = Boolean($("[data-me]"));

  const post = (form, body) => fetch(form.action, { method: "POST", headers: { accept: "application/json" }, body, credentials: "same-origin" });

  function notice(text) {
    let bar = $(".flash");
    if (!bar) {
      bar = document.createElement("div");
      $(".page").before(bar);
    }
    bar.className = "flash flash-error";
    bar.setAttribute("role", "alert");
    bar.innerHTML = "<p></p>";
    bar.firstChild.textContent = text;
  }

  // ------------------------------------------------------------ like, follow
  document.addEventListener("submit", async event => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !signedIn) return;
    if (form.matches("[data-like]")) {
      event.preventDefault();
      const button = $("button", form);
      const count = $("[data-count]", form);
      const turningOn = !button.classList.contains("is-on");
      // Show the result at once; put it back if the server disagrees.
      const paint = (on, total) => {
        button.classList.toggle("is-on", on);
        button.setAttribute("aria-pressed", String(on));
        $(".act-label", form).textContent = on ? "Liked" : "Like";
        form.action = form.action.replace(/\/(like|unlike)$/, on ? "/unlike" : "/like");
        if (total !== undefined) count.textContent = total > 0 ? total.toLocaleString("en-US") : "";
      };
      const before = Number(count.textContent.replace(/,/g, "") || 0);
      const action = form.action;
      paint(turningOn, Math.max(0, before + (turningOn ? 1 : -1)));
      if (turningOn) {
        button.classList.add("is-fresh");
        setTimeout(() => button.classList.remove("is-fresh"), 500);
      }
      try {
        const response = await fetch(action, { method: "POST", headers: { accept: "application/json" }, credentials: "same-origin" });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "That did not work.");
        paint(data.liked, data.like_count);
        form.dataset.saved = String(data.liked);
      } catch (error) {
        paint(!turningOn, before);
        notice(error.message);
      }
    } else if (form.matches("[data-follow]")) {
      event.preventDefault();
      const button = $("button", form);
      button.disabled = true;
      try {
        const response = await post(form);
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "That did not work.");
        button.textContent = data.following ? "Following" : "Follow";
        button.className = `button ${data.following ? "button-quiet is-on" : "button-ink"} button-small`;
        button.setAttribute("aria-pressed", String(data.following));
        form.action = form.action.replace(/\/(follow|unfollow)$/, data.following ? "/unfollow" : "/follow");
        const followers = form.closest("[data-profile]") && $("[data-followers]");
        if (followers) followers.textContent = data.followers.toLocaleString("en-US");
      } catch (error) {
        notice(error.message);
      }
      button.disabled = false;
    }
  });

  // ------------------------------------------------------------ composer
  for (const form of $$("[data-composer]")) {
    const body = $("[data-body]", form);
    const counter = $("[data-counter]", form);
    const file = $("[data-file]", form);
    const preview = $("[data-preview]", form);
    const submit = $("button[type=submit]", form);
    const refresh = () => {
      const left = 500 - [...body.value.trim()].length;
      counter.textContent = String(left);
      counter.classList.toggle("is-low", left < 40);
      submit.disabled = left < 0 || (left === 500 && !file.files.length);
      body.style.height = "auto";
      body.style.height = `${Math.min(body.scrollHeight + 2, 420)}px`;
    };
    body.addEventListener("input", refresh);
    body.addEventListener("keydown", event => {
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !submit.disabled) form.requestSubmit();
    });
    file.addEventListener("change", () => {
      const chosen = file.files[0];
      if (chosen && chosen.size > 4 * 1024 * 1024) {
        file.value = "";
        notice("Images can be up to 4 MB.");
      }
      const shown = file.files[0];
      preview.hidden = !shown;
      if (shown) $("img", preview).src = URL.createObjectURL(shown);
      refresh();
    });
    $("[data-remove]", form).addEventListener("click", () => {
      file.value = "";
      preview.hidden = true;
      refresh();
    });
    form.addEventListener("submit", () => {
      submit.disabled = true;
      submit.textContent = submit.textContent.trim() === "Reply" ? "Replying" : "Posting";
    });
    refresh();
  }
  if (location.hash === "#reply" || location.hash === "#compose") $("[data-body]")?.focus();

  // ------------------------------------------------------------ older posts, appended in place
  document.addEventListener("click", async event => {
    const link = event.target.closest?.("[data-more]");
    if (!link) return;
    event.preventDefault();
    link.textContent = "Loading";
    try {
      const url = new URL(link.href);
      url.searchParams.set("fragment", "1");
      const response = await fetch(url, { credentials: "same-origin" });
      if (!response.ok) throw new Error();
      const list = $("[data-posts]");
      const first = list.children.length;
      list.insertAdjacentHTML("beforeend", await response.text());
      unfurlAll(list);
      const more = response.headers.get("x-more");
      if (more) {
        link.href = more;
        link.textContent = "Show older posts";
      } else {
        link.parentElement.outerHTML = `<p class="end">That is everything.</p>`;
      }
      list.children[first]?.focus({ preventScroll: true });
    } catch {
      location.href = link.href;
    }
  });

  // ------------------------------------------------------------ link previews
  async function unfurl(slot) {
    const url = slot.dataset.unfurl;
    delete slot.dataset.unfurl;
    try {
      const data = await (await fetch(`/unfurl?url=${encodeURIComponent(url)}`)).json();
      if (!data.ok || !data.title) return; // the link in the post is enough
      const card = document.createElement("a");
      card.href = data.url || url;
      card.rel = "noopener nofollow ugc";
      const title = document.createElement("b");
      title.textContent = data.title;
      card.append(title);
      if (data.description) {
        const description = document.createElement("span");
        description.textContent = data.description;
        card.append(description);
      }
      const host = document.createElement("small");
      host.textContent = data.site || data.host;
      card.append(host);
      slot.append(card);
      slot.hidden = false;
    } catch {}
  }
  function unfurlAll(root) {
    const slots = $$("[data-unfurl]", root);
    if (!("IntersectionObserver" in window)) return slots.slice(0, 5).forEach(unfurl);
    // A hidden element never intersects: watch its post instead.
    for (const slot of slots) {
      const host = slot.closest(".post");
      const one = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) {
          one.disconnect();
          unfurl(slot);
        }
      }, { rootMargin: "300px" });
      one.observe(host);
    }
  }
  unfurlAll(document);

  // ------------------------------------------------------------ theme
  // The server only knows a choice made earlier; the system setting is known here.
  const toggle = $("[data-theme-toggle]");
  if (toggle && !document.documentElement.dataset.theme) toggle.value = matchMedia("(prefers-color-scheme: dark)").matches ? "light" : "dark";

  // ------------------------------------------------------------ sign-in samples
  document.addEventListener("click", event => {
    const sample = event.target.closest?.("[data-sample]");
    const handle = $("[data-handle]");
    if (!sample || !handle) return;
    event.preventDefault();
    handle.value = sample.dataset.sample;
    $("#password").focus();
  });

  // ------------------------------------------------------------ keys
  let current = -1;
  const select = index => {
    const posts = $$(".post");
    if (!posts.length) return;
    current = Math.max(0, Math.min(posts.length - 1, index));
    posts.forEach(item => item.classList.remove("is-current"));
    const target = posts[current];
    target.classList.add("is-current");
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  };
  document.addEventListener("keydown", event => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const typing = event.target.matches?.("input, textarea, select, [contenteditable]");
    if (event.key === "Escape" && typing) return event.target.blur();
    if (typing) return;
    if (event.key === "/") {
      event.preventDefault();
      $("[data-search]").focus();
    } else if (event.key === "n") {
      const body = $("[data-body]");
      event.preventDefault();
      if (body) body.focus();
      else location.href = signedIn ? "/#compose" : "/signin";
    } else if (event.key === "j") select(current + 1);
    else if (event.key === "k") select(current - 1);
    else if (event.key === "l" && current >= 0) $("[data-like] button", $$(".post")[current])?.click();
    else if (event.key === "Enter" && current >= 0 && event.target.matches(".post")) location.href = `/p/${$$(".post")[current].dataset.post}`;
  });
})();
