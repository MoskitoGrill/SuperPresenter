# Lokální služba pro knihovnu písní

Z kořene repozitáře spusťte následující příkazy v Pythonu 3.11 nebo novějším. Služba používá SQLite a stávající desktopový XML loader. Pro časovou zónu `Europe/Prague` potřebuje systémová časová data. Na Windows dodává tato data balíček `tzdata` z `requirements.txt`.

```powershell
python -m superpresenter.song_service migrate
python -m superpresenter.song_service serve --local-editor
```

Všechny příkazy používají databázi `.song-service/library.sqlite3`. Jinou cestu nastavte parametrem `--db CESTA` před názvem příkazu. `serve` provede chybějící migrace a poslouchá na `http://127.0.0.1:8765`. Standardně povoluje origin `http://127.0.0.1:5173`. Další origin lze přidat opakováním `serve --origin ORIGIN`.

Vývojový editor spusťte přes **Ctrl+Shift+B**. V režimu `--local-editor` se úvod otevře bez účtu a hesla. Tento režim je určen pro místní vývoj na loopbacku.

## Napojení na stávající web

Editor umístěte na chráněnou stránku stávajícího webu. Požadavky editoru na API směrujte přes stejnou HTTPS doménu. Výchozí cesta klienta je `/api`. Volitelný prefix lze nastavit při sestavení přes `VITE_SONG_API_URL`.

1. Web u každého požadavku na API ověří vlastní relaci a oprávnění k editoru. Při chybě vrátí `401` nebo `403`.
2. Teprve po ověření proxy předá požadavek službě. Proxy odstraní stejnojmenné hlavičky z příchozího požadavku a sama nastaví `X-Song-Proxy-Secret` na hodnotu serverové proměnné `SONG_EDITOR_PROXY_SECRET` a `X-Song-Editor-User` na stabilní ID ověřeného uživatele. ID smí používat pouze ASCII písmena, číslice a znaky `._@-`. Požadavek editoru už obsahuje `X-Song-Editor: 1`.
3. Na službě nastavte stejnou tajnou hodnotu (nejméně 32 znaků ze sady `A–Z a–z 0–9 _ -`) a spusťte ji bez `--local-editor`, s povoleným HTTPS originem webu přes `--origin`. Tajná hodnota zůstává mezi proxy a službou. Přímý přístup k internímu API bez ověřené identity je odmítnut.

Služba vede změny a místní koncept pod předanou identitou. Konkrétní integrace vyžaduje konfiguraci stávajícího webu.

### Čtecí zpěvník

Vedle editoru nasazujte také `songbook.html` a jeho soubory v `assets/`.
Samotná stránka otevírá zpěvník. **Zobrazení playlistu** používá `?playlist=nejblizsi`.
Tlačítko **Zkopírovat odkaz** je přímo v tomto zobrazení. Stránka otevře nejbližší potvrzený playlist
od dnešního dne podle času v Praze. Šipkami lze přecházet mezi nedělemi
a uloženými mimonedělními akcemi. Písně se zobrazí po potvrzení playlistu.
Dříve sdílené odkazy `?playlist=ID`
dál otevírají konkrétní playlist.
Při jiné cestě ke zpěvníku ji při sestavení nastavte přes `VITE_SONGBOOK_URL`
(proměnná `SONGBOOK_URL` v GitHub Actions).

Prohlížeč k čtecím požadavkům přidává `X-Song-Reader: 1`. Sborový web
ověří vlastní relaci a oprávnění ke katalogu nebo ke konkrétnímu ID playlistu.
Proxy odstraní příchozí `X-Song-Reader-Scope` a `X-Song-Proxy-Secret` a po
ověření nastaví obě hlavičky sama. Tajná hodnota je stejná jako pro editor.
Rozsah je `catalogue` pro `GET /api/songbook/songs` a
`GET /api/songbook/songs/{song-id}`, nebo `playlist:ID` pro
`GET /api/songbook/playlists/{id}`. ID v rozsahu se musí shodovat s cestou.
Pro stálý odkaz ověří sborový web oprávnění k procházení potvrzených playlistů a předá
rozsah `upcoming` pro výchozí kapelu nebo `upcoming:ID` pro konkrétní
kapelu na `GET /api/songbook/playlists/upcoming?band=ID`. Stejná cesta
vrací seznam uložených mimonedělních termínů s parametrem `view=schedule`
a potvrzený playlist konkrétního dne s parametrem `sunday=YYYY-MM-DD`.
Pro společné přepínání v playlistu proxy předává `GET` i `POST` na
`/api/songbook/playlists/{id}/playback/{version}` se stejným rozsahem
`playlist:ID` nebo příslušným `upcoming` či `upcoming:ID`.
Tato cesta mění jen aktuální píseň, část a držitele role přepínajícího.
Přístup k editoru se spravuje samostatně přes jeho vlastní chráněné cesty.

Odkaz vždy ukazuje aktuální potvrzenou verzi. Samotné ID oprávnění neuděluje.

### Společné akce ve zpěvníku

Seznam akcí je na `songbook.html?akce`, konkrétní akce má adresu
`songbook.html?akce=ID`. Pro účastníky povolí sborový web rozsah
`events` na `/api/songbook/events` a jeho podcestách. Rozsah povoluje
čtení, zakládání a mazání akcí, úpravu fronty a převzetí přepínání. Pro hledání
a náhled z knihovny účastník zároveň potřebuje rozsah `catalogue` na
cestách zpěvníku. Proxy předává pro akce `GET` i `POST` a nastavuje
`X-Song-Reader-Scope` sama. Rozsah `catalogue` slouží ke čtení zpěvníku.

- `GET /api/songbook/events` vrátí akce, `POST` s `name` akci založí.
- `GET /api/songbook/events/{id}` vrátí frontu a společný stav.
- `POST /api/songbook/events/{id}/delete` smaže akci a její frontu.
- `POST /api/songbook/events/{id}/queue` s `song` přidá aktuální revizi
  písně. `GET /api/songbook/events/{id}/songs/{entry}` ji otevře z fronty.
  `POST /api/songbook/events/{id}/queue/remove` s `entry` položku odebere.
  Při odebrání právě přehrávané písně začne další položka od první části,
  případně se otevře předchozí položka.
- `POST /api/songbook/events/{id}/control` přebírá, obnovuje nebo předává
  přepínání a mění aktivní píseň či část. Přepínání je výhradní. Po ztrátě
  spojení se uvolní nejvýše za 20 sekund od posledního obnovení.
  V přehrávači je mezi písněmi černý snímek s názvem následující písně,
  který se přenáší i poslouchajícím.
Zpěvník nemá vlastní přihlášení. Lokálně lze obě stránky zkoušet se stejnou
službou spuštěnou s přepínačem `--local-editor`.

## První naplnění

Výchozím zdrojem je složka `songs/` v používané kopii SuperPresenteru. Před naplněním společné databáze má správce potvrdit konkrétní kopii knihovny a rozsah písní. Do té doby lze import ověřovat v samostatné pracovní databázi.

```powershell
python -m superpresenter.song_service import-library songs --check
python -m superpresenter.song_service import-library songs
```

Import čte soubory `*.xml` přímo ze zadané složky. Stávající `song-id` zachová. U souboru bez ID odvodí stabilní ID z názvu souboru a přidá ho do uloženého XML. Stejný soubor lze opakovaně zkontrolovat i importovat. Přejmenování souboru bez ID vytvoří jinou identitu, proto po naplnění přenášejte danou píseň s ID z databáze. Duplicitní ID, jiné XML pod existujícím ID nebo neplatný soubor zastaví celý import. Původní soubory na disku se při importu pouze čtou.

## Přístup a rozhraní

Interní editor používá identitu předanou stávajícím webem nebo místní režim. Pro samostatné klienty služba podporuje `Authorization: Bearer TOKEN`. Lidská relace API platí 12 hodin. Desktop používá token ze svého účtu až do odvolání. Kapelníci mají přístup ke společné knihovně a k přípravě playlistů. Člen kapely čte potvrzený playlist podle ID po přidělení přístupu. Desktop čte potvrzené playlisty výchozí kapely, také podle data.

| Metoda a cesta | Přístup a tělo požadavku |
| --- | --- |
| `POST /api/login` | Lidský účet, JSON s `username` a `password`. Odpověď obsahuje `token` a `expiresIn` v sekundách. |
| `GET /api/me`, `POST /api/logout` | Kterýkoli platný token. Odhlášení odvolá právě použitý token. |
| `GET /api/songs`, `GET /api/songs/{song-id}` | Kapelník. Seznam vrací ID, název a revizi, detail přidává XML. Parametr `q` hledá v názvu a ve všech jazykových variantách aktuální revize. Stejný parametr má seznam zpěvníku na `GET /api/songbook/songs`. |
| `GET /api/bands`, `POST /api/bands`, `PUT /api/bands/{id}` | Kapelník. Seznam, založení a přejmenování kapely. Při zápisu předává `name`. |
| `PUT /api/songs/{song-id}` | Kapelník. JSON s `xml` a `expectedRevision`. Nová píseň začíná s očekávanou revizí `0`. |
| `PUT /api/playlists/draft` | Kapelník. JSON se `sunday` ve formátu YYYY-MM-DD, `expectedVersion` (`0` pro první zápis) a `items`. Položka má `id`, `revision` a volitelný název pořadí `arrangement` s výchozí hodnotou `default`. |
| `GET /api/playlists?sunday=YYYY-MM-DD&state=draft` | Kapelník. Vrací poslední koncept. |
| `POST /api/playlists/{id}/confirm` | Kapelník. JSON s `expectedVersion` posledního konceptu a `expectedConfirmedVersion` (`0` před prvním potvrzením). Vrací potvrzenou verzi. |
| `GET /api/playlists/{id}/reviews` | Kapelník. Vrací rozdíly mezi potvrzenou položkou a poslední revizí knihovny, včetně informace o sobotním termínu a dopadu na výběry řádků. |
| `POST /api/playlists/{id}/reviews` | Kapelník. JSON s `position` (číslování od nuly), `revision`, `expectedVersion`, `decision` (`text`, `all`, `keep`) a potvrzením zkontrolovaných výběrů `checkedLines`. |
| `GET /api/playlists/{id}` | Kapelník, člen s přiděleným přístupem nebo desktop pro výchozí kapelu. Vrací potvrzenou verzi. |
| `GET /api/playlists?sunday=YYYY-MM-DD` | Kapelník nebo desktop. Vrací potvrzenou verzi výchozí kapely. |
| `GET /api/playlists/events` | Kapelník. Vrací chronologický seznam pojmenovaných akcí a dalších mimonedělních termínů s potvrzeným playlistem nebo neprázdným konceptem. Parametr `view=details` přidá názvy akcí. |
| `PUT /api/playlists/events` | Kapelník. Založí nebo přejmenuje mimonedělní akci podle `date` ve formátu YYYY-MM-DD a `name`. Potvrzený playlist vrací název akce v `eventName`. |

Parametr `sunday` v API obsahuje datum playlistu. Pro mimonedělní akci přijímá
i jiný den v týdnu. Pozdní změny se posuzují od půlnoci na začátku dne
playlistu v časové zóně `Europe/Prague`.
Parametr `band` vybírá kapelu při vyhledávání playlistu, výpisu termínů
a v těle zápisu konceptu. Výchozí hodnota je `default`. V XML má
pořadí založené pro konkrétní kapelu klíč `band:ID`; při přejmenování
kapely zůstává klíč i adresa jejího playlistu stejná.

API vrací `401` bez ověřené identity, `403` při nepovolené akci a `404` při čtení playlistu bez přiděleného přístupu. Konflikt při souběžné editaci vrací `409`. Stav `422` vyžaduje kontrolu pořadí nebo výběrů řádků. Potvrzená položka je navázána na uloženou revizi. Při schválení samotného textu dostane vlastní XML s původním pořadím. Pro přehrání se použije XML z potvrzené položky a její `arrangement`. Hodnota `default` nejprve hledá toto jméno v XML, jinak použije označené výchozí nebo první pořadí. Další potvrzení ani schválení změny nemění ID playlistu.

```powershell
python -m superpresenter.song_service grant clen ID_PLAYLISTU
python -m superpresenter.song_service ungrant clen ID_PLAYLISTU
python -m superpresenter.song_service revoke kapelnik
python -m superpresenter.song_service disable clen
python -m superpresenter.song_service enable clen
python -m superpresenter.song_service desktop-token sal
```

`revoke` odhlásí všechny relace účtu, `disable` navíc zablokuje další přihlášení. `desktop-token` nahradí předchozí token desktopu. Databázi, její zálohy i tokeny uchovávejte mimo statický web a sdílené vývojové artefakty.

## Nastavení desktopového SuperPresenteru

V databázi, kterou používá služba, založte samostatný desktopový účet příkazem
`python -m superpresenter.song_service account sal desktop`. Pro existující
účet lze vygenerovat náhradní token příkazem `desktop-token sal`. Uložte
vypsaný token na počítači, který promítá, do
`%APPDATA%\SuperPresenter\sunday-playlist.json`.

```json
{
  "apiUrl": "http://127.0.0.1:8765",
  "token": "TOKEN_DESKTOPOVÉHO_ÚČTU"
}
```

Pro vzdálenou službu použijte její adresu HTTPS dostupnou desktopovému
tokenu. Adresa může mít prefix a končí před `/api`. Stejné údaje lze
předat přes `SUPERPRESENTER_SONG_API_URL` a `SUPERPRESENTER_SONG_API_TOKEN`.
Konfigurace a poslední stažená verze se ukládají do uživatelského profilu
mimo složku distribuce.

Účet desktopu má při založení přístup k výchozí kapele. Pro jinou
kapelu spusťte `python -m superpresenter.song_service desktop-band sal ID`
a do souboru `sunday-playlist.json` přidejte `"bandId": "ID"`.
ID najdete v parametru `band` stálého odkazu kapely. Nové nastavení
se projeví po restartu desktopu. Poslední stažená verze se ukládá pro
každou kapelu zvlášť.

V neděli v 8:00 českého času stáhne SuperPresenter dostupný potvrzený
playlist. Pokud se spustí v neděli později, pokusí se ho stáhnout po spuštění.
Při nedostupnosti pokus zopakuje zhruba po minutě. Automatické stažení
aktualizuje místní kopii. Nikdy samo nemění rozpracovaný seznam písní.

V **Hledat píseň** je tlačítko **Chvály na neděli** vlevo od tlačítka **+**.
Vyžádá první potvrzený playlist od dneška do nejbližší neděle včetně. Je-li
dříve potvrzený playlist mimonedělní akce, nabídne jej se jménem a datem akce.
Po načtení ukáže datum a staženou verzi a nabídne vložení všech písní na konec
playlistu. Při výpadku nabídne
poslední místní kopii s jejím skutečným datem. Vložené písně jsou pracovní
kopie v `nedelni-pisne`. Pozdější stažení ani úprava pracovní kopie
nepřepisují původní uložený snímek.

## Záloha, ověření a obnova

```powershell
python -m superpresenter.song_service backup .song-service/zaloha.sqlite3
python -m superpresenter.song_service --db .song-service/obnovena.sqlite3 restore .song-service/zaloha.sqlite3
python -m superpresenter.song_service --db .song-service/obnovena.sqlite3 serve --port 8766
```

Záloha používá SQLite Backup API a může vzniknout za běhu služby. Cíl zálohy i obnovy musí být nový soubor. V obnovené službě zkontrolujte přihlášení, známou revizi písně a potvrzený playlist podle původního ID. Po ověření přepněte službu na obnovenou cestu. Uchovejte také oddělenou kopii zálohy. Záloha zahrnuje účty, oprávnění a otisky tokenů. Po obnově staršího stavu zopakujte odvolání přístupů provedená od data zálohy.

Integrační testy používají dočasné databáze a lokální TCP spojení.

```powershell
python -m unittest discover -s tests -p test_song_service.py
```
