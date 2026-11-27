(() => {
  "use strict";

  /* ================= Configuration ================= */
  const YEAR = 2026;
  const TIME_ZONE = "Europe/Brussels";
  // API servie par le même serveur (chemin relatif : marche à la racine ou sous un sous-chemin).
  // Le mot de passe et le code secret sont vérifiés par le serveur (variables d'environnement).
  const API = "api/";

  // Première page de chaque sachet dans monet.pdf (sachet N = jour N).
  const BAG_START = [12, 20, 29, 38, 40, 48, 75, 86, 98, 109, 117, 132, 146,
    169, 183, 199, 214, 233, 251, 265, 280, 296, 311, 320, 343];
  const LAST_BUILD_PAGE = 366;
  // Préface, aperçus et inventaire des pièces : révélés le 25.
  const BONUS_PAGES = [...range(1, 11), ...range(367, 370)];
  // Ordre d'affichage des cases dans la grille.
  const GRID_ORDER = [13, 24, 8, 2, 21, 4, 12, 22, 1, 5, 19, 6, 3, 11, 18, 9, 20, 16, 25, 17, 14, 23, 10, 7, 15];

  /* ================= Utilitaires ================= */
  function range(a, b) { const r = []; for (let i = a; i <= b; i++) r.push(i); return r; }
  const $ = (id) => document.getElementById(id);
  // À incrémenter quand des images sont régénérées (elles sont mises en cache un an).
  const PAGES_VERSION = 2;
  const pageSrc = (n) => `pages/p${String(n).padStart(3, "0")}.webp?v=${PAGES_VERSION}`;
  const bagPages = (day) => range(BAG_START[day - 1], day < 25 ? BAG_START[day] - 1 : LAST_BUILD_PAGE);

  const store = {
    get(key, fallback) {
      try { const v = localStorage.getItem("avent-giverny:" + key); return v === null ? fallback : JSON.parse(v); }
      catch { return fallback; }
    },
    set(key, value) {
      try { localStorage.setItem("avent-giverny:" + key, JSON.stringify(value)); } catch { /* stockage indisponible */ }
    },
  };

  function seeded(seed) {
    return () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  let toastTimer;
  function toast(msg) {
    const t = $("toast");
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove("show"), 2800);
  }

  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  /* ================= Date (heure de Bruxelles) ================= */
  function today() {
    const parts = {};
    new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "numeric", day: "numeric" })
      .formatToParts(new Date()).forEach((p) => { parts[p.type] = Number(p.value); });
    return { y: parts.year, m: parts.month, d: parts.day };
  }
  // Nombre de cases ouvertes par la date (0 avant le 1er décembre, 25 après Noël).
  function daysReleased() {
    const { y, m, d } = today();
    if (y > YEAR) return 25;
    if (y < YEAR || m < 12) return 0;
    return Math.min(d, 25);
  }
  function daysUntilStart() {
    const { y, m, d } = today();
    const now = Date.UTC(y, m - 1, d);
    return Math.round((Date.UTC(YEAR, 11, 1) - now) / 86400000);
  }

  /* ================= État ================= */
  const state = {
    unlockAll: store.get("unlockAll", false),
    opened: new Set(store.get("opened", [])),
    done: new Set(store.get("done", [])),
    pages: store.get("pages", {}),
    rev: store.get("rev", 0),        // dernière version du serveur connue
    dirty: store.get("dirty", false), // changements pas encore envoyés
  };
  const snapshot = () => ({
    opened: [...state.opened], done: [...state.done], pages: state.pages,
    unlockAll: state.unlockAll, baseRev: state.rev,
  });
  function saveLocal() {
    store.set("opened", [...state.opened]);
    store.set("done", [...state.done]);
    store.set("pages", state.pages);
    store.set("unlockAll", state.unlockAll);
    store.set("rev", state.rev);
    store.set("dirty", state.dirty);
  }
  // Toute modification passe par ici : sauvegarde locale puis envoi au serveur.
  function save() {
    state.dirty = true;
    saveLocal();
    schedulePush();
  }

  /* ================= Synchronisation (API sur le VPS) ================= */
  const sync = { loggedIn: false, timer: null, chain: Promise.resolve() };
  const syncEnabled = () => sync.loggedIn;

  function setSyncStatus(kind) {
    const el = $("sync-status");
    if (!el) return;
    const labels = { ok: "Synchronisé", pending: "Synchronisation…", offline: "Hors ligne · enregistré sur cet appareil", auth: "Synchro refusée : reconnecte-toi" };
    el.textContent = labels[kind] || "";
    el.dataset.kind = kind;
  }

  // Appel à l'API ; la session est portée par un cookie posé par le serveur à la connexion.
  async function request(path, method = "GET", body) {
    const res = await fetch(API + path, {
      method,
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
      credentials: "same-origin",
    });
    let data = null;
    try { data = await res.json(); } catch { /* corps vide */ }
    return { status: res.status, data };
  }

  async function api(method, body) {
    const { status, data } = await request("progress", method, body);
    if (status === 401) { sessionExpired(); throw Object.assign(new Error("auth"), { auth: true }); }
    if (status !== 200 && status !== 409) throw new Error("http " + status);
    return { status, data };
  }

  function sessionExpired() {
    sync.loggedIn = false;
    store.set("auth", false);
    showGate("Session expirée, reconnecte-toi.");
  }

  // Remplace l'état local par celui du serveur.
  function applyRemote(remote) {
    state.opened = new Set(remote.opened || []);
    state.done = new Set(remote.done || []);
    state.pages = remote.pages || {};
    state.unlockAll = remote.unlockAll === true;
    state.rev = Number(remote.rev) || 0;
    state.dirty = false;
    saveLocal();
    if (!$("app").hidden) refresh();
  }

  // Le serveur a changé pendant que cet appareil avait des modifications non envoyées :
  // on garde les cases ouvertes et les sachets terminés des deux côtés, et la page en cours d'ici.
  function mergeRemote(remote) {
    (remote.opened || []).forEach((d) => state.opened.add(d));
    (remote.done || []).forEach((d) => state.done.add(d));
    state.pages = { ...(remote.pages || {}), ...state.pages };
    state.rev = Number(remote.rev) || 0;
    saveLocal();
    if (!$("app").hidden) refresh();
  }

  // Les échanges passent l'un après l'autre pour ne jamais envoyer une version périmée.
  function queue(task) {
    sync.chain = sync.chain.then(task).catch((e) => setSyncStatus(e && e.auth ? "auth" : "offline"));
    return sync.chain;
  }

  function schedulePush() {
    if (!syncEnabled()) return;
    setSyncStatus("pending");
    clearTimeout(sync.timer);
    sync.timer = setTimeout(() => queue(pushNow), 600);
  }

  async function pushNow() {
    for (let attempt = 0; state.dirty && attempt < 3; attempt++) {
      const { status, data } = await api("PUT", snapshot());
      if (status === 409) { mergeRemote(data); continue; }
      state.rev = data.rev;
      state.dirty = false;
      saveLocal();
    }
    setSyncStatus("ok");
  }

  // Récupère les changements faits sur un autre appareil, puis envoie ceux d'ici.
  function pull() {
    if (!syncEnabled()) return;
    return queue(async () => {
      const { data } = await api("GET");
      const remoteRev = Number(data.rev) || 0;
      if (remoteRev !== state.rev) {
        if (state.dirty) mergeRemote(data); else applyRemote(data);
      }
      if (state.dirty) await pushNow();
      setSyncStatus("ok");
    });
  }
  const isUnlocked = (day) => state.unlockAll || day <= daysReleased();
  const bonusUnlocked = () => isUnlocked(25);

  /* ================= Grille : 25 sachets kraft ================= */
  const LOCK_SVG = '<svg class="lock" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2.5"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>';

  // Ligne de déchirure propre à chaque sachet (bruit déterministe), en clip-path.
  function tearPath(day) {
    const rnd = seeded(day * 131 + 7);
    const pts = [];
    const steps = 14;
    for (let i = 0; i <= steps; i++) {
      const x = (i / steps) * 100;
      const y = 24 + (rnd() - .5) * 9 + Math.sin(i * 1.7 + day) * 2.5;
      pts.push(`${x.toFixed(1)}% ${y.toFixed(1)}%`);
    }
    return `polygon(${pts.join(", ")}, 100% 100%, 0% 100%)`;
  }

  function buildGrid() {
    const grid = $("grid");
    grid.innerHTML = "";
    for (const day of GRID_ORDER) {
      const rnd = seeded(day * 53);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "cell";
      btn.dataset.day = day;
      btn.style.setProperty("--tilt", `${((rnd() - .5) * 3).toFixed(2)}deg`);
      btn.style.setProperty("--tear", tearPath(day));
      btn.style.setProperty("--label-y", `${(52 + rnd() * 8).toFixed(1)}%`);
      const n = bagPages(day).length;
      btn.innerHTML = `
        <span class="inside" aria-hidden="true"></span>
        <span class="bag" aria-hidden="true">
          <span class="fringe"></span><span class="kraft"></span>
          <span class="label"><span class="num">${day}</span><span class="pages-count">${n} pages</span></span>
          ${LOCK_SVG}
          <span class="sticker">fini</span>
        </span>
        <span class="seal" aria-hidden="true"></span>`;
      btn.addEventListener("click", () => onCellClick(day, btn));
      grid.appendChild(btn);
    }
    refresh();
  }

  function refresh() {
    const released = daysReleased();
    const todayDay = today().m === 12 && today().y === YEAR ? today().d : 0;
    document.querySelectorAll(".cell").forEach((cell) => {
      const day = Number(cell.dataset.day);
      const unlocked = isUnlocked(day);
      cell.classList.toggle("locked", !unlocked);
      cell.classList.toggle("available", unlocked && !state.opened.has(day));
      cell.classList.toggle("opened", state.opened.has(day));
      cell.classList.toggle("done", state.done.has(day));
      cell.classList.toggle("today", day === todayDay && !state.opened.has(day));
      const n = bagPages(day).length;
      const status = !unlocked ? `s'ouvre le ${day} décembre` : state.done.has(day) ? "sachet terminé" : state.opened.has(day) ? "ouvert" : "à ouvrir";
      cell.setAttribute("aria-label", `Sachet ${day}, ${n} pages, ${status}`);
    });

    // Message du jour
    const msg = $("today-msg");
    const until = daysUntilStart();
    if (released === 0 && until > 0) {
      msg.textContent = until === 1 ? "Demain, le premier sachet." : `Plus que ${until} jours avant le premier sachet.`;
    } else if (released >= 25 && todayDay !== 25) {
      msg.textContent = "Les 25 sachets sont sortis.";
    } else if (todayDay >= 1 && todayDay <= 25) {
      msg.textContent = state.opened.has(todayDay) ? `Le sachet ${todayDay} est ouvert.` : `Le sachet ${todayDay} t'attend.`;
    } else {
      msg.textContent = "Bonne construction.";
    }
    $("mode-msg").hidden = !state.unlockAll;

    // Progression
    const n = state.done.size;
    $("progress-fill").style.transform = `scaleX(${n / 25})`;
    $("progress-text").textContent = `${n} sur 25 sachets terminés`;

    // Bonus
    const bonus = $("bonus");
    bonus.classList.toggle("locked", !bonusUnlocked());
    $("bonus-sub").textContent = bonusUnlocked()
      ? "La préface et l'inventaire des pièces."
      : "S'ouvre le 25 décembre.";

    $("unlock-btn").textContent = state.unlockAll ? "Reverrouiller les sachets" : "Code secret";
  }

  function onCellClick(day, cell) {
    if (!isUnlocked(day)) {
      cell.classList.remove("shake"); void cell.offsetWidth; cell.classList.add("shake");
      toast(`Patience, ce sachet s'ouvre le ${day} décembre.`);
      return;
    }
    if (state.opened.has(day)) { openViewer(day); return; }
    // première ouverture : la soudure se déchire et s'envole
    state.opened.add(day); save();
    cell.classList.remove("available", "today");
    cell.classList.add("opening", "opened");
    scraps(cell);
    setTimeout(() => {
      cell.classList.remove("opening");
      refresh();
      openViewer(day);
    }, reduceMotion ? 0 : 850);
  }

  // Petits morceaux de papier aux couleurs du thème.
  function scraps(el) {
    if (reduceMotion) return;
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height * .25;
    const kinds = ["accent", "accent-2", "accent-3", "mint", "paper"];
    for (let i = 0; i < 18; i++) {
      const p = document.createElement("span");
      p.className = `scrap scrap--${kinds[i % kinds.length]}`;
      const a = -Math.PI / 2 + (Math.random() - .5) * 2.4, dist = 50 + Math.random() * 90;
      p.style.left = cx + "px"; p.style.top = cy + "px";
      p.style.setProperty("--dx", Math.cos(a) * dist + "px");
      p.style.setProperty("--dy", Math.sin(a) * dist + 60 + "px");
      p.style.setProperty("--rot", (Math.random() * 400 - 200) + "deg");
      document.body.appendChild(p);
      setTimeout(() => p.remove(), 1100);
    }
  }

  /* ================= Visionneuse ================= */
  const viewer = { pages: [], index: 0, day: null };

  function openViewer(day) {
    viewer.day = day;
    viewer.pages = day === "bonus" ? BONUS_PAGES : bagPages(day);
    viewer.index = Number(state.pages[day]) || 0;
    if (viewer.index >= viewer.pages.length) viewer.index = 0;

    if (day === "bonus") {
      $("viewer-meta").textContent = `Bonus du 25 décembre, ${viewer.pages.length} pages`;
      $("viewer-title").textContent = "Préface et inventaire";
      $("done-btn").hidden = true;
    } else {
      $("viewer-meta").textContent = `${day} décembre, ${viewer.pages.length} pages`;
      $("viewer-title").textContent = `Sachet n°${day}`;
      $("done-btn").hidden = false;
    }
    updateDoneBtn();
    $("viewer").hidden = false;
    document.body.style.overflow = "hidden";
    setZoom(false);
    showPage(0);
    const portrait = window.matchMedia("(orientation: portrait) and (max-width: 700px)").matches;
    $("rotate-hint").hidden = !portrait || store.get("hintSeen", false);
    if (portrait) setTimeout(() => { $("rotate-hint").hidden = true; store.set("hintSeen", true); }, 5000);
    $("viewer-close").focus();
  }

  function closeViewer() {
    $("viewer").hidden = true;
    document.body.style.overflow = "";
    refresh();
    const cell = document.querySelector(`.cell[data-day="${viewer.day}"]`);
    (cell || $("bonus")).focus();
  }

  function showPage(dir) {
    const img = $("page-img");
    const n = viewer.pages[viewer.index];
    const loader = $("loader");
    const src = pageSrc(n);
    if (state.pages[viewer.day] !== viewer.index) {
      state.pages[viewer.day] = viewer.index;
      save();
    }

    const apply = () => {
      img.src = src;
      img.alt = `Notice, page ${viewer.index + 1} sur ${viewer.pages.length}`;
      // petit glissement d'entrée, l'image reste visible sans animation
      if (dir && !reduceMotion && img.animate) {
        img.animate([{ opacity: 0, transform: `translateX(${dir > 0 ? 36 : -36}px)` }, { opacity: 1, transform: "none" }],
          { duration: 220, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
      }
    };
    const pre = new Image();
    let loaded = false;
    const loadingTimer = setTimeout(() => { if (!loaded) loader.classList.add("on"); }, 150);
    pre.onload = pre.onerror = () => {
      loaded = true; clearTimeout(loadingTimer); loader.classList.remove("on");
      if (viewer.pages[viewer.index] !== n) return; // l'utilisateur a déjà changé de page
      apply();
    };
    pre.src = src;

    // précharge les pages suivantes
    [1, 2].forEach((k) => { const p = viewer.pages[viewer.index + k]; if (p) new Image().src = pageSrc(p); });

    $("prev").disabled = viewer.index === 0;
    $("next").disabled = viewer.index === viewer.pages.length - 1;
    $("pager-text").textContent = `Page ${viewer.index + 1} / ${viewer.pages.length}`;
    $("pager-fill").style.transform = `scaleX(${(viewer.index + 1) / viewer.pages.length})`;
  }

  function go(delta) {
    const i = viewer.index + delta;
    if (i < 0 || i >= viewer.pages.length) return;
    viewer.index = i;
    setZoom(false);
    showPage(delta);
  }

  function updateDoneBtn() {
    const done = state.done.has(viewer.day);
    const btn = $("done-btn");
    btn.setAttribute("aria-pressed", String(done));
    btn.textContent = done ? "Sachet terminé ✓" : "Marquer le sachet terminé";
  }

  function toggleDone() {
    const day = viewer.day;
    if (state.done.has(day)) state.done.delete(day);
    else {
      state.done.add(day);
      const n = state.done.size;
      toast(n === 25 ? "Les 25 sachets sont terminés. Bravo !" : n === 1 ? "Bravo, premier sachet terminé." : `Bravo, ${n} sachets sur 25.`);
    }
    save(); updateDoneBtn();
  }

  function setZoom(on, clientX, clientY) {
    const stage = $("stage"), inner = $("stage-inner"), img = $("page-img");
    if (on) {
      const r = img.getBoundingClientRect();
      const fx = clientX !== undefined ? (clientX - r.left) / r.width : .5;
      const fy = clientY !== undefined ? (clientY - r.top) / r.height : .5;
      stage.classList.add("zoomed");
      requestAnimationFrame(() => {
        inner.scrollLeft = fx * img.offsetWidth - inner.clientWidth / 2;
        inner.scrollTop = fy * img.offsetHeight - inner.clientHeight / 2;
      });
    } else {
      stage.classList.remove("zoomed");
    }
  }

  function bindViewer() {
    $("viewer-close").addEventListener("click", closeViewer);
    $("prev").addEventListener("click", () => go(-1));
    $("next").addEventListener("click", () => go(1));
    $("done-btn").addEventListener("click", toggleDone);

    document.addEventListener("keydown", (e) => {
      if ($("viewer").hidden) return;
      if (e.key === "ArrowRight") go(1);
      else if (e.key === "ArrowLeft") go(-1);
      else if (e.key === "Escape") { if ($("stage").classList.contains("zoomed")) setZoom(false); else closeViewer(); }
    });

    // glisser au doigt + double-tape pour zoomer
    const stage = $("stage");
    let start = null, lastTap = 0;
    stage.addEventListener("pointerdown", (e) => {
      if (e.target.closest(".nav")) return;
      start = { x: e.clientX, y: e.clientY, t: Date.now() };
    });
    stage.addEventListener("pointerup", (e) => {
      if (!start || e.target.closest(".nav")) return;
      const dx = e.clientX - start.x, dy = e.clientY - start.y;
      const zoomed = stage.classList.contains("zoomed");
      if (!zoomed && Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.3) {
        go(dx < 0 ? 1 : -1);
      } else if (Math.abs(dx) < 10 && Math.abs(dy) < 10) {
        const now = Date.now();
        if (now - lastTap < 320) { setZoom(!zoomed, e.clientX, e.clientY); lastTap = 0; }
        else lastTap = now;
      }
      start = null;
    });
    stage.addEventListener("pointercancel", () => { start = null; });
    stage.addEventListener("dblclick", (e) => e.preventDefault());
  }

  /* ================= Mot de passe & code ================= */
  function bindAuth(onEnter) {
    const form = $("gate-form");
    const fail = (el, form, msg) => {
      el.textContent = msg;
      form.classList.remove("shake"); void form.offsetWidth; form.classList.add("shake");
    };
    const errorMessage = (status, wrong) =>
      status === 429 ? "Trop d'essais, réessaie dans quelques minutes." : status === 0 ? "Serveur injoignable." : wrong;

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = form.querySelector("button");
      btn.disabled = true;
      let status = 0;
      try { ({ status } = await request("login", "POST", { password: $("gate-input").value })); } catch { /* réseau */ }
      btn.disabled = false;
      if (status === 200) {
        $("gate-input").value = "";
        $("gate").hidden = true;
        onEnter();
      } else {
        fail($("gate-error"), form, errorMessage(status, "Ce n'est pas le bon mot de passe."));
      }
    });

    $("logout-btn").addEventListener("click", async () => {
      try { await request("logout", "POST"); } catch { /* hors ligne */ }
      store.set("auth", false);
      location.reload();
    });

    $("unlock-btn").addEventListener("click", () => {
      if (state.unlockAll) {
        state.unlockAll = false; save(); refresh();
        toast("Les sachets suivent à nouveau le calendrier.");
        return;
      }
      $("unlock-input").value = ""; $("unlock-error").textContent = "";
      $("unlock").hidden = false;
      $("unlock-input").focus();
    });
    $("unlock-cancel").addEventListener("click", () => { $("unlock").hidden = true; });
    $("unlock").addEventListener("click", (e) => { if (e.target.id === "unlock") $("unlock").hidden = true; });
    $("unlock-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      let status = 0;
      try { ({ status } = await request("unlock", "POST", { code: $("unlock-input").value })); } catch { /* réseau */ }
      if (status === 200) {
        state.unlockAll = true; save();
        $("unlock").hidden = true;
        refresh();
        toast("Tous les sachets sont débloqués.");
      } else if (status === 401) {
        sessionExpired();
      } else {
        fail($("unlock-error"), $("unlock-form"), errorMessage(status, "Code incorrect."));
      }
    });
  }

  function showGate(message) {
    $("app").hidden = true;
    $("viewer").hidden = true;
    $("unlock").hidden = true;
    $("gate").hidden = false;
    $("gate-error").textContent = message || "";
    $("gate-input").focus();
  }

  /* ================= Démarrage ================= */
  let started = false;
  function enter() {
    sync.loggedIn = true;
    store.set("auth", true);
    $("app").hidden = false;
    buildGrid();
    $("sync-status").hidden = false;
    pull();
    if (started) return;
    started = true;
    // met à jour les cases à minuit et récupère les changements faits ailleurs
    setInterval(() => { refresh(); pull(); }, 60000);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) { refresh(); pull(); } });
    window.addEventListener("online", pull);
  }

  // Sans réseau mais déjà connecté auparavant : on affiche la progression locale.
  function enterOffline() {
    $("app").hidden = false;
    buildGrid();
    $("sync-status").hidden = false;
    setSyncStatus("offline");
    window.addEventListener("online", () => location.reload(), { once: true });
  }

  function init() {
    // l'image de la visionneuse est créée ici : sa source dépend de la page ouverte
    const pageImg = document.createElement("img");
    pageImg.id = "page-img";
    pageImg.alt = "";
    $("stage-inner").appendChild(pageImg);

    bindViewer();
    bindAuth(enter);
    $("bonus").addEventListener("click", () => {
      if (bonusUnlocked()) openViewer("bonus");
      else toast("Le bonus s'ouvre le 25 décembre.");
    });

    // le serveur dit si la session (cookie) est valide
    request("session").then(({ status }) => {
      if (status === 200) enter();
      else showGate();
    }).catch(() => {
      if (store.get("auth", false)) enterOffline();
      else showGate("Serveur injoignable.");
    });
  }

  init();
})();
