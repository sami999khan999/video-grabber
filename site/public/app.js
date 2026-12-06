// The page's moving parts: the release info, the tuner, the channel shown as you scroll, the
// teletext clock and the copy button.
(() => {
  const $ = (id) => document.getElementById(id);
  const ua = navigator.userAgent.toLowerCase();
  const platform = (navigator.userAgentData?.platform || "").toLowerCase();
  const system = platform.includes("windows") || ua.includes("windows")
    ? "windows"
    : (platform.includes("linux") || ua.includes("linux")) && !ua.includes("android")
      ? "linux"
      : null;
  const NAMES = { windows: "Windows", linux: "Linux" };

  // --- the main button ---
  const primary = $("primary");
  if (system) {
    $("primary-label").textContent = `Download for ${NAMES[system]}`;
    primary.href = `/download/${system}`;
  } else {
    // Phones and Macs: show every option instead of guessing
    $("primary-label").textContent = "See the downloads";
    primary.href = "#get";
    // ...which is what the second button does too
    $("all-downloads").hidden = true;
  }

  // --- the tuner ---
  const tabs = [...document.querySelectorAll(".tune")];
  const CH = { windows: "4.1", linux: "4.2", browser: "4.3", docker: "4.4" };
  const tune = (name, focus = false) => {
    for (const tab of tabs) {
      const on = tab.dataset.tune === name;
      tab.setAttribute("aria-selected", String(on));
      tab.tabIndex = on ? 0 : -1;
      if (on && focus) tab.focus();
    }
    document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("on", p.dataset.panel === name));
    $("tuned-ch").textContent = CH[name];
  };
  tabs.forEach((tab, i) => {
    tab.addEventListener("click", () => tune(tab.dataset.tune));
    tab.addEventListener("keydown", (e) => {
      const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
      if (!step) return;
      e.preventDefault();
      tune(tabs[(i + step + tabs.length) % tabs.length].dataset.tune, true);
    });
  });
  if (system) document.querySelector(`.tune[data-tune="${system}"]`)?.classList.add("mine");
  tune(system || "windows");
  // The extension's tab sends people to the app's
  document.querySelectorAll("[data-tune-to]").forEach((a) =>
    a.addEventListener("click", (e) => {
      e.preventDefault();
      tune(system || a.dataset.tuneTo, true);
    }),
  );

  // --- which channel is on screen ---
  const rail = [...document.querySelectorAll(".ch")];
  const now = $("channel-now");
  const seen = new Map();
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) seen.set(entry.target.dataset.ch, entry.intersectionRatio);
      const best = [...seen.entries()].sort((a, b) => b[1] - a[1])[0];
      if (!best || best[1] === 0) return;
      now.textContent = `CH ${best[0]}`;
      rail.forEach((a) => a.classList.toggle("active", a.dataset.ch === best[0]));
    },
    { threshold: [0, 0.15, 0.3, 0.5, 0.7, 1] },
  );
  document.querySelectorAll("main > section[data-ch]").forEach((s) => observer.observe(s));

  // --- teletext clock ---
  const clock = $("ttx-clock");
  const pad = (n) => String(n).padStart(2, "0");
  const tick = () => {
    const d = new Date();
    clock.textContent = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  };
  tick();
  setInterval(tick, 1000);

  // --- the newest release ---
  const formatDate = (iso) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  };
  const link = (href, text) => Object.assign(document.createElement("a"), { href, textContent: text });

  fetch("/api/latest")
    .then((r) => r.json())
    .then((info) => {
      document.querySelectorAll("[data-repo]").forEach((a) => (a.href = info.repo));
      if (!info.available) {
        document.body.classList.add("unreleased");
        document.querySelectorAll("[data-needs-release]").forEach((a) => a.setAttribute("aria-disabled", "true"));
        $("version-line").textContent = "The first desktop release is on its way.";
        $("release-line").replaceChildren("The desktop release is on its way. Until then, run it as a server, or ", link(info.releases, "watch the releases"), ".");
        $("primary-label").textContent = "Coming soon";
        primary.href = "#get";
        tune("docker");
        return;
      }
      const date = info.date ? ` · ${formatDate(info.date)}` : "";
      $("version-line").replaceChildren(`Version ${info.version}${date} · `, link(info.release, "What's new"));
      const pill = $("version-pill");
      pill.textContent = `v${info.version}`;
      pill.hidden = false;
      $("foot-version").textContent = `Version ${info.version}`;
    })
    .catch(() => {});

  // --- the email, needed before the first download ---
  // The server remembers it with a cookie and sends anyone without one back here with
  // ?get=<what>. This browser also keeps a note, so the question shows without that round trip.
  const ask = $("ask");
  const askEmail = $("ask-email");
  const askError = $("ask-error");
  const askSend = $("ask-send");
  const GIVEN = "vg-email-given";
  const store = (fn) => {
    try {
      return fn(localStorage);
    } catch {
      return null; // storage turned off: the server's cookie still counts
    }
  };
  let wanted = null;
  const askFor = (href) => {
    wanted = href;
    askError.hidden = true;
    ask.showModal();
  };
  document.addEventListener("click", (e) => {
    const a = e.target.closest?.('a[href^="/download/"]');
    if (!a || e.button || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || !ask.showModal || store((s) => s.getItem(GIVEN))) return;
    e.preventDefault();
    askFor(a.getAttribute("href"));
  });
  // Sent back by the server: no email on record for this browser
  const sentBack = new URLSearchParams(location.search).get("get");
  if (sentBack && /^[a-z-]+$/.test(sentBack)) {
    store((s) => s.removeItem(GIVEN));
    history.replaceState(null, "", location.pathname + location.hash);
    if (ask.showModal) askFor(`/download/${sentBack}`);
  }
  // A click beside it closes it, like Esc: nothing is downloaded
  ask.addEventListener("click", (e) => e.target === ask && ask.close());
  $("ask-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!wanted || askSend.disabled) return;
    askSend.disabled = true;
    askError.hidden = true;
    let status = 0;
    try {
      const res = await fetch("/api/email", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: askEmail.value.trim(), what: wanted.split("/").pop() }),
      });
      status = res.status;
    } catch {
      // offline: said below
    }
    askSend.disabled = false;
    if (status === 204) {
      store((s) => s.setItem(GIVEN, "1"));
      ask.close();
      location.href = wanted;
      return;
    }
    askError.textContent =
      status === 400 ? "That email doesn't look right. Check it and try again."
      : status === 429 ? "Too many tries. Wait a minute, then try again."
      : "That didn't go through. Check your connection and try again.";
    askError.hidden = false;
    askEmail.focus();
  });

  // --- copy ---
  document.querySelectorAll("[data-copy]").forEach((button) => {
    button.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText($(button.dataset.copy).textContent);
        button.textContent = "Copied";
        setTimeout(() => (button.textContent = "Copy"), 1500);
      } catch {
        // No clipboard access: the text is there to select by hand
      }
    });
  });
})();
