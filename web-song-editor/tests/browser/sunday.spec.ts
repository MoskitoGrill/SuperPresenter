import { expect, test } from '@playwright/test';

test('příprava neděle od výběru písní po schválení pozdní změny', async ({ page, request }) => {
  test.skip(process.env.SONG_SERVICE_E2E !== '1', 'Vyžaduje místní službu s dočasnou SQLite databází.');
  test.setTimeout(90000);
  const service = (process.env.SONG_SERVICE_E2E_URL ?? 'http://127.0.0.1:8765') + '/api';
  const headers = { 'X-Song-Editor': '1', Origin: 'http://127.0.0.1:5187' };
  const id = '5801e7a6-66b9-4c1a-853d-5b3ab8b109e4';
  const secondId = '1801e7a6-66b9-4c1a-853d-5b3ab8b109e4';
  const draftDate = '2026-03-29';
  const source = (songId: string, title: string) => `<slide name="${title}" song-id="${songId}">
    <variant name="čeština"><section name="v1">První&#10;Druhý</section></variant>
    <repetition name="default">(v1.1 @v1.1)*3</repetition>
    <repetition name="live" main="yes">v1</repetition>
  </slide>`;
  for (const [songId, title] of [[id, 'Nedělní zkouška A'], [secondId, 'Nedělní zkouška B']]) {
    const response = await request.put(`${service}/songs/${songId}`, {
      headers, data: { expectedRevision: 0, xml: source(songId, title) },
    });
    expect(response.ok(), await response.text()).toBe(true);
  }
  const action = (name: string) => page.getByRole('button', { name, exact: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.clock.setFixedTime(new Date('2026-03-26T12:00:00Z'));
  await page.goto('./');
  await expect(page.getByRole('link', { name: 'Zobrazení playlistu' })).toHaveCount(0);
  await action('Písně neděle').click();
  await expect(page.getByRole('link', { name: 'Zobrazení playlistu' })).toHaveAttribute('href', /songbook\.html\?playlist=nejblizsi$/);
  const date = page.locator('.sunday-date-controls time');
  await expect(date).toHaveAttribute('datetime', draftDate);
  await expect(action('Předchozí neděle')).toHaveText('‹');
  await expect(action('Další neděle')).toHaveText('›');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await expect(page.getByLabel('Datum mimonedělní akce')).toHaveCount(0);
  await action('Další neděle').click();
  await expect(date).toHaveAttribute('datetime', '2026-04-05');
  await action('Předchozí neděle').click();
  await expect(date).toHaveAttribute('datetime', draftDate);
  await action('Přidat píseň').click();
  await page.getByLabel('Hledat podle názvu nebo textu písně').fill('prvni druhy');
  await expect(action('Nedělní zkouška A').locator('.song-search-excerpt')).toHaveText('První Druhý');
  await action('Nedělní zkouška A').click();
  await expect(page.getByRole('link', { name: 'Zobrazení playlistu' })).toHaveCount(0);
  await expect(page.getByText('Překontroluj chválu, že nic nechybí.')).toBeVisible();
  await expect(page.getByLabel('Název opakování')).toHaveValue('');
  await page.getByLabel('Sloka 1', { exact: true }).fill('První\nPřekontrolovaný druhý');
  await action('Uložit a přidat další').click();
  await expect(page.getByText('Playlist uložen a potvrzen.')).toBeVisible();
  const autoConfirmed = await request.get(`${service}/playlists?sunday=${draftDate}`, { headers });
  expect(autoConfirmed.ok()).toBe(true);
  expect((await autoConfirmed.json()).items[0].arrangement).toBe('default');
  await page.getByLabel('Hledat podle názvu nebo textu písně').fill('zkouska b');
  await action('Nedělní zkouška B').click();
  const orderName = page.locator('.order-name-control');
  await orderName.getByLabel('Vybrat uložené opakování').click();
  await orderName.getByRole('button', { name: 'live (výchozí)', exact: true }).click();
  await expect(orderName.getByLabel(/^Název opakování/)).toHaveValue('live');
  await action('Uložit').click();
  await expect(page.getByText('Playlist uložen a potvrzen.')).toBeVisible();
  const withArrangement = await request.get(`${service}/playlists?sunday=${draftDate}`, { headers });
  expect((await withArrangement.json()).items[1].arrangement).toBe('live');
  const firstItem = page.locator('ol > li').filter({ has: action('Nedělní zkouška B') });
  await firstItem.getByRole('button', { name: 'Nahoru' }).click();
  await expect(page.locator('ol > li').first()).toContainText('Nedělní zkouška B');
  await expect(page.getByText('Playlist uložen a potvrzen.')).toBeVisible();
  const reordered = await request.get(`${service}/playlists?sunday=${draftDate}`, { headers });
  expect((await reordered.json()).items.map((item: { id: string }) => item.id)).toEqual([secondId, id]);
  page.once('dialog', dialog => dialog.accept());
  await action('Potvrdit playlist').click();
  await expect(page.getByText('Playlist potvrzen.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Playlist', exact: true })).toBeVisible();
  await expect(page.locator('.sunday-planner ol')).toHaveCount(1);
  const stableLink = page.getByRole('link', { name: 'Zobrazení playlistu' });
  const sharedUrl = (await stableLink.getAttribute('href'))!;
  const current = await (await request.get(`${service}/songs/${id}`, { headers })).json();
  const update = await request.put(`${service}/songs/${id}`, {
    headers, data: {
      expectedRevision: current.revision,
      xml: source(id, 'Nedělní zkouška A').replace('První', 'Vložený&#10;První').replace('(v1.1 @v1.1)*3', 'v1'),
    },
  });
  expect(update.ok()).toBe(true);
  await expect(page.getByText('Sdílení a načtení', { exact: true })).toHaveCount(0);
  await page.reload();
  await action('Písně neděle').click();
  await expect(page.getByRole('heading', { name: 'Změny po sobotním termínu' })).toBeVisible();
  await page.getByText(/2\. Nedělní zkouška A · revize/).click();
  await expect(page.getByRole('radio', { name: 'Přijmout jen změny textu' })).toBeChecked();
  await expect(action('Potvrdit rozhodnutí')).toBeDisabled();
  await page.getByRole('checkbox', { name: 'Překontroloval(a) jsem označené výběry řádků' }).check();
  await action('Potvrdit rozhodnutí').click();
  await expect(page.getByText('Rozhodnutí uloženo.')).toBeVisible();
  const confirmed = await (await request.get(`${service}/playlists?sunday=${draftDate}`, { headers })).json();
  expect(confirmed.items[1].xml).toContain('(v1.1 @v1.1)*3');
  expect(confirmed.items[1].xml).toContain('Vložený');
  await expect(stableLink).toHaveAttribute('href', sharedUrl);
  const reader = await page.context().newPage();
  await reader.setViewportSize({ width: 390, height: 844 });
  await reader.goto(new URL('./songbook.html?playlist=' + confirmed.id, sharedUrl).href);
  await expect(reader.getByRole('heading', { name: 'Nedělní playlist' })).toBeVisible();
  await reader.getByRole('button', { name: 'Další' }).click();
  await expect(reader.locator('.lyrics')).toContainText('Vložený');
  await page.bringToFront();

  await action('Přidat píseň').click();
  await expect(page.getByLabel('Hledat podle názvu nebo textu písně')).toBeFocused();
  await action('Mimonedělní akce').click();
  await expect(page.getByLabel('Hledat podle názvu nebo textu písně')).toHaveCount(0);
  await expect(page.getByLabel('Datum mimonedělní akce')).toBeFocused();
  await page.getByLabel('Datum mimonedělní akce').fill('2026-04-03');
  await page.getByLabel('Název akce').fill('Velkopáteční setkání');
  await action('Uložit akci').click();
  await expect(page.getByText('Akce byla uložena.')).toBeVisible();
  await expect(date).toHaveAttribute('datetime', '2026-04-03');
  await expect(page.getByText('Zatím bez písní.')).toBeVisible();
  await action('Přidat píseň').click();
  await page.getByLabel('Hledat podle názvu nebo textu písně').fill('zkouska b');
  await action('Nedělní zkouška B').click();
  await action('Uložit').click();
  await action('Přidat píseň').click();
  await action('Nová píseň').click();
  await expect(page.getByText('Překontroluj si po sobě chválu, že nic nechybí.')).toHaveClass('diagnostic');
  await page.getByLabel('Název písně', { exact: true }).fill('Píseň vytvořená v plánovači');
  await page.getByLabel('Sloka 1', { exact: true }).fill('Zkušební text nové písně');
  await page.locator('.available-parts').getByRole('button', { name: 'Sloka 1', exact: true }).click();
  await action('Uložit').click();
  await expect(action('Píseň vytvořená v plánovači')).toBeVisible();
  await expect(page.getByText('Playlist uložen a potvrzen.')).toBeVisible();
  await action('Přidat píseň').click();
  const [fileChooser] = await Promise.all([page.waitForEvent('filechooser'), action('Vložit šablonu').click()]);
  await fileChooser.setFiles({
    name: 'sablona.txt', mimeType: 'text/plain',
    buffer: Buffer.from('Píseň ze šablony\n\nSloka 1\nZkušební text ze šablony\n'),
  });
  await action('Importovat jako novou píseň').click();
  await expect(page.getByLabel('Název písně', { exact: true })).toHaveValue('Píseň ze šablony');
  await action('Uložit').click();
  await expect(action('Píseň ze šablony')).toBeVisible();
  const eventResponse = await request.get(service + '/playlists?sunday=2026-04-03', { headers });
  expect(eventResponse.ok()).toBe(true);
  const event = await eventResponse.json();
  await reader.goto(new URL('./songbook.html?playlist=' + event.id, sharedUrl).href);
  await expect(reader.getByRole('heading', { name: 'Velkopáteční setkání' })).toBeVisible();
  await expect(reader.getByRole('heading', { name: 'Nedělní zkouška B' })).toBeVisible();
  await page.bringToFront();
  for (const title of ['Nedělní zkouška B', 'Píseň vytvořená v plánovači', 'Píseň ze šablony']) {
    await page.locator('.sunday-song-list li').filter({ has: action(title) })
      .getByRole('button', { name: 'Odebrat' }).click();
    await expect(page.getByText('Playlist uložen a potvrzen.')).toBeVisible();
  }
  await reader.reload();
  await expect(reader.getByText('Playlist je prázdný.')).toBeVisible();
  await reader.close();
  await action('Předchozí neděle').click();
  await expect(stableLink).toHaveAttribute('href', sharedUrl);
  await page.reload();
  await action('Písně neděle').click();
  await page.getByRole('button', { name: /^Mimonedělní akce .+$/ }).click();
  await expect(date).toHaveAttribute('datetime', '2026-04-03');
  await expect(stableLink).toHaveAttribute('href', sharedUrl);
  await action('Další neděle').click();
  await expect(date).toHaveAttribute('datetime', '2026-04-05');
  await page.getByRole('button', { name: /^Mimonedělní akce .+$/ }).click();
  await expect(date).toHaveAttribute('datetime', '2026-04-03');

  await action('Předchozí neděle').click();
  await expect(date).toHaveAttribute('datetime', draftDate);
  await expect(page.getByLabel('Kapela', { exact: true })).toHaveCount(0);
  const targetDate = '2026-04-12';
  const targetDraftResponse = await request.put(service + '/playlists/draft', {
    headers, data: { sunday: targetDate, expectedVersion: 0, items: [{ id: secondId, revision: 1 }] },
  });
  expect(targetDraftResponse.ok()).toBe(true);
  const targetDraft = await targetDraftResponse.json();
  const targetPath = service + '/playlists/' + targetDraft.id;
  const targetConfirmation = await request.post(targetPath + '/confirm', {
    headers, data: { expectedVersion: targetDraft.version },
  });
  expect(targetConfirmation.ok()).toBe(true);
  const conflict = await request.post(service + '/playlists/move', {
    headers, data: { source: draftDate, target: targetDate, mode: 'move',
      expectedSource: [confirmed.id, confirmed.sourceDraft, confirmed.version], expectedTarget: null },
  });
  expect(conflict.status()).toBe(409);
  const targetDay = page.getByRole('group', { name: 'Cílová neděle' }).locator('time');
  await action('Přesunout na jinou neděli').click();
  await expect(targetDay).toHaveAttribute('datetime', '2026-04-05');
  await action('Další cílová neděle').click();
  await expect(targetDay).toHaveAttribute('datetime', targetDate);
  await expect(action('Nahradit cílový playlist')).toBeVisible();
  await action('Prohodit playlisty').click();
  await expect(date).toHaveAttribute('datetime', targetDate);
  await expect(stableLink).toHaveAttribute('href', sharedUrl);
  const swapped = await (await request.get(service + '/playlists?sunday=' + draftDate, { headers })).json();
  expect(swapped.id).toBe(targetDraft.id);
  await action('Přesunout na jinou neděli').click();
  await expect(targetDay).toHaveAttribute('datetime', '2026-04-19');
  await action('Přesunout playlist').click();
  await expect(date).toHaveAttribute('datetime', '2026-04-19');
  await action('Přesunout na jinou neděli').click();
  await action('Předchozí cílová neděle').click();
  await expect(targetDay).toHaveAttribute('datetime', targetDate);
  await action('Předchozí cílová neděle').click();
  await action('Předchozí cílová neděle').click();
  await expect(targetDay).toHaveAttribute('datetime', draftDate);
  page.once('dialog', dialog => dialog.accept());
  await action('Nahradit cílový playlist').click();
  await expect(date).toHaveAttribute('datetime', draftDate);
  await expect(stableLink).toHaveAttribute('href', sharedUrl);
  const replaced = await request.get(targetPath, { headers });
  expect(replaced.status()).toBe(404);
});
