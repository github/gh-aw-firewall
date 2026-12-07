// Talk content for the cracktro runtime (runtime.js): slides, band themes, skins, sound and typography.
// Written once by the cracktro skill's scaffold.mjs, then edited by hand: rerunning the scaffold refreshes runtime.js and
// the fonts only. This deck tells the history of AWF (gh-aw-firewall) from its first commit to December 2026.
// Keep the slide list (slides.md: Id, Summary, Keywords, Captions) in step with every slide added, moved or reworded here.
// Measured figures come from git (first-parent commits on main) and GitHub releases, snapshot 6 Dec 2026.
(() => {
  const TITLE = "AWF: a history";
  const W = 1920,
    H = 1080;

  // ---------- data (snapshot 6 Dec 2026; window 16 Oct 2025 – 6 Dec 2026) ----------
  const MONTHS = ["2025-10", "2025-11", "2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12"];
  const COMMITS = [31, 26, 37, 86, 176, 87, 177, 364, 364, 287, 225, 275, 417, 440, 98];
  const RELEASES = [1, 4, 3, 10, 34, 12, 14, 18, 25, 22, 13, 18, 45, 16, 2];
  // First-parent commits on main per day, 2025-10-16 .. 2026-12-06 (417 days, 3,090 commits).
  const DAILY = [1,0,0,0,0,0,14,0,1,0,0,3,0,0,12,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1,0,0,2,0,0,0,2,10,11,0,0,0,0,0,5,2,4,0,0,0,0,0,0,0,0,0,0,0,0,0,2,24,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,8,4,2,0,0,0,0,1,0,6,10,2,30,3,0,0,0,4,9,0,0,3,0,0,0,4,0,0,3,5,18,20,13,0,1,11,14,3,19,10,8,2,9,2,4,10,0,0,0,1,6,10,7,0,0,0,0,0,0,6,0,0,0,0,4,12,27,1,4,0,1,4,0,3,2,0,0,4,0,5,4,0,2,3,1,4,10,15,4,2,2,12,8,7,13,4,17,9,2,6,5,4,6,4,1,9,3,2,4,4,3,2,6,5,3,5,7,5,9,12,12,12,5,10,7,8,25,19,10,15,18,10,5,19,16,17,16,5,7,12,25,16,1,12,8,13,8,15,10,14,15,14,9,5,9,21,8,15,6,13,17,18,12,18,7,6,11,12,10,17,7,15,11,9,15,14,11,17,12,9,8,6,8,16,15,8,8,6,15,7,4,10,8,12,10,8,12,5,11,10,3,6,5,16,7,9,10,6,3,7,5,7,9,2,12,3,12,13,6,8,6,8,4,2,2,8,8,10,6,12,10,8,7,4,8,9,1,4,21,8,13,4,9,6,3,16,6,4,11,4,4,2,12,4,12,4,3,6,6,7,13,14,14,8,13,15,16,22,16,17,16,6,9,10,15,19,9,7,6,9,21,37,17,17,36,9,12,20,16,20,7,0,17,19,1,7,6,1,19,12,6,11,12,14,11,17,18,16,19,16,14,8,15,12,16,13,16,11,20,7,15,16,21,16,21,12,18,16,16,17,21,17,20,15,14,11];
  const monthLabel = m => ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(m.slice(5)) - 1];

  // ---------- styles ----------
  // Prefix: hx- (history). Families come from TYPE as var(--sans), var(--display) and var(--mono); never hard-code one.
  const css = `
    .hx { --ac: #79c0ff; --ac2: #4493f8; color: #e6edf3; font: 400 32px/1.4 var(--sans); box-sizing: border-box;
      padding: 96px 140px 150px; display: grid; grid-template-rows: auto 1fr; gap: 40px; }
    .hx *, .hx *::before, .hx *::after { box-sizing: border-box; }
    .hx.origins { --ac: #79c0ff; --ac2: #4493f8; }
    .hx.hardening { --ac: #ffa657; --ac2: #f0883e; }
    .hx.credentials { --ac: #d2a8ff; --ac2: #ab7df8; }
    .hx.runtimes { --ac: #56d4dd; --ac2: #2fb4bd; }
    .hx.scale { --ac: #e3b341; --ac2: #d29922; }
    .hx.home { --ac: #5fed83; --ac2: #0fbf3e; }
    .hx-h { display: grid; gap: 16px; align-content: start; }
    .hx-h .kicker { color: #9198a1; }
    .hx h2 { margin: 0; font: 700 80px/1.04 var(--display); font-variation-settings: "wght" 700, "wdth" var(--wdth); color: #f0f6fc; }
    .hx h2 em { font-style: normal; color: var(--ac); }
    .hx-lede { margin: 0; max-width: 1500px; font-size: 32px; color: #c9d1d9; }
    .hx-card { background: #151b23e0; border: 1px solid #30363d; border-radius: 20px; padding: 24px 30px; display: grid; gap: 10px; align-content: start; }
    .hx-card h3 { margin: 0; font: 700 32px/1.2 var(--display); font-variation-settings: "wght" 700, "wdth" var(--wdth); color: #f0f6fc; }
    .hx-card p { margin: 0; color: #c9d1d9; font-size: 25px; line-height: 1.4; }
    .hx-date { font: 500 20px/1 var(--mono); letter-spacing: .08em; text-transform: uppercase; color: var(--ac); }
    .hx code { font-family: var(--mono); color: var(--ac); font-size: .92em; }
    .hx-note { margin: 0; font: 400 24px/1.4 var(--sans); color: #9198a1; }
    .hx-note b { color: #e6edf3; font-weight: 600; }
    .hx-grid { display: grid; gap: 22px; align-content: start; }
    .hx-grid.g2 { grid-template-columns: repeat(2, 1fr); }
    .hx-grid.g3 { grid-template-columns: repeat(3, 1fr); }
    .hx-grid.g4 { grid-template-columns: repeat(4, 1fr); }
    .hx [data-at] { transition: opacity .45s ease, transform .45s cubic-bezier(.2,.9,.2,1), border-color .45s ease; }
    .hx [data-at]:not(.on) { opacity: .16; transform: translateY(10px); }
    .hx [data-at].on.hx-card { border-color: color-mix(in srgb, var(--ac) 55%, #30363d); }
    @media (prefers-reduced-motion: reduce) { .hx [data-at] { transition: none; } .hx [data-at]:not(.on) { transform: none; } }

    /* title and finale */
    .hx-title { display: grid; grid-template-rows: auto; place-content: center; justify-items: center; text-align: center; gap: 30px; padding: 0 120px 120px; overflow: hidden; }
    .hx-title h1 { position: relative; max-width: 1640px; margin: 0; font: 800 120px/1.08 var(--display); color: #f0f6fc; --lg: #5fed83; }
    .hx-title .kicker { position: relative; color: #8cf2a6; }
    .hx-title p { position: relative; margin: 0; max-width: 1320px; font-size: 34px; color: #c9d1d9; }
    .hx-stats { position: relative; display: grid; grid-template-columns: repeat(4, 1fr); gap: 20px; width: min(1440px, 100%); }
    .hx-stat { display: grid; gap: 6px; padding: 20px 24px; border: 1px solid #3d444d; border-radius: 16px; background: #0d1117e8; }
    .hx-stat b { font: 700 56px/1 var(--display); color: #f0f6fc; }
    .hx-stat span { font: 500 19px/1.2 var(--mono); letter-spacing: .08em; text-transform: uppercase; color: #8cf2a6; }
    .hx-bars { position: absolute; inset: 0; pointer-events: none; }
    .hx-bars i { position: absolute; left: 0; right: 0; top: 34%; height: 18px; opacity: .1;
      background: linear-gradient(#0a241b, #08872b 30%, #8cf2a6 50%, #08872b 70%, #0a241b);
      animation: hx-bar 18s ease-in-out infinite; animation-delay: calc(var(--n) * -1.4s); }
    @keyframes hx-bar { 0%, 100% { transform: translateY(-48px); } 50% { transform: translateY(48px); } }
    .hx-scroll { position: absolute; left: 0; right: 0; bottom: 118px; height: 90px; overflow: hidden; font: 700 30px/90px var(--mono); color: #8cf2a6;
      -webkit-mask-image: linear-gradient(90deg, transparent, #000 12%, #000 88%, transparent); mask-image: linear-gradient(90deg, transparent, #000 12%, #000 88%, transparent); }
    .hx-scroll > span { position: absolute; left: 0; top: 0; white-space: nowrap; animation: hx-marq 64s linear infinite; }
    .hx-scroll i { display: inline-block; font-style: normal; animation: hx-wave 4s ease-in-out infinite; animation-delay: calc(var(--i) * -.16s); }
    @keyframes hx-marq { from { transform: translateX(${W}px); } to { transform: translateX(-100%); } }
    @keyframes hx-wave { 0%, 100% { transform: translateY(-4px); } 50% { transform: translateY(4px); } }
    @media (prefers-reduced-motion: reduce) { .hx-bars, .hx-scroll { display: none; } }

    /* traffic diagram (svg) */
    .hx-flow { width: 100%; height: auto; }
    .hx-flow .box { fill: #151b23; stroke: #3d444d; stroke-width: 2; }
    .hx-flow .box.hot { stroke: var(--ac); stroke-width: 3; }
    .hx-flow .zone { fill: none; stroke: #3d444d; stroke-width: 2; stroke-dasharray: 10 8; }
    .hx-flow text { fill: #f0f6fc; font: 700 30px var(--sans); }
    .hx-flow .sub { fill: #9198a1; font: 500 20px var(--mono); }
    .hx-flow .lbl { fill: var(--ac); font: 500 19px var(--mono); letter-spacing: .08em; }
    .hx-flow .wire { fill: none; stroke: #8b949e; stroke-width: 3; }
    .hx-flow .wire.ok { stroke: var(--ac); }
    .hx-flow .wire.no { stroke: #ffa657; stroke-dasharray: 8 8; }
    .hx-flow .pkt { fill: var(--ac); }
    .slide.active .hx-flow .pkt { animation: hx-pkt 3.2s linear infinite; offset-rotate: 0deg; }
    @keyframes hx-pkt { from { offset-distance: 0%; } to { offset-distance: 100%; } }
    @media (prefers-reduced-motion: reduce) { .hx-flow .pkt { display: none; } }

    /* dated list */
    .hx-list { display: grid; gap: 0; }
    .hx-li { display: grid; grid-template-columns: 220px 1fr; gap: 28px; align-items: baseline; padding: 16px 0; border-top: 1px solid #30363d; }
    .hx-li:first-child { border-top: 0; }
    .hx-li .hx-date { font-size: 22px; }
    .hx-li strong { font: 700 32px/1.25 var(--display); color: #f0f6fc; }
    .hx-li p { margin: 4px 0 0; font-size: 25px; color: #c9d1d9; }

    /* ladder of isolation runtimes */
    .hx-ladder { display: grid; grid-template-columns: repeat(5, 1fr); gap: 18px; align-items: end; }
    .hx-rung { display: grid; gap: 10px; align-content: start; padding: 22px 22px 26px; border: 1px solid #30363d; border-radius: 18px; background: #151b23e0;
      border-top: 6px solid color-mix(in srgb, var(--ac) calc(var(--k) * 20% + 20%), #30363d); min-height: calc(220px + var(--k) * 60px); }
    .hx-rung h3 { margin: 0; font: 700 30px/1.15 var(--display); color: #f0f6fc; }
    .hx-rung p { margin: 0; font-size: 22px; color: #c9d1d9; }
    .hx-axis { display: flex; justify-content: space-between; margin-top: 14px; font: 500 20px var(--mono); color: #9198a1; }

    /* container stack */
    .hx-stack { display: grid; grid-template-columns: repeat(4, 1fr); gap: 18px; }
    .hx-ctr { display: grid; gap: 8px; padding: 20px 24px; border-radius: 16px; border: 1px solid #30363d; background: #151b23e0; }
    .hx-ctr b { font: 700 28px/1.15 var(--display); color: #f0f6fc; }
    .hx-ctr span { font: 500 18px/1.3 var(--mono); color: #9198a1; }
    .hx-ctr .hx-date { font-size: 18px; }

    /* bar chart */
    .hx-chart { display: grid; grid-template-rows: 1fr auto; gap: 14px; padding: 26px 30px 20px; border: 1px solid #30363d; border-radius: 18px; background: #151b23e0; }
    .hx-plot { position: relative; display: flex; align-items: end; gap: 14px; height: 470px; border-bottom: 2px solid #8b949e; }
    .hx-bar { position: relative; display: flex; flex: 1; height: 100%; flex-direction: column; justify-content: end; text-align: center; }
    .hx-bar b { color: #c9d1d9; font: 500 20px var(--mono); padding-bottom: 6px; }
    .hx-bar i { display: block; height: var(--h); border-radius: 6px 6px 0 0; background: #6e7681; transform-origin: bottom; }
    .hx-bar.hot i { background: var(--ac); }
    .hx-bar.hot b { color: #f0f6fc; }
    .slide.active .hx-bar i { animation: hx-grow .65s ease-out both; animation-delay: calc(var(--i) * 45ms); }
    @keyframes hx-grow { from { transform: scaleY(0); } to { transform: scaleY(1); } }
    @media (prefers-reduced-motion: reduce) { .slide.active .hx-bar i { animation: none; } }
    .hx-x { display: flex; gap: 14px; }
    .hx-x span { flex: 1; text-align: center; font: 500 18px/1.25 var(--mono); color: #9198a1; }
    .hx-x span em { display: block; font-style: normal; color: #6e7681; }

    /* road: timeline plus activity grid */
    .hx-road { display: grid; gap: 6px; justify-items: center; align-content: start; margin: 0 -140px; }
    .hx-road > :first-child { width: ${W}px; }
  `;

  // ---------- slides ----------
  const slides = ({ h, letters, resetIndex }) => {
    const out = [];
    const { aw } = window.CracktroDeck;
    const head = (kicker, title, lede) => h("header", { class: "hx-h" }, h("div", { class: "kicker" }, kicker), h("h2", {}, ...[].concat(title)), lede ? h("p", { class: "hx-lede" }, ...[].concat(lede)) : null);
    const em = t => h("em", {}, t);
    const card = (date, title, ...body) => h("div", { class: "hx-card" }, date ? h("div", { class: "hx-date" }, date) : null, title ? h("h3", {}, title) : null, ...body);
    const p = (...t) => h("p", {}, ...t);
    const at = (n, el) => (el.setAttribute("data-at", String(n)), el);
    const li = (date, title, body) => h("div", { class: "hx-li" }, h("div", { class: "hx-date" }, date), h("div", {}, h("strong", {}, title), body ? p(body) : null));
    // In-slide steps: → (Space, Enter) and ← (Backspace) walk 0..n before the slide changes; ⌘/Alt+→ skips them.
    const steps = (el, n) => {
      let i = 0;
      const paint = () => el.querySelectorAll("[data-at]").forEach(x => x.classList.toggle("on", Number(x.getAttribute("data-at")) <= i));
      paint();
      return {
        enter(dir) {
          i = dir < 0 ? n : 0;
          paint();
        },
        steps: () => [i, n],
        onNext() {
          if (i >= n) return false;
          i++;
          paint();
          return true;
        },
        onPrev() {
          if (i <= 0) return false;
          i--;
          paint();
          return true;
        },
      };
    };
    const stepped = (o, el, n) => {
      const st = steps(el, n);
      return { ...o, el, enter: st.enter, steps: st.steps, onNext: st.onNext, onPrev: st.onPrev };
    };
    const scroller = text =>
      h(
        "div",
        { class: "hx-scroll", "aria-hidden": "true" },
        h(
          "span",
          {},
          [...text].map((c, i) => h("i", { "--i": i }, c === " " ? "\u00a0" : c))
        )
      );
    const bars = () =>
      h(
        "div",
        { class: "hx-bars", "aria-hidden": "true" },
        [0, 1, 2, 3, 4].map(n => h("i", { "--n": n }))
      );
    const svg = (cls, viewBox, label, inner) => {
      const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      s.setAttribute("class", cls);
      s.setAttribute("viewBox", viewBox);
      s.setAttribute("role", "img");
      s.setAttribute("aria-label", label);
      s.innerHTML = inner;
      return s;
    };
    const chart = (values, hot, unit, label, caption) => {
      const max = Math.max(...values);
      return h(
        "figure",
        { class: "hx-chart", role: "img", "aria-label": label, style: { margin: 0 } },
        h(
          "div",
          {},
          h(
            "div",
            { class: "hx-plot" },
            values.map((v, i) => h("div", { class: "hx-bar" + (hot(v, i) ? " hot" : ""), "--i": i }, h("b", {}, String(v)), h("i", { "--h": `${(v / max) * 88}%` })))
          ),
          h(
            "div",
            { class: "hx-x" },
            MONTHS.map((m, i) => h("span", {}, monthLabel(m), i === 0 || m.endsWith("-01") ? h("em", {}, m.slice(0, 4)) : null))
          )
        ),
        h("figcaption", { class: "hx-note" }, caption)
      );
    };

    // Title
    {
      resetIndex();
      out.push({
        id: "title",
        group: "intro",
        notes:
          "What: The history of AWF, the Agentic Workflow Firewall, from its first commit on 16 Oct 2025 to a snapshot on 6 Dec 2026. Figures are measured from git (first-parent commits on main) and GitHub releases.\nWhy: In about fourteen months a Squid proxy wrapped in Docker became the network and sandbox layer for agentic workflows.\nWhen: Open with the four numbers, then step into the first band.",
        el: h(
          "section",
          { class: "slide hx hx-title home" },
          bars(),
          h("div", { class: "kicker" }, "AGENTIC WORKFLOW FIREWALL · OCT 2025 – DEC 2026"),
          h("h1", {}, letters("From proxy to sandbox", "l-grad")),
          p("How a domain allowlist for AI agents grew into a layered sandbox platform."),
          h(
            "div",
            { class: "hx-stats" },
            [
              ["417", "days"],
              ["3,090", "commits on main"],
              ["237", "releases"],
              ["v0.29.24", "latest release"],
            ].map(([b, s]) => h("div", { class: "hx-stat" }, h("b", {}, b), h("span", {}, s)))
          ),
          h("p", { class: "hx-note", style: { position: "relative" } }, "Measured from git and GitHub releases · snapshot 6 Dec 2026")
        ),
      });
    }

    // ===== Origins =====
    {
      const el = h(
        "section",
        { class: "slide hx origins" },
        head("Origins · 16 Oct 2025", ["Day one: a ", em("proxy"), " and a firewall"], "The first commit already had the core idea: send all agent traffic through Squid and let only allowed domains out."),
        svg(
          "hx-flow",
          "0 0 1640 470",
          "Illustrative diagram: the agent container's HTTP and HTTPS traffic goes to the Squid proxy, which forwards allowed domains to the internet and blocks the rest; host iptables enforce the path.",
          `
          <rect class="zone" x="20" y="20" width="1060" height="430" rx="24"/>
          <text class="lbl" x="50" y="62">AWF-NET · DOCKER NETWORK</text>
          <rect class="box" x="70" y="160" width="360" height="160" rx="20"/>
          <text x="104" y="226">Agent</text><text class="sub" x="104" y="262">runs your command</text><text class="sub" x="104" y="292">claude · copilot · curl</text>
          <rect class="box hot" x="640" y="160" width="380" height="160" rx="20"/>
          <text x="674" y="226">Squid proxy</text><text class="sub" x="674" y="262">domain allowlist</text><text class="sub" x="674" y="292">every request logged</text>
          <rect class="box" x="1240" y="70" width="360" height="130" rx="20"/>
          <text x="1274" y="128">github.com</text><text class="sub" x="1274" y="164">allowed · forwarded</text>
          <rect class="box" x="1240" y="280" width="360" height="130" rx="20"/>
          <text x="1274" y="338">anything else</text><text class="sub" x="1274" y="374">denied · 403</text>
          <path id="hx-o1" class="wire ok" d="M430 240 H640"/>
          <path id="hx-o2" class="wire ok" d="M1020 220 C1130 220 1130 135 1240 135"/>
          <path class="wire no" d="M1020 260 C1130 260 1130 345 1240 345"/>
          <text class="sub" x="460" y="222">HTTP · HTTPS</text>
          <text class="lbl" x="50" y="430">HOST IPTABLES · NO OTHER WAY OUT</text>
          <circle class="pkt" r="9" style="offset-path: path('M430 240 H640 L1020 220 C1130 220 1130 135 1240 135')"/>
          `
        ),
        h("p", { class: "hx-note" }, "Illustrative · the original two-container design: Squid plus the agent, fenced by host iptables.")
      );
      out.push({
        id: "origins-day-one",
        group: "origins",
        notes:
          "What: An illustrative diagram of the first design: the agent container sends HTTP and HTTPS through a Squid proxy that only forwards allowlisted domains, and host iptables stop anything from bypassing it.\nWhy: Everything later builds on this idea: the agent can do real work, but the network decides where it can talk.\nWhen: Point at the dashed orange path; blocked traffic was visible in Squid's logs from day one.",
        el,
      });
    }
    {
      const el = h(
        "section",
        { class: "slide hx origins" },
        head("Origins · Oct – Dec 2025", ["Shipping ", em("early"), " and often"]),
        h(
          "div",
          { class: "hx-list" },
          at(0, li("22 Oct 2025", "First release: v0.1.1", "Six days after the first commit.")),
          at(1, li("24 – 26 Nov", "v0.2.0 to v0.5.0 in three days", "The CLI surface settled quickly as workflows started depending on it.")),
          at(2, li("25 Nov", "A documentation site", "An Astro Starlight site, the same one hosting this deck.")),
          at(3, li("2 Dec", "awf logs stats and summary", "Squid's access log became a step summary for every workflow run."))
        )
      );
      out.push(
        stepped(
          {
            id: "origins-first-releases",
            group: "origins",
            notes:
              "What: The first seven weeks: v0.1.1 on 22 Oct 2025, four minor versions in three days in late November, a documentation site on 25 Nov and log analysis commands on 2 Dec. Dates come from git and GitHub releases.\nWhy: Early, frequent releases let the gh-aw workflows adopt the firewall while it was still small.\nWhen: Step through the four rows; the log commands set up the observability theme that returns later.",
          },
          el,
          3
        )
      );
    }

    // ===== Hardening =====
    {
      const el = h(
        "section",
        { class: "slide hx hardening" },
        head("Hardening · Jan – Mar 2026", ["Assume the agent ", em("misbehaves")], "Once agents ran untrusted prompts, the sandbox had to hold even if the command inside tried to escape."),
        h(
          "div",
          { class: "hx-grid g3" },
          at(0, card("6 Jan", "Seccomp profile", p("A bundled syscall filter; deny-by-default from 12 Mar."))),
          at(0, card("7 Jan", "SSL Bump option", p("Optional TLS inspection for URL-level rules."))),
          at(1, card("30 Jan → 12 Feb", "Chroot, then always on", p("The agent runs chrooted into the host view, with capabilities dropped before user code."))),
          at(1, card("10 Feb", "Selective mounts", p("No blanket host mount: system dirs read-only, a private /tmp, whitelisted home dirs."))),
          at(2, card("2 Feb", "A new home", p("The repository moved from githubnext to the github organisation."))),
          at(2, card("12 – 31 Mar", "DinD and IPv6", p("Docker-in-Docker support for ARC runners; IPv6 disabled inside the agent.")))
        )
      );
      out.push(
        stepped(
          {
            id: "hardening-layers",
            group: "hardening",
            notes:
              "What: The first quarter of 2026 added layers inside the agent container: a seccomp profile (6 Jan, deny-by-default 12 Mar), optional SSL Bump (7 Jan), chroot (30 Jan, always on 12 Feb), selective mounts (10 Feb), Docker-in-Docker support (12 Mar) and IPv6 disabled (31 Mar). The repository moved to the github organisation on 2 Feb. Dates come from git.\nWhy: Network control alone is not enough if the agent can read credentials from the host or escape its container.\nWhen: Three steps: syscall and TLS controls, filesystem isolation, then the move and runner support.",
          },
          el,
          2
        )
      );
    }

    // ===== Credentials =====
    {
      const el = h(
        "section",
        { class: "slide hx credentials" },
        head("Credentials · from 12 Feb 2026", ["The agent never sees the ", em("key")], "An API proxy sidecar holds the real credentials and injects them on the way out."),
        svg(
          "hx-flow",
          "0 0 1640 400",
          "Illustrative diagram: the agent calls the API proxy without credentials; the proxy adds the real key and sends the request through Squid to the model provider.",
          `
          <rect class="box" x="20" y="130" width="340" height="150" rx="20"/>
          <text x="52" y="194">Agent</text><text class="sub" x="52" y="230">no API keys in env</text>
          <rect class="box hot" x="480" y="130" width="380" height="150" rx="20"/>
          <text x="512" y="194">API proxy</text><text class="sub" x="512" y="230">injects the real key</text>
          <rect class="box" x="980" y="130" width="260" height="150" rx="20"/>
          <text x="1012" y="194">Squid</text><text class="sub" x="1012" y="230">allowlist</text>
          <rect class="box" x="1340" y="130" width="280" height="150" rx="20"/>
          <text x="1372" y="194">Provider</text><text class="sub" x="1372" y="230">model API</text>
          <path class="wire" d="M360 205 H480"/><path class="wire ok" d="M860 205 H980"/><path class="wire ok" d="M1240 205 H1340"/>
          <text class="sub" x="372" y="185">no auth</text><text class="sub" x="872" y="185">+ key</text>
          <text class="lbl" x="480" y="330">PORTS 10000 OPENAI · 10001 ANTHROPIC</text>
          <text class="lbl" x="480" y="362">10002 COPILOT · 10003 GEMINI</text>
          <circle class="pkt" r="9" style="offset-path: path('M360 205 H1340')"/>
          `
        ),
        h("p", { class: "hx-note" }, "Illustrative · a request from the agent to a model provider through the sidecar.")
      );
      out.push({
        id: "credentials-sidecar",
        group: "credentials",
        notes:
          "What: An illustrative diagram of the API proxy sidecar, added on 12 Feb 2026: the agent calls it with no credentials, the sidecar injects the real key and forwards through Squid. Each provider has its own port: 10000 OpenAI, 10001 Anthropic, 10002 Copilot, 10003 Gemini.\nWhy: A prompt-injected agent cannot leak a key that is not in its environment or its process list.\nWhen: Follow the moving dot; the key is only added after the request leaves the agent.",
        el,
      });
    }
    {
      const el = h(
        "section",
        { class: "slide hx credentials" },
        head("Credentials · Feb – May 2026", ["One pattern, many ", em("providers")]),
        h(
          "div",
          { class: "hx-grid g4" },
          at(0, card("12 Feb", "API proxy", p("OpenAI and Anthropic first."))),
          at(0, card("17 Feb", "Copilot", p("The Copilot API joins the sidecar."))),
          at(1, card("4 Apr", "Gemini", p("A fourth provider on port 10003."))),
          at(1, card("6 Apr", "gh CLI proxy", p("A sidecar for the GitHub CLI token."))),
          at(2, card("8 Apr", "OIDC forwarding", p("Short-lived tokens instead of secrets."))),
          at(2, card("11 Apr", "Copilot BYOK", p("Bring your own model key."))),
          at(3, card("1 May", "Config schema", p("A versioned JSON Schema for the config file."))),
          at(3, card("5 May", "Azure OpenAI OIDC", p("Federated credentials for Azure.")))
        )
      );
      out.push(
        stepped(
          {
            id: "credentials-providers",
            group: "credentials",
            notes:
              "What: The credential-isolation pattern spread across providers in about three months: API proxy (12 Feb 2026), Copilot (17 Feb), Gemini (4 Apr), a gh CLI proxy sidecar (6 Apr), OIDC forwarding (8 Apr), Copilot BYOK (11 Apr), a versioned config schema (1 May) and Azure OpenAI OIDC (5 May). Dates come from git.\nWhy: Every new engine reused the same shape, so adding a provider became a small change instead of a new design.\nWhen: Four steps, two cards each.",
          },
          el,
          3
        )
      );
    }

    // ===== Runtimes and enclaves =====
    {
      const rung = (k, date, title, body) => at(k, h("div", { class: "hx-rung", "--k": k }, h("div", { class: "hx-date" }, date), h("h3", {}, title), p(body)));
      const el = h(
        "section",
        { class: "slide hx runtimes" },
        head("Runtimes · Jul – Aug 2026", ["Choose your ", em("isolation")], "The same firewall, wrapped around stronger and stronger boundaries."),
        h(
          "div",
          {},
          h(
            "div",
            { class: "hx-ladder" },
            rung(0, "Since 2025", "Containers", "Docker with chroot, seccomp and dropped capabilities."),
            rung(1, "10 Jul", "gVisor", "A user-space kernel between the agent and the host."),
            rung(2, "11 Jul", "Docker sbx", "A microVM sandbox from Docker."),
            rung(3, "9 Aug", "Firecracker", "A preview microVM backend."),
            rung(4, "10 – 31 Aug", "Cloud Hypervisor", "v53 backend, then confinement and attested manifests.")
          ),
          h("div", { class: "hx-axis", "aria-hidden": "true" }, h("span", {}, "shared kernel"), h("span", {}, "→ stronger boundary →"), h("span", {}, "own kernel"))
        )
      );
      out.push(
        stepped(
          {
            id: "runtimes-ladder",
            group: "runtimes",
            notes:
              "What: Alternative runtimes arrived in summer 2026: gVisor (10 Jul), Docker sbx microVMs (11 Jul), a Firecracker preview (9 Aug) and a Cloud Hypervisor v53 backend (10 Aug) with confinement and attested manifests by 31 Aug. Dates come from git. The left-to-right ordering is an illustrative simplification of isolation strength, not a security assessment.\nWhy: Some workloads need a separate kernel; the firewall's network rules stay the same whichever runtime is chosen.\nWhen: Step up the ladder one runtime at a time.",
          },
          el,
          4
        )
      );
    }
    {
      const el = h(
        "section",
        { class: "slide hx runtimes" },
        head("Enclaves · Aug – Sep 2026", ["Private repos in a ", em("sealed room")], "Work on private data happens in single-use enclaves the main agent can call but not enter."),
        h(
          "div",
          { class: "hx-grid g3" },
          at(0, card("3 Aug", "Bounded agent enclaves", p("A separate, single-use agent with its own narrow network."))),
          at(1, card("7 Aug", "Unified through mcpg", p("Script and agent executors behind one MCP server, reached only via the MCP gateway."))),
          at(2, card("6 – 7 Sep", "Dynamic admission", p("Repositories admitted at run time through the gateway's delegation controller.")))
        ),
        at(
          2,
          h("p", { class: "hx-note" }, h("b", {}, "One ledger per run: "), "script and agent enclaves share a trusted repository catalog and an AWF-owned admission lane.")
        )
      );
      out.push(
        stepped(
          {
            id: "runtimes-enclaves",
            group: "runtimes",
            notes:
              "What: Enclaves let a workflow work with private repositories without giving the primary agent direct access: bounded agent enclaves (3 Aug 2026), unified script and agent executors behind one MCP server reached through the MCP gateway (7 Aug), and dynamic repository admission (6–7 Sep). Dates come from git.\nWhy: The main agent stays on the public side; private work happens in single-use rooms that return one result.\nWhen: Three steps, then the shared ledger note.",
          },
          el,
          2
        )
      );
    }
    {
      const ctr = (k, date, name, role) => at(k, h("div", { class: "hx-ctr" }, h("div", { class: "hx-date" }, date), h("b", {}, name), h("span", {}, role)));
      const el = h(
        "section",
        { class: "slide hx runtimes" },
        head("Architecture · 2025 → 2026", ["From two containers to a ", em("platform")]),
        h(
          "div",
          { class: "hx-stack" },
          ctr(0, "Oct 2025", "Squid proxy", "domain allowlist · logs"),
          ctr(0, "Oct 2025", "Agent", "your command"),
          ctr(1, "2026", "iptables-init", "NAT rules, then exits"),
          ctr(1, "Feb 2026", "API proxy", "credential injection"),
          ctr(2, "Apr 2026", "CLI proxy", "gh token sidecar"),
          ctr(2, "Jul 2026", "gVisor · sbx", "alternative runtimes"),
          ctr(3, "Aug 2026", "Enclaves", "script and agent executors"),
          ctr(3, "Aug 2026", "microVMs", "Firecracker · Cloud Hypervisor")
        ),
        at(3, h("p", { class: "hx-note" }, h("b", {}, "Optional by default: "), "Squid and the agent are always present; everything else is enabled per workflow."))
      );
      out.push(
        stepped(
          {
            id: "runtimes-architecture",
            group: "runtimes",
            notes:
              "What: The components around the agent, in the order they arrived: Squid and the agent in Oct 2025; an iptables init container and the API proxy; the gh CLI proxy in Apr 2026; gVisor and sbx runtimes in Jul; enclaves and microVM backends in Aug. Month-level dates come from git.\nWhy: Most of the growth is optional: a simple workflow still runs only Squid and the agent.\nWhen: Four steps, two components each.",
          },
          el,
          3
        )
      );
    }

    // ===== Operating at scale =====
    {
      const events = [
        { date: "2025-10-16", title: "First commit", sub: "Squid + iptables", big: true },
        { date: "2025-10-22", title: "v0.1.1", sub: "first release" },
        { date: "2025-11-25", title: "Docs site", sub: "Astro Starlight" },
        { date: "2026-01-06", title: "Seccomp", sub: "syscall filter" },
        { date: "2026-02-02", title: "github org", sub: "moved from githubnext", big: true },
        { date: "2026-02-12", title: "API proxy", sub: "keys leave the agent", big: true },
        { date: "2026-03-12", title: "DinD", sub: "ARC runners" },
        { date: "2026-04-04", title: "Gemini", sub: "fourth provider" },
        { date: "2026-05-01", title: "Config schema", sub: "versioned JSON Schema" },
        { date: "2026-07-10", title: "gVisor", sub: "user-space kernel" },
        { date: "2026-08-07", title: "Enclaves", sub: "unified via mcpg", big: true },
        { date: "2026-08-10", title: "Cloud Hypervisor", sub: "microVM backend" },
        { date: "2026-09-27", title: "Diagnostics", sub: "registry of findings" },
        { date: "2026-12-04", title: "Session artifact", sub: "v0.29.x" },
        { date: "2026-12-06", title: "Snapshot", sub: "v0.29.24" },
      ];
      const act = aw.activity({ start: "2025-10-16", counts: DAILY, caption: "First-parent commits to main per day", unit: "commits" });
      const hist = aw.history({ events, width: W, height: 470, onProgress: (u, date) => act.show(date) });
      const el = h(
        "section",
        { class: "slide hx scale" },
        head("The road so far · 16 Oct 2025 – 6 Dec 2026", ["Fourteen months, ", em("one rail")]),
        h("div", { class: "hx-road" }, hist.el, act.el)
      );
      out.push({
        id: "scale-road",
        group: "scale",
        notes:
          "What: A timeline of fifteen stops: fourteen milestones from the first commit (16 Oct 2025) to the session artifact (4 Dec 2026), then the 6 Dec 2026 snapshot (v0.29.24) as the final stop, synchronised with a grid of first-parent commits to main per day over the same window. Measured from git; snapshot 6 Dec 2026, 3,090 commits over 417 days.\nWhy: The grid shows the shift from bursts of work in late 2025 to steady daily delivery from spring 2026.\nWhen: Press → to move milestone by milestone, or A to autoplay; the grid fills as the date moves.",
        el,
        enter: d => hist.reset(d),
        tick: t => hist.tick(t),
        onNext: () => hist.next(),
        onPrev: () => hist.prev(),
        onKey: e => hist.key(e),
        steps: () => hist.steps(),
      });
    }
    out.push({
      id: "scale-commits",
      group: "scale",
      notes:
        "What: First-parent commits to main per calendar month, Oct 2025 to Dec 2026 (December partial, to 6 Dec). Measured from git; snapshot 6 Dec 2026. Months above 300 are highlighted.\nWhy: Throughput roughly quadrupled between the first quarter of 2026 and the autumn, and stayed above 200 a month from May.\nWhen: Point at May 2026, where monthly volume first doubled, and at the Oct–Nov peak.",
      el: h(
        "section",
        { class: "slide hx scale" },
        head("Velocity · commits per month", ["From dozens to ", em("hundreds"), " a month"]),
        chart(
          COMMITS,
          v => v >= 300,
          "commits",
          "Bar chart of first-parent commits to main per month from Oct 2025 to Dec 2026: " + MONTHS.map((m, i) => `${m} ${COMMITS[i]}`).join(", ") + ".",
          "First-parent commits to main per month · 16 Oct 2025 – 6 Dec 2026 (Dec partial) · source: git · snapshot 6 Dec 2026"
        )
      ),
    });
    out.push({
      id: "scale-releases",
      group: "scale",
      notes:
        "What: GitHub releases published per month, Oct 2025 to Dec 2026 (December partial, to 6 Dec): 237 in total. Measured from GitHub releases; snapshot 6 Dec 2026. Months with 25 or more releases are highlighted.\nWhy: Two release bursts stand out: February 2026, when chroot, the API proxy and the org move landed, and October 2026.\nWhen: Compare with the commit chart: releases cluster around big features, while commits grow steadily.",
      el: h(
        "section",
        { class: "slide hx scale" },
        head("Cadence · releases per month", ["237 releases, in ", em("bursts")]),
        chart(
          RELEASES,
          v => v >= 25,
          "releases",
          "Bar chart of GitHub releases per month from Oct 2025 to Dec 2026: " + MONTHS.map((m, i) => `${m} ${RELEASES[i]}`).join(", ") + ".",
          "GitHub releases published per month · 16 Oct 2025 – 6 Dec 2026 (Dec partial) · source: GitHub releases · snapshot 6 Dec 2026"
        )
      ),
    });
    {
      const el = h(
        "section",
        { class: "slide hx scale" },
        head("Operating · Sep – Dec 2026", ["Running it ", em("at scale")], "As usage grew, the work shifted from new walls to diagnosis, budgets and self-maintenance."),
        h(
          "div",
          { class: "hx-grid g2" },
          at(0, card("27 Sep", "Diagnostics registry", p("Machine-readable findings behind a diagnose-awf skill for auth, runner, runtime and egress failures."))),
          at(1, card("30 Sep", "Tool-call budgets", p(h("code", {}, "--max-num-tool-calls"), " caps how much an agent can do in one run."))),
          at(2, card("19 Oct · 4 Dec", "Model information and session artifacts", p("Shared model metadata and pricing, and an artifact recording each session."))),
          at(3, card("Snapshot", "74 agentic workflows", p("The repository maintains itself: agentic workflows triage CI failures, test the firewall and keep the docs current.")))
        )
      );
      out.push(
        stepped(
          {
            id: "scale-operating",
            group: "scale",
            notes:
              "What: Recent work focuses on operations: a diagnostics registry (27 Sep 2026), a tool-call budget flag (30 Sep), shared model information (19 Oct) and a session artifact (4 Dec). At the 6 Dec 2026 snapshot the repository has 74 agentic workflow definitions in .github/workflows. Dates and counts come from git.\nWhy: A mature sandbox needs good failure explanations and limits as much as it needs walls.\nWhen: Four steps; end on the self-maintaining repository.",
          },
          el,
          3
        )
      );
    }

    // Finale
    {
      resetIndex();
      out.push({
        id: "finale",
        group: "finale",
        notes:
          "What: The close: AWF is still shipping, with releases most weeks at the 6 Dec 2026 snapshot.\nWhy: The design principle has not changed since day one: the agent does the work, and the sandbox decides what it can reach.\nWhen: Invite questions; Home returns to the start and G opens the slide map.",
        el: h(
          "section",
          { class: "slide hx hx-title home" },
          bars(),
          h("div", { class: "kicker" }, "STILL SHIPPING"),
          h("h1", {}, letters("The agent does the work", "l-grad")),
          p("The sandbox decides what it can reach. That idea has held from the first commit to v0.29."),
          scroller("THANKS FOR WATCHING ***  SQUID  ***  CHROOT  ***  API PROXY  ***  ENCLAVES  ***  MICROVMS  ***  PRESS HOME TO START AGAIN  ***  G FOR THE MAP  ***")
        ),
      });
    }
    return out;
  };

  // ---------- sound: the runtime synth (M to mute; starts muted) ----------
  const arp = (note, vol = 0.06) => [{ voice: "bell", note, every: 0.09, vol }];
  const sound = window.CracktroDeck.synth({
    muted: true,
    music: {
      intro: [...arp([60, 64, 67, 72]), { voice: "pad", note: [48, 55, 64], dur: 2.4, vol: 0.03 }],
      origins: arp([62, 65, 69, 74]),
      hardening: arp([57, 60, 64, 69]),
      credentials: arp([59, 62, 66, 71]),
      runtimes: arp([60, 63, 67, 70]),
      scale: [...arp([60, 67, 72, 76], 0.045), { voice: "pad", note: [48, 55, 60, 67], dur: 2.2, vol: 0.025 }],
      finale: [...arp([60, 64, 67, 76], 0.07), { voice: "pad", note: [48, 55, 64, 72], dur: 3, vol: 0.035 }],
    },
    sounds: {},
  });

  // ---------- band themes ----------
  // Fields: runtime.d.ts Theme. Keep body text #e6edf3 at 7:1 and muted #8b949e at 4:1 against every pal colour.
  const RADIANS_PER_DEGREE = Math.PI / 180;
  const green = { base: [9, 14, 12], pal: ["#0a3d1f", "#0a2e1a", "#06331a", "#0b3a24"], grid: [140, 242, 166, 0.03, 0.075], accent: ["#5fed83", "#0fbf3e", "#bfffd1", "#08872b"] };
  const THEME = {
    intro: { ...green, ang: 15 * RADIANS_PER_DEGREE, cell: 40, music: "intro", prog: [0] },
    origins: { base: [9, 13, 24], pal: ["#0c2d6b", "#0a2350", "#102a5c", "#0b1f45"], grid: [121, 192, 255, 0.03, 0.08], ang: 0, cell: 32, accent: ["#79c0ff", "#4493f8", "#cae8ff", "#0d419d"], music: "origins", prog: [0, 2, 5, 7] },
    hardening: { base: [18, 12, 8], pal: ["#3d1d00", "#33190a", "#2e1606", "#40220a"], grid: [255, 166, 87, 0.03, 0.075], ang: -30 * RADIANS_PER_DEGREE, cell: 44, accent: ["#ffa657", "#f0883e", "#ffdfb6", "#9b4215"], music: "hardening", prog: [0, 3] },
    credentials: { base: [15, 11, 24], pal: ["#3c1e70", "#2e1660", "#251049", "#341a66"], grid: [210, 168, 255, 0.03, 0.08], ang: 30 * RADIANS_PER_DEGREE, cell: 28, accent: ["#d2a8ff", "#ab7df8", "#ecdcff", "#5a32a3"], music: "credentials", prog: [0, 2, 4, 5, 7] },
    runtimes: { base: [7, 16, 18], pal: ["#063b40", "#062e33", "#08353a", "#0a2a2e"], grid: [86, 212, 221, 0.03, 0.08], ang: -15 * RADIANS_PER_DEGREE, cell: 36, accent: ["#56d4dd", "#2fb4bd", "#b3f0f4", "#0b6a70"], music: "runtimes", prog: [0, 3, 5] },
    scale: { base: [17, 14, 8], pal: ["#3d2a00", "#33240a", "#2e2006", "#40300a"], grid: [227, 179, 65, 0.03, 0.075], ang: 15 * RADIANS_PER_DEGREE, cell: 40, accent: ["#e3b341", "#d29922", "#f8e3a1", "#7d4e00"], music: "scale", prog: [0, 2, 4, 7] },
    finale: { ...green, ang: -15 * RADIANS_PER_DEGREE, cell: 40, music: "finale", prog: [0] },
  };

  // ---------- bands ----------
  // group -> [header title, subtitle, pinned header id]; groups without an entry (intro, finale) get no header slide.
  const BANDS = {
    origins: ["Origins", "Oct – Dec 2025 · a proxy, a firewall and a first release", "origins"],
    hardening: ["Hardening", "Jan – Mar 2026 · assume the agent misbehaves", "hardening"],
    credentials: ["Credentials", "Feb – May 2026 · keys stay outside the sandbox", "credentials"],
    runtimes: ["Runtimes and enclaves", "Jul – Sep 2026 · stronger boundaries, private work", "runtimes-and-enclaves"],
    scale: ["Operating at scale", "Sep – Dec 2026 · velocity, cadence and self-maintenance", "operating-at-scale"],
  };
  // name -> { title, summary, bands?, slides? }; open with #<id>&tour=<name>
  const TOURS = {
    quick: { title: "Five-minute history", summary: "The idea, the key pivots and the numbers", slides: ["title", "origins-day-one", "credentials-sidecar", "runtimes-architecture", "scale-road", "finale"] },
  };

  // ---------- start ----------
  const TYPE = {
    sans: '"Mona Sans", -apple-system, "Segoe UI", sans-serif',
    mono: '"Monaspace Neon", ui-monospace, Menlo, monospace',
    width: 100,
    faces: [
      { family: "Mona Sans", src: 'url("fonts/MonaSansVF.woff2") format("woff2")', weight: "200 900", stretch: "100% 125%", display: "block" },
      { family: "Monaspace Neon", src: 'url("fonts/MonaspaceNeonVF.woff") format("woff")', weight: "200 800", display: "block" },
    ],
  };
  // Data-only looks: T / Shift+T cycle them, ?skin=<name> picks one. Design new ones with the /cracktro skill (theme.md).
  const SKINS = {
    night: { title: "Night", summary: "deep canvas, drifting glows and a grid" },
    projector: {
      title: "Projector",
      summary: "quiet dots and still glows for washed-out rooms",
      dark: { pattern: "dots", glow: 0.5, drift: 0, cell: 36 },
      tokens: { "--ui-accent": "#79c0ff" },
      type: { weight: 500 },
      sound: { wave: "sine", echo: 0.4 },
    },
    retro: {
      title: "Retro",
      summary: "scanlines, monospace titles and a square-wave chiptune",
      dark: { pattern: "lines", ang: 0, cell: 16, glow: 0.8 },
      type: { display: "var(--mono)" },
      sound: { wave: "square", volume: 0.6, echo: 1.3 },
    },
  };
  window.CracktroDeck.create({
    width: W,
    height: H,
    css,
    slides,
    themes: THEME,
    bands: BANDS,
    tours: TOURS,
    last: "finale",
    sound,
    type: TYPE,
    skins: SKINS,
    // Optional integrations: a docs build may define these (captions.js, voice/index.js loaded before deck.js).
    captions: window.CracktroCaptions,
    voice: window.CracktroVoice,
  });
})();
