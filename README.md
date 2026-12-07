# Autoagenda NL

Interactieve kaart van Nederland met automeetings, Cars & Coffee, shows, trackdays, toerritten en kaartleesritten.
Elke week zoekt Claude automatisch op internet naar nieuwe evenementen en zet ze op de kaart.

## Hoe het werkt

```
Elke maandag ──► GitHub Actions start scripts/update-events.mjs
                   │
                   ├─ Claude zoekt op internet naar evenementen (komende 90 dagen)
                   ├─ resultaten worden gecontroleerd (datum, in NL, bron-link)
                   └─ events.json wordt bijgewerkt en opgeslagen
                          │
                          ▼
              GitHub Pages zet de nieuwe versie van de site online
```

| Bestand | Wat het doet |
|---|---|
| `index.html`, `style.css`, `app.js` | De website zelf |
| `events.json` | Alle evenementen (wordt automatisch bijgewerkt) |
| `bronnen.json` | Websites die elke week bekeken worden. `vast`: je eigen vaste bronnen (blijven altijd staan, met een notitie voor Claude). `agendas`: pagina's die Claude zelf vond (max. 25, vult zich vanzelf aan) |
| `scripts/update-events.mjs` | Het zoekscript met Claude (2 rondes: meetings & Cars & Coffee, en shows/trackdays/toerritten/kaartleesritten) |
| `.github/workflows/update-events.yml` | Planning: wanneer het script draait |
| `serve.ps1` | Alleen om de site lokaal te bekijken |

## Online zetten (eenmalig, ±15 minuten)

### 1. Claude API-sleutel
1. Maak een account op **console.anthropic.com** (los van je gewone Claude-account).
2. Zet er tegoed op via *Billing* (bijv. € 10) en stel eventueel een maandlimiet in.
3. Maak via *API Keys* een nieuwe sleutel en kopieer hem.

### 2. GitHub
1. Maak een gratis account op **github.com** en een nieuwe repository (bijv. `autoagenda`), *Public*.
2. Upload alle bestanden uit deze map, inclusief de map `.github`.
3. **Settings → Secrets and variables → Actions → New repository secret**
   - Naam: `ANTHROPIC_API_KEY`
   - Waarde: de sleutel uit stap 1
4. **Settings → Pages** → *Deploy from a branch* → `main` en `/ (root)` → Save.
   Na een minuut staat je site op `https://<gebruikersnaam>.github.io/autoagenda/`.

### 3. Eerste keer vullen
Ga naar **Actions → Evenementen bijwerken → Run workflow**. Na een paar minuten staan de eerste echte
evenementen op de kaart en zijn de voorbeeldevenementen verdwenen. Daarna gaat het elke maandag vanzelf.

## Aanmeldformulier (organisatoren melden zelf aan)

Organisatoren vullen een Google-formulier in via de knop **+ Evenement aanmelden**. Elke 6 uur controleert
Claude nieuwe aanmeldingen (echt autoevenement? in Nederland? geen spam?) en zet goedgekeurde direct op de kaart.

Instellen:
1. Maak op **forms.google.com** een formulier met deze vragen: Naam van het evenement, Soort evenement
   (Cars & Coffee / Meeting / Show / beurs / Trackday / Toerrit / Kaartleesrit), Datum, Begintijd, Eindtijd, Plaats,
   Adres of locatie, Korte omschrijving, Link (website, Instagram of Facebook).
2. *Instellingen → Antwoorden*: **geen** e-mailadressen verzamelen en **geen** inloggen vereisen.
3. *Antwoorden → Koppelen aan Spreadsheets*. In de spreadsheet: *Bestand → Delen → Publiceren op internet*
   → tabblad met formulierreacties → *CSV* → Publiceren. Kopieer die link.
4. Zet de CSV-link in GitHub als variabele: *Settings → Secrets and variables → Actions → Variables*
   → `SUBMISSIONS_CSV_URL`.
5. Zet de formulierlink in `config.js` bij `FORM_URL`.

Let op: de gepubliceerde CSV is openbaar leesbaar. Vraag in het formulier daarom geen e-mailadressen of andere persoonlijke gegevens.

Testen zonder iets op te slaan: *Actions → Aanmeldingen verwerken → Run workflow* met "Alleen testen" aangevinkt.

## Kosten
- Hosting (GitHub Pages) is gratis.
- Claude: naar schatting € 1–1,50 per zoekronde, dus ongeveer € 4–6 per maand bij één keer per week.
  Minder uitgeven? Verlaag `MAX_SEARCHES` in `scripts/update-events.mjs`.
- Een eigen domeinnaam (bijv. `autoagenda.nl`) kan later, ca. € 10 per jaar.

## Aanpassen
- **Vaker of minder vaak zoeken:** pas de `cron`-regel aan in `.github/workflows/update-events.yml`.
- **Verder vooruit zoeken:** pas `DAYS_AHEAD` aan in `scripts/update-events.mjs`.
- **Zelf een evenement toevoegen of fout verwijderen:** bewerk `events.json` direct op GitHub.

## Lokaal bekijken
```powershell
powershell -ExecutionPolicy Bypass -File serve.ps1
```
Open daarna http://localhost:8080
