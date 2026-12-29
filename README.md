# miltegona.lt

Oficialios **UAB „Miltegona“** svetainės ir vidinių įrankių kodas.

- Svetainė: https://miltegona.lt/
- Repozitorija: https://github.com/Hanibalas7x7/miltegona.lt

## Kas yra šiame repozitorijoje

- **Vieša svetainė** (statiniai puslapiai): `/` ir katalogai kaip `/galerija/`, `/kaina/`, `/kontaktai/` ir pan.
- **Administravimo panelė**: `/kontrole/` (vartų kodų valdymas + galerijos nuotraukų įkėlimas)
- **Gaminių valdymas**: `/gaminiai/` (darbuotojų puslapis telefonams: „Pridėti“, „Gaminiai“, „Šiandien“)
- **Supabase Edge Functions**: `supabase/functions/*` (API logika, galerijos valdymas ir kt.)

## Struktūra (trumpai)

- `index.html` – pagrindinis puslapis
- `css/` – bendri ir puslapių stiliai
- `js/` – front-end logika
- `kontrole/` – kontrolės panelės UI
- `gaminiai/` – gaminių valdymo puslapis (`js/gaminiai.js`, `css/gaminiai.css`)
- `supabase/functions/` – Supabase Edge Functions (Deno)
- `assets/` – paveikslėliai ir kiti statiniai resursai

## Paleidimas lokaliai

Projektas yra statinis, todėl pakanka bet kokio „static server“.

### Variantai

**1) VS Code Live Server**
- Įdiekite „Live Server“ extension
- Atidarykite `index.html` → *Open with Live Server*

**2) Python (tik serveriui, be jokių projekto skriptų)**

```bash
python -m http.server 8000
```

Tada atidarykite:
- http://localhost:8000/

## Supabase / Edge Functions

Edge Functions yra kataloge `supabase/functions/`.

### Diegimas (bendras principas)

```bash
supabase functions deploy <funkcijos-pavadinimas>
```

Kai kurioms funkcijoms gali reikėti `--no-verify-jwt` (priklauso nuo to, ar funkcija vieša, ar reikalauja autentifikacijos).

## Kontrolės panelė (`/kontrole/`)

Skirta vidiniam naudojimui. Leidžia:
- generuoti ir valdyti vartų kodus
- įkelti / trinti galerijos nuotraukas (su validacija)

## Galerija

Galerijos įkėlimas/valdymas remiasi:
- front-end logika `js/kontrole.js`
- Edge Function `supabase/functions/manage-gallery`

Papildoma dokumentacija: `GALLERY_README.md`.

## Gaminių valdymas (`/gaminiai/`)

Mobiliems pritaikytas puslapis, atkartojantis Miltegona_Manager programėlės darbo eigą:
- **Pridėti** – nuotraukos (kamera / galerija, suspaudžiamos naršyklėje), procesai, terminas, spalva, klientas (pasiūlymai pagal vardą / numerį / telefoną), pastabos; pasirinktinai SMS klientui po įkėlimo
- **Gaminiai** – kategorijos Dažymui / Smėliavimui / Matavimui / Baigti, paieška, matmenys su kainos skaičiavimu, redagavimas, nuotraukų pridėjimas, gaminio trynimas; po „Nudažytas“ klausiama, ar siųsti SMS „paruošta atsiimti“
- **Šiandien** – gaminiai pažymėti šiandienai arba su suėjusiu terminu

Prisijungimas – tos pačios darbuotojų paskyros kaip `/darbuotojai/` (bendra sesija `localStorage`). Visi duomenys eina per Edge Function `supabase/functions/darbuotojai-gaminiai`, kuri tikrina sesiją; naršyklėje anon raktas nenaudojamas. Kainos ir svorio priedai skaitomi iš `admin_settings` (tie patys raktai kaip Miltegona_Manager), skaičiavimo logika identiška. SMS tik įrašoma į `gate_commands` – ją išsiunčia vartų valdymo įrenginys. Funkciją reikia įdiegti į `main.miltegona.lt` instanciją.

## Naudingi dokumentai

- `GALLERY_README.md` – galerijos taisyklės ir atnaujinimas
- `EDGE_FUNCTION_DEPLOY.md` – Edge Functions diegimo užrašai
- `GATE_CONTROL_README.md` – vartų kontrolės aprašymas
- `SEO_DEPLOYMENT_GUIDE.md` – SEO pakeitimai (galerija/sitemap)

## Saugumas

Šiame repozitorijoje neturėtų būti:
- Supabase service role raktų
- slaptažodžių
- privačių API raktų

Raktai ir konfigūracija turi būti laikomi Supabase „Secrets“ ir (arba) diegimo aplinkoje.

## Licencija

Žr. failą [`LICENSE`](./LICENSE) (privatus projektas, *All rights reserved*).