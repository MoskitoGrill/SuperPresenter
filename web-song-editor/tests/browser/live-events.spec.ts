import { expect, test } from '@playwright/test';

test('společná akce sdílí frontu a dovolí právě jednoho přepínajícího', async ({ browser, page, request }) => {
  test.skip(process.env.SONG_SERVICE_E2E !== '1', 'Vyžaduje místní službu s dočasnou SQLite databází.');
  const service = (process.env.SONG_SERVICE_E2E_URL ?? 'http://127.0.0.1:8765') + '/api';
  const headers = { 'X-Song-Editor': '1', Origin: 'http://127.0.0.1:5187' };
  for (const [id, title, text] of [
    ['05eeb86f-1577-4702-b840-3f21d5865af9', 'První společná píseň', 'První sloka'],
    ['efeeef78-3c09-46ba-aa0d-0bcfa525984f', 'Druhá společná píseň', 'Druhá sloka'],
  ]) {
    const xml = `<slide name="${title}" song-id="${id}"><variant name="čeština"><section name="v1" web-chords="(A / B)${text}">${text}</section>
      <section name="r1">${text} – refrén</section></variant><repetition name="default">v1 r1</repetition></slide>`;
    const response = await request.put(`${service}/songs/${id}`, { headers, data: { expectedRevision: 0, xml } });
    expect(response.ok(), await response.text()).toBe(true);
  }

  await page.goto('./songbook.html');
  await page.getByRole('link', { name: 'Akce', exact: true }).click();
  await page.getByText('Vytvořit akci', { exact: true }).click();
  await page.getByLabel('Název akce', { exact: true }).fill('Pánská víkendovka');
  await page.getByRole('button', { name: 'Založit akci' }).click();
  await expect(page.getByRole('heading', { name: 'Pánská víkendovka' })).toBeVisible();
  const sharing = page.locator('.bjb-nav > a:has-text("Akce") + .event-share');
  await expect(page.locator('.bjb-nav > .event-share + a')).toHaveText('Zpěvník');
  const roomUrl = page.url();
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (value: string) => sessionStorage.setItem('test-event-url', value),
        write: async (items: ClipboardItem[]) => {
          const blob = await items[0].getType('image/png');
          const signature = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
          sessionStorage.setItem('test-event-qr', Array.from(signature).join(','));
        },
      },
    });
  });
  await sharing.getByText('Sdílet', { exact: true }).click();
  await sharing.getByRole('button', { name: 'Odkaz', exact: true }).click();
  expect(await page.evaluate(() => sessionStorage.getItem('test-event-url'))).toBe(roomUrl);
  await sharing.getByRole('button', { name: 'QR kód', exact: true }).click();
  const qr = page.getByRole('dialog', { name: 'QR kód akce' });
  await expect(qr.getByRole('img')).toBeVisible();
  const darkCorner = await qr.locator('canvas').evaluate((canvas: HTMLCanvasElement) =>
    canvas.getContext('2d')!.getImageData(32, 32, 1, 1).data[0]);
  expect(darkCorner).toBe(0);
  await qr.getByRole('button', { name: 'Zkopírovat QR kód' }).click();
  await expect(qr.getByText('QR kód zkopírován.')).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('test-event-qr'))).toBe('137,80,78,71');
  await qr.getByRole('button', { name: 'Zavřít' }).click();

  const listener = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const independent = await browser.newPage();
  try {
    await listener.goto(new URL('?akce', roomUrl).href);
    await listener.getByText('Vytvořit akci', { exact: true }).click();
    await listener.getByLabel('Název akce', { exact: true }).fill('Pánská víkendovka 2027');
    await expect(listener.getByText('Podobné akce', { exact: true })).toBeVisible();
    await expect(listener.getByRole('checkbox')).not.toBeChecked();
    await listener.getByRole('link', { name: 'Pánská víkendovka', exact: true }).last().click();
    await independent.goto(roomUrl);

    const add = async (target: typeof page, name: string, randomly = false) => {
      await target.getByText(/^Fronta písní/).click();
      await target.getByRole('button', { name: 'Přidat píseň', exact: true }).click();
      const picker = target.getByRole('dialog', { name: 'Vybrat píseň' });
      await expect(picker.getByRole('searchbox')).toBeFocused();
      if (randomly) {
        await picker.getByRole('searchbox').fill(name);
        await picker.getByRole('button', { name, exact: true }).waitFor();
        await picker.getByRole('button', { name: 'Náhodně', exact: true }).click();
        await expect(target.locator('.live-queue > li')).toHaveCount(0);
      } else await picker.getByRole('button', { name, exact: true }).click();
      await expect(picker.getByRole('heading', { name, exact: true })).toBeVisible();
      await expect(picker.getByRole('button', { name: 'Přehrát' })).toHaveCount(0);
      await picker.getByRole('button', { name: 'Přidat do fronty: ' + name, exact: true }).click();
      await expect(picker).toHaveCount(0);
    };
    await expect(page.getByRole('link', { name: 'Všechny akce' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^Přidat do fronty/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Přidat píseň', exact: true })).toHaveCount(0);
    await expect(page.getByRole('searchbox')).toHaveCount(0);
    await add(page, 'První společná píseň', true);
    await add(listener, 'Druhá společná píseň');
    const queue = (target: typeof page) => target.locator('.live-queue');
    await expect(queue(page)).toBeVisible();
    await independent.getByText(/^Fronta písní/).click();
    await expect(queue(page).locator('button:not(.live-queue-remove)')).toHaveText(['První společná píseň', 'Druhá společná píseň']);
    await queue(independent).getByRole('button', { name: 'Druhá společná píseň', exact: true }).click();
    await expect(independent.locator('.live-current-song h2')).toHaveText('Druhá společná píseň');
    await page.getByRole('button', { name: 'Přepínající' }).click();
    await expect(page.getByRole('button', { name: 'Přepínající' })).toHaveAttribute('aria-pressed', 'true');
    await listener.getByRole('button', { name: 'Přepínající' }).click();
    await expect(listener.getByText('Někdo už v této akci přepíná.', { exact: true })).toBeVisible();
    await listener.getByRole('button', { name: 'Poslouchající' }).click();
    await queue(page).getByRole('button', { name: 'První společná píseň', exact: true }).click();
    await expect(listener.locator('.live-current-song h2')).toHaveText('První společná píseň');
    await expect(independent.locator('.live-current-song h2')).toHaveText('Druhá společná píseň');
    const listenerSong = listener.locator('.live-current-song');
    await listenerSong.getByRole('checkbox', { name: 'Akordy' }).check();
    await listenerSong.getByRole('combobox', { name: 'Varianta akordů' }).selectOption('1');
    await expect(listenerSong.locator('.chord-symbol')).toHaveText('B');
    await expect(page.locator('.live-current-song .chord-symbol')).toHaveCount(0);
    await listenerSong.getByRole('checkbox', { name: 'Akordy' }).uncheck();

    for (const view of [page, listener]) await view.locator('.live-current-song').getByRole('button', { name: 'Přehrát' }).click();
    const activePlayer = page.getByRole('dialog');
    const stage = listener.getByRole('dialog');
    await expect(stage.getByRole('button', { name: 'Další část' })).toHaveCount(0);
    await activePlayer.getByRole('button', { name: 'Další část' }).click();
    await expect(stage.locator('.performance-verse')).toHaveText('První sloka – refrén');
    const verseSize = await stage.locator('.performance-verse').evaluate(el => parseFloat(getComputedStyle(el).fontSize));
    await activePlayer.getByRole('button', { name: 'Další píseň' }).click();
    await expect(activePlayer.locator('.performance-verse')).toHaveText('Druhá společná píseň');
    await expect(stage.locator('.performance-verse')).toHaveText('Druhá společná píseň');
    await expect(stage.locator('.performance-verse')).toHaveCSS('font-weight', '700');
    expect(await stage.locator('.performance-verse').evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeCloseTo(verseSize * 1.15);
    await expect(stage).toHaveCSS('background-color', 'rgb(0, 0, 0)');
    await activePlayer.getByRole('button', { name: 'Další část' }).click();
    await expect(stage.locator('.performance-verse')).toHaveText('Druhá sloka');
    await activePlayer.getByRole('button', { name: 'Předchozí část' }).click();
    await expect(stage.locator('.performance-verse')).toHaveText('Druhá společná píseň');
    await activePlayer.getByRole('button', { name: 'Předchozí část' }).click();
    await expect(stage.locator('.performance-verse')).toHaveText('První sloka – refrén');
    await activePlayer.getByRole('button', { name: 'Zavřít' }).click();
    await page.getByRole('button', { name: 'Další píseň' }).click();
    await expect(stage.locator('.performance-verse')).toHaveText('Druhá sloka');
    await queue(independent).getByRole('button', { name: 'Odebrat z fronty: Druhá společná píseň' }).click();
    await expect(stage.locator('.performance-verse')).toHaveText('První sloka');
    await expect(queue(page).getByRole('button', { name: 'Druhá společná píseň', exact: true })).toHaveCount(0);
    await page.getByText(/^Fronta písní/).click();
    await expect(queue(page)).toBeHidden();
    await expect(page.locator('.live-current-song .lyrics')).toBeVisible();
    await stage.getByRole('button', { name: 'Zavřít' }).click();
    await page.getByRole('button', { name: 'Přepínající' }).click();
    await expect(page.getByRole('button', { name: 'Přepínající' })).toHaveAttribute('aria-pressed', 'false');
    await listener.getByRole('button', { name: 'Přepínající' }).click();
    await expect(listener.getByRole('button', { name: 'Přepínající' })).toHaveAttribute('aria-pressed', 'true');
    expect(await listener.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    await independent.goto(new URL('?akce', roomUrl).href);
    const removeEvent = independent.getByRole('button', { name: 'Smazat akci: Pánská víkendovka' });
    independent.once('dialog', dialog => dialog.dismiss());
    await removeEvent.click();
    await expect(independent.getByRole('link', { name: 'Pánská víkendovka' })).toBeVisible();
    independent.once('dialog', dialog => dialog.accept());
    await removeEvent.click();
    await expect(independent.getByRole('link', { name: 'Pánská víkendovka' })).toHaveCount(0);
    await expect(listener.getByText('Akce není dostupná.')).toBeVisible();
  } finally {
    await listener.close();
    await independent.close();
  }
});
