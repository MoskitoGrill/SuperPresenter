import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';

const realService = process.env.SONG_SERVICE_E2E === '1';
const id = '627b4919-573c-4c86-a469-d9fb010b338d';
const title = 'Píseň pro zkoušku';
const complex = '(v1.1:2 @r2.2)*3 r2 r1';
const secondary = 'r2 (r1 r2)*2';
const source = `<?xml version="1.0" encoding="utf-8"?>
<slide name="${title}" song-id="${id}" old-id="historic">
  <variant name="čeština">
    <section name="v1">První&#10;Druhý</section><section name="r1">A&#10;B</section><section name="r2">A&#10;B</section>
    <repetition name="Neděle" main="yes">${complex}</repetition>
  </variant>
  <variant name="English">
    <section name="v1">First&#10;Second</section><section name="r1">C&#10;D</section><section name="r2">C&#10;D</section>
  </variant>
  <repetition name="short">${secondary}</repetition>
  <custom value="zachovat" />
</slide>`;

test('kapelník najde, upraví a vyexportuje vícejazyčnou píseň z knihovny', async ({ page }) => {
  test.skip(!!process.env.EDITOR_URL && !realService, 'Zkouška knihovny používá místní sestavení nebo vlastní testovací službu.');
  if (!realService) {
    let stored: { id: string; revision: number; xml: string; title: string } | undefined;
    await page.route(/\/api\//, async route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      const method = request.method();
      const headers = {
        'access-control-allow-origin': new URL(page.url()).origin,
        'access-control-allow-methods': 'GET, POST, PUT, OPTIONS',
        'access-control-allow-headers': 'X-Song-Editor, Content-Type',
      };
      const reply = (json: unknown, status = 200) => route.fulfill({ json, status, headers });
      if (method === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (request.headers()['x-song-editor'] !== '1') return reply({}, 401);
      if (path === '/api/me') return reply({ username: 'local:editor', role: 'leader' });
      if (path === '/api/songs' && method === 'GET') {
        const excerpt = new URL(request.url()).searchParams.get('q') === 'prvni druhy' ? 'První\nDruhý' : undefined;
        return reply(stored ? [{ id, title: stored.title, revision: stored.revision, excerpt }] : []);
      }
      if (path === '/api/songs/' + id && method === 'GET') return reply(stored, stored ? 200 : 404);
      if (path === '/api/songs/' + id && method === 'PUT') {
        const { expectedRevision, xml } = request.postDataJSON();
        if (expectedRevision !== (stored?.revision ?? 0)) return reply({}, 409);
        stored = { id, title: /<slide[^>]*\bname="([^"]+)"/.exec(xml)?.[1] ?? title, revision: expectedRevision + 1, xml };
        return reply(stored);
      }
      return reply({}, 404);
    });
  }

  const action = (name: string) => page.getByRole('button', { name, exact: true });
  await page.goto('./');
  await expect(page.getByRole('heading', { name: 'Editor písní' })).toBeVisible();
  await expect(page.getByLabel('Heslo', { exact: true })).toHaveCount(0);
  await action('Písně neděle').click();
  await expect(page.getByRole('heading', { name: 'Výběr písní na neděli' })).toBeVisible();
  if (!realService) {
    await expect(page.getByText('Seznam mimonedělních akcí vyžaduje novější verzi služby.', { exact: false })).toBeVisible();
    await expect(action('Další neděle')).toBeEnabled();
    await expect(page.getByText('Píseň už v knihovně není dostupná.')).toHaveCount(0);
  }
  await expect(action('Úvod')).toHaveCount(0);
  await action('Editor písní').click();
  await action('Nová píseň').click();
  await page.getByLabel('Otevřít XML').setInputFiles({ name: 'original.xml', mimeType: 'text/xml', buffer: Buffer.from(source) });
  await expect(page.getByLabel('Název písně')).toHaveValue(title);
  await action('Uložit do knihovny').click();
  await expect(page.locator('#feedback')).toContainText('revize 1');
  await action('Knihovna').click();
  await page.getByLabel('Hledat podle názvu nebo textu písně').fill('prvni druhy');
  await expect(action(title).locator('.song-search-excerpt')).toHaveText('První Druhý');
  await action(title).click();

  const chooseOrder = page.getByLabel('Vybrat uložené opakování');
  await expect(chooseOrder).toBeVisible();
  await expect(chooseOrder).toHaveCSS('cursor', 'pointer');
  expect(await chooseOrder.evaluate(node => getComputedStyle(node, '::after').borderRightWidth)).toBe('2px');
  await chooseOrder.click();
  const fieldBounds = (await page.getByLabel(/^Název opakování/).boundingBox())!;
  const menuBounds = (await page.locator('.order-name-dropdown .template-options').boundingBox())!;
  expect(menuBounds.width).toBeCloseTo(fieldBounds.width);
  expect(menuBounds.y).toBeCloseTo(fieldBounds.y + fieldBounds.height);
  await action('short').click();
  await expect(page.getByLabel('Název opakování')).toHaveValue('short');
  await page.getByLabel('Jazyková varianta', { exact: true }).selectOption({ label: 'English' });
  await page.getByLabel('Sloka 1', { exact: true }).fill('Edited first\nSecond');
  page.once('dialog', dialog => dialog.accept());
  await page.reload();
  await expect(page.getByLabel('Sloka 1', { exact: true })).toHaveValue('Edited first\nSecond');
  await expect(page.getByLabel('Název opakování')).toHaveValue('short');
  page.once('dialog', async dialog => {
    expect(dialog.message()).toContain('Neděle');
    expect(dialog.message()).toContain('short');
    await dialog.accept();
  });
  await action('Sloučit Refrén 2 do Refrén 1').click();
  await expect(page.getByLabel('Refrén 2', { exact: true })).toHaveCount(0);
  await action('Uložit do knihovny').click();
  await action('Uložit změny').click();
  await expect(page.locator('#feedback')).toContainText('revize 2');

  await action('Knihovna').click();
  await action(title).click();
  await chooseOrder.click();
  await expect(action('Neděle (výchozí)')).toHaveAttribute('aria-current', 'true');
  await page.getByText('Stáhnout', { exact: true }).click();
  const [download] = await Promise.all([page.waitForEvent('download'), action('XML').click()]);
  const filename = 'test-output/browser-library.xml';
  await download.saveAs(filename);
  const xml = readFileSync(filename, 'utf8');
  expect(xml).toContain(`song-id="${id}"`);
  expect(xml).toContain('old-id="historic"');
  expect(xml).toContain('Edited first\nSecond');
  expect(xml).toContain('(v1.1:2 @r1.2)*3 (r1)*2');
  expect(xml).toContain('(r1)*5');
  expect(xml).toContain('main="yes"');
  expect(xml).toContain('<custom value="zachovat"');

  await action('Nová píseň').click();
  await page.getByLabel('Importovat TXT nebo Word').setInputFiles({
    name: 'uprava.txt', mimeType: 'text/plain',
    buffer: Buffer.from(`${title}\n\nSloka 1\nText z TXT\nDruhý\n\nRefrén 1\nA\nB\n`),
  });
  const preview = page.getByRole('region', { name: 'Náhled importu TXT' });
  await expect(preview).toContainText('knihovna · revize 2');
  page.once('dialog', dialog => dialog.accept());
  await action('Přepsat texty vybraného jazyka').click();
  await expect(page.getByLabel('Sloka 1', { exact: true })).toHaveValue('Text z TXT\nDruhý');
  await page.getByLabel('Jazyková varianta', { exact: true }).selectOption({ label: 'English' });
  await expect(page.getByLabel('Sloka 1', { exact: true })).toHaveValue('Edited first\nSecond');
  page.once('dialog', dialog => dialog.accept('Kapela'));
  await action('Přidat pořadí').click();
  await expect(page.getByLabel('Název opakování')).toHaveValue('Kapela');
  await chooseOrder.click();
  await expect(action('Neděle (výchozí)')).toHaveCount(1);
  await action('Uložit do knihovny').click();
  await expect(page.locator('#feedback')).toContainText('revize 3');

  await expect(action('Úvod')).toHaveCount(0);
  await action('Písně neděle').click();
  await action('Editor písní').click();
  await expect(page.getByRole('heading', { name: 'Editor písní' })).toBeVisible();
  await expect(page.getByLabel('Název písně')).toHaveCount(0);

  const songTitle = page.getByLabel('Název písně', { exact: true });
  await action(title).click();
  await action('Knihovna').click();
  await expect(songTitle).toHaveCount(0);

  await action(title).click();
  await songTitle.fill('Dočasný název');
  await songTitle.fill(title);
  await action('Knihovna').click();
  await expect(songTitle).toHaveCount(0);

  await action('Nová píseň').click();
  await songTitle.fill('Rozepsaná píseň');
  await songTitle.clear();
  await action('Knihovna').click();
  await expect(songTitle).toHaveCount(0);

  await action(title).click();
  await songTitle.fill('Opravdu změněný název');
  const unsaved = page.getByRole('dialog', { name: 'Neuložené změny' });
  await action('Knihovna').click();
  await unsaved.getByRole('button', { name: 'Zrušit' }).click();
  await expect(songTitle).toHaveValue('Opravdu změněný název');
  await action('Knihovna').click();
  await unsaved.getByRole('button', { name: 'Zahodit změny' }).click();
  await expect(songTitle).toHaveCount(0);
  await action(title).click();
  await expect(songTitle).toHaveValue(title);
  await action('Knihovna').click();

  await action('Nová píseň').click();
  await songTitle.fill('Obnova po přerušení');
  await page.goto('./');
  await expect(songTitle).toHaveCount(0);
  await action('Nová píseň').click();
  const recovery = page.getByRole('dialog', { name: 'Obnovit koncept po přerušení?' });
  await expect(recovery).toContainText('Obnova po přerušení');
  await recovery.getByRole('button', { name: 'Obnovit koncept' }).click();
  await expect(songTitle).toHaveValue('Obnova po přerušení');
  await action('Knihovna').click();
  await unsaved.getByRole('button', { name: 'Zahodit změny' }).click();

  await action(title).click();
  await songTitle.fill('Uloženo při odchodu');
  await action('Knihovna').click();
  await unsaved.getByRole('button', { name: 'Uložit a pokračovat' }).click();
  await action('Uložit změny').click();
  await expect(songTitle).toHaveCount(0);
  await action('Uloženo při odchodu').click();
  await expect(songTitle).toHaveValue('Uloženo při odchodu');
  await action('Knihovna').click();
  await page.getByRole('link', { name: 'Zpěvník' }).click();
  await expect(page).toHaveURL(/songbook\.html$/);
});
