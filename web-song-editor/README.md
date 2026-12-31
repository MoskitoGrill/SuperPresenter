# Webový editor písní SuperPresenter

Statický web pro kapelníky se připojuje ke [službě knihovny](../docs/web-song-service.md).
Z úvodu otevřete editor, najděte píseň a úpravy potvrďte tlačítkem
**Uložit do knihovny**. Pro použití písně v desktopu stáhněte XML a přeneste
ho ručně do SuperPresenteru. V **Výběru písní na neděli** připravíte a potvrzujete playlist.
Přepínač prochází neděle a uložené mimonedělní akce v pořadí podle data.
Tlačítko **Mimonedělní akce** otevře kalendář pro založení playlistu v jiný den.

## Vývoj a ověření

Node 24 a pnpm 11.25.0:

```powershell
pnpm install --frozen-lockfile
pnpm dev
pnpm build
node scripts/check-dist.mjs
pnpm test
pnpm exec playwright install chromium
pnpm test:browser
```

Nejprve v samostatném terminálu spusťte službu z kořene repozitáře příkazem
`python -m superpresenter.song_service serve --local-editor`. Lokální web
se připojuje na `http://127.0.0.1:8765`. Pro jinou adresu
nastavte při sestavení `VITE_SONG_API_URL`.

Build je v `dist/`, relativní base umožňuje GitHub Pages pod názvem repozitáře.
Součástí buildu je čtecí `songbook.html`. Potvrzený playlist na ní otevře
odkaz `songbook.html?playlist=ID` z nedělní přípravy. Oprávnění zpěvníku
určuje sborový web podle smlouvy popsané v návodu ke službě.
Browserové testy běží nad produkčním sestavením pod `/SuperPresenter/`.
Pro veřejnou adresu nastavte `EDITOR_URL` (včetně koncového lomítka).
Pro test nedělní přípravy spusťte místní službu s novou testovací databází
a s volbami `serve --local-editor --origin http://127.0.0.1:5187`.
Potom spusťte prohlížečové testy s `SONG_SERVICE_E2E=1`. Scénáře ukládají
písně a playlist do testovací databáze.

## Ovládání

Nahoře Nová píseň / Otevřít XML / Importovat TXT nebo DOCX, šablony a menu
Stáhnout → XML / TXT / DOCX. Vlevo upravujte texty Sloky, Refrénu a Bridge,
vpravo přidávejte jejich výskyty do pořadí a přesouvejte je tažením nebo
Alt + šipkami. Stejná část sdílí text ve všech výskytech. Dole v pořadí je
rozbalovací náhled a vlevo u textů nabídka sloučení shodných částí.
V poli **Uložené pořadí** se přepíná mezi pojmenovanými sledy.
Správa jazyků je na konci stránky.
TXT/DOCX přenášejí vybraný jazyk; úplná záloha je XML.

Rozpracovaný koncept se průběžně ukládá do místního úložiště prohlížeče
zvlášť pro každý účet a adresu služby. Po návratu do knihovny jej otevřete
přes **Pokračovat v konceptu**. Stažení XML je samostatná akce.
Vadné importované pořadí se zachová s diagnostikou; neprovádí se tichá oprava.

[Nasazení a scénáře pro kapelníky](../docs/web-song-editor-deployment.md)
obsahují přesný postup GitHub Pages, stav adresy, omezení a zpětnou vazbu.
[Plán a výsledky](../docs/web-song-editor-plan.md),
[formát TXT](../docs/song-txt-format.md), [formát DOCX](../docs/song-docx-format.md).

Při nedostupné knihovně se nabízí **Otevřít editor místních souborů**.
Ten používá místní soubory a vlastní koncept. GitHub Pages publikuje pouze
zkontrolovaný obsah `dist/`. Knihovna, přístupové údaje a koncepty jsou mimo
artefakt.
