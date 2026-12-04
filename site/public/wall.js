// What moves on the page: the pile of TVs in the hero (the app's own wall, taking downloads), the
// feature TVs and the download-button demo. Pictures are painted here, so there are none to load.
// Everything rests while it's off screen, and stands still for people who ask for less motion.
(() => {
  const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
  const $ = (sel, el = document) => el.querySelector(sel);
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;

  // --- pictures -----------------------------------------------------------------------------
  const random = (seed) => () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;

  const sky = (c, w, h, stops) => {
    const g = c.createLinearGradient(0, 0, 0, h);
    stops.forEach((s, i) => g.addColorStop(i / (stops.length - 1), s));
    c.fillStyle = g;
    c.fillRect(0, 0, w, h);
  };
  const disc = (c, x, y, r, fill) => {
    c.fillStyle = fill;
    c.beginPath();
    c.arc(x, y, r, 0, 7);
    c.fill();
  };
  const ridge = (c, w, h, base, height, fill, seed) => {
    const r = random(seed);
    c.fillStyle = fill;
    c.beginPath();
    c.moveTo(0, h);
    for (let x = 0, up = true; x <= w * 1.1; x += w * (0.05 + r() * 0.07), up = !up) c.lineTo(x, h * (base - (up ? height * (0.5 + r() * 0.5) : r() * height * 0.3)));
    c.lineTo(w * 1.1, h);
    c.fill();
  };

  const SCENES = {
    sunset(c, w, h) {
      sky(c, w, h * 0.8, ["#2b1055", "#8f2d83", "#ff5f6d", "#ffc371"]);
      disc(c, w * 0.6, h * 0.5, h * 0.25, "#ffe27a");
      ridge(c, w, h, 0.72, 0.28, "#7a2a6b", 7);
      ridge(c, w, h, 0.84, 0.24, "#431a55", 23);
      ridge(c, w, h, 0.98, 0.2, "#1c0d30", 91);
    },
    city(c, w, h) {
      sky(c, w, h, ["#070b26", "#1b2a6b", "#5b4bb5"]);
      const r = random(11);
      for (let i = 0; i < 70; i++) disc(c, r() * w, r() * h * 0.5, h * 0.003 + r() * h * 0.003, "#ffffffaa");
      disc(c, w * 0.78, h * 0.24, h * 0.11, "#fdf6d8");
      for (const [tone, low, tall] of [["#141d4f", 0.3, 0.35], ["#0a0f2e", 0.15, 0.35]]) {
        for (let x = 0; x < w; ) {
          const bw = w * (0.05 + r() * 0.05);
          const bh = h * (low + r() * tall);
          c.fillStyle = tone;
          c.fillRect(x, h - bh, bw + 1, bh);
          for (let wy = h - bh + h * 0.03; wy < h - h * 0.03; wy += h * 0.05) {
            for (let wx = x + bw * 0.15; wx < x + bw * 0.8; wx += bw * 0.25) {
              if (r() > 0.6) {
                c.fillStyle = r() > 0.3 ? "#ffd76a" : "#7fe7ff";
                c.fillRect(wx, wy, bw * 0.12, h * 0.022);
              }
            }
          }
          x += bw;
        }
      }
    },
    sea(c, w, h) {
      sky(c, w, h, ["#0d7f9b", "#58cfd0", "#fff0b8", "#0f8ca4", "#064a63"]);
      disc(c, w * 0.32, h * 0.42, h * 0.12, "#fff8dc");
      const r = random(5);
      for (let i = 0; i < 60; i++) {
        const y = h * (0.56 + r() * 0.42);
        c.fillStyle = `rgba(255,255,255,${0.12 + r() * 0.25})`;
        c.fillRect(w * 0.32 + (r() - 0.5) * w * 0.7 * (y / h), y, w * (0.02 + r() * 0.07), h * 0.008);
      }
      c.fillStyle = "#08313f";
      c.beginPath();
      c.moveTo(w * 0.62, h * 0.6);
      c.lineTo(w * 0.8, h * 0.6);
      c.lineTo(w * 0.765, h * 0.66);
      c.lineTo(w * 0.65, h * 0.66);
      c.fill();
      c.fillStyle = "#ff5a4e";
      c.beginPath();
      c.moveTo(w * 0.705, h * 0.26);
      c.lineTo(w * 0.705, h * 0.58);
      c.lineTo(w * 0.795, h * 0.58);
      c.fill();
    },
    planet(c, w, h) {
      sky(c, w, h, ["#12052b", "#3a0f5c", "#0a1440"]);
      const r = random(31);
      for (let i = 0; i < 120; i++) disc(c, r() * w, r() * h, h * 0.002 + r() * h * 0.005, "#ffffffcc");
      disc(c, w * 0.5, h * 0.5, h * 0.28, "#ff9a4d");
      c.save();
      c.beginPath();
      c.arc(w * 0.5, h * 0.5, h * 0.28, 0, 7);
      c.clip();
      ["#ffc27a", "#e5673f", "#ffd9a0", "#c94b3b"].forEach((f, i) => {
        c.fillStyle = f;
        c.fillRect(0, h * (0.3 + i * 0.11), w, h * 0.045);
      });
      c.restore();
      c.strokeStyle = "#ffe9c2";
      c.lineWidth = h * 0.03;
      c.beginPath();
      c.ellipse(w * 0.5, h * 0.5, h * 0.48, h * 0.1, -0.3, -0.35, 3.5);
      c.stroke();
    },
    forest(c, w, h) {
      sky(c, w, h, ["#04212e", "#0a6e66", "#62e6a0", "#0c3b40"]);
      const r = random(77);
      for (const [fill, base, size] of [["#0b4a4a", 0.82, 0.3], ["#062c30", 1, 0.45]]) {
        c.fillStyle = fill;
        for (let x = -w * 0.02; x < w * 1.02; x += w * (0.03 + r() * 0.03)) {
          const t = h * size * (0.6 + r() * 0.4);
          c.beginPath();
          c.moveTo(x, h * base - t);
          c.lineTo(x + t * 0.22, h * base);
          c.lineTo(x - t * 0.22, h * base);
          c.fill();
        }
        c.fillRect(0, h * base - 1, w, h);
      }
    },
  };
  const paint = (name, w, h) => {
    const canvas = Object.assign(document.createElement("canvas"), { width: w, height: h });
    SCENES[name](canvas.getContext("2d"), w, h);
    return canvas;
  };
  const PICTURES = Object.fromEntries(Object.keys(SCENES).map((name) => [name, `url(${paint(name, 480, 270).toDataURL("image/jpeg", 0.85)})`]));
  $$("[data-scene]").forEach((el) => (el.style.backgroundImage = PICTURES[el.dataset.scene]));

  // --- run things only while they're on screen ------------------------------------------------
  const onScreen = new Set();
  const watch = new IntersectionObserver(
    (entries) => {
      for (const { target, isIntersecting } of entries) {
        target.classList.toggle("playing", isIntersecting);
        if (isIntersecting) {
          target.classList.add("seen");
          onScreen.add(target);
        } else onScreen.delete(target);
      }
    },
    { threshold: 0.2 },
  );
  /** Call fn every ms while el is on screen */
  const every = (el, ms, fn) => {
    watch.observe(el);
    if (!still) setInterval(() => onScreen.has(el) && !document.hidden && fn(), ms);
  };
  $$(".tv").forEach((tv) => watch.observe(tv));

  const flash = (el) => {
    el.classList.remove("switch");
    void el.offsetWidth;
    el.classList.add("switch");
  };

  // --- the pile -------------------------------------------------------------------------------
  // The same hand-placed pile as the app (frontend/src/components/wall/TvWall.tsx), in %
  const TVS = [
    ["off", 13, 9, 16, 25, 3, 1, "#cdbb92"],
    ["speed", 30, 1, 16, 25, -2, 1, "#d6d8dd"],
    ["job", 54, 7, 17, 27, 1, 1, "#3a3e45"],
    ["ready", 71, 19, 15, 25, 4, 1, "#d6d8dd"],
    ["note", 2, 33, 18, 26, -3, 2, "#3a3e45"],
    ["job", 29, 25, 18, 35, -1, 2, "#d6d8dd"],
    ["hd", 47, 33, 17, 27, 2, 2, "#5fb7b0"],
    ["job", 74, 43, 18, 27, -2, 2, "#cdbb92"],
    ["job", 12, 66, 17, 34, -2, 3, "#cdbb92"],
    ["main", 28, 58, 31, 42, 0, 4, "#e3e4e8"],
    ["job", 70, 70, 15, 30, 2, 3, "#3a3e45"],
    ["vg", 85, 69, 15, 31, 3, 3, "#d6d8dd"],
  ];
  const SPEAKERS = [[46, 9, 8, 25, 1], [20, 37, 9, 29, 2], [64, 31, 10, 31, 2], [0, 57, 12, 43, 3], [59, 61, 11, 39, 3]];
  const card = (bg, text, caption = "") => `<div class="layer card" style="background:${bg}"><b>${text}</b><small>${caption}</small></div>`;
  const FACE = {
    off: '<div class="layer"></div>',
    speed: card("#ff3d3d", "24 MB/s", "incoming"),
    ready: card("#b6f400", "12", "ready"),
    note: card("#22d3c5", "MP3"),
    hd: card("#ffd43b", "4K"),
    vg: card("#ff5fa2", "VG"),
    job: '<div class="layer snow"></div><div class="layer job"><span class="tag">Live</span><b></b><i class="bar"><i></i></i></div>',
    main: '<div class="layer snow"></div><div class="layer shot"></div><div class="layer paste"><small>Paste a link</small><span></span></div><div class="layer title"><span class="tag">Tuned in</span><b></b></div>',
  };
  const box = ([x, y, w, h], z, rot = 0) => `left:${x}%;top:${y}%;width:${w}%;height:${h}%;z-index:${z};rotate:${rot}deg`;

  const pile = $("#pile");
  pile.innerHTML =
    SPEAKERS.map((s, i) => `<div class="unit box" style="${box(s, s[4])};--i:${i + 3}"><i></i><i></i></div>`).join("") +
    TVS.map(([kind, x, y, w, h, rot, z, body], i) =>
      `<div class="unit set is-${kind}" style="${box([x, y, w, h], z, rot)};--body:${body};--i:${i}"><div class="glass"><div class="pic">${FACE[kind]}</div></div><div class="foot"><em></em><i></i><i></i></div></div>`).join("") +
    '<div class="badge"><b>0</b><small>live</small></div>';

  const JOBS = [
    ["Night Drive", "youtube.com/watch?v=night-drive", "city"],
    ["Golden Hour", "vimeo.com/golden-hour", "sunset"],
    ["Slow Boat", "youtube.com/watch?v=slow-boat", "sea"],
    ["Ringed Worlds", "dailymotion.com/ringed-worlds", "planet"],
    ["Northern Pines", "youtube.com/watch?v=pines", "forest"],
  ];
  const sets = $$(".is-job", pile).map((el) => ({ el, done: 0, rate: 0, state: "idle", since: 0 }));
  let ready = 12;

  const start = (set, [title, , scene], done = 0) => {
    Object.assign(set, { done, rate: 0.7 + Math.random() * 0.6, state: "live" });
    const job = $(".job", set.el);
    job.style.backgroundImage = `linear-gradient(#0003, #000a), ${PICTURES[scene]}`;
    $(".tag", job).textContent = "Live";
    set.el.dataset.state = "live";
    set.el.title = title;
    flash($(".pic", set.el));
    draw(set);
  };
  const draw = (set) => {
    $(".job b", set.el).textContent = set.state === "ready" ? "Saved" : `${Math.floor(set.done)}%`;
    $(".bar i", set.el).style.transform = `scaleX(${set.done / 100})`;
  };
  const count = () => {
    $(".badge b", pile).textContent = sets.filter((s) => s.state === "live").length;
    $(".is-ready b", pile).textContent = ready;
  };

  start(sets[1], JOBS[0], 62);
  start(sets[3], JOBS[1], 35);
  start(sets[2], JOBS[3], 12);
  count();

  // The big set: a link is typed, its picture tunes in, and the download moves to a free set
  const main = $(".is-main", pile);
  const typed = $(".paste span", main);
  let next = 2;
  let beat = 0;
  const tune = () => {
    const job = JOBS[next % JOBS.length];
    const link = job[1];
    if (beat === 0) main.dataset.state = "paste";
    if (beat <= link.length) typed.textContent = link.slice(0, beat);
    else if (beat === link.length + 6) {
      $(".shot", main).style.backgroundImage = PICTURES[job[2]];
      $(".title b", main).textContent = job[0];
      main.dataset.state = "shot";
      flash($(".pic", main));
    } else if (beat === link.length + 26) {
      const free = sets.find((s) => s.state === "idle");
      if (free) start(free, job);
      else return; // every set is busy: hold the picture until one is done
      count();
    } else if (beat === link.length + 46) {
      next += 1;
      beat = -1;
      flash($(".pic", main));
    }
    beat += 1;
  };
  if (still) {
    main.dataset.state = "shot";
    $(".shot", main).style.backgroundImage = PICTURES.sea;
    $(".title b", main).textContent = "Slow Boat";
  } else main.dataset.state = "paste";

  every(pile, 80, () => {
    tune();
    for (const set of sets) {
      if (set.state === "live") {
        set.done = Math.min(100, set.done + set.rate * Math.random());
        if (set.done === 100) {
          Object.assign(set, { state: "ready", since: 0 });
          set.el.dataset.state = "ready";
          $(".tag", set.el).textContent = "Ready";
          ready += 1;
          count();
        }
        draw(set);
      } else if (set.state === "ready" && (set.since += 1) > 45) {
        set.state = set.el.dataset.state = "idle";
        flash($(".pic", set.el));
      }
    }
  });
  every(pile, 1100, () => {
    const live = sets.filter((s) => s.state === "live").length;
    $(".is-speed b", pile).textContent = `${Math.round(live * 8 + Math.random() * 5)} MB/s`;
  });

  // --- any quality ------------------------------------------------------------------------------
  const quality = $("#quality");
  if (quality) {
    const canvas = $("canvas", quality);
    const c = canvas.getContext("2d");
    const full = paint("sunset", canvas.width, canvas.height);
    const small = document.createElement("canvas");
    const buttons = $$("button", quality);
    let width = canvas.width;
    let run = 0;
    let touched = false;

    const picture = (w) => {
      small.width = w;
      small.height = Math.round((w * canvas.height) / canvas.width);
      small.getContext("2d").drawImage(full, 0, 0, small.width, small.height);
      c.imageSmoothingEnabled = false;
      c.drawImage(small, 0, 0, canvas.width, canvas.height);
    };
    const sound = (t) => {
      c.fillStyle = "#0a0c10";
      c.fillRect(0, 0, canvas.width, canvas.height);
      const n = 36;
      const step = canvas.width / n;
      for (let i = 0; i < n; i++) {
        const v = Math.abs(Math.sin(i * 0.45 + t / 300) * Math.cos(i * 0.17 - t / 470)) * 0.6 + 0.06;
        c.fillStyle = `hsl(${46 + i * 5} 100% 62%)`;
        c.fillRect(i * step + step * 0.15, canvas.height * (0.5 - v / 2), step * 0.7, canvas.height * v);
      }
    };
    const choose = (button) => {
      buttons.forEach((b) => b.setAttribute("aria-pressed", String(b === button)));
      const id = ++run;
      const target = Number(button.dataset.width);
      if (!target) {
        const loop = (t) => {
          if (id !== run) return;
          if (onScreen.has(quality) || still) sound(t);
          if (!still) requestAnimationFrame(loop);
        };
        return requestAnimationFrame(loop);
      }
      // The picture sharpens (or falls apart) in a few steps
      const from = width;
      width = target;
      if (still) return picture(target);
      let i = 0;
      const step = () => {
        if (id !== run) return;
        i += 1;
        picture(Math.round(from * (target / from) ** (i / 7)));
        if (i < 7) setTimeout(step, 60);
      };
      step();
    };
    buttons.forEach((b) => b.addEventListener("click", () => ((touched = true), choose(b))));
    let at = still ? 2 : 0;
    choose(buttons[at]);
    every(quality, 2600, () => !touched && choose(buttons[(at = (at + 1) % buttons.length)]));
  }

  // --- every site ---------------------------------------------------------------------------------
  const zap = $("#zap");
  if (zap) {
    const names = [["YouTube", "#ff3d3d"], ["Vimeo", "#22d3c5"], ["Twitch", "#9b6bff"], ["SoundCloud", "#ff8a1f"], ["TikTok", "#ff5fa2"], ["Reddit", "#ffd43b"], ["Dailymotion", "#3b82ff"], ["Bandcamp", "#b6f400"]];
    let i = 0;
    every(zap, 1300, () => {
      i = (i + 1) % names.length;
      $("b", zap).textContent = names[i][0];
      $("small", zap).textContent = `CH ${String(i + 1).padStart(2, "0")}`;
      $(".card", zap).style.background = names[i][1];
      flash($(".card", zap));
    });
  }

  // --- overnight ------------------------------------------------------------------------------------
  const night = $("#night");
  if (night) {
    let minutes = 0;
    every(night, 110, () => {
      minutes = minutes > 300 ? 0 : minutes + 5;
      const m = Math.min(minutes, 240);
      $("b", night).textContent = `0${2 + Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}`;
      night.style.setProperty("--p", m / 240);
    });
  }

  // --- the button on a video, used --------------------------------------------------------------------
  const demo = $("#demo");
  if (demo) {
    const beats = [12, 8, 13, 10, 22]; // idle, to the button, menu open, to a quality, queued
    let at = still ? 2 : 0;
    let left = beats[at];
    demo.dataset.step = at;
    every(demo, 100, () => {
      if ((left -= 1) > 0) return;
      at = (at + 1) % beats.length;
      left = beats[at];
      demo.dataset.step = at;
    });
  }
})();
