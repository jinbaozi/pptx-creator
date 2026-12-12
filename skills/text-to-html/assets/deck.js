(() => {
  const WIDTH = 1280;
  const HEIGHT = 720;
  const slides = [...document.querySelectorAll(".pptx-slide")];
  const counter = document.querySelector(".deck-counter");
  const previous = document.querySelector("[data-nav='previous']");
  const next = document.querySelector("[data-nav='next']");
  const readerHeading = document.querySelector(".mobile-reader-heading");
  const readerContent = document.querySelector(".mobile-reader-content");
  let activeIndex = 0;

  function scaleDeck() {
    const scale = Math.min(window.innerWidth / WIDTH, window.innerHeight / HEIGHT);
    document.documentElement.style.setProperty("--deck-scale", String(scale));
  }

  function relativeRect(baseElement, element) {
    const base = baseElement.getBoundingClientRect();
    const rect = element.getBoundingClientRect();
    const slide = element.closest(".pptx-slide");
    const slideWidth = slide?.getBoundingClientRect().width || WIDTH;
    const scale = slideWidth / WIDTH || 1;
    return {
      left: (rect.left - base.left) / scale,
      right: (rect.right - base.left) / scale,
      top: (rect.top - base.top) / scale,
      bottom: (rect.bottom - base.top) / scale,
      width: rect.width / scale,
      height: rect.height / scale
    };
  }

  function layoutConnectors(slide) {
    for (const connector of slide.querySelectorAll("[data-connector]")) {
      const source = slide.querySelector(`[data-pptx-id="${CSS.escape(connector.dataset.sourceId || "")}"]`);
      const target = slide.querySelector(`[data-pptx-id="${CSS.escape(connector.dataset.targetId || "")}"]`);
      const svg = connector.ownerSVGElement;
      if (!source || !target || !svg) continue;
      const from = relativeRect(svg, source);
      const to = relativeRect(svg, target);
      const svgRect = relativeRect(svg, svg);
      svg.setAttribute("viewBox", `0 0 ${svgRect.width} ${svgRect.height}`);
      const x1 = from.right;
      const y1 = from.top + from.height / 2;
      const x2 = to.left;
      const y2 = to.top + to.height / 2;
      const bend = x1 + Math.max(10, (x2 - x1) / 2);
      connector.setAttribute("d", `M ${x1} ${y1} L ${bend} ${y1} L ${bend} ${y2} L ${x2} ${y2}`);
      connector.dataset.x1 = String(x1);
      connector.dataset.y1 = String(y1);
      connector.dataset.x2 = String(x2);
      connector.dataset.y2 = String(y2);
    }
  }

  function layoutAllConnectors() {
    for (const slide of slides) layoutConnectors(slide);
  }

  function renderReader(slide) {
    const authored = slide.hasAttribute("data-design");
    readerHeading.textContent = slide.querySelector("h1")?.textContent?.trim() || `第 ${activeIndex + 1} 页`;
    readerContent.replaceChildren();
    const seen = new Set([readerHeading.textContent]);
    function paragraph(value) {
      if (!value || (!authored && seen.has(value))) return;
      seen.add(value);
      const p = document.createElement("p");
      p.textContent = value;
      readerContent.append(p);
    }
    for (const node of slide.querySelectorAll("[data-pptx-kind]")) {
      const kind = node.dataset.pptxKind;
      if (authored && kind === "table") {
        const table = document.createElement("table");
        for (const row of node.rows) {
          const tr = table.insertRow();
          for (const cell of row.cells) {
            const copy = document.createElement(cell.localName);
            if (cell.scope) copy.scope = cell.scope;
            copy.textContent = cell.textContent;
            tr.append(copy);
          }
        }
        readerContent.append(table);
      } else if (authored && kind === "image") {
        const image = new Image();
        image.src = node.src;
        image.alt = node.alt;
        readerContent.append(image);
      } else if (authored && kind === "chart") {
        for (const point of JSON.parse(node.dataset.pptxChart).data) {
          const values = point.series ? Object.entries(point.series).map(([name, v]) => name + " " + v).join("，") : point.value;
          paragraph(point.label + "　" + values);
        }
      } else if (kind === "text") {
        if (authored && node.closest("table, .native-chart")) continue;
        if (/(?:-title|-sources|-folio|-number-\d+|-index-\d+|-dot-\d+)$/.test(node.dataset.pptxId)) continue;
        paragraph(node.textContent?.replace(/\s+/g, " ").trim());
      }
    }
    readerContent.parentElement.scrollTop = 0;
  }

  function goTo(index, updateHash = true) {
    if (slides.length === 0) return;
    const last = slides[activeIndex];
    activeIndex = Math.max(0, Math.min(slides.length - 1, Math.trunc(Number(index) || 0)));
    const active = slides[activeIndex];
    if (last !== active) {
      last.classList.remove("is-active");
      last.setAttribute("aria-hidden", "true");
    }
    active.classList.add("is-active");
    active.setAttribute("aria-hidden", "false");
    if (last !== active && updateHash && matchMedia("screen and (prefers-reduced-motion: no-preference)").matches) {
      const focus = active.querySelector("[data-fade]");
      if (focus) focus.animate([{ opacity: 0.35 }, { opacity: 1 }], {
        duration: Number(focus.dataset.fade), easing: `cubic-bezier(${focus.dataset.easing})`
      });
    }
    if (counter) counter.textContent = `${activeIndex + 1} / ${slides.length}`;
    if (previous) previous.disabled = activeIndex === 0;
    if (next) next.disabled = activeIndex === slides.length - 1;
    if (readerHeading && readerContent) renderReader(active);
    if (updateHash) history.replaceState(null, "", `#slide-${activeIndex + 1}`);
    requestAnimationFrame(() => layoutConnectors(slides[activeIndex]));
  }

  function indexFromHash() {
    const match = window.location.hash.match(/^#slide-(\d+)$/);
    return match ? Number(match[1]) - 1 : 0;
  }

  previous?.addEventListener("click", () => goTo(activeIndex - 1));
  next?.addEventListener("click", () => goTo(activeIndex + 1));
  window.addEventListener("keydown", (event) => {
    if (["ArrowRight", "PageDown", " "].includes(event.key)) {
      event.preventDefault();
      goTo(activeIndex + 1);
    } else if (["ArrowLeft", "PageUp"].includes(event.key)) {
      event.preventDefault();
      goTo(activeIndex - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      goTo(0);
    } else if (event.key === "End") {
      event.preventDefault();
      goTo(slides.length - 1);
    }
  });
  window.addEventListener("hashchange", () => goTo(indexFromHash(), false));
  window.addEventListener("resize", () => {
    scaleDeck();
    requestAnimationFrame(layoutAllConnectors);
  });

  window.__deck = {
    goTo,
    get activeIndex() {
      return activeIndex;
    },
    get slideCount() {
      return slides.length;
    },
    layoutConnectors: layoutAllConnectors
  };

  scaleDeck();
  goTo(indexFromHash(), false);
  requestAnimationFrame(layoutAllConnectors);
})();
