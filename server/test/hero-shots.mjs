// Screenshots of the home hero's first slide at several window sizes, and where its headline
// and button land.   node test/hero-shots.mjs <base url> <out folder> <label>
import puppeteer from 'puppeteer-core';
const [BASE, OUT, LABEL] = process.argv.slice(2);
const SIZES = [[1366, 650], [1440, 780], [1536, 730], [1800, 880], [1920, 950], [2250, 1100], [1280, 900], [1024, 700], [800, 1000]];
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--no-proxy-server'] });
const page = await browser.newPage();
for (const [w, h] of SIZES) {
  await page.setViewport({ width: w, height: h, deviceScaleFactor: 1 });
  await page.goto(BASE + '/', { waitUntil: 'networkidle2' });
  await new Promise((r) => setTimeout(r, 500));
  const m = await page.evaluate(() => {
    const media = document.querySelector('.hero__slide .hero__media').getBoundingClientRect();
    const img = document.querySelector('.hero__slide .hero__media img');
    const cta = document.querySelector('.hero__slide .hero__cta').getBoundingClientRect();
    const artH = media.width * 9 / 16;
    const pos = getComputedStyle(img).objectPosition;
    return { box: [Math.round(media.width), Math.round(media.height)], artH: Math.round(artH), pos, cta: [Math.round(cta.left + cta.width / 2), Math.round(cta.top + cta.height / 2 - media.top)], headerBottom: Math.round(media.top), fold: innerHeight };
  });
  console.log(`${w}x${h}`, JSON.stringify(m));
  await page.screenshot({ path: `${OUT}/${LABEL}-${w}x${h}.jpg`, type: 'jpeg', quality: 70 });
}
await browser.close();
