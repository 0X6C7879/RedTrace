# Playwright API Quick Reference

Focused patterns for web interaction, traffic capture, and session handling.

## Network Capture & Interception

```javascript
// Log XHR/fetch requests & bodies
page.on('request', req => ['xhr', 'fetch'].includes(req.resourceType()) && console.log(req.method(), req.url(), req.postData() || ''));
page.on('response', async res => {
  if (res.url().includes('/api/')) console.log(res.status(), res.url(), (await res.text()).slice(0, 500));
});

// Wait for a specific API response triggered by an action
const [resp] = await Promise.all([
  page.waitForResponse(r => r.url().includes('/api/login') && r.request().method() === 'POST'),
  page.getByRole('button', { name: /sign in|login/i }).click(),
]);

// Modify headers / block / mock responses
await page.route('**/api/**', async route => {
  const headers = { ...route.request().headers(), 'X-Custom': '1' };
  await route.continue({ headers });
});
```

## Cookies, Storage & Auth State

```javascript
const cookies = await context.cookies();
const storage = await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } }));
await context.storageState({ path: '/tmp/auth.json' });
const authed = await browser.newContext({ storageState: '/tmp/auth.json', ignoreHTTPSErrors: true });
```

## Dialogs, Popups, Downloads & Frames

```javascript
page.on('dialog', async d => { console.log(d.type(), d.message()); await d.accept(); });
const [popup] = await Promise.all([page.waitForEvent('popup'), page.click('a[target="_blank"]')]);
const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#download')]);
await dl.saveAs('/tmp/' + dl.suggestedFilename());
const frame = page.frameLocator('iframe#app');
await frame.getByRole('button', { name: 'Submit' }).click();
```

## File Upload, DOM Extraction & Screenshots

```javascript
await page.setInputFiles('input[type="file"]', '/path/to/file');
const links = await page.locator('a[href]').evaluateAll(els => els.map(e => e.href));
await page.screenshot({ path: '/tmp/out.png', fullPage: true });
```

## Attach to Existing CDP Endpoint

```javascript
const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
const page = browser.contexts()[0].pages()[0];
```
