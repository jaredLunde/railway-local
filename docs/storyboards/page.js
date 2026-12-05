(() => {
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const behavior = reduce ? "auto" : "smooth";

  // Strips: Previous / Next and arrow keys move one frame; buttons disable at the ends.
  for (const board of document.querySelectorAll(".board")) {
    const strip = board.querySelector(".strip");
    const cells = [...strip.children];
    const buttons = [...board.querySelectorAll(".nav button")];
    const current = () => {
      const left = strip.getBoundingClientRect().left;
      let best = 0;
      let distance = Infinity;
      cells.forEach((cell, index) => {
        const gap = Math.abs(cell.getBoundingClientRect().left - left);
        if (gap < distance) { distance = gap; best = index; }
      });
      return best;
    };
    const go = direction => {
      const target = cells[Math.max(0, Math.min(cells.length - 1, current() + direction))];
      strip.scrollTo({ left: target.offsetLeft - strip.offsetLeft, behavior });
    };
    const sync = () => {
      const max = strip.scrollWidth - strip.clientWidth;
      buttons[0].disabled = strip.scrollLeft <= 2;
      buttons[1].disabled = strip.scrollLeft >= max - 2;
      board.classList.toggle("fits", max <= 2);
    };
    buttons.forEach(button => button.addEventListener("click", () => go(Number(button.dataset.dir))));
    strip.addEventListener("keydown", event => {
      if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
      if (strip.scrollWidth - strip.clientWidth <= 2) return;
      event.preventDefault();
      go(event.key === "ArrowRight" ? 1 : -1);
    });
    strip.addEventListener("scroll", sync, { passive: true });
    addEventListener("resize", sync);
    sync();
  }

  // Lightbox for the real captures.
  const box = document.getElementById("lightbox");
  const image = box.querySelector("img");
  const caption = box.querySelector("p");
  document.addEventListener("click", event => {
    const shot = event.target.closest(".shot");
    if (shot) {
      const inner = shot.querySelector("img");
      const cell = shot.closest(".cell");
      image.src = shot.dataset.full;
      image.alt = inner.alt;
      caption.textContent = inner.alt + (cell ? "  ·  " + cell.querySelector(".from").textContent : "");
      if (box.showModal) box.showModal(); else box.setAttribute("open", "");
      return;
    }
    if (box.open && (event.target === box || event.target.closest(".stage") || event.target.closest(".close"))) box.close();
  });

  // A deep link to a frame (#s2-4) also marks it.
  const mark = () => {
    document.querySelectorAll(".cell.target").forEach(cell => cell.classList.remove("target"));
    const id = location.hash.slice(1);
    if (!/^s\d-\d$/.test(id)) return;
    const cell = document.getElementById(id);
    if (cell) cell.classList.add("target");
  };
  addEventListener("hashchange", mark);
  mark();
})();
