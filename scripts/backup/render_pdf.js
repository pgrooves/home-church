#!/usr/bin/env node
// Fills a guide template and prints it to PDF, for /backup.
//
//   node scripts/backup/render_pdf.js TEMPLATE.html VALUES.json OUT.pdf [MAX_PAGES]
//
// Every {{NAME}} in the template is replaced by VALUES[NAME] (HTML allowed).
// Stops, writing nothing, if a {{NAME}} has no value, and fails if the PDF
// runs past MAX_PAGES (default 2). Uses the Playwright that is preinstalled in
// cloud sessions; on a laptop it needs `npm i -g playwright` once.

const fs = require('fs');
const path = require('path');

async function main() {
  const [tpl, valuesFile, out, maxArg] = process.argv.slice(2);
  if (!tpl || !valuesFile || !out) {
    console.error('usage: render_pdf.js TEMPLATE.html VALUES.json OUT.pdf [MAX_PAGES]');
    process.exit(1);
  }
  const max = Number(maxArg || 2);
  const values = JSON.parse(fs.readFileSync(valuesFile, 'utf8'));
  const missing = new Set();
  const html = fs.readFileSync(tpl, 'utf8').replace(/\{\{([A-Z0-9_]+)\}\}/g, (m, k) => {
    if (!(k in values)) { missing.add(k); return m; }
    return String(values[k]);
  });
  if (missing.size) {
    console.error('No value for: ' + [...missing].join(', ') + '. Nothing written.');
    process.exit(1);
  }
  const filled = out.replace(/\.pdf$/i, '') + '.filled.html';
  fs.writeFileSync(filled, html);
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.goto('file://' + path.resolve(filled));
  const pdf = await page.pdf({ path: out, format: 'Letter', preferCSSPageSize: true, printBackground: true });
  await browser.close();
  fs.unlinkSync(filled);
  const pages = (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length;
  console.log(`${out}: ${pages} page(s)`);
  if (pages > max) {
    console.error(`Longer than ${max} pages. Shorten it.`);
    process.exit(3);
  }
}

main().catch((e) => { console.error(e.message); process.exit(1); });
