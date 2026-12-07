// ==========================================================
//  Zoekt automatisch naar aankomende autoevenementen in
//  Nederland met Claude + webzoeken, en werkt events.json bij.
//
//  Draait wekelijks via GitHub Actions
//  (.github/workflows/update-events.yml).
//  Nodig: de geheime sleutel ANTHROPIC_API_KEY.
// ==========================================================

import Anthropic from "@anthropic-ai/sdk";
import { readFile, writeFile } from "node:fs/promises";

const MODEL = "claude-haiku-5-5"; // snel en goedkoop; was claude-opus-5-5
const DAYS_AHEAD = 365;         // hoe ver vooruit we zoeken
const RECURRING_DAYS = 90;      // terugkerende evenementen alleen voor deze periode invullen
// Aantal zoekopdrachten per ronde staat bij PASSES hieronder (meer = vollediger, maar duurder)
const DATA_FILE = "events.json";
const SOURCES_FILE = "bronnen.json";
const TYPES = ["cars-coffee", "meeting", "show", "trackday", "toerrit", "kaartleesrit"];

// Standaard alleen de vaste bronnen lezen. ONLY_FIXED=0 → ook zoeken op internet (duurder)
const ONLY_FIXED = process.env.ONLY_FIXED !== "0";

// ---------- Kosten bijhouden (prijzen in dollars, Claude Haiku 5.5) ----------
// Haiku 5.5: $0.10 / $0.50 per miljoen tokens; boven 100K tokens per verzoek $0.50 / $2.50 (hier ruw geschat)
const PRICE = { input: 0.1 / 1e6, output: 0.5 / 1e6, cacheRead: 0.01 / 1e6, cacheWrite: 0.125 / 1e6, search: 10 / 1000 };
const LONG_FACTOR = 5;           // toeslag voor verzoeken boven 100K tokens
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, searches: 0, fetches: 0, dollars: 0 };
function addUsage(u) {
  if (!u) return;
  const promptTokens = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
  const f = promptTokens > 100000 ? LONG_FACTOR : 1;
  cost.dollars += f * ((u.input_tokens || 0) * PRICE.input + (u.output_tokens || 0) * PRICE.output +
    (u.cache_read_input_tokens || 0) * PRICE.cacheRead + (u.cache_creation_input_tokens || 0) * PRICE.cacheWrite);
  cost.dollars += (u.server_tool_use?.web_search_requests || 0) * PRICE.search;
  cost.input += u.input_tokens || 0;
  cost.output += u.output_tokens || 0;
  cost.cacheRead += u.cache_read_input_tokens || 0;
  cost.cacheWrite += u.cache_creation_input_tokens || 0;
  cost.searches += u.server_tool_use?.web_search_requests || 0;
  cost.fetches += u.server_tool_use?.web_fetch_requests || 0;
}
function costReport() {
  const dollars = cost.dollars;
  return `Kosten deze run: ca. $${dollars.toFixed(2)} ` +
    `(${Math.round((cost.input + cost.cacheRead + cost.cacheWrite) / 1000)}k tokens in, ${Math.round(cost.output / 1000)}k uit, ` +
    `${cost.searches} zoekopdrachten, ${cost.fetches} pagina's gelezen)`;
}

const client = new Anthropic(); // leest ANTHROPIC_API_KEY uit de omgeving

// ---------- Datums ----------
const iso = (d) => d.toISOString().slice(0, 10);
const today = new Date(); today.setUTCHours(0, 0, 0, 0);
const until = new Date(today); until.setUTCDate(until.getUTCDate() + DAYS_AHEAD);
const recurringUntil = new Date(today); recurringUntil.setUTCDate(recurringUntil.getUTCDate() + RECURRING_DAYS);

// ---------- Bestaande data ----------
const data = JSON.parse(await readFile(DATA_FILE, "utf8"));
// Voorbeelddata en verlopen evenementen gaan eruit
let existing = (data.events || []).filter((e) => !e.voorbeeld && e.datum >= iso(today));
console.log(`Bestaand: ${existing.length} evenementen`);

// ---------- Agendapagina's die eerder nuttig bleken ----------
// bronnen.json wordt elke run aangevuld met agendapagina's die Claude vindt.
// Je kunt er zelf ook websites aan toevoegen.
// "vast" = door de eigenaar opgegeven bronnen: die worden nooit automatisch verwijderd.
let bronnen = { vast: [], agendas: [] };
try { bronnen = JSON.parse(await readFile(SOURCES_FILE, "utf8")); } catch { /* nog geen bestand */ }
const fixed = bronnen.vast || [];
const fixedUrls = new Set(fixed.map((b) => b.url));
const MAX_AGENDAS_PER_RUN = 8;  // zelf gevonden agendapagina's die per volledige run gelezen worden
const agendaUrls = (bronnen.agendas || []).filter((u) => !fixedUrls.has(u)).slice(-MAX_AGENDAS_PER_RUN);

// ---------- Stap 1: bronnen lezen en zoeken ----------
// Kosten-les: alles in één lang gesprek laten lezen is duur, omdat Claude bij elke nieuwe pagina
// alles wat hij al gelezen had opnieuw meeleest. Daarom leest Claude elke bron in een eigen, kort gesprek.
const known = existing.map((e) => `- ${e.datum} | ${e.plaats} | ${e.titel}`).join("\n") || "(nog geen)";

const BASE_RULES = `Regels:
- Neem ALLEEN evenementen op die je echt in een bron hebt gevonden, met een concrete datum in de periode.
  Verzin nooit iets. Twijfel je of het doorgaat, laat het dan weg.
- Terugkerende evenementen (bijv. "elke eerste zondag van de maand") mag je per datum opnemen, maar alleen
  als de bron duidelijk actueel is (recente posts/aankondigingen) en de regel expliciet noemt.
  Vul terugkerende evenementen alleen in tot ${iso(recurringUntil)}. Zet "Terugkerend: ..." in de omschrijving.
- De periode loopt tot een jaar vooruit. Geef voorrang aan de komende 3 maanden, maar neem evenementen
  die verder weg al met een concrete datum zijn aangekondigd (bijv. jaarkalenders van clubs) ook op.
- Alleen evenementen in Nederland.
- Alleen evenementen waar AUTO'S centraal staan (geen evenementen die alleen over motoren gaan).
- Alleen evenementen waar bezoekers of deelnemers zich voor kunnen aanmelden of gewoon naartoe kunnen
  (geen interne ledenvergaderingen).
- Geef per evenement: titel, soort, datum, begin- en eindtijd (als bekend), plaats, locatie met het
  VOLLEDIGE adres zoals het op de bron staat (naam, straat + huisnummer, postcode, plaats), korte omschrijving (1 zin, in het Nederlands) en de URL van de bron.
- Noem aan het eind apart de URL's van AGENDAPAGINA'S die je tegenkwam met meerdere Nederlandse
  autoevenementen (handig om volgende week weer te bekijken).`;

// Zoekrondes krijgen ook de lijst met bekende evenementen (zodat ze niet dubbel zoeken)
const RULES = `${BASE_RULES}

Deze evenementen staan al op de kaart; noem ze alleen opnieuw bij nieuwe of gecorrigeerde info:
${known}`;

const TYPE_LIST = `Soorten: cars-coffee (Cars & Coffee, ochtendmeetings), meeting (automeetings, treffens, clubmeetings),
show (shows, beurzen, oldtimerdagen), trackday, toerrit (vaste of uitgepijlde route),
kaartleesrit (kaartlees-, puzzel-, oriëntatie- en navigatieritten).`;

// Eén kort gesprek per bron: bronpagina + hooguit een paar detailpagina's
function sourcePass(url, notitie) {
  return {
    naam: `bron ${new URL(url).hostname}`,
    searches: 0,
    fetches: 4,
    effort: "medium",
    prompt: `Je bent redacteur van een Nederlandse website met een kaart van autoevenementen.
Vandaag is het ${iso(today)}. Open deze pagina met web_fetch en haal er alle autoevenementen in Nederland
tussen ${iso(today)} en ${iso(until)} uit:
${url}
${notitie ? `Notitie van de eigenaar over deze bron: ${notitie}\n` : ""}
Open alleen extra (detail)pagina's als dat echt nodig is voor een ontbrekende plaats of datum
(hooguit 3). Je kunt niet zoeken op internet.

${TYPE_LIST}

${BASE_RULES}`,
  };
}

const SOURCE_PASSES = [
  ...fixed.map((b) => sourcePass(b.url, b.notitie)),
  ...(ONLY_FIXED ? [] : agendaUrls.map((u) => sourcePass(u, ""))),
];

const SEARCH_PASSES = ONLY_FIXED ? [] : [
  {
    naam: "zoeken: meetings & cars-coffee",
    searches: 12,
    fetches: 4,
    prompt: `Je bent redacteur van een Nederlandse website met een kaart van autoevenementen.
Vandaag is het ${iso(today)}. Zoek naar MEETINGS en CARS & COFFEE in Nederland tussen ${iso(today)} en ${iso(until)}:
- cars-coffee: Cars & Coffee, koffie-ochtenden en andere ochtendmeetings
- meeting: automeetings, car meets, autotreffens, merk- en clubmeetings (JDM, Euro, Amerikaans, supercars, klassiekers)

Deze evenementen worden vaak alleen kort aangekondigd, dus zoek grondig en gevarieerd:
- per regio en grote stad (bijv. "cars and coffee Utrecht", "car meet Rotterdam", "automeeting Brabant")
- met varianten: "carmeet", "car meet", "cars & coffee", "coffee and cars", "autotreffen", "treffen",
  "JDM meet", "supercar meet", "oldtimertreffen", "meeting ${today.getUTCFullYear() + 1}"
- op evenementensites (bijv. Eventbrite), websites van autoclubs en merkclubs, lokale nieuwssites,
  en vindbare Facebook-evenementen of Instagram-posts.
Zoek ook naar nieuwe edities van deze organisatoren (hun eigen websites worden al apart gelezen):
"Koele Karren", "Kannetjes & Karretjes", "Cars op de Cuyp".
Gebruik web_fetch spaarzaam: alleen als een zoekresultaat niet genoeg informatie geeft.

${RULES}`,
  },
  {
    naam: "zoeken: shows, trackdays, toerritten & kaartleesritten",
    searches: 8,
    fetches: 3,
    prompt: `Je bent redacteur van een Nederlandse website met een kaart van autoevenementen.
Vandaag is het ${iso(today)}. Zoek naar autoevenementen in Nederland tussen ${iso(today)} en ${iso(until)}:
- show: autoshows, beurzen, oldtimer- en youngtimerdagen
- trackday: trackdays en open circuitdagen (o.a. Zandvoort, Assen)
- toerrit: toerritten voor auto's met een vaste of uitgepijlde route
- kaartleesrit: kaartleesritten, puzzelritten, oriëntatieritten en navigatierally's waarbij de route met
  een kaart of opdrachten gevonden moet worden (zoek ook op "kaartleesrit", "puzzelrit", "oriëntatierit",
  "navigatierit", "rally kaartlezen", "pijlenrit", en op websites van rallyclubs en oldtimerclubs)
De grote agenda's (Auto Motor Klassiek, RallyNews, Autobaak, DHRC, KNAC) worden al apart gelezen:
zoek vooral naar wat daar NIET op staat. Gebruik web_fetch spaarzaam.

${RULES}`,
  },
];

async function research(pass) {
  const messages = [{ role: "user", content: pass.prompt }];
  let text = "";
  for (let round = 0; round < 6; round++) {
    const stream = client.messages.stream({
      model: MODEL,
      max_tokens: 32000,
      output_config: { effort: pass.effort || "high" },
      tools: [
        ...(pass.searches > 0 ? [{
          type: "web_search_20250305", // Haiku gebruikt de basisversie van web_search
          name: "web_search",
          max_uses: pass.searches,
          user_location: { type: "approximate", country: "NL" },
        }] : []),
        {
          type: "web_fetch_20250910", // Haiku gebruikt de basisversie van web_fetch
          name: "web_fetch",
          max_uses: pass.fetches,
          max_content_tokens: 10000, // lange pagina's inkorten (kosten)
        },
      ],
      messages,
    });
    const msg = await stream.finalMessage();
    addUsage(msg.usage);

    text += msg.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
    console.log(`[${pass.naam}] ronde ${round + 1}: stop_reason=${msg.stop_reason}, tokens in/uit=${msg.usage.input_tokens}/${msg.usage.output_tokens}`);

    if (msg.stop_reason === "refusal") { console.warn(`[${pass.naam}] geweigerd, overgeslagen`); break; }
    if (msg.stop_reason === "pause_turn") {           // lange zoekbeurt: laten doorgaan
      messages.push({ role: "assistant", content: msg.content });
      continue;
    }
    break;
  }
  return text;
}

// Bronnen 3 tegelijk lezen (sneller), daarna de zoekrondes
const ALL_PASSES = [...SOURCE_PASSES, ...SEARCH_PASSES];
console.log(`Te doen: ${SOURCE_PASSES.length} bronnen apart lezen, ${SEARCH_PASSES.length} zoekrondes`);
const researchTexts = [];
const queue = [...ALL_PASSES];
async function worker() {
  while (queue.length) {
    const pass = queue.shift();
    try {
      researchTexts.push(`## ${pass.naam}\n${await research(pass)}`);
    } catch (err) {
      console.error(`[${pass.naam}] mislukt: ${err.message}`); // de andere bronnen kunnen nog wel lukken
      if (/credit balance/i.test(err.message)) { queue.length = 0; } // geen tegoed: meteen stoppen
    }
  }
}
await Promise.all([worker(), worker(), worker()]);
const research_ = researchTexts.join("\n\n---\n\n");
if (!research_.trim()) throw new Error("Geen zoekresultaten ontvangen.");

// ---------- Stap 2: omzetten naar nette JSON ----------
const eventSchema = {
  type: "object",
  properties: {
    events: {
      type: "array",
      items: {
        type: "object",
        properties: {
          titel:        { type: "string" },
          type:         { type: "string", enum: TYPES },
          datum:        { type: "string", description: "JJJJ-MM-DD" },
          start:        { type: "string", description: "UU:MM, of leeg als onbekend" },
          eind:         { type: "string", description: "UU:MM, of leeg als onbekend" },
          plaats:       { type: "string" },
          locatie:      { type: "string" },
          lat:          { type: "number", description: "breedtegraad van de locatie" },
          lng:          { type: "number", description: "lengtegraad van de locatie" },
          omschrijving: { type: "string" },
          bron:         { type: "string", description: "URL van de bron" },
        },
        required: ["titel", "type", "datum", "start", "eind", "plaats", "locatie", "lat", "lng", "omschrijving", "bron"],
        additionalProperties: false,
      },
    },
    agendas: {
      type: "array",
      description: "URL's van agendapagina's met meerdere Nederlandse autoevenementen",
      items: { type: "string" },
    },
  },
  required: ["events", "agendas"],
  additionalProperties: false,
};

const extract = await client.messages.create({
  model: MODEL,
  max_tokens: 16000,
  output_config: { format: { type: "json_schema", schema: eventSchema } },
  messages: [{
    role: "user",
    content: `Zet alle evenementen uit onderstaande onderzoeksnotities om naar JSON.
Neem alleen evenementen op met een concrete datum en een bron-URL. Neem in "locatie" het volledige
adres over (straat + huisnummer en postcode als die genoemd worden); "plaats" is de woonplaats van dat adres.
Vul lat/lng in met de coördinaten van de locatie (zo precies mogelijk, anders het centrum van de plaats);
de pins worden daarna nog met het adres gecontroleerd.
Zet in "agendas" de URL's van genoemde agendapagina's met meerdere Nederlandse autoevenementen.

<notities>
${research_}
</notities>`,
  }],
});

addUsage(extract.usage);
if (extract.stop_reason === "refusal") throw new Error("Claude weigerde de omzetting.");
const textBlock = extract.content.find((b) => b.type === "text");
if (!textBlock) throw new Error(`Geen JSON ontvangen (stop_reason=${extract.stop_reason}).`);
const parsed = JSON.parse(textBlock.text);
const found = parsed.events || [];
console.log(`Gevonden: ${found.length} evenementen`);

// Nieuwe agendapagina's onthouden voor de volgende keer (max. 25, nieuwste achteraan)
const agendas = [...new Set([...(bronnen.agendas || []), ...(parsed.agendas || []).filter((u) => /^https?:\/\//.test(u))])]
  .filter((u) => !fixedUrls.has(u))
  .slice(-25);
await writeFile(SOURCES_FILE, JSON.stringify({ vast: fixed, agendas }, null, 2) + "\n");
console.log(`Agendapagina's: ${agendas.length}`);

// ---------- Stap 3: controleren en samenvoegen ----------
const inNL = (e) => e.lat > 50.7 && e.lat < 53.7 && e.lng > 3.2 && e.lng < 7.3;
const valid = (e) =>
  TYPES.includes(e.type) &&
  /^\d{4}-\d{2}-\d{2}$/.test(e.datum) &&
  e.datum >= iso(today) && e.datum <= iso(until) &&
  /^https?:\/\//.test(e.bron) &&
  inNL(e);

const norm = (s) => (s || "").toLowerCase().normalize("NFD").replace(/[^a-z0-9]/g, "");
// Zelfde datum + zelfde plaats = hetzelfde evenement, ook als Claude er een andere soort aan gaf
const key = (e) => `${e.datum}|${norm(e.plaats)}`;

const byKey = new Map(existing.map((e) => [key(e), e]));
let added = 0, updated = 0, rejected = 0;

for (const e of found) {
  if (!valid(e)) { rejected++; continue; }
  const clean = { ...e, start: e.start || "", eind: e.eind || "" };
  if (byKey.has(key(clean))) { updated++; } else { added++; }
  byKey.set(key(clean), clean); // nieuwste info wint
}

const merged = [...byKey.values()].sort((a, b) => a.datum.localeCompare(b.datum) || a.start.localeCompare(b.start));

await writeFile(DATA_FILE, JSON.stringify({ bijgewerkt: new Date().toISOString(), events: merged }, null, 2) + "\n");
console.log(`Klaar: ${added} nieuw, ${updated} bijgewerkt, ${rejected} afgekeurd → ${merged.length} totaal`);
console.log(`Modus: ${ONLY_FIXED ? "alleen vaste bronnen" : "volledig (vaste bronnen + zoeken op internet)"}`);
console.log(costReport());
