import { expect, test } from '@playwright/test';

test('píseň zmizí před potvrzením a při odmítnutí se vrátí', async ({ page }) => {
  test.skip(!!process.env.EDITOR_URL, 'Test používá lokální testovací API.');
  const items = Array.from({ length: 60 }, (_, i) => ({
    id: String(i), title: `Zkouška ${i + 1}`, revision: 1, arrangement: 'default', xml: '',
  }));
  let resolveSave: () => void = () => {};
  const saved = new Promise<void>(resolve => { resolveSave = resolve; });
  let refuse = true;
  await page.route(/\/api\//, async route => {
    const request = route.request();
    const url = new URL(request.url());
    const headers = {
      'access-control-allow-origin': new URL(page.url()).origin,
      'access-control-allow-methods': 'GET, PUT, OPTIONS',
      'access-control-allow-headers': 'Content-Type, X-Song-Editor',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const playlist = { id: 'list', version: 1, sourceDraft: null, items };
    if (url.pathname === '/api/playlists/draft') {
      if (refuse) {
        await saved;
        return route.fulfill({ status: 409, headers, json: {} });
      }
      return route.fulfill({ headers, json: { ...playlist, version: 3, sourceDraft: 2, items: items.slice(1) } });
    }
    if (url.pathname === '/api/playlists') return route.fulfill({ headers, json: playlist });
    if (url.pathname.endsWith('/reviews')) return route.fulfill({ headers, json: { version: refuse ? 1 : 3, items: [] } });
    return route.fulfill({ headers, json: url.pathname === '/api/me' ? { username: 'test', role: 'leader' } : [] });
  });
  await page.goto('./');
  await page.getByRole('button', { name: 'Písně neděle' }).click();
  const song = page.getByRole('button', { name: 'Zkouška 1', exact: true });
  const remove = page.locator('.sunday-song-list li').filter({ has: song }).getByRole('button', { name: 'Odebrat' });
  await remove.click();
  try { await expect(song).toHaveCount(0); }
  finally { resolveSave(); }
  await expect(song).toBeVisible();
  refuse = false;
  await remove.click();
  await expect(page.getByText('Playlist uložen a potvrzen.')).toBeVisible();
  await expect(song).toHaveCount(0);
});
