# Togoversikt

[Togoversikt.no](https://togoversikt.no) viser tog, togtider, passeringer og
trafikkstatus fra Bane NOR SIRI, Togkart og daglige rutegrafer.

## Cloudflare-versjon

Dette repoet inneholder Cloudflare-versjonen av Togoversikt.no.

- Frontend og statiske filer serveres av Cloudflare Workers Assets.
- `/api/*` proxier Bane NOR SIRI og Entur.
- `production` er produksjonsbranch for Cloudflare Builds. GitHub Actions
  flytter den til `main` når alle testene har bestått.
- Build command: `npm run build`
- Deploy command: `npx wrangler deploy`

- Sanntid (hele SIRI ET og Togkart) holdes klar i Durable Object-en
  `LiveFeeds` (`src/live-feeds.js`), som henter fra Bane NOR hvert 25. sekund
  mens siden er i bruk. Svarer den ikke, spør workeren Bane NOR selv.
- Arkivet over faktiske tider ligger i D1 (`togoversikt-archive`, én rad per
  tog, `src/archive-store.js`). Tabellene lages av workeren selv. Datoer D1
  ikke har, leses fra KV.
- Smart Placement er slått på.

Forhåndsbygg av PR-er bruker `npx wrangler preview`. `wrangler.jsonc` har en
`previews`-blokk med egen KV-hurtigbuffer og eget namespace for ratebegrensning.
Versjonsmetadata er også bundet i forhåndsvisningen. Cron-jobber kjøres bare i
produksjon; de støttes ikke av Cloudflare Previews.

Original FastAPI/Docker-versjon beholdes separat på Debian-serveren og ligger ikke i dette repoet.

## Lokal utvikling

Krever Node.js 22 eller nyere.

```sh
npm ci
npm test
npm run dev
```

`npm run check` kjører tester, bygger frontend, kontrollerer at den genererte
`public/app.js` er oppdatert og kjører sikkerhetskontroll av avhengighetene.

## Produksjon og rollback

Push til `main` testes av GitHub Actions (tester, bygg, nettlesertester, audit
og Wrangler dry-run). Består alt, flyttes `production` dit, og Cloudflare Builds
bygger og deployer. Push aldri direkte til `production`. Tidligere Worker-versjoner kan finnes med
`npx wrangler deployments list` og rulles tilbake fra Cloudflare-dashboardet.

`/health` viser Worker-versjon, alder på sanntid, arkiv og rutegrafer, om
Entur-reserven virket ved siste daglige prøve, og antall feil hos brukerne i dag.
Er noe galt, svarer det 503 med en liste i `problems` (`src/health.js`).

`.github/workflows/uptime.yml` sjekker forsiden og `/health` omtrent hvert
femte minutt fra GitHub, og oppretter en sak som lukkes når alt er i orden.
Ikke overvåk tavlene (`/api/sm`, `/api/et`, `/api/togkart`): det regnes som bruk,
så SIRI ET (12 MB) ville blitt hentet hele døgnet. GitHub slår av planlagte
jobber etter 60 dager uten aktivitet i repoet.

## Lagring

Bindingen `ROUTE_GRAPHS` brukes til rutegrafer og Togkart-arkiv. Alle nye
verdier får 30 dagers utløpstid. Parserformatet inngår i nøkkelnavnet, og gamle
parserformater skal slettes etter utrulling av et nytt format.

## Varsling med ntfy

Worker-hemmeligheten `NTFY_TOPIC_URL` inneholder hele publish-URL-en, for
eksempel `https://ntfy.sh/en-lang-tilfeldig-topic`. `NTFY_TOKEN` er valgfri og
brukes som Bearer-token hvis topicen ligger på en autentisert ntfy-server.

Cron-feil og uventede API-feil sendes til ntfy. Like feil dempes i 60 minutter
med en kortlivet KV-nøkkel for å unngå varslingsstormer.

```sh
printf '%s' 'https://ntfy.sh/topic' | npx wrangler secret put NTFY_TOPIC_URL
```

## Datakilder og feilsøking

- Bane NOR SIRI: stop monitoring, estimated timetable og production timetable.
- Bane NOR Togkart: filtreres i Worker til valgt sted før data sendes til klienten.
- Bane NOR daglige rutegrafer: PDF-er for i dag og i morgen kontrolleres av cron
  hvert 15. minutt, og for i overmorgen hver halvtime. Endrede deler tolkes
  parallelt: Workeren kaller seg selv gjennom bindingen `GRAPH_PARSER`, én del per
  kall, fordi hvert kall har sin egen CPU-grense.
  Tolkingen (`src/graph-paths.js`) setter sammen linjestykkene i grafen til hele
  toglinjer, gir hver linje tognummeret som står skrevet langs den og leser så
  hvor linjen krysser stasjonsradene. Stiplede linjer er tog som andre.
  Gul og lysebrun strek markerer innstilling per stopp, blå strek Bane NORs egne tog.
- Min posisjon: sammenligner avstand til kartfestede jernbanesteder fra Bane NOR
  og eksakte stasjonsnavn fra Entur Geocoder. Blokkposter er med i samme søk.
- `src/location-coordinates.json` inneholder WGS84-koordinater. Stasjoner og
  stoppesteder hentes fra Enturs nasjonale stoppestedsregister (NSR) gjennom
  Journey Planner-API-et, matchet på navn. Blokkpostene finnes ikke i NSR; de ble
  beregnet langs sporet fra Banekart ut fra kilometer og banetilhørighet i
  `src/blockpost-chainages.json`, med kildefil fra [Bane NORs grafiske togruter R26](https://www.banenor.no/for-deg-i-bransjen/togselskap/kapasitetsfordeling/grafiske-togruter/),
  og beholdes som de er. Banekart leverer ikke lenger data etter at Bane NOR byttet kartløsning.
  Kjør `node scripts/update-location-coordinates.mjs` for å legge til stasjoner
  som mangler koordinater (`--refresh` erstatter også eksisterende, `--dry-run`
  skriver ingenting). Navn som ikke matcher, legges inn i `NSR_IDS` i skriptet.
  Steder uten dokumenterte koordinater beholdes i tekstsøket. Entur Geocoder
  supplerer passasjerstasjoner og kan falle ut uten å stoppe det lokale posisjonssøket.

Logo, favikon og appikoner (tog i lupe, `#2866a9`) lages fra samme tegning med
`node scripts/build-icons.mjs`, som skriver `public/logo.svg`, `public/favicon.svg`
og PNG-ikonene i `public/icons/`. Tegningen står også direkte i `public/index.html`.

Ved feil: kontroller `/health`, Workers Logs/Issues, siste deploy og ntfy. Alle
datakilder behandles som informative; løsningen er ikke sikkerhetskritisk.
