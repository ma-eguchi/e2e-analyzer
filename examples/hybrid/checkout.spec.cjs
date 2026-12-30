const { test, expect } = require('@playwright/test');
const { runCheckout } = require('./flow.cjs');

test.use({ launchOptions: { executablePath: process.env.CHROMIUM_BIN } });
test(process.env.CASE_ID, async ({ page }) => {
  await runCheckout({
    open: () => page.goto(process.env.SHOP_URL),
    by: key => page.getByTestId(key),
    tap: loc => loc.click(),
    visible: loc => expect(loc).toBeVisible(),
  });
});
