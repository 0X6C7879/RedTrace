---
name: playwright-skill
description: "Playwright 浏览器自动化：动态页面交互、登录态、抓包与截图。"
license: MIT
allowed-tools: Bash(node:*) Read Write
---

# Playwright Browser Automation

Write focused Playwright scripts and execute via `{baseDir}/run.js`. Always run headless in unattended Workers/containers (`headless: true` or `PW_HEADLESS=true` when using `helpers.launchBrowser`, whose default is non-headless if unset). Never reinstall Playwright/browsers during evaluation.

## Execute

```bash
# File script (prefer TMPDIR unless persisting via PW_SCRIPT_DIR)
node "{baseDir}/run.js" /tmp/pw-task.js
# Short one-off inline snippet (must close browser inside snippet)
node "{baseDir}/run.js" -e "const b=await chromium.launch({headless:true});try{const p=await b.newPage();await p.goto('http://target');console.log(await p.title())}finally{await b.close()}"
```

## Minimal Pattern

```javascript
const { chromium } = require('playwright');
const targetUrl = process.env.TARGET_URL || 'http://127.0.0.1:8080';
(async () => {
  const browser = await chromium.launch({ headless: true, args: process.getuid?.() === 0 ? ['--no-sandbox'] : [] });
  try {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    page.on('response', r => r.status() >= 400 && console.log(r.status(), r.url()));
    await page.goto(targetUrl);
    console.log(await page.title(), page.url());
  } finally {
    await browser.close();
  }
})();
```

## Key Practices

- Locators (auto-wait): `getByRole()` > `getByLabel()` > `getByText()` > `getByTestId()` > CSS/XPath; wait with `locator.waitFor()` / `page.waitForURL()` instead of fixed sleeps or `networkidle`.
- Auth/state: use `context.cookies()` / `context.addCookies()` / `context.storageState()`. Env header helpers (`PW_HEADER_NAME`/`PW_HEADER_VALUE`/`PW_EXTRA_HEADERS`) strip `Cookie` to keep session state isolated per `BrowserContext`.
- Verify target state after actions; report failures and saved artifact paths explicitly.

## Helpers & Env (`require(process.env.PW_SKILL_DIR + '/lib/helpers')`)

Exports: `launchBrowser(type, opts)`, `createContext(browser, opts)`, `takeScreenshot(page, name, opts)`, `handleCookieBanner(page)`, `detectDevServers()`, `getExtraHeadersFromEnv()`.
Note: `launchBrowser()` adds `--no-sandbox` automatically as root, and requires `PW_HEADLESS=true` or `{ headless: true }` for headless execution.

Env vars: `PW_HEADLESS=true`, `PW_BROWSER` (`chromium`|`firefox`|`webkit`), `PW_CHANNEL`, `PW_EXECUTABLE_PATH`, `SLOW_MO`, `PW_HEADER_NAME`/`PW_HEADER_VALUE`, `PW_EXTRA_HEADERS` (JSON), `PW_SCRIPT_DIR`, `PW_ARTIFACT_DIR`.

Advanced patterns (route interception, dialogs, downloads, frames, CDP): see [API_REFERENCE.md](API_REFERENCE.md).
