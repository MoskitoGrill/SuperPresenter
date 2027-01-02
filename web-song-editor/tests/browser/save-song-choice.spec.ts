import { expect, test } from '@playwright/test';

test('větší změny lze uložit jako novou píseň nebo novou verzi bez změny originálu', async ({ page }) => {
  test.skip(!!process.env.EDITOR_URL, 'Test používá lokální testovací API.');
  const id = 'a57b374b-7cae-4e20-8def-adaafb583483';
  const title = 'Původní píseň';
  const xml = `<slide name="${title}" song-id="${id}"><variant name="čeština"><section name="v1">Malý potok teče pomalu</section><section name="v2">Vítr žene mraky dál</section></variant><repetition name="default">v1 v2</repetition></slide>`;
  const first = { id, title, xml, revision: 1 };
  const writes: { id: string; xml: string; expectedRevision: number }[] = [];
  await page.route(/\/api\//, async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    const headers = {
      'access-control-allow-origin': new URL(page.url()).origin,
      'access-control-allow-methods': 'GET, PUT, OPTIONS',
      'access-control-allow-headers': 'Content-Type, X-Song-Editor',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const reply = (json: unknown) => route.fulfill({ headers, json });
    if (path === '/api/me') return reply({ username: 'test', role: 'leader' });
    if (path === '/api/songs') return reply([first]);
    if (request.method() === 'PUT') {
      const { xml, expectedRevision } = request.postDataJSON();
      const savedId = path.split('/').at(-1)!;
      writes.push({ id: savedId, xml, expectedRevision });
      return reply({ id: savedId, xml, revision: expectedRevision + 1 });
    }
    return reply(path.endsWith(id) ? first : []);
  });
  const action = (name: string) => page.getByRole('button', { name, exact: true });
  const dialog = page.getByRole('dialog', { name: 'Jak uložit píseň?' });
  const songTitle = page.getByLabel('Název písně', { exact: true });
  await page.goto('./');
  await action(title).click();
  await songTitle.fill('Nová píseň z předlohy');
  await action('Uložit do knihovny').click();
  await dialog.getByRole('button', { name: 'Zrušit' }).click();
  await expect(songTitle).toHaveValue('Nová píseň z předlohy');
  expect(writes).toHaveLength(0);
  await action('Uložit do knihovny').click();
  await dialog.getByRole('button', { name: 'Uložit jako novou píseň' }).click();
  await expect(page.locator('#feedback')).toContainText('revize 1');
  expect(writes[0].id).not.toBe(id);
  expect(writes[0].expectedRevision).toBe(0);
  expect(writes[0].xml).not.toContain('song-family=');
  await expect(page.locator('#app')).toHaveAttribute('data-song-id', writes[0].id);

  await action('Knihovna').click();
  await action(title).click();
  await action('Sloka').click();
  await action('Uložit do knihovny').click();
  await dialog.getByRole('button', { name: 'Uložit jako novou verzi' }).click();
  await expect(page.getByLabel('Hlavní píseň')).toHaveValue(id);
  await page.getByLabel('Název verze', { exact: true }).fill('Suchdol');
  await action('Uložit jako verzi této písně').click();
  await expect(page.locator('#feedback')).toContainText('revize 1');
  expect(writes[1].id).not.toBe(id);
  expect(writes[1].id).not.toBe(writes[0].id);
  expect(writes[1].expectedRevision).toBe(0);
  expect(writes[1].xml).toContain(`song-family="${id}"`);
  expect(writes[1].xml).toContain('song-version="Suchdol"');

  await action('Knihovna').click();
  await action(title).click();
  await page.getByLabel('Sloka 1', { exact: true }).fill('Malý potůček teče pomalu.');
  await action('Uložit do knihovny').click();
  await expect(page.locator('#feedback')).toContainText('revize 2');
  await expect(dialog).toHaveCount(0);
  expect(writes[2]).toMatchObject({ id, expectedRevision: 1 });
});
