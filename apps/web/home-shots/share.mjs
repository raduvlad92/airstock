// The 1200x630 link preview for the home page, from the same screenshots.
import { readFileSync } from 'node:fs';
import { chromium } from '@playwright/test';

const assets = '../worker/public/assets';
const b64 = (p) => readFileSync(`${assets}/${p}`).toString('base64');
const html = `<!doctype html><html><body style="margin:0">
<div id="card" style="width:1200px;height:630px;position:relative;overflow:hidden;background:#174a3a;color:#f3f7f4;font-family:-apple-system,system-ui,sans-serif">
  <div style="position:absolute;left:64px;top:56px;display:flex;align-items:center;gap:14px;font-weight:700;font-size:30px">
    <img src="data:image/svg+xml;base64,${b64('icon.svg')}" width="44" height="44" style="border-radius:10px">Airstock</div>
  <div style="position:absolute;left:64px;top:150px;width:470px;font-size:56px;line-height:1.04;font-weight:750;letter-spacing:-0.035em">Know what you have, where it is, and what you can still sell.</div>
  <div style="position:absolute;left:64px;bottom:56px;font-size:22px;color:#c3d6cc">Product catalog and stock for online shops</div>
  <div style="position:absolute;left:590px;top:96px;width:760px;border-radius:12px;overflow:hidden;box-shadow:0 30px 70px -20px rgba(0,0,0,.6);background:#fff">
    <div style="height:28px;background:#ebe9e4;border-bottom:1px solid #dcd9d2"></div>
    <img src="data:image/webp;base64,${b64('home/catalog-1920.webp')}" style="display:block;width:100%">
  </div>
  <div style="position:absolute;left:930px;top:250px;width:200px;padding:7px;border-radius:30px;background:#23221f;box-shadow:0 30px 60px -16px rgba(0,0,0,.7)">
    <img src="data:image/webp;base64,${b64('home/scan-600.webp')}" style="display:block;width:100%;border-radius:24px">
  </div>
</div></body></html>`;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
await page.setContent(html);
await page.waitForTimeout(300);
await page.locator('#card').screenshot({ path: `${assets}/home/share.png` });
await browser.close();
console.log('share written');
