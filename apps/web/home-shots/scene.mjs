// Renders a fake camera feed (MJPEG) of a mug with a barcode sticker, for the phone scan screenshot.
// Usage (from apps/web): node home-shots/scene.mjs [outDir]
import { writeFileSync } from 'node:fs';
import { chromium } from '@playwright/test';
import bwipjs from 'bwip-js';

const out = process.argv[2] ?? 'home-shots/out';
const code = '2000000040219';
const barcode = bwipjs.toSVG({
  bcid: 'ean13',
  text: code,
  scale: 3,
  height: 22,
  includetext: true,
  textxalign: 'center',
});

const html = `<!doctype html><html><body style="margin:0">
<div id="scene" style="width:1280px;height:960px;position:relative;overflow:hidden;
  background: radial-gradient(ellipse at 50% 35%, #efe6d6 0%, #d9ccb6 55%, #b9a88d 100%);">
  <div style="position:absolute;left:0;right:0;top:640px;height:320px;background:linear-gradient(#a7865f,#8a6a46)"></div>
  <div style="position:absolute;left:0;right:0;top:632px;height:14px;background:#c4a47c"></div>
  <svg style="position:absolute;left:170px;top:170px" width="940" height="520" viewBox="0 0 940 520">
    <ellipse cx="470" cy="495" rx="380" ry="26" fill="#000" opacity=".18"/>
    <rect x="160" y="40" width="560" height="460" rx="60" fill="#8fa98b"/>
    <path d="M720 140 q190 0 190 170 q0 170 -190 170" fill="none" stroke="#8fa98b" stroke-width="64"/>
    <ellipse cx="440" cy="42" rx="280" ry="34" fill="#000" opacity=".16"/>
    <rect x="160" y="40" width="140" height="460" rx="50" fill="#fff" opacity=".12"/>
  </svg>
  <div style="position:absolute;left:400px;top:330px;width:480px;padding:22px 26px 14px;background:#fbfaf6;border-radius:12px;
    box-shadow:0 6px 18px rgba(0,0,0,.18);transform:rotate(-2deg);font-family:Helvetica,Arial,sans-serif;color:#2b2a27">
    <div style="font-size:22px;font-weight:700;margin-bottom:6px">Stoneware mug · Sage</div>
    <div style="display:flex;justify-content:center">${barcode.replace('<svg ', '<svg style="width:420px;height:auto" ')}</div>
  </div>
</div></body></html>`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
await page.setContent(html);
const jpeg = await page.locator('#scene').screenshot({ type: 'jpeg', quality: 90 });
await browser.close();
writeFileSync(`${out}/scene.jpg`, jpeg);
writeFileSync(`${out}/scene.mjpeg`, Buffer.concat(Array.from({ length: 30 }, () => jpeg)));
console.log('scene written', jpeg.length);
