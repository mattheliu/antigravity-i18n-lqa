#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  analyzeLocale,
  detectAntigravityInstall,
  extractLocalesFromBinary,
  formatGithubAnnotations,
  formatJson,
  formatMarkdown,
  formatSarif,
  loadLocalesFromDir,
  loadRules,
  readAsarAppVersion,
  scanAsarHardcodedMenus,
  shouldFailGate,
} from '../src/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));

const HELP = `
agy-lqa v${pkg.version} — Lightweight i18n LQA CLI & CI Quality Gate for Google Antigravity

Usage:
  agy-lqa [options]

Input Sources (pick one; auto-detects installed Antigravity desktop app by default):
  --i18n-dir <dir>       Audit a directory of Chrome i18n JSON files (en.json, zh-CN.json, ...)
  --binary <path>        Path to Antigravity language_server binary (in-memory ZIP read)
  --asar <path>          Optional path to Electron app.asar (auto-detected with --check-asar)
  --check-asar           Also scan Electron app.asar dist/menu.js & dist/tray.js for hardcoded English
  --baseline <dir>       Optional baseline i18n directory for incremental release diff

Audit Options:
  --locale <code|all>    Target locale to audit (default: zh-CN; use "all" for all non-en locales)
  --rules <path>         Custom rules/glossary JSON to merge with built-in locale rules
  --dict <path>          Reference/community dictionary JSON or JS module (repeatable)

Output & CI Gate Options:
  --format <type>        markdown | json | github | sarif (default: markdown)
  --out <path>           Write formatted report to file (in github format, prints annotations + writes summary)
  --fail-on <level>      Exit 1 if findings reach severity: p0 | p1 | p2 | none (default: none)
  --max <n>              Max rows per severity table in Markdown (default: 40)
  -v, --version          Show CLI version
  -h, --help             Show this help message

Examples:
  agy-lqa --locale zh-CN --check-asar
  agy-lqa --i18n-dir ./i18n --locale zh-CN --format github --fail-on p0
  agy-lqa --locale zh-CN --dict ./community-a.json --dict ./community-b.js --out report.md
  agy-lqa --i18n-dir ./i18n --locale zh-CN --format sarif --out lqa.sarif
`.trim();

function loadCommunityDict(dictPath) {
  const abs = path.resolve(dictPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Reference dictionary not found: ${abs}`);
  }
  const name = path.basename(abs);
  if (abs.endsWith('.json')) {
    const raw = JSON.parse(fs.readFileSync(abs, 'utf8'));
    const entries = raw.exact && typeof raw.exact === 'object' ? raw.exact : raw;
    return { name, entries };
  }
  const require = createRequire(import.meta.url);
  const mod = require(abs);
  const entries = mod.dictionary || mod.exact || mod.default || mod;
  if (!entries || typeof entries !== 'object') {
    throw new Error(`Could not read dictionary object from ${abs}`);
  }
  return { name, entries };
}

function main() {
  const { values } = parseArgs({
    options: {
      locale: { type: 'string', default: 'zh-CN' },
      'i18n-dir': { type: 'string' },
      binary: { type: 'string' },
      asar: { type: 'string' },
      'check-asar': { type: 'boolean', default: false },
      baseline: { type: 'string' },
      rules: { type: 'string' },
      dict: { type: 'string', multiple: true, default: [] },
      format: { type: 'string', default: 'markdown' },
      out: { type: 'string' },
      'fail-on': { type: 'string', default: 'none' },
      max: { type: 'string', default: '40' },
      version: { type: 'boolean', short: 'v', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  if (values.help) {
    console.log(HELP);
    process.exit(0);
  }
  if (values.version) {
    console.log(pkg.version);
    process.exit(0);
  }

  const format = values.format.toLowerCase();
  if (!['markdown', 'json', 'github', 'sarif'].includes(format)) {
    throw new Error(`Unsupported --format "${values.format}". Use: markdown | json | github | sarif`);
  }

  // 1. Load source & target locales
  let loaded;
  let appVersion = 'unknown';
  let asarPath = values.asar || null;

  if (values['i18n-dir']) {
    loaded = loadLocalesFromDir(values['i18n-dir']);
    appVersion = path.basename(path.resolve(values['i18n-dir']));
  } else if (values.binary) {
    loaded = extractLocalesFromBinary(values.binary);
    if (asarPath) appVersion = readAsarAppVersion(asarPath) || 'unknown';
  } else {
    const detected = detectAntigravityInstall();
    if (!detected) {
      throw new Error(
        'Could not auto-detect an installed Google Antigravity desktop app. Pass --i18n-dir <dir> or --binary <path>.'
      );
    }
    loaded = extractLocalesFromBinary(detected.binaryPath);
    appVersion = detected.version;
    if (!asarPath) asarPath = detected.asarPath;
  }

  // 2. Optional baseline locales, community dicts, and ASAR menu scan
  const baselineLocales = values.baseline ? loadLocalesFromDir(values.baseline).locales : null;
  const communityDicts = (values.dict || []).map(loadCommunityDict);
  const asarMenus = values['check-asar'] || values.asar ? scanAsarHardcodedMenus(asarPath) : [];

  // 3. Determine target locale(s)
  const allNonEn = Object.keys(loaded.locales).filter((c) => c !== 'en').sort();
  const targetLocales = values.locale === 'all' ? allNonEn : [values.locale];
  const maxPerCategory = Math.max(1, Number.parseInt(values.max, 10) || 40);

  const reports = targetLocales.map((loc) =>
    analyzeLocale({
      locales: loaded.locales,
      targetLocale: loc,
      rules: loadRules(loc, values.rules || null),
      communityDicts,
      asarMenus,
      baselineLocales,
    })
  );

  // Aggregate counts across locales
  const aggregateCounts = reports.reduce(
    (acc, r) => ({
      p0: acc.p0 + r.counts.p0,
      p1: acc.p1 + r.counts.p1,
      p2: acc.p2 + r.counts.p2,
      total: acc.total + r.counts.total,
    }),
    { p0: 0, p1: 0, p2: 0, total: 0 }
  );

  // 4. Format output
  let rendered = '';
  let markdownSummary = '';

  if (reports.length === 1) {
    const r = reports[0];
    markdownSummary = formatMarkdown(r, { version: appVersion, maxPerCategory });
    if (format === 'markdown') {
      rendered = markdownSummary;
    } else if (format === 'json') {
      rendered = formatJson(r, { version: appVersion });
    } else if (format === 'sarif') {
      rendered = formatSarif(r, { toolVersion: pkg.version });
    } else if (format === 'github') {
      rendered = formatGithubAnnotations(r);
    }
  } else {
    // Multi-locale summary (when --locale all)
    const summaryLines = [
      `# Antigravity Multi-Locale i18n LQA Report (${reports.length} Locales)`,
      '',
      `- **Antigravity Version**: \`${appVersion}\``,
      `- **Aggregate Findings**: **${aggregateCounts.p0} P0** · **${aggregateCounts.p1} P1** · **${aggregateCounts.p2} P2**`,
      '',
      '| Locale | Keys | P0 | P1 | P2 | Total |',
      '| --- | ---: | ---: | ---: | ---: | ---: |',
      ...reports.map(
        (r) => `| \`${r.locale}\` | ${r.stats.targetKeys} | ${r.counts.p0} | ${r.counts.p1} | ${r.counts.p2} | ${r.counts.total} |`
      ),
      '',
    ];
    markdownSummary = summaryLines.join('\n');
    if (format === 'markdown') {
      rendered = markdownSummary;
    } else if (format === 'json') {
      rendered = JSON.stringify({ version: appVersion, generatedAt: new Date().toISOString(), counts: aggregateCounts, reports }, null, 2);
    } else if (format === 'github') {
      rendered = reports.map((r) => formatGithubAnnotations(r, { maxAnnotations: 15 })).filter(Boolean).join('\n');
    } else if (format === 'sarif') {
      const merged = {
        locale: 'all',
        findings: reports.flatMap((r) => r.findings),
      };
      rendered = formatSarif(merged, { toolVersion: pkg.version, localeFileUri: 'i18n/' });
    }
  }

  // Write to $GITHUB_STEP_SUMMARY automatically in github format
  if (format === 'github' && process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdownSummary}\n`, 'utf8');
  }

  if (values.out) {
    const outAbs = path.resolve(values.out);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, format === 'github' ? markdownSummary : rendered, 'utf8');
    if (format === 'github' && rendered) {
      console.log(rendered);
    } else {
      console.error(
        `[agy-lqa] Report written to ${outAbs} (P0=${aggregateCounts.p0}, P1=${aggregateCounts.p1}, P2=${aggregateCounts.p2})`
      );
    }
  } else if (rendered) {
    console.log(rendered);
  }

  if (shouldFailGate(aggregateCounts, values['fail-on'].toLowerCase())) {
    console.error(
      `[agy-lqa] CI quality gate FAILED (--fail-on ${values['fail-on']}): P0=${aggregateCounts.p0}, P1=${aggregateCounts.p1}, P2=${aggregateCounts.p2}`
    );
    process.exit(1);
  }
}

try {
  main();
} catch (err) {
  console.error(`[agy-lqa] Error: ${err.message}`);
  process.exit(2);
}
