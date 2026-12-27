// Uses an existing Playwright installation; no browser or dependency is downloaded.
// node tests/estimate-layout-browser.mjs --playwright <playwright-core/index.js> --browser <chromium executable>
// Add --styles-base http://127.0.0.1:3489/ to verify the installed service's stylesheets.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';

const option = name => {
  const index = process.argv.indexOf(name);
  if (index < 0) return undefined;
  assert.ok(process.argv[index + 1] && !process.argv[index + 1].startsWith('--'), `Missing value for ${name}`);
  return process.argv[index + 1];
};
const root = resolve(import.meta.dirname, '..');
const output = resolve(option('--output') || join(root, '.test-data/estimate-alignment'));
const stylesBase = option('--styles-base');
if (stylesBase) {
  const url = new URL(stylesBase);
  assert.ok(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname) && !url.username && !url.password,
    'The installed-style check accepts only a local HTTP service');
}
const { chromium } = createRequire(import.meta.url)(option('--playwright') || 'playwright-core');
const html = await readFile(join(root, 'ui/index.html'), 'utf8');
const stylesheetNames = [...html.matchAll(/<link rel="stylesheet" href="([\w.-]+\.css)"/g)].map(match => match[1]);
assert.ok(stylesheetNames.includes('workbench.css'));
const stylesheets = await Promise.all(stylesheetNames.map(async name => {
  let css;
  if (stylesBase) {
    const response = await fetch(new URL(name, stylesBase), { signal: AbortSignal.timeout(10000) });
    assert.equal(response.status, 200, `Installed stylesheet ${name}`);
    assert.match(response.headers.get('content-type') || '', /text\/css/);
    css = await response.text();
  } else css = await readFile(join(root, 'ui', name), 'utf8');
  return { name, css, sha256: createHash('sha256').update(css).digest('hex') };
}));
const groups = [
  ['direct', '直连', 'R', '标准 API', '1 份'],
  ['gateway', '网关', 'C', '标准 API', '12 份'],
  ['direct', '直连', 'R', 'Codex', '1 份'],
  ['direct', '直连', 'M', 'Claude Code', '12 份'],
  ['direct', '直连', 'G', 'Antigravity', '1200 份'],
  ['direct', '直连', 'M', '标准 API 对照', '1 份'],
];
const rows = groups.map(([route, label, api, client, count]) => `<div class="estimate-group" data-route="${route}">
  <span class="estimate-route">${label}</span><span class="estimate-api">${api}</span>
  <span class="estimate-client">${client}</span><strong class="estimate-count">${count}</strong></div>`).join('');
const cases = [], failures = [];
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ headless: true, executablePath: option('--browser') || process.env.MODEL_LAB_QA_CHROME });
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 1200 }, reducedMotion: 'reduce' });
  // This isolated rendering fixture has the real stylesheet cascade and production row markup.
  // It loads no app script, provider configuration, accounts, or network resources.
  await page.route('**/*', route => route.abort());
  await page.setContent(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <style>${stylesheets.map(sheet => sheet.css).join('\n')}</style></head><body>
    <main class="app"><aside class="setup"><section id="parameter-card" class="setup-card">
    <details id="request-plan" open><div id="client-groups">${rows}</div></details>
    </section></aside></main></body></html>`);
  for (const theme of ['light', 'dark']) for (const zoom of [1, 1.25, 1.5]) for (const width of [220, 240, 262, 263, 264, 280, 320]) {
    const measurement = await page.evaluate(({ theme, zoom, width }) => {
      document.documentElement.dataset.theme = theme;
      document.documentElement.style.zoom = zoom;
      const panel = document.getElementById('parameter-card');
      Object.assign(panel.style, { boxSizing: 'content-box', width: `${width}px`, maxWidth: 'none', flex: 'none' });
      Object.assign(panel.parentElement.style, { width: 'max-content', maxWidth: 'none', maxHeight: 'none', overflow: 'visible' });
      const box = element => {
        const rect = element.getBoundingClientRect();
        return { top: rect.top / zoom, bottom: rect.bottom / zoom, left: rect.left / zoom, right: rect.right / zoom,
          centerY: (rect.top + rect.bottom) / (2 * zoom) };
      };
      const measuredRows = [...document.querySelectorAll('.estimate-group')].map(row => {
        const bounds = box(row);
        const cells = [...row.children].map(cell => ({ text: cell.textContent, ...box(cell) }));
        const centers = cells.map(cell => cell.centerY);
        const client = row.children[2];
        const suffix = document.createRange();
        suffix.selectNodeContents(client);
        suffix.setStart(client.firstChild, client.textContent.length - 2);
        return { cells, centerSpread: Math.max(...centers) - Math.min(...centers),
          splitControlLabel: client.textContent.endsWith('对照') && suffix.getClientRects().length > 1,
          rowCenterOffset: Math.max(...centers.map(center => Math.abs(center - bounds.centerY))),
          overlapping: cells.slice(1).some((cell, index) => cell.left < cells[index].right - 0.5),
          outsideRow: cells.some(cell => cell.left < bounds.left - 0.5 || cell.right > bounds.right + 0.5),
          clientOverflow: row.children[2].scrollWidth > row.children[2].clientWidth + 1,
          gridRows: getComputedStyle(row).gridTemplateRows };
      });
      return { theme, zoom, width, contentWidth: parseFloat(getComputedStyle(panel).width), rows: measuredRows };
    }, { theme, zoom, width });
    cases.push(measurement);
    for (const [index, row] of measurement.rows.entries()) {
      if (row.centerSpread > 0.5 || row.rowCenterOffset > 0.5 || row.overlapping || row.outsideRow || row.clientOverflow || row.splitControlLabel) {
        failures.push({ theme, zoom, width, index, ...row });
      }
    }
    assert.equal(measurement.contentWidth, width, 'Exercise the actual container query width');
    if (theme === 'light' && zoom === 1.5 && width === 240) {
      await page.locator('.estimate-group').first().screenshot({ path: join(output, 'estimate-row.png') });
      await page.locator('#client-groups').screenshot({ path: join(output, 'estimate-groups.png') });
    }
  }
} finally { await browser.close(); }
const report = { at: new Date().toISOString(), source: stylesBase || root,
  stylesheets: stylesheets.map(({ name, sha256 }) => ({ name, sha256 })), toleranceCssPx: 0.5,
  caseCount: cases.length, measuredRows: cases.reduce((count, item) => count + item.rows.length, 0),
  maximumCenterSpread: Math.max(...cases.flatMap(item => item.rows.map(row => row.centerSpread))),
  maximumRowCenterOffset: Math.max(...cases.flatMap(item => item.rows.map(row => row.rowCenterOffset))),
  failureCount: failures.length, failures, cases };
await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ source: report.source, cases: report.caseCount, measuredRows: report.measuredRows,
  maximumCenterSpread: report.maximumCenterSpread, maximumRowCenterOffset: report.maximumRowCenterOffset,
  failures: failures.length, report: join(output, 'report.json') }));
assert.equal(failures.length, 0, `Estimate centers must align with each other and their row; first failure: ${JSON.stringify(failures[0])}`);
