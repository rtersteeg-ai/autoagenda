// Locaties controleren: zet elke pin op het juiste adres.
// Claude schat de coördinaten zelf, en dat gaat soms kilometers mis. Daarom zoeken we het adres op
// bij de PDOK Locatieserver (gratis adressenzoeker van de Nederlandse overheid, geen sleutel nodig).
//
// Per evenement:
//  1. Staat er een echt adres in "locatie" (met huisnummer of postcode) en vindt PDOK dat adres
//     in de buurt van de plaats? Dan komt de pin precies op dat adres.
//  2. Anders: ligt Claude's pin binnen 15 km van de plaats? Dan laten we hem staan
//     (handig voor circuits en hallen zonder adres in de tekst).
//  3. Anders: de pin gaat naar het midden van de plaats.
import { readFile, writeFile } from "node:fs/promises";

const DATA_FILE = "events.json";
const PDOK = "https://api.pdok.nl/bzk/locatieserver/search/v3_1/free";

const norm = (s) => (s || "").toLowerCase().normalize("NFD").replace(/[^a-z0-9]/g, "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function km(a, b) {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

const cache = new Map();
async function pdokAll(q, fq, rows) {
  const key = `${q}|${fq || ""}|${rows}`;
  if (cache.has(key)) return cache.get(key);
  const url = `${PDOK}?q=${encodeURIComponent(q)}&rows=${rows}&fl=type,weergavenaam,centroide_ll,straatnaam,woonplaatsnaam,gemeentenaam` +
    (fq ? `&fq=${encodeURIComponent(fq)}` : "");
  let docs = [];
  try {
    const res = await fetch(url, { headers: { "User-Agent": "autoagenda-locaties" } });
    if (res.ok) {
      docs = ((await res.json()).response?.docs || []).flatMap((d) => {
        const m = d.centroide_ll?.match(/POINT\(([\d.]+) ([\d.]+)\)/);
        return m ? [{ ...d, lng: +m[1], lat: +m[2] }] : [];
      });
    }
  } catch (err) {
    console.warn(`PDOK niet bereikbaar voor "${q}": ${err.message}`);
  }
  cache.set(key, docs);
  await sleep(150); // rustig aan met de gratis dienst
  return docs;
}
const pdok = async (q, fq) => (await pdokAll(q, fq, 1))[0] || null;

// De plaats opzoeken, maar alleen accepteren als de naam echt klopt
// (PDOK geeft anders soms een heel andere plaats terug, bv. "Almere Stad" → Stad aan 't Haringvliet)
async function findTown(plaats) {
  const p = norm(plaats);
  if (!p) return null;
  const docs = await pdokAll(plaats, "type:(woonplaats OR gemeente)", 10);
  const name = (d) => norm((d.type === "gemeente" ? d.gemeentenaam : d.woonplaatsnaam) || d.weergavenaam.split(",")[0]);
  return docs.find((d) => name(d) === p) ||
         docs.find((d) => Math.min(name(d).length, p.length) >= 4 && (p.startsWith(name(d)) || name(d).startsWith(p))) ||
         null;
}

const round = (n) => Math.round(n * 100000) / 100000;

const data = JSON.parse(await readFile(DATA_FILE, "utf8"));
let changed = 0;

for (const e of data.events) {
  const town = await findTown(e.plaats);
  const before = { lat: e.lat, lng: e.lng };
  let target = null, how = "";

  // 1. Een echt adres in de locatie-tekst?
  const loc = (e.locatie || "").replace(/\(.*?\)/g, " ").trim();
  const hasPostcode = /\b\d{4}\s?[A-Z]{2}\b/.test(loc);
  if (/\d/.test(loc) && (town || hasPostcode)) {
    const a = await pdok(`${loc} ${e.plaats}`, "type:(adres OR postcode)");
    const streetOk = a?.straatnaam && norm(loc).includes(norm(a.straatnaam));
    const nearTown = town ? (a && km(a, town) < 25) : true;
    if (a && streetOk && nearTown) { target = a; how = `adres ${a.weergavenaam}`; }
  }

  // 2./3. Geen adres gevonden: Claude's pin houden als die dicht bij de plaats ligt, anders midden van de plaats
  if (!target && town) {
    const claudeOk = Number.isFinite(e.lat) && Number.isFinite(e.lng) && km(e, town) < 15;
    if (!claudeOk) { target = town; how = `midden van ${town.weergavenaam}`; }
  }

  if (target) {
    const lat = round(target.lat), lng = round(target.lng);
    const moved = Number.isFinite(before.lat) ? km(before, { lat, lng }) : Infinity;
    if (moved > 0.05) {
      e.lat = lat; e.lng = lng; changed++;
      console.log(`📍 ${e.datum} ${e.titel}: ${moved === Infinity ? "nieuw" : `${moved.toFixed(1)} km verplaatst`} → ${how}`);
    }
  }
}

// Dubbelen: zelfde dag, (bijna) zelfde plek en dezelfde soort of een gelijkende titel
// (bv. plaats "Almere" en "Almere Stad" voor hetzelfde evenement)
const words = (t) => new Set((t || "").toLowerCase().split(/[^a-z0-9à-ü]+/).filter((w) => w.length >= 5));
const similar = (a, b) => [...words(a.titel)].some((w) => words(b.titel).has(w));
const kept = [];
let removed = 0;
for (const e of data.events) {
  // Op een circuit kunnen op één dag meerdere trackdays van verschillende organisatoren zijn:
  // die alleen samenvoegen als de titel precies gelijk is
  const same = (k) => (k.type === "trackday" || e.type === "trackday")
    ? norm(k.titel) === norm(e.titel)
    : (k.type === e.type || similar(k, e));
  const dup = kept.findIndex((k) => k.datum === e.datum && km(k, e) < 0.3 && same(k));
  if (dup < 0) { kept.push(e); continue; }
  removed++;
  const k = kept[dup];
  // aanmelding van de organisator gaat voor; anders de versie met de langste omschrijving
  const better = (e.aangemeld && !k.aangemeld) ||
    (!!e.aangemeld === !!k.aangemeld && (e.omschrijving || "").length > (k.omschrijving || "").length);
  if (better) kept[dup] = e;
  console.log(`🗑️  dubbel verwijderd: ${e.datum} ${(better ? k : e).titel} (${(better ? k : e).plaats})`);
}
data.events = kept;

if (changed || removed) {
  await writeFile(DATA_FILE, JSON.stringify(data, null, 2) + "\n");
}
console.log(`Locaties gecontroleerd: ${data.events.length} evenementen, ${changed} pins verplaatst, ${removed} dubbelen verwijderd.`);
