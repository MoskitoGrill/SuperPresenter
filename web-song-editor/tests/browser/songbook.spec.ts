import { expect, test } from '@playwright/test';

test.use({ hasTouch: true });

test('zpěvník a potvrzený playlist se čtou na telefonu i tabletu', async ({ page, context }) => {
  test.skip(!!process.env.EDITOR_URL, 'Test používá lokální testovací API.');
  const first = { id: '627b4919-573c-4c86-a469-d9fb010b338d', title: 'První píseň', revision: 1 };
  const second = { id: '627b4919-573c-4c86-a469-d9fb010b338e', title: 'Druhá píseň', revision: 1 };
  const id = 'a57b374b-7cae-4e20-8def-adaafb583483';
  let version = 1;
  const item = (entry: typeof first, line: string) => ({
    ...entry, arrangement: 'default',
    xml: `<slide song-id="${entry.id}" name="${entry.title}"><variant name="čeština"><section name="v1" web-chords="(C)První řádek&#10;(A/B)${line}">První řádek
${line}</section></variant><variant name="English"><section name="v1">First
Second</section></variant><repetition name="jiné" main="yes">v1</repetition><repetition name="default">(v1.2)*2</repetition></slide>`,
  });
  let controller: string | undefined;
  let playback = { position: 0, part: 0 };
  await context.route(/\/api\/songbook\//, async route => {
    const request = route.request();
    const headers = {
      'access-control-allow-origin': new URL(page.url()).origin,
      'access-control-allow-headers': 'X-Song-Reader, Content-Type',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    expect(request.headers()['x-song-reader']).toBe('1');
    const url = new URL(request.url());
    const path = url.pathname;
    if (path === '/api/songbook/playlists/' + id + '/playback/' + version) {
      if (request.method() === 'GET') return route.fulfill({ headers, json: { ...playback, controlled: !!controller } });
      const { action, client, position, part } = request.postDataJSON();
      if (action === 'claim' && controller && client !== controller) {
        return route.fulfill({ headers, status: 409, json: { error: 'Někdo už v tomto playlistu přepíná.' } });
      }
      if (action === 'claim') controller = client;
      if (action === 'release' && client === controller) controller = undefined;
      if (action === 'position' && client === controller) playback = { position, part };
      return route.fulfill({ headers, json: { ok: true } });
    }
    expect(request.method()).toBe('GET');
    if (path === '/api/songbook/songs') {
      const term = url.searchParams.get('q');
      const results = term === 'prvni pisen' ? [first] : term === 'text druhe pisne'
        ? [{ ...second, excerpt: 'Text druhé písně' }] : [first, second];
      return route.fulfill({ headers, json: results });
    }
    if (path.endsWith(first.id)) return route.fulfill({ headers, json: item(first, 'Druhý řádek') });
    expect(['/api/songbook/playlists/' + id, '/api/songbook/playlists/upcoming']).toContain(path);
    if (url.searchParams.get('view') === 'schedule') {
      return route.fulfill({ headers, json: {
        today: '2026-12-19', events: ['2026-12-24', '2026-12-25'],
        eventNames: { '2026-12-25': 'Vánoční setkání' },
      } });
    }
    const day = url.searchParams.get('sunday') ?? '2026-12-20';
    if (day === '2026-12-25' || day === '2026-12-27') return route.fulfill({ headers, status: 404, json: {} });
    return route.fulfill({ headers, json: {
      id, sunday: day, eventName: day === '2026-12-24' ? 'Štědrovečerní setkání' : null, version, items: [
        item(first, version === 1 ? 'Druhý řádek' : 'Schválená změna'), item(second, 'Text druhé písně'),
      ],
    } });
  });
  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto('./songbook.html');
  await expect(page.getByRole('button', { name: 'Zkopírovat odkaz' })).toHaveCount(0);
  await page.getByLabel('Hledat podle názvu nebo textu písně').fill('prvni pisen');
  await expect(page.getByRole('button', { name: 'Druhá píseň' })).toHaveCount(0);
  await page.getByRole('button', { name: 'První píseň' }).click();
  await expect(page.locator('.lyrics')).toContainText('První řádek');
  await page.getByLabel('Hledat podle názvu nebo textu písně').fill('text druhe pisne');
  await expect(page.getByRole('button', { name: 'Druhá píseň' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Druhá píseň' }).locator('.song-search-excerpt')).toHaveText('Text druhé písně');
  await expect(page.getByRole('button', { name: 'První píseň' })).toHaveCount(0);
  await page.goto('./songbook.html?playlist=' + id);
  await expect(page.locator('.lyrics p')).toHaveText(['Druhý řádek', 'Druhý řádek']);
  await expect(page.locator('.bjb-header')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect(page.getByRole('navigation', { name: 'Navigace sboru' }).getByRole('link', { name: 'Zpěvník' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 })).toHaveCSS('font-family', /Montserrat/);
  const chords = page.getByRole('checkbox', { name: 'Akordy', exact: true });
  await expect(chords).not.toBeChecked();
  await expect(page.getByRole('combobox', { name: 'Varianta akordů' })).toHaveCount(0);
  await chords.check();
  const chordVariant = page.getByRole('combobox', { name: 'Varianta akordů' });
  await expect(chordVariant.locator('option')).toHaveText(['A A', 'B B']);
  await chordVariant.selectOption('1');
  await expect(page.locator('.lyrics .chord-symbol')).toHaveText(['B', 'B']);
  await page.locator('#songbook article').getByRole('button', { name: 'Přehrát' }).click();
  await expect(page.getByRole('dialog').locator('.chord-symbol')).toHaveText('B');
  await page.getByRole('dialog').getByRole('checkbox', { name: 'Akordy', exact: true }).uncheck();
  await expect(page.getByRole('dialog').locator('.chord-symbol')).toHaveCount(0);
  await page.getByRole('dialog').getByRole('button', { name: 'Zavřít' }).click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: 'test-output/songbook-mobile.png', fullPage: true });
  await expect(page.getByRole('button', { name: 'Předchozí' })).toBeDisabled();
  await page.getByLabel('Jazyk').selectOption({ label: 'English' });
  await expect(page.locator('.lyrics p')).toHaveText(['Second', 'Second']);
  const normalSize = await page.locator('.lyrics').evaluate(node => parseFloat(getComputedStyle(node).fontSize));
  await page.getByText('Písmo a velikost', { exact: true }).click();
  await page.getByLabel('Písmo textu').selectOption({ label: 'Georgia' });
  await page.getByLabel('Velikost textu').selectOption('130');
  await expect(page.locator('.lyrics')).toHaveCSS('font-family', /Georgia/);
  expect(await page.locator('.lyrics').evaluate(node => parseFloat(getComputedStyle(node).fontSize))).toBeCloseTo(normalSize * 1.3);
  const play = page.locator('#songbook article').getByRole('button', { name: 'Přehrát' });
  await play.click();
  const performance = page.getByRole('dialog');
  await expect(performance).toHaveCSS('background-color', 'rgb(0, 0, 0)');
  await expect(performance.locator('.performance-verse')).toHaveText('Second');
  await expect(performance.locator('.performance-verse')).toHaveCSS('font-family', /Georgia/);
  await expect(performance.getByText('1 / 2')).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(performance.getByText('2 / 2')).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(performance.getByText('2 / 2')).toBeVisible();
  await performance.getByRole('button', { name: 'Předchozí část' }).tap({ position: { x: 25, y: 120 } });
  await expect(performance.getByText('1 / 2')).toBeVisible();
  await performance.getByRole('button', { name: 'Další část' }).tap({ position: { x: 25, y: 120 } });
  await expect(performance.getByText('2 / 2')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(performance).toHaveCount(0);
  await expect(play).toBeFocused();
  await page.getByRole('button', { name: 'Další' }).click();
  await expect(page.getByRole('heading', { name: 'Druhá píseň' })).toBeVisible();
  await page.setViewportSize({ width: 768, height: 1024 });
  await page.getByRole('button', { name: 'Předchozí' }).click();
  await expect(page.getByRole('heading', { name: 'První píseň' })).toBeVisible();
  version = 2;
  await page.reload();
  await expect(page.locator('.lyrics p')).toHaveText(['Schválená změna', 'Schválená změna']);
  await expect(page.locator('.lyrics')).toHaveCSS('font-family', /Georgia/);
  await expect(page.getByLabel('Heslo', { exact: true })).toHaveCount(0);
  await page.goto('./songbook.html?playlist=nejblizsi');
  await expect(page.getByRole('heading', { name: 'Nedělní playlist' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Písně neděle' })).toHaveAttribute('href', './index.html#sunday');
  await expect(page.locator('.lyrics p')).toHaveText(['Schválená změna', 'Schválená změna']);
  await page.getByRole('button', { name: 'Přehrát playlist', exact: true }).click();
  await expect(performance.locator('.performance-verse')).toHaveText('Schválená změna');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(performance.locator('.performance-verse')).toHaveText('Druhá píseň');
  await expect(performance.locator('.performance-verse')).toHaveClass(/performance-title/);
  await page.keyboard.press('ArrowRight');
  await expect(performance.locator('.performance-verse')).toHaveText('Text druhé písně');
  await page.keyboard.press('ArrowLeft');
  await expect(performance.locator('.performance-verse')).toHaveText('Druhá píseň');
  await page.keyboard.press('ArrowLeft');
  await expect(performance.getByText('2 / 2')).toBeVisible();
  await expect(performance.locator('.performance-verse')).toHaveText('Schválená změna');
  await page.keyboard.press('Escape');
  const secondScreen = await context.newPage();
  await secondScreen.goto('./songbook.html?playlist=nejblizsi');
  const switching = page.getByRole('button', { name: 'Přepínající' });
  await switching.click();
  await expect(switching).toHaveAttribute('aria-pressed', 'true');
  await secondScreen.getByRole('button', { name: 'Přepínající' }).click();
  await expect(secondScreen.getByText('Někdo už v tomto playlistu přepíná.')).toBeVisible();
  await secondScreen.getByRole('button', { name: 'Poslouchající' }).click();
  await page.getByRole('button', { name: 'Další', exact: true }).click();
  await expect(secondScreen.getByRole('heading', { name: 'Druhá píseň' })).toBeVisible();
  await secondScreen.getByRole('button', { name: 'Přehrát playlist' }).click();
  const mirrored = secondScreen.getByRole('dialog');
  await expect(mirrored.getByText('1 / 2')).toBeVisible();
  await secondScreen.keyboard.press('ArrowRight');
  await expect(mirrored.getByText('1 / 2')).toBeVisible();
  await page.getByRole('button', { name: 'Přehrát playlist' }).click();
  await page.keyboard.press('ArrowRight');
  await expect(mirrored.getByText('2 / 2')).toBeVisible();
  await page.keyboard.press('Escape');
  await switching.click();
  await expect(switching).toHaveAttribute('aria-pressed', 'false');
  await secondScreen.close();
  const stable = page.url();
  const date = page.getByRole('group', { name: 'Termín playlistu' }).locator('time');
  await expect(date).toHaveAttribute('datetime', '2026-12-20');
  await page.getByRole('button', { name: /^Mimonedělní akce/ }).click();
  await expect(date).toHaveAttribute('datetime', '2026-12-24');
  await expect(page.getByRole('heading', { name: 'Štědrovečerní setkání' })).toBeVisible();
  await expect(page.locator('.lyrics p').first()).toHaveText('Schválená změna');
  await page.getByRole('button', { name: /Mimonedělní akce 25/ }).click();
  await expect(page.getByRole('heading', { name: 'Vánoční setkání' })).toBeVisible();
  await expect(page.getByText('Na tento termín zatím není potvrzený playlist.')).toBeVisible();
  await expect(page.locator('.lyrics')).toHaveCount(0);
  await page.getByRole('button', { name: 'Další neděle' }).click();
  await expect(date).toHaveAttribute('datetime', '2026-12-27');
  await expect(page.getByText('Na tento termín zatím není potvrzený playlist.')).toBeVisible();
  await page.getByRole('button', { name: /Mimonedělní akce 25/ }).click();
  await page.getByRole('button', { name: /Mimonedělní akce 24/ }).click();
  await expect(date).toHaveAttribute('datetime', '2026-12-24');
  expect(page.url()).toBe(stable);
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => sessionStorage.setItem('test-copied-playlist', text) },
    });
  });
  await expect(page.getByRole('link', { name: 'Zobrazení playlistu' })).toHaveCount(0);
  await page.getByRole('navigation', { name: 'Navigace sboru' }).getByRole('button', { name: 'Zkopírovat odkaz' }).click();
  await expect(page.getByText('Odkaz zkopírován.')).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('test-copied-playlist'))).toBe(stable);
});
