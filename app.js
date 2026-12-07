// ---------- Soorten evenementen ----------
const TYPES = {
  "cars-coffee": { label: "Cars & Coffee", color: "#c8873a" },
  "meeting":     { label: "Meeting",       color: "#ff5a36" },
  "show":        { label: "Show / beurs",  color: "#4f8cff" },
  "trackday":    { label: "Trackday",      color: "#2fbf71" },
  "toerrit":     { label: "Toerrit",       color: "#b06cff" },
  "kaartleesrit":{ label: "Kaartleesrit",  color: "#19b8c9" },
};

// ---------- Hulpfuncties ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const toDate = (iso) => { const [y, m, d] = iso.split("-").map(Number); return new Date(y, m - 1, d); };
const fmtLong = (d) => d.toLocaleDateString("nl-NL", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
const fmtMonth = (d) => d.toLocaleDateString("nl-NL", { month: "long", year: "numeric" });
const fmtShortMonth = (d) => d.toLocaleDateString("nl-NL", { month: "short" }).replace(".", "");

const today = new Date(); today.setHours(0, 0, 0, 0);

// Evenementen worden geladen uit events.json (die automatisch wordt bijgewerkt)
let events = [];

async function loadEvents() {
  try {
    const res = await fetch("events.json", { cache: "no-store" });
    const data = await res.json();
    events = (data.events || [])
      .map((e, i) => ({ ...e, id: i, date: toDate(e.datum) }))
      .filter((e) => e.date >= today && TYPES[e.type] && isFinite(e.lat) && isFinite(e.lng))
      .sort((a, b) => a.date - b.date || (a.start || "").localeCompare(b.start || ""));
    if (data.bijgewerkt) {
      const d = new Date(data.bijgewerkt);
      document.getElementById("updated").textContent =
        "Automatisch bijgewerkt op " + d.toLocaleDateString("nl-NL", { day: "numeric", month: "long", year: "numeric" });
    }
  } catch (err) {
    console.error("Kon events.json niet laden", err);
    document.getElementById("updated").textContent = "Evenementen konden niet geladen worden.";
  }
}

// ---------- Status ----------
const state = {
  types: new Set(Object.keys(TYPES)),
  period: "all",
  search: "",
  selected: null,
};

// ---------- Kaart ----------
const NL_BOUNDS = [[50.75, 3.35], [53.55, 7.23]];
const map = L.map("map", { zoomControl: true }).fitBounds(NL_BOUNDS);

L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  maxZoom: 19,
  className: "dark-tiles",
}).addTo(map);

const markerLayer = L.layerGroup().addTo(map);
const markers = new Map();

function pinIcon(type, big = false) {
  const c = TYPES[type]?.color || "#888";
  return L.divIcon({
    className: "",
    html: `<div class="pin${big ? " big" : ""}" style="background:${c}"></div>`,
    iconSize: [22, 22],
    iconAnchor: [11, 22],
    popupAnchor: [0, -22],
  });
}

function popupHtml(e) {
  const t = TYPES[e.type];
  const tijd = e.start ? `${e.start}${e.eind ? " – " + e.eind : ""}` : "";
  return `
    <div class="popup">
      <span class="tag" style="background:${t.color}">${esc(t.label)}</span>
      <h3>${esc(e.titel)}</h3>
      <div class="meta">📅 ${esc(fmtLong(e.date))}${tijd ? " · " + esc(tijd) : ""}</div>
      <div class="meta">📍 ${esc(e.locatie)}, ${esc(e.plaats)}</div>
      ${e.voorbeeld ? `<p class="sample">Voorbeeld — geen echt evenement</p>` : ""}
      ${e.aangemeld ? `<p class="by-org">✓ Aangemeld door de organisator</p>` : ""}
      ${e.omschrijving ? `<p>${esc(e.omschrijving)}</p>` : ""}
      ${/^https?:\/\//.test(e.bron || "") ? `<p><a href="${esc(e.bron)}" target="_blank" rel="noopener">Meer info (bron) →</a></p>` : ""}
      <p><a href="https://www.google.com/maps/dir/?api=1&destination=${e.lat},${e.lng}" target="_blank" rel="noopener">Route plannen →</a></p>
    </div>`;
}

function buildMarkers() {
  events.forEach((e) => {
    const m = L.marker([e.lat, e.lng], { icon: pinIcon(e.type) }).bindPopup(popupHtml(e), { maxWidth: 280 });
    m.on("click", () => select(e.id, { fromMap: true }));
    m.on("popupclose", () => { if (state.selected === e.id) select(null); });
    markers.set(e.id, m);
  });
}

// ---------- Filters ----------
function inPeriod(e) {
  if (state.period === "all") return true;
  const end = new Date(today);
  if (state.period === "week") end.setDate(end.getDate() + 7);
  if (state.period === "month") end.setMonth(end.getMonth() + 1);
  if (state.period === "3m") end.setMonth(end.getMonth() + 3);
  if (state.period === "year") end.setFullYear(end.getFullYear() + 1);
  return e.date <= end;
}

function matchesSearch(e) {
  const q = state.search.trim().toLowerCase();
  if (!q) return true;
  return [e.titel, e.plaats, e.locatie, e.omschrijving].some((s) => (s || "").toLowerCase().includes(q));
}

const visible = () => events.filter((e) => state.types.has(e.type) && inPeriod(e) && matchesSearch(e));

// ---------- Weergave ----------
const listEl = document.getElementById("list");
const countEl = document.getElementById("count");

function render() {
  const items = visible();

  // Markers
  markerLayer.clearLayers();
  items.forEach((e) => markerLayer.addLayer(markers.get(e.id)));

  // Teller
  countEl.textContent = items.length === 1 ? "1 evenement" : `${items.length} evenementen`;

  // Lijst, gegroepeerd per maand
  if (!items.length) {
    listEl.innerHTML = `<li class="empty">Geen evenementen gevonden.<br>Probeer een ander filter.</li>`;
    return;
  }
  let html = "", lastMonth = "";
  items.forEach((e) => {
    const month = fmtMonth(e.date);
    if (month !== lastMonth) { html += `<li class="month">${esc(month)}</li>`; lastMonth = month; }
    const t = TYPES[e.type];
    html += `
      <li class="item${state.selected === e.id ? " selected" : ""}" data-id="${e.id}" style="--c:${t.color}">
        <div class="date-box"><span class="d">${e.date.getDate()}</span><span class="m">${esc(fmtShortMonth(e.date))}</span></div>
        <div class="info">
          <h3>${esc(e.titel)}</h3>
          <div class="meta">${esc(e.plaats)}${e.start ? " · " + esc(e.start) : ""}</div>
          <span class="tag" style="background:${t.color}">${esc(t.label)}</span>
        </div>
      </li>`;
  });
  listEl.innerHTML = html;
}

function select(id, { fromMap = false } = {}) {
  const prev = state.selected;
  state.selected = id;

  if (prev !== null && markers.has(prev)) markers.get(prev).setIcon(pinIcon(events.find((e) => e.id === prev).type));
  document.querySelectorAll(".item.selected").forEach((el) => el.classList.remove("selected"));

  if (id === null) return;
  const e = events.find((x) => x.id === id);
  const m = markers.get(id);
  m.setIcon(pinIcon(e.type, true));

  const li = listEl.querySelector(`[data-id="${id}"]`);
  if (li) {
    li.classList.add("selected");
    if (fromMap) li.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
  if (!fromMap) {
    // Op mobiel staat de kaart boven de lijst: eerst terug naar boven
    if (window.innerWidth <= 800) window.scrollTo({ top: 0, behavior: "smooth" });
    map.flyTo([e.lat, e.lng], Math.max(map.getZoom(), 11), { duration: 0.8 });
    map.once("moveend", () => m.openPopup());
  }
}

// ---------- Bediening ----------
const chipsEl = document.getElementById("typeFilters");
chipsEl.innerHTML = `<span class="chip on" data-type="">Alles</span>` +
  Object.entries(TYPES).map(([key, t]) =>
    `<span class="chip" data-type="${key}"><span class="dot" style="background:${t.color}"></span>${esc(t.label)}</span>`
  ).join("");

// Standaard staat alles aan. Klik je op een soort, dan zie je alleen die soort;
// klik op meer soorten om ze erbij te zetten. "Alles" (of alles weer uitklikken) toont weer alles.
const picked = new Set();
chipsEl.addEventListener("click", (ev) => {
  const chip = ev.target.closest(".chip");
  if (!chip) return;
  const type = chip.dataset.type;
  if (!type) picked.clear();
  else picked.has(type) ? picked.delete(type) : picked.add(type);

  state.types = new Set(picked.size ? picked : Object.keys(TYPES));
  chipsEl.querySelectorAll(".chip").forEach((c) => {
    const t = c.dataset.type;
    c.classList.toggle("on", t ? picked.has(t) : picked.size === 0);
  });
  map.closePopup();
  render();
});

document.getElementById("periodFilters").addEventListener("click", (ev) => {
  const btn = ev.target.closest("button");
  if (!btn) return;
  document.querySelectorAll("#periodFilters button").forEach((b) => b.classList.toggle("active", b === btn));
  state.period = btn.dataset.period;
  map.closePopup();
  render();
});

document.getElementById("search").addEventListener("input", (ev) => {
  state.search = ev.target.value;
  map.closePopup();
  render();
});

listEl.addEventListener("click", (ev) => {
  const li = ev.target.closest(".item");
  if (li) select(Number(li.dataset.id));
});

// ---------- Aanmeldformulier ----------
const formUrl = (typeof CONFIG !== "undefined" && CONFIG.FORM_URL) || "";
if (formUrl) {
  const btn = document.getElementById("submitBtn");
  const dlg = document.getElementById("submitDialog");
  const frame = document.getElementById("formFrame");
  btn.hidden = false;
  btn.addEventListener("click", () => {
    if (!frame.src) {
      const u = new URL(formUrl);
      if (u.hostname.endsWith("google.com")) u.searchParams.set("embedded", "true");
      frame.src = u.toString();
    }
    dlg.showModal();
  });
  document.getElementById("closeDialog").addEventListener("click", () => dlg.close());
  dlg.addEventListener("click", (ev) => { if (ev.target === dlg) dlg.close(); }); // klik buiten = sluiten
}

loadEvents().then(() => { buildMarkers(); render(); });
