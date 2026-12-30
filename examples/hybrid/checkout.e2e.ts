import { test, expect } from 'e2e';
import { runCheckout } from './flow.cjs';

function controls(app, screen) {
  return {
    open: () => app.open('/'),
    by: key => screen.getByTestId(key),
    tap: loc => loc.tap(),
    visible: loc => expect(loc).toBeVisible(),
  };
}
if (process.env.BENCH_MODE === 'code') {
  test(process.env.CASE_ID!, async ({ app, screen }) => runCheckout(controls(app, screen)));
} else {
  test(process.env.CASE_ID!, async ({ app, screen, agent }) => {
    await runCheckout({
      ...controls(app, screen),
      act: goal => agent.act(goal),
      judge: claim => agent.assert(claim, { screenshot: false }),
    });
  });
}
