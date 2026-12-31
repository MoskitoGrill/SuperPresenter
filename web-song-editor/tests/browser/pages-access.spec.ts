import { expect, test } from '@playwright/test';

test('soukromý odkaz na Pages předá klíč jen API a odstraní ho z adresy', async ({ page }) => {
  test.skip(!!process.env.EDITOR_URL, 'Test používá lokální testovací API.');
  const testKey = 'P'.repeat(43);
  const seen: (string | undefined)[] = [];
  await page.route(/\/api\/(me|bands|songs)$/, async route => {
    const request = route.request();
    const headers = {
      'access-control-allow-origin': new URL(page.url()).origin,
      'access-control-allow-headers': 'X-Song-Editor, X-Song-Pages-Key',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    seen.push(request.headers()['x-song-pages-key']);
    return route.fulfill({ headers, json: request.url().endsWith('/me') ? { username: 'test', role: 'leader' } : [] });
  });
  await page.goto('./#access=' + testKey);
  await expect(page.getByRole('heading', { name: 'Editor písní' })).toBeVisible();
  await expect(page).not.toHaveURL(/access=/);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Editor písní' })).toBeVisible();
  expect(seen.length).toBeGreaterThanOrEqual(2);
  expect(seen.every(key => key === testKey)).toBe(true);
});
