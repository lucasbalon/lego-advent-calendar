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
    early: new Set(store.get("early", [])), // sachets ouverts en avance par l'admin
    opened: new Set(store.get("opened", [])),
    done: new Set(store.get("done", [])),
    pages: store.get("pages", {}),
    rev: store.get("rev", 0),        // dernière version du serveur connue
    dirty: store.get("dirty", false), // changements pas encore envoyés
  };
  const snapshot = () => ({
    opened: [...state.opened], done: [...state.done], pages: state.pages,
    early: [...state.early], baseRev: state.rev,
  });
  function saveLocal() {
    store.set("opened", [...state.opened]);
    store.set("done", [...state.done]);
    store.set("pages", state.pages);
    store.set("early", [...state.early]);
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
  // force : la prochaine version envoyée écrase celle du serveur (actions admin)
  const sync = { loggedIn: false, timer: null, chain: Promise.resolve(), force: false };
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
    state.early = new Set(remote.early || []);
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
      if (status === 409) {
        if (sync.force) state.rev = Number(data.rev) || 0; // on garde la version locale telle quelle
        else mergeRemote(data);
        continue;
      }
      state.rev = data.rev;
      state.dirty = false;
      sync.force = false;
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
        if (!state.dirty) applyRemote(data);
        else if (sync.force) state.rev = remoteRev;
        else mergeRemote(data);
      }
      if (state.dirty) await pushNow();
      setSyncStatus("ok");
    });
  }
  const isUnlocked = (day) => state.early.has(day) || day <= daysReleased();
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
    const sorted = store.get("order", "shuffled") === "sorted";
    document.querySelectorAll(".order-switch .pill").forEach((b) => b.setAttribute("aria-pressed", String((b.dataset.order === "sorted") === sorted)));
    for (const day of sorted ? range(1, 25) : GRID_ORDER) {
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
    $("mode-msg").hidden = !isAdmin();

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

    $("unlock-btn").textContent = isAdmin() ? "Gérer les sachets" : "Code secret";
    if (!$("admin").hidden) renderAdmin();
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

  /* ================= Visionneuse : livre, glisser, zoom ================= */
  const viewer = { pages: [], index: 0, day: null };
  const PAGE_RATIO = 1600 / 1138;   // proportions des images de la notice
  const TURN_MAX = 100;             // angle (degrés) où la feuille a disparu
  const book = {};                  // éléments du livre, créés par buildBook()
  const geo = { left: 0, top: 0, w: 0, h: 0, sw: 0, sh: 0 };
  const zoom = { s: 1, x: 0, y: 0 };
  let turn = null;                  // feuille en train de tourner
  let savedScrollY = 0;

  function buildBook() {
    const el = document.createElement("div");
    el.className = "book";
    el.innerHTML = `
      <div class="leaf leaf-base"><img id="page-img" alt="" draggable="false"><span class="leaf-shadow"></span></div>
      <div class="leaf leaf-turn" hidden><img alt="" draggable="false"><span class="leaf-shade"></span></div>`;
    $("stage-inner").appendChild(el);
    book.el = el;
    book.baseImg = el.querySelector(".leaf-base img");
    book.baseShadow = el.querySelector(".leaf-shadow");
    book.turnLeaf = el.querySelector(".leaf-turn");
    book.turnImg = el.querySelector(".leaf-turn img");
    book.turnShade = el.querySelector(".leaf-shade");
  }

  // Place le livre au centre de la scène, à la taille de la page.
  function layoutBook() {
    const r = $("stage").getBoundingClientRect();
    const pad = 8;
    geo.sw = r.width; geo.sh = r.height;
    geo.w = Math.max(10, Math.min(r.width - 2 * pad, (r.height - 2 * pad) * PAGE_RATIO));
    geo.h = geo.w / PAGE_RATIO;
    geo.left = (r.width - geo.w) / 2;
    geo.top = (r.height - geo.h) / 2;
    Object.assign(book.el.style, { left: geo.left + "px", top: geo.top + "px", width: geo.w + "px", height: geo.h + "px" });
    clampZoom(); applyZoom(false);
  }

  /* ---- zoom ---- */
  function applyZoom(animated) {
    book.el.classList.toggle("is-animating", animated);
    book.el.style.transform = `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.s})`;
    $("stage").classList.toggle("zoomed", zoom.s > 1.01);
  }
  // Garde la page zoomée dans la scène (ou centrée si elle est plus petite).
  function clampZoom() {
    const fit = (size, stage, origin, v) => {
      const scaled = size * zoom.s;
      if (scaled <= stage) return (stage - scaled) / 2 - origin;
      return Math.min(-origin, Math.max(stage - scaled - origin, v));
    };
    zoom.x = fit(geo.w, geo.sw, geo.left, zoom.x);
    zoom.y = fit(geo.h, geo.sh, geo.top, zoom.y);
  }
  // Zoome à l'échelle s en gardant le point (px, py) de la scène immobile.
  function zoomAt(s, px, py, base = { ...zoom }) {
    const ns = Math.min(4, Math.max(1, s));
    const bx = (px - geo.left - base.x) / base.s;
    const by = (py - geo.top - base.y) / base.s;
    zoom.s = ns;
    zoom.x = px - geo.left - bx * ns;
    zoom.y = py - geo.top - by * ns;
    clampZoom();
  }
  function resetZoom(animated) {
    zoom.s = 1; zoom.x = 0; zoom.y = 0;
    applyZoom(animated);
  }

  /* ---- verrouillage du défilement derrière la visionneuse ---- */
  function lockScroll() {
    savedScrollY = window.scrollY;
    Object.assign(document.body.style, { position: "fixed", top: `-${savedScrollY}px`, left: "0", right: "0" });
    document.documentElement.classList.add("no-scroll");
  }
  function unlockScroll() {
    Object.assign(document.body.style, { position: "", top: "", left: "", right: "" });
    document.documentElement.classList.remove("no-scroll");
    window.scrollTo(0, savedScrollY);
  }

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
    lockScroll();
    $("viewer").hidden = false;
    cancelTurn();
    layoutBook();
    resetZoom(false);
    renderPage();
    const portrait = window.matchMedia("(orientation: portrait) and (max-width: 700px)").matches;
    $("rotate-hint").hidden = !portrait || store.get("hintSeen", false);
    if (portrait) setTimeout(() => { $("rotate-hint").hidden = true; store.set("hintSeen", true); }, 5000);
    $("viewer-close").focus();
  }

  function closeViewer() {
    cancelTurn();
    $("viewer").hidden = true;
    unlockScroll();
    refresh();
    const cell = document.querySelector(`.cell[data-day="${viewer.day}"]`);
    (cell || $("bonus")).focus({ preventScroll: true });
  }

  // Affiche la page courante sur la feuille du dessous et met à jour le reste.
  function renderPage() {
    const n = viewer.pages[viewer.index];
    const loader = $("loader");
    const src = pageSrc(n);
    if (state.pages[viewer.day] !== viewer.index) {
      state.pages[viewer.day] = viewer.index;
      save();
    }
    if (!book.baseImg.src.endsWith(src)) {
      let loaded = false;
      const t = setTimeout(() => { if (!loaded) loader.classList.add("on"); }, 150);
      book.baseImg.onload = book.baseImg.onerror = () => { loaded = true; clearTimeout(t); loader.classList.remove("on"); };
      book.baseImg.src = src;
    }
    book.baseImg.alt = `Notice, page ${viewer.index + 1} sur ${viewer.pages.length}`;
    // précharge les pages voisines pour que la feuille suivante soit prête
    [-1, 1, 2].forEach((k) => { const p = viewer.pages[viewer.index + k]; if (p) new Image().src = pageSrc(p); });

    $("prev").disabled = viewer.index === 0;
    $("next").disabled = viewer.index === viewer.pages.length - 1;
    $("pager-text").textContent = `Page ${viewer.index + 1} / ${viewer.pages.length}`;
    $("pager-fill").style.transform = `scaleX(${(viewer.index + 1) / viewer.pages.length})`;
  }

  /* ---- tourner la page ----
     Vers l'avant, la page courante pivote sur sa reliure (bord gauche) et dévoile
     la suivante en dessous. Vers l'arrière, la page précédente revient se poser. */
  function startTurn(dir) {
    const target = viewer.index + dir;
    if (target < 0 || target >= viewer.pages.length) return null;
    const cur = pageSrc(viewer.pages[viewer.index]);
    const other = pageSrc(viewer.pages[target]);
    turn = { dir, target, angle: dir > 0 ? 0 : -TURN_MAX };
    if (dir > 0) { book.turnImg.src = cur; book.baseImg.src = other; }
    else book.turnImg.src = other;
    book.turnLeaf.hidden = false;
    book.el.classList.add("is-turning");
    setTurnAngle(turn.angle, false);
    return turn;
  }

  function setTurnAngle(angle, animated) {
    const a = Math.max(-TURN_MAX, Math.min(0, angle));
    turn.angle = a;
    const k = Math.min(1, -a / 90);   // 0 à plat, 1 sur la tranche
    book.turnLeaf.classList.toggle("is-animating", animated);
    book.baseShadow.classList.toggle("is-animating", animated);
    book.turnLeaf.style.transform = `rotateY(${a}deg)`;
    book.turnShade.style.opacity = (k * .55).toFixed(3);
    // ombre portée de la feuille sur la page du dessous, forte au début du mouvement
    book.baseShadow.style.opacity = (Math.sin(k * Math.PI) * .45).toFixed(3);
  }

  // Termine (ou annule) le mouvement de la feuille en cours.
  function finishTurn(complete) {
    if (!turn) return;
    const t = turn;
    const done = () => {
      if (turn !== t) return;
      book.turnLeaf.hidden = true;
      book.el.classList.remove("is-turning");
      book.baseShadow.style.opacity = 0;
      turn = null;
      if (complete) viewer.index = t.target;
      else if (t.dir > 0) book.baseImg.src = pageSrc(viewer.pages[viewer.index]);
      renderPage();
    };
    if (reduceMotion) { done(); return; }
    const end = complete ? (t.dir > 0 ? -TURN_MAX : 0) : (t.dir > 0 ? 0 : -TURN_MAX);
    setTurnAngle(end, true);
    t.timer = setTimeout(done, 330);
  }

  function cancelTurn() {
    if (!turn) return;
    clearTimeout(turn.timer);
    if (turn.dir > 0) book.baseImg.src = pageSrc(viewer.pages[viewer.index]);
    book.turnLeaf.hidden = true;
    book.el.classList.remove("is-turning");
    book.baseShadow.style.opacity = 0;
    turn = null;
  }

  // Boutons et clavier : la même feuille qui tourne, jouée d'un coup.
  function go(delta) {
    if (turn) return;
    if (zoom.s > 1.01) resetZoom(true);
    if (!startTurn(delta)) return;
    requestAnimationFrame(() => requestAnimationFrame(() => finishTurn(true)));
  }

  function updateDoneBtn() {
    const done = state.done.has(viewer.day);
    const btn = $("done-btn");
    btn.setAttribute("aria-pressed", String(done));
    btn.textContent = done ? "Sachet terminé ✓" : "Marquer le sachet terminé";
  }

  function toggleDone() {
    const day = viewer.day;
    if (state.done.has(day)) {
      state.done.delete(day);
      save(); updateDoneBtn();
      return;
    }
    // sachet terminé : on referme la notice et on fête ça sur la grille
    state.done.add(day);
    save(); updateDoneBtn();
    const n = state.done.size;
    setTimeout(() => {
      closeViewer();
      const cell = document.querySelector(`.cell[data-day="${day}"]`);
      if (cell) {
        cell.scrollIntoView({ block: "center", behavior: reduceMotion ? "auto" : "smooth" });
        cell.classList.add("just-done");
        setTimeout(() => cell.classList.remove("just-done"), 900);
      }
      setTimeout(() => {
        if (n === 25) fireworks();
        else if (cell) confetti(cell);
      }, reduceMotion ? 0 : 350);
      toast(n === 25 ? "Les 25 sachets sont terminés. Bravo !" : n === 1 ? "Bravo, premier sachet terminé." : `Bravo, ${n} sachets sur 25.`);
    }, reduceMotion ? 0 : 280);
  }

  /* ---- fête : confettis de papier, feu d'artifice pour le dernier sachet ---- */
  const themeColors = () => {
    const cs = getComputedStyle(document.documentElement);
    return ["--color-accent", "--color-accent-2", "--color-accent-3", "--color-mint", "--color-kraft-hi", "--color-card"]
      .map((v) => cs.getPropertyValue(v).trim()).filter(Boolean);
  };

  // Lance une animation de particules sur un calque plein écran, puis le retire.
  function particles(spawn, duration) {
    if (reduceMotion) return;
    const canvas = document.createElement("canvas");
    canvas.className = "fx-layer";
    canvas.setAttribute("aria-hidden", "true");
    document.body.appendChild(canvas);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = window.innerWidth, h = window.innerHeight;
    canvas.width = w * dpr; canvas.height = h * dpr;
    const ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);
    const list = [];
    const t0 = performance.now();
    let last = t0;
    const frame = (now) => {
      const dt = Math.min(40, now - last) / 16.7;
      last = now;
      spawn(list, now - t0);
      ctx.clearRect(0, 0, w, h);
      for (let i = list.length - 1; i >= 0; i--) {
        const p = list[i];
        p.vx *= p.drag; p.vy = p.vy * p.drag + p.g * dt;
        p.x += p.vx * dt; p.y += p.vy * dt;
        p.rot += p.vr * dt; p.life -= dt;
        if (p.life <= 0 || p.y > h + 40) { list.splice(i, 1); continue; }
        ctx.save();
        ctx.globalAlpha = Math.min(1, p.life / 25);
        ctx.translate(p.x, p.y);
        ctx.fillStyle = p.color;
        if (p.spark) {
          ctx.beginPath(); ctx.arc(0, 0, p.size, 0, Math.PI * 2); ctx.fill();
        } else {
          ctx.rotate(p.rot);
          ctx.scale(1, Math.cos(p.rot * 1.7)); // le papier qui virevolte
          ctx.fillRect(-p.size, -p.size * .6, p.size * 2, p.size * 1.2);
        }
        ctx.restore();
      }
      if (now - t0 < duration || list.length) requestAnimationFrame(frame);
      else canvas.remove();
    };
    requestAnimationFrame(frame);
  }

  function confetti(el) {
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height * .3;
    const colors = themeColors();
    let fired = false;
    particles((list) => {
      if (fired) return;
      fired = true;
      for (let i = 0; i < 90; i++) {
        const a = -Math.PI / 2 + (Math.random() - .5) * 1.9;
        const v = 6 + Math.random() * 9;
        list.push({
          x: cx + (Math.random() - .5) * r.width * .5, y: cy,
          vx: Math.cos(a) * v, vy: Math.sin(a) * v,
          g: .32, drag: .985, size: 3 + Math.random() * 4,
          rot: Math.random() * 6, vr: (Math.random() - .5) * .4,
          life: 90 + Math.random() * 50,
          color: colors[i % colors.length],
        });
      }
    }, 600);
  }

  function fireworks() {
    const colors = themeColors();
    const w = window.innerWidth, h = window.innerHeight;
    const shots = Array.from({ length: 7 }, (_, i) => ({ at: i * 380, x: w * (.2 + Math.random() * .6), y: h * (.18 + Math.random() * .3), done: false }));
    particles((list, t) => {
      for (const s of shots) {
        if (s.done || t < s.at) continue;
        s.done = true;
        const color = colors[(Math.random() * colors.length) | 0];
        for (let i = 0; i < 70; i++) {
          const a = (i / 70) * Math.PI * 2;
          const v = 3 + Math.random() * 3.5;
          list.push({ x: s.x, y: s.y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, g: .06, drag: .975, size: 2 + Math.random() * 1.5, rot: 0, vr: 0, life: 60 + Math.random() * 30, color, spark: true });
        }
      }
      // et une pluie de confettis pour finir
      if (t > 2400 && t < 2500) {
        for (let i = 0; i < 120; i++) {
          list.push({ x: Math.random() * w, y: -20 - Math.random() * 80, vx: (Math.random() - .5) * 2, vy: 2 + Math.random() * 3, g: .05, drag: .99, size: 3 + Math.random() * 4, rot: Math.random() * 6, vr: (Math.random() - .5) * .3, life: 200, color: colors[i % colors.length] });
        }
      }
    }, 3000);
  }

  /* ---- gestes : un doigt tourne la page (ou déplace la page zoomée),
     deux doigts zooment, double-tape zoome ou dézoome ---- */
  function bindViewer() {
    buildBook();
    $("viewer-close").addEventListener("click", closeViewer);
    $("prev").addEventListener("click", () => go(-1));
    $("next").addEventListener("click", () => go(1));
    $("done-btn").addEventListener("click", toggleDone);
    window.addEventListener("resize", () => { if (!$("viewer").hidden) layoutBook(); });

    document.addEventListener("keydown", (e) => {
      if ($("viewer").hidden) return;
      if (e.key === "ArrowRight") go(1);
      else if (e.key === "ArrowLeft") go(-1);
      else if (e.key === "Escape") { if (zoom.s > 1.01) resetZoom(true); else closeViewer(); }
    });

    const stage = $("stage");
    const pts = new Map();          // doigts posés : id -> {x, y}
    let g = null;                   // geste en cours
    let lastTap = { t: 0, x: 0, y: 0 };
    const local = (e) => { const r = stage.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
    const single = (p) => ({ type: "pending", x0: p.x, y0: p.y, base: { ...zoom }, lastX: p.x, lastT: performance.now(), vx: 0 });

    stage.addEventListener("pointerdown", (e) => {
      if (e.target.closest(".nav")) return;
      stage.setPointerCapture(e.pointerId);
      pts.set(e.pointerId, local(e));
      if (pts.size === 2) {
        // deux doigts : on abandonne une éventuelle page en cours et on zoome
        if (turn) finishTurn(false);
        book.el.classList.remove("is-animating");
        const [a, b] = [...pts.values()];
        g = { type: "pinch", d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, base: { ...zoom }, mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
      } else if (pts.size === 1) {
        g = single(pts.get(e.pointerId));
      }
    });

    stage.addEventListener("pointermove", (e) => {
      if (!pts.has(e.pointerId) || !g) return;
      const p = local(e);
      pts.set(e.pointerId, p);
      if (g.type === "pinch") {
        if (pts.size < 2) return;
        const [a, b] = [...pts.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        zoomAt(g.base.s * d / g.d0, g.mid.x, g.mid.y, g.base);
        // la page suit aussi le déplacement des deux doigts
        zoom.x += mid.x - g.mid.x; zoom.y += mid.y - g.mid.y;
        clampZoom(); applyZoom(false);
        return;
      }
      const dx = p.x - g.x0, dy = p.y - g.y0;
      const now = performance.now();
      g.vx = (p.x - g.lastX) / Math.max(1, now - g.lastT);
      g.lastX = p.x; g.lastT = now;
      if (g.type === "pending") {
        if (Math.hypot(dx, dy) < 8) return;
        if (zoom.s > 1.01) g.type = "pan";
        else if (Math.abs(dx) > Math.abs(dy) && !turn) g.type = startTurn(dx < 0 ? 1 : -1) ? "turn" : "edge";
        else g.type = "none";
      }
      if (g.type === "pan") {
        zoom.x = g.base.x + dx; zoom.y = g.base.y + dy;
        clampZoom(); applyZoom(false);
      } else if (g.type === "turn" && turn) {
        const prog = Math.min(1, Math.abs(dx) / (geo.w * .85));
        setTurnAngle(turn.dir > 0 ? -prog * TURN_MAX : -TURN_MAX + prog * TURN_MAX, false);
      } else if (g.type === "edge") {
        // première ou dernière page : petite résistance élastique
        book.el.style.transform = `translate(${dx * .15}px, 0)`;
      }
    });

    const end = (e) => {
      if (!pts.has(e.pointerId)) return;
      const p = pts.get(e.pointerId);
      pts.delete(e.pointerId);
      if (!g) return;
      if (g.type === "pinch") {
        if (pts.size === 1) {
          // un doigt reste posé : il continue en déplacement
          g = single([...pts.values()][0]);
          g.type = zoom.s > 1.01 ? "pan" : "none";
        } else {
          if (zoom.s < 1.05) resetZoom(true);
          g = null;
        }
        return;
      }
      if (pts.size > 0) return;
      if (g.type === "turn" && turn) {
        const dx = p.x - g.x0;
        const prog = Math.abs(dx) / (geo.w * .85);
        const fling = Math.abs(g.vx) > .45 && Math.sign(g.vx) === Math.sign(dx);
        finishTurn(prog > .28 || fling);
      } else if (g.type === "edge") {
        applyZoom(true);
      } else if (g.type === "pending" && e.type === "pointerup") {
        // tape : un double-tape zoome ou dézoome
        const now = performance.now();
        if (now - lastTap.t < 300 && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 30) {
          if (zoom.s > 1.01) resetZoom(true);
          else { zoomAt(2.5, p.x, p.y); applyZoom(true); }
          lastTap.t = 0;
        } else lastTap = { t: now, x: p.x, y: p.y };
      }
      g = null;
    };
    stage.addEventListener("pointerup", end);
    stage.addEventListener("pointercancel", end);

    // molette (PC) : zoom autour du curseur
    stage.addEventListener("wheel", (e) => {
      e.preventDefault();
      const p = local(e);
      zoomAt(zoom.s * Math.exp(-e.deltaY * .0015), p.x, p.y);
      if (zoom.s < 1.02) resetZoom(false); else applyZoom(false);
    }, { passive: false });

    // Safari iOS : empêche le zoom de toute la page pendant le pincement
    ["gesturestart", "gesturechange"].forEach((t) => $("viewer").addEventListener(t, (e) => e.preventDefault()));
  }

  /* ================= Mode admin (après le code secret) ================= */
  // Le mode admin reste sur cet appareil ; ses actions modifient la progression synchronisée.
  const isAdmin = () => store.get("admin", false) === true;

  function dayStatus(day) {
    if (state.done.has(day)) return "terminé";
    if (state.opened.has(day)) return "ouvert";
    if (day <= daysReleased()) return "disponible, pas encore ouvert";
    if (state.early.has(day)) return "débloqué en avance";
    return `verrouillé jusqu’au ${day} décembre`;
  }

  function renderAdmin() {
    const list = $("admin-list");
    list.innerHTML = "";
    for (let day = 1; day <= 25; day++) {
      const li = document.createElement("li");
      li.className = "admin-row";
      const released = day <= daysReleased();
      const actions = [];
      if (!released && !state.opened.has(day)) {
        actions.push(state.early.has(day)
          ? `<button type="button" class="btn btn--small" data-act="unearly" data-day="${day}">Annuler l’avance</button>`
          : `<button type="button" class="btn btn--small" data-act="early" data-day="${day}">Ouvrir en avance</button>`);
      }
      if (state.opened.has(day) || state.done.has(day)) {
        actions.push(`<button type="button" class="btn btn--small" data-act="close" data-day="${day}">Refermer</button>`);
      }
      li.innerHTML = `
        <span class="admin-num">${day}</span>
        <span class="admin-info"><strong>Sachet ${day}</strong><span>${bagPages(day).length} pages, ${dayStatus(day)}</span></span>
        <span class="admin-actions">${actions.join("")}</span>`;
      li.classList.toggle("is-open", state.opened.has(day));
      list.appendChild(li);
    }
    $("admin-unearly-all").hidden = state.early.size === 0;
  }

  function openAdmin() {
    $("admin-confirm").hidden = true;
    renderAdmin();
    $("admin").hidden = false;
    $("admin-close").focus();
  }
  function closeAdmin() {
    $("admin").hidden = true;
    $("unlock-btn").focus();
  }

  function adminSave() {
    sync.force = true;
    save();
  }

  // Referme un sachet comme s'il n'avait jamais été ouvert.
  function closeBag(day) {
    state.opened.delete(day);
    state.done.delete(day);
    state.early.delete(day);
    delete state.pages[day];
  }

  function bindAdmin() {
    $("admin-close").addEventListener("click", closeAdmin);
    $("admin").addEventListener("click", (e) => { if (e.target.id === "admin") closeAdmin(); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("admin").hidden) closeAdmin(); });

    $("admin-list").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-act]");
      if (!btn) return;
      const day = Number(btn.dataset.day);
      if (btn.dataset.act === "early") { state.early.add(day); toast(`Le sachet ${day} est débloqué.`); }
      else if (btn.dataset.act === "unearly") { state.early.delete(day); toast(`Le sachet ${day} attend de nouveau son jour.`); }
      else if (btn.dataset.act === "close") { closeBag(day); toast(`Le sachet ${day} est refermé.`); }
      adminSave(); refresh(); renderAdmin();
    });

    $("admin-early-all").addEventListener("click", () => {
      for (let d = 1; d <= 25; d++) state.early.add(d);
      adminSave(); refresh(); renderAdmin();
      toast("Tous les sachets sont débloqués.");
    });
    $("admin-unearly-all").addEventListener("click", () => {
      state.early.clear();
      adminSave(); refresh(); renderAdmin();
      toast("Les sachets suivent de nouveau le calendrier.");
    });

    $("admin-reset").addEventListener("click", () => {
      $("admin-confirm").hidden = false;
      $("admin-confirm-no").focus();
    });
    $("admin-confirm-no").addEventListener("click", () => { $("admin-confirm").hidden = true; });
    $("admin-confirm-yes").addEventListener("click", () => {
      state.opened.clear(); state.done.clear(); state.early.clear(); state.pages = {};
      adminSave(); refresh(); renderAdmin();
      $("admin-confirm").hidden = true;
      toast("Tout est remis à zéro.");
    });

    $("admin-exit").addEventListener("click", () => {
      store.set("admin", false);
      closeAdmin();
      refresh();
      toast("Mode admin quitté.");
    });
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
      if (isAdmin()) { openAdmin(); return; }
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
        store.set("admin", true);
        $("unlock").hidden = true;
        refresh();
        openAdmin();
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
    $("admin").hidden = true;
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

    bindViewer();
    bindAdmin();
    document.querySelectorAll(".order-switch .pill").forEach((b) => b.addEventListener("click", () => {
      store.set("order", b.dataset.order);
      buildGrid();
    }));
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
