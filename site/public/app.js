// Fills in the newest release (from /api/latest) and points the main button at the visitor's system.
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

  const primary = $("primary");
  if (system) {
    $("primary-label").textContent = `Download for ${NAMES[system]}`;
    primary.href = `/download/${system}`;
    document.querySelector(`.dl[data-os="${system}"]`)?.classList.add("mine");
  } else {
    // Phones, Macs: show every option instead of guessing
    $("primary-label").textContent = "Download for Windows or Linux";
    primary.href = "#download";
  }

  const formatDate = (iso) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  };

  fetch("/api/latest")
    .then((r) => r.json())
    .then((info) => {
      document.querySelectorAll("[data-repo]").forEach((a) => (a.href = info.repo));
      if (!info.available) {
        document.body.classList.add("unreleased");
        $("version-line").textContent = "The first desktop release is on its way.";
        const line = $("release-line");
        line.replaceChildren("The desktop release is on its way. Until then, run it with Docker or ", Object.assign(document.createElement("a"), { href: info.releases, textContent: "watch the releases" }), ".");
        primary.href = "#download";
        $("primary-label").textContent = "Coming soon";
        return;
      }
      const date = info.date ? ` · ${formatDate(info.date)}` : "";
      $("version-line").replaceChildren(
        `Version ${info.version}${date} · `,
        Object.assign(document.createElement("a"), { href: info.release, textContent: "What's new" }),
      );
      $("foot-version").textContent = `Version ${info.version}`;
    })
    .catch(() => {});

  // Copy buttons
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
