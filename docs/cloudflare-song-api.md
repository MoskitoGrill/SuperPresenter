# Knihovna písní na Cloudflare D1 a Workers

GitHub Pages nebo web sboru doručuje statické stránky. Worker uchovává
knihovnu, potvrzené playlisty a stav společného přepínání v D1. Web i
SuperPresenter čtou a zapisují přes HTTPS API podle svých oprávnění.
Desktop používá vlastní token a adresu Workeru, která může zůstat stejná
i po přesunu webu z GitHub Pages na doménu sboru.

## Co připravit

- Účet Cloudflare s oprávněními vytvořit Worker a databázi D1.
- Přístup k proměnným GitHub Actions v repozitáři a možnost spustit
  workflow **Web song editor Pages**.
- Node 24, pnpm a Python z prostředí SuperPresenteru.
- Složku schválených XML písní nebo SQLite knihovnu a desktopový token.
- Dva oddělené přístupové klíče pro Pages. Jeden pro editor, druhý pro
  zpěvník, playlist i akce. U účastníků není potřeba vytvářet účet v aplikaci.

## 1. Připravit knihovnu a desktopový token

Příkazy spusťte z kořene projektu. Příklad zakládá samostatnou databázi
pro nasazení z vybrané složky XML:

```powershell
python -m superpresenter.song_service --db .song-service/cloudflare.sqlite3 migrate
python -m superpresenter.song_service --db .song-service/cloudflare.sqlite3 import-library songs --check
python -m superpresenter.song_service --db .song-service/cloudflare.sqlite3 import-library songs
python -m superpresenter.song_service --db .song-service/cloudflare.sqlite3 account sal desktop
python scripts/export_d1_library.py .song-service/cloudflare.sqlite3 .song-service/d1-import.sql
```

Uložte vypsaný desktopový token. Pokud už máte používanou databázi,
vytvořte pracovní kopii pomocí příkazu `backup`, proveďte na ní migrace
a exportujte ji. Export zachová ID, revize, playlisty a otisky tokenů.
Znáte-li původní platný desktopový token, můžete ho použít také v D1.
Nevkládejte SQL export ani SQLite soubor do Gitu, do veřejných souborů
na webu nebo do sestavení Pages. Export obsahuje texty i interní údaje.

## 2. Založit D1 a nasadit Worker

Použijte celý repozitář. Worker sdílí databázové migrace s Pythonovou
službou a parser pořadí s webovým editorem. V adresáři
`cloudflare-song-api`:

```powershell
pnpm install --frozen-lockfile
pnpm exec wrangler login
pnpm exec wrangler d1 create superpresenter-songs
```

Do `wrangler.jsonc` zapište vrácené `database_id`. Název databáze a vazba
`DB` už jsou připravené. Pokud Cloudflare nabídne úpravu konfigurace,
ověřte, že zůstala nastavena stejná vazba a cesta k migracím.

```powershell
pnpm exec wrangler d1 migrations apply superpresenter-songs --remote
pnpm exec wrangler d1 execute superpresenter-songs --remote --file ../.song-service/d1-import.sql
pnpm run deploy
```

Import spusťte jednou do čerstvé databáze. Při dalších nasazeních použijte
migrace a nasazení Workeru, aby existující knihovna zůstala na místě.
Worker vypíše adresu HTTPS, například
`https://superpresenter-song-api.<účet>.workers.dev`.

## 3. Přístup z GitHub Pages

Pro Pages nastavte v účtu Cloudflare následující hodnoty pomocí Wrangleru.
Příkaz si hodnotu vyžádá. Origin je pouze schéma a doména bez cesty
`/SuperPresenter/` a bez koncového lomítka.

```powershell
pnpm exec wrangler secret put PAGES_ORIGIN
pnpm exec wrangler secret put PAGES_EDITOR_KEY
pnpm exec wrangler secret put PAGES_READER_KEY
```

Pro `PAGES_ORIGIN` zadejte například `https://moskitogrill.github.io`.
Pro každý z klíčů si vygenerujte jinou náhodnou hodnotu. Tento příkaz
spusťte dvakrát a klíče uchovejte v soukromí:

```powershell
python -c "import secrets; print(secrets.token_urlsafe(32))"
```

V GitHubu nastavte **Settings → Secrets and variables → Actions →
Variables → New repository variable**, název `SONG_API_URL` a hodnotu
adresy Workeru bez koncového `/api`. Spusťte z požadované větve workflow
**Web song editor Pages**. Klíče patří do Cloudflare a soukromých odkazů,
proměnná v GitHubu obsahuje pouze adresu API. Pokud je zpěvník ve stejném
sestavení Pages, ponechte `SONGBOOK_URL` prázdnou.

- Editor: `https://moskitogrill.github.io/SuperPresenter/#access=KLÍČ_EDITORU`
- Zpěvník: `https://moskitogrill.github.io/SuperPresenter/songbook.html#access=KLÍČ_ČTENÁŘE`
- Playlist: `https://moskitogrill.github.io/SuperPresenter/songbook.html?playlist=nejblizsi#access=KLÍČ_ČTENÁŘE`

Po otevření se klíč odstraní z adresního řádku a zůstane pro danou
relaci karty. Pro novou kartu bez přístupu otevřete znovu soukromý odkaz.
Zkopírovaný stálý odkaz z aplikace klíč nepřidává. Čtenářský klíč
nedovolí měnit knihovnu a nedělní playlisty. V režimu Akce dovoluje
pracovat s frontou a přepínáním, stejně jako ve stávající aplikaci.

## 4. Připojit SuperPresenter a ověřit

Do `%APPDATA%\SuperPresenter\sunday-playlist.json` na počítači v sále
zapište stejnou adresu Workeru a desktopový token vytvořený před importem:

```json
{
  "apiUrl": "https://superpresenter-song-api.<účet>.workers.dev",
  "token": "DESKTOPOVÝ_TOKEN"
}
```

V editoru uložte testovací píseň s vlastním pořadím do nadcházejícího
playlistu. V jiném okně ji vyhledejte podle textu ve zpěvníku a otevřete
potvrzený termín. Ověřte přepínání ve dvou oknech a následně na počítači
v sále použijte **Hledat píseň → Chvály na neděli**. Zkontrolujte skladbu
playlistu, vybrané pořadí a odmítnutí přístupu bez klíče nebo tokenu.
Automatické nedělní stažení se v desktopu spouští při běhu aplikace
v neděli po 8:00 pražského času. Stejnou adresu i token lze použít po
pozdějším přesunu webových stránek.

## Pozdější přesun na web sboru

Na web předejte sestavený `web-song-editor/dist` a odkaz na odpovídající
verzi zdrojového kódu. Sborový web nebo jeho brána ověří oprávnění přes
stávající relaci a předá požadavek Workeru s interním
`X-Song-Proxy-Secret` a `X-Song-Editor-User` nebo
`X-Song-Reader-Scope`. Vstupní stejnojmenné hlavičky musí brána
odstranit a důvěryhodné hodnoty doplnit až po ověření uživatele.
Tajný klíč nastavte na Workeru jako `SONG_EDITOR_PROXY_SECRET`;
povolené webové originy jako `ALLOWED_ORIGINS` oddělené čárkou. Pro
stejnou doménu nastavte cílovou cestu API prostřednictvím proxy. Účty
spravuje sborový web. Po přechodu lze Pages přístupy odebrat odstraněním
`PAGES_EDITOR_KEY` a `PAGES_READER_KEY`.

Pravidla rozsahů a hlaviček popisuje [návod existující služby](web-song-service.md).
Databázi D1 ani desktopovou adresu při přesunu webu měnit nemusíte.
Lokální Pythonová služba zůstává k dispozici pro místní vývoj a pro
přípravu SQLite knihovny před importem do D1.

## Doplnění názvů starších verzí z názvů souborů

Po migraci `009_song_versions.sql` připravte podklady ze stejné složky
`songs`, z níž vznikla cloudová knihovna:

```powershell
python scripts/seed_song_version_hints.py songs .song-service/version-hints.sql
cd cloudflare-song-api
pnpm exec wrangler d1 execute DB --remote --file ../.song-service/version-hints.sql
```

Tento import doplní například návrh názvu **Suchdol** podle názvu souboru.
Písně se spojí až po potvrzení hlavní písně a názvu verze v editoru.
U existující položky použijte **Přiřadit jako verzi písně** a pak změnu uložte.
