// The home page at 1440 and 390 px, light and dark: full-page shots, sideways overflow, errors.
// Usage (from apps/web): node home-shots/check.mjs <port> [outDir]
import { chromium } from '@playwright/test';

const base = `http://localhost:${process.argv[2] ?? '4391'}`;
const out = process.argv[3] ?? 'home-shots/out';
const browser = await chromium.launch();
const specs = [
  { name: 'home-1440', w: 1440, h: 900, scale: 1 },
  { name: 'home-390', w: 390, h: 844, scale: 2 },
  { name: 'home-1440-dark', w: 1440, h: 900, scale: 1, dark: true },
];
for (const s of specs) {
  if (process.env.ONLY && !process.env.ONLY.split(',').includes(s.name)) continue;
  const ctx = await browser.newContext({
    viewport: { width: s.w, height: s.h },
    deviceScaleFactor: s.scale,
    colorScheme: s.dark ? 'dark' : 'light',
    reducedMotion: 'reduce',
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('requestfailed', (r) => errors.push(`failed ${r.url()}`));
  page.on('response', (r) => r.status() >= 400 && errors.push(`${r.status()} ${r.url()}`));
  await page.goto(`${base}/`);
  await page.waitForLoadState('networkidle');
  await page.screenshot({ path: `${out}/${s.name}.png`, fullPage: true });
  await page.screenshot({ path: `${out}/${s.name}-fold.png` });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  console.log(s.name, 'overflow', overflow, 'errors', errors);
  await ctx.close();
}
await browser.close();
