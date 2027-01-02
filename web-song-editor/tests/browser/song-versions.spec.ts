import { expect, test } from '@playwright/test';

test('společná sloka nabídne uložení verze a zpěvník obě verze seskupí', async ({ page }) => {
  test.skip(!!process.env.EDITOR_URL, 'Test používá lokální testovací API.');
  const first = { id: 'a57b374b-7cae-4e20-8def-adaafb583483', title: 'Původní píseň', revision: 1 };
  const standalone = { id: 'c04657e5-2adc-4f69-89ea-899e62c92338', title: 'Samostatná píseň', revision: 1 };
  const verse = 'Umělý zkušební text pro ověření verze.';
  let version: (typeof first & { xml: string; familyId: string; versionLabel: string }) | undefined;
  await page.route(/\/api\//, async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    const headers = {
      'access-control-allow-origin': new URL(page.url()).origin,
      'access-control-allow-methods': 'GET, PUT, OPTIONS',
      'access-control-allow-headers': 'Content-Type, X-Song-Editor, X-Song-Reader',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const reply = (json: unknown) => route.fulfill({ headers, json });
    if (path === '/api/me') return reply({ username: 'test', role: 'leader' });
    if (path.endsWith('/songs')) return reply(version ? [first, version, standalone] : [{ ...first, excerpt: verse }]);
    if (path.endsWith(first.id)) return reply({ ...first, xml: `<slide name="${first.title}" song-id="${first.id}"><variant name="čeština"><section name="v1">${verse}</section></variant><repetition name="default">v1</repetition></slide>` });
    if (request.method() === 'PUT') {
      const { xml } = request.postDataJSON();
      expect(xml).toContain(`song-family="${first.id}"`);
      expect(xml).toContain('song-version="Suchdol"');
      version = { id: path.split('/').at(-1)!, title: 'Jiný název', revision: 1, xml, familyId: first.id, versionLabel: 'Suchdol' };
    }
    return reply(version ?? []);
  });
  await page.goto('./');
  await page.getByRole('button', { name: 'Nová píseň' }).click();
  await page.getByLabel('Název písně', { exact: true }).fill('Jiný název');
  await page.getByLabel('Sloka 1', { exact: true }).fill(verse);
  await page.locator('.available-parts').getByRole('button', { name: 'Sloka 1', exact: true }).click();
  await page.getByRole('button', { name: 'Uložit do knihovny' }).click();
  await expect(page.getByRole('dialog')).toContainText('Podobná píseň už je v knihovně');
  await page.getByLabel('Název verze', { exact: true }).fill('Suchdol');
  await page.getByRole('button', { name: 'Uložit jako verzi této písně' }).click();
  await expect(page.locator('#feedback')).toContainText('revize 1');
  await page.goto('./');
  const groupedRow = page.locator('.library-results .song-version-row');
  const plainRow = page.locator('.library-results').getByRole('button', { name: standalone.title });
  const badge = groupedRow.getByRole('button', { name: 'Původní píseň – Výchozí' });
  await expect(badge).toBeVisible();
  await expect(plainRow).toBeVisible();
  const groupedStyle = await groupedRow.evaluate(row => ({
    height: row.getBoundingClientRect().height,
    border: getComputedStyle(row).borderColor,
  }));
  const plainStyle = await plainRow.evaluate(row => ({
    height: row.getBoundingClientRect().height,
    border: getComputedStyle(row).borderColor,
  }));
  expect(groupedStyle.height).toBeCloseTo(plainStyle.height, 0);
  expect(groupedStyle.border).toBe(plainStyle.border);
  expect((await badge.boundingBox())!.height).toBeLessThan(plainStyle.height);
  await page.getByRole('link', { name: 'Zpěvník' }).click();
  await expect(page.getByRole('button', { name: 'Původní píseň – Výchozí' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Jiný název', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Původní píseň', exact: true }).click();
  const chooser = page.getByRole('dialog', { name: 'Vybrat verzi písně' });
  await chooser.getByRole('button', { name: 'Suchdol', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Původní píseň (Suchdol)' })).toBeVisible();
});
