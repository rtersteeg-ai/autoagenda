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

const MODEL = "claude-opus-5-5";
const DAYS_AHEAD = 90;          // hoe ver vooruit we zoeken
const MAX_SEARCHES = 20;        // max. aantal webzoekopdrachten per run (kosten!)
const DATA_FILE = "events.json";
const TYPES = ["cars-coffee", "meeting", "show", "trackday", "toerrit"];

const client = new Anthropic(); // leest ANTHROPIC_API_KEY uit de omgeving

// ---------- Datums ----------
const iso = (d) => d.toISOString().slice(0, 10);
const today = new Date(); today.setUTCHours(0, 0, 0, 0);
const until = new Date(today); until.setUTCDate(until.getUTCDate() + DAYS_AHEAD);

// ---------- Bestaande data ----------
const data = JSON.parse(await readFile(DATA_FILE, "utf8"));
// Voorbeelddata en verlopen evenementen gaan eruit
let existing = (data.events || []).filter((e) => !e.voorbeeld && e.datum >= iso(today));
console.log(`Bestaand: ${existing.length} evenementen`);

// ---------- Stap 1: zoeken op internet ----------
const known = existing.map((e) => `- ${e.datum} | ${e.plaats} | ${e.titel}`).join("\n") || "(nog geen)";

const researchPrompt = `Je bent redacteur van een Nederlandse website met een kaart van autoevenementen.
Vandaag is het ${iso(today)}. Zoek op internet naar autoevenementen in Nederland tussen ${iso(today)} en ${iso(until)}.

Soorten evenementen:
- cars-coffee: Cars & Coffee en vergelijkbare ochtendmeetings
- meeting: automeetings, autotreffens, clubmeetings
- show: autoshows, beurzen, oldtimer- en youngtimerdagen
- trackday: trackdays en open circuitdagen
- toerrit: toerritten en puzzelritten voor auto's

Zoek breed, in het Nederlands en Engels (bijv. "cars and coffee", "automeeting", "autotreffen",
"oldtimerdag", "trackday Zandvoort", "toerrit", evenementenagenda's van autoclubs en circuits).

Regels:
- Neem ALLEEN evenementen op die je echt in een bron hebt gevonden, met een concrete datum in de periode.
  Verzin nooit iets. Twijfel je over de datum of of het doorgaat, laat het dan weg.
- Alleen evenementen in Nederland.
- Geef per evenement: titel, soort, datum, begin- en eindtijd (als bekend), plaats, locatie/adres,
  korte omschrijving (1 zin, in het Nederlands) en de URL van de bron.

Deze evenementen staan al op de kaart; noem ze alleen opnieuw als je er nieuwe of gecorrigeerde info over vindt:
${known}

Sluit af met een volledige lijst van alle gevonden evenementen.`;

const messages = [{ role: "user", content: researchPrompt }];
let research = "";

for (let round = 0; round < 6; round++) {
  const stream = client.beta.messages.stream({
    model: MODEL,
    max_tokens: 64000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default", // bij een weigering automatisch een ander model laten proberen
    output_config: { effort: "high" },
    tools: [{
      type: "web_search_20260209",
      name: "web_search",
      max_uses: MAX_SEARCHES,
      user_location: { type: "approximate", country: "NL" },
    }],
    messages,
  });
  const msg = await stream.finalMessage();

  research += msg.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
  console.log(`Zoekronde ${round + 1}: stop_reason=${msg.stop_reason}, tokens in/uit=${msg.usage.input_tokens}/${msg.usage.output_tokens}`);

  if (msg.stop_reason === "refusal") throw new Error("Claude weigerde het verzoek.");
  if (msg.stop_reason === "pause_turn") {           // lange zoekbeurt: laten doorgaan
    messages.push({ role: "assistant", content: msg.content });
    continue;
  }
  break;
}

if (!research.trim()) throw new Error("Geen zoekresultaten ontvangen.");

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
  },
  required: ["events"],
  additionalProperties: false,
};

const extract = await client.messages.create({
  model: MODEL,
  max_tokens: 16000,
  output_config: { format: { type: "json_schema", schema: eventSchema } },
  messages: [{
    role: "user",
    content: `Zet alle evenementen uit onderstaande onderzoeksnotities om naar JSON.
Neem alleen evenementen op met een concrete datum en een bron-URL. Vul lat/lng in met de
coördinaten van de locatie (zo precies mogelijk, anders het centrum van de plaats).

<notities>
${research}
</notities>`,
  }],
});

if (extract.stop_reason === "refusal") throw new Error("Claude weigerde de omzetting.");
const textBlock = extract.content.find((b) => b.type === "text");
if (!textBlock) throw new Error(`Geen JSON ontvangen (stop_reason=${extract.stop_reason}).`);
const found = JSON.parse(textBlock.text).events || [];
console.log(`Gevonden: ${found.length} evenementen`);

// ---------- Stap 3: controleren en samenvoegen ----------
const inNL = (e) => e.lat > 50.7 && e.lat < 53.7 && e.lng > 3.2 && e.lng < 7.3;
const valid = (e) =>
  TYPES.includes(e.type) &&
  /^\d{4}-\d{2}-\d{2}$/.test(e.datum) &&
  e.datum >= iso(today) && e.datum <= iso(until) &&
  /^https?:\/\//.test(e.bron) &&
  inNL(e);

const norm = (s) => (s || "").toLowerCase().normalize("NFD").replace(/[^a-z0-9]/g, "");
const key = (e) => `${e.datum}|${norm(e.plaats)}|${e.type}`;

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
