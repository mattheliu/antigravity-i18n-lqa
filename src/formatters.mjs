function escMd(text) {
  return String(text ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim();
}

function truncate(text, max = 110) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * Render an executive Markdown LQA report (never dumps raw full locale catalogs).
 */
export function formatMarkdown(report, { version = 'unknown', maxPerCategory = 40 } = {}) {
  const lines = [];
  lines.push(`# Antigravity i18n LQA Report — \`${report.locale}\``);
  lines.push('');
  lines.push(`- **Antigravity Version**: \`${version}\``);
  lines.push(`- **Locale Keys**: \`${report.stats.targetKeys}\` / \`${report.stats.sourceKeys}\` source keys (cross-checked across \`${report.stats.totalNonEnLocales}\` non-English locales)`);
  lines.push(`- **Findings**: **${report.counts.p0} P0** · **${report.counts.p1} P1** · **${report.counts.p2} P2** (total: ${report.counts.total})`);
  lines.push('');

  // Summary table by category
  const catCounts = {};
  for (const f of report.findings) {
    if (!catCounts[f.category]) catCounts[f.category] = { p0: 0, p1: 0, p2: 0 };
    catCounts[f.category][f.severity]++;
  }
  lines.push('## Summary by Category');
  lines.push('');
  lines.push('| Category | P0 | P1 | P2 | Total |');
  lines.push('| --- | ---: | ---: | ---: | ---: |');
  for (const [cat, c] of Object.entries(catCounts)) {
    lines.push(`| \`${cat}\` | ${c.p0} | ${c.p1} | ${c.p2} | ${c.p0 + c.p1 + c.p2} |`);
  }
  if (Object.keys(catCounts).length === 0) {
    lines.push('| *(all clear)* | 0 | 0 | 0 | 0 |');
  }
  lines.push('');

  // Optional baseline diff section
  if (report.baselineDiff) {
    const b = report.baselineDiff;
    lines.push('## Incremental Release Diff (vs Baseline)');
    lines.push('');
    lines.push(`- Added keys: **+${b.addedKeysCount}** · Removed keys: **-${b.removedKeysCount}** · Changed translations: **${b.changedTranslationsCount}**`);
    lines.push(`- Newly untranslated regressions: **${b.newlyUntranslatedCount}** · Previously untranslated now fixed: **${b.fixedUntranslatedCount}**`);
    lines.push('');
  }

  // Group findings by severity
  for (const sev of ['p0', 'p1', 'p2']) {
    const items = report.findings.filter((f) => f.severity === sev);
    if (items.length === 0) continue;
    const label = sev === 'p0' ? 'P0 — Critical / Upstream Missing' : sev === 'p1' ? 'P1 — High / Terminology & Locale Gaps' : 'P2 — Medium / Formatting & Polish';
    lines.push(`## ${label} (${items.length})`);
    lines.push('');
    lines.push('| Rule | Message ID | English | Current | Note / Suggestion |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const item of items.slice(0, maxPerCategory)) {
      lines.push(
        `| \`${escMd(item.id)}\` | \`${escMd(truncate(item.messageId, 38))}\` | ${escMd(truncate(item.en, 70))} | ${escMd(truncate(item.actual, 60))} | ${escMd(truncate(item.suggestion || item.summary, 90))} |`
      );
    }
    if (items.length > maxPerCategory) {
      lines.push(`| ... | *(${items.length - maxPerCategory} more omitted; use \`--format json\` or \`--max\` to inspect all)* | | | |`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * Render clean JSON report.
 */
export function formatJson(report, { version = 'unknown' } = {}) {
  return JSON.stringify({ version, generatedAt: new Date().toISOString(), ...report }, null, 2);
}

function escapeGhCommandValue(s) {
  return String(s ?? '').replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

/**
 * Render GitHub Actions workflow annotations (`::error`, `::warning`, `::notice`).
 */
export function formatGithubAnnotations(report, { maxAnnotations = 50 } = {}) {
  const lines = [];
  const levelMap = { p0: 'error', p1: 'warning', p2: 'notice' };
  const emitted = report.findings.slice(0, maxAnnotations);
  for (const f of emitted) {
    const level = levelMap[f.severity] || 'notice';
    const title = `[${f.severity.toUpperCase()}][${f.locale}] ${f.id}`;
    const body = `ID=${f.messageId} | EN="${truncate(f.en, 80)}" | Actual="${truncate(f.actual, 60)}" | ${f.summary}`;
    lines.push(`::${level} title=${escapeGhCommandValue(title)}::${escapeGhCommandValue(body)}`);
  }
  if (report.findings.length > maxAnnotations) {
    lines.push(`::notice title=antigravity-i18n-lqa::Truncated to ${maxAnnotations} annotations out of ${report.findings.length} total findings. See job summary for details.`);
  }
  return lines.join('\n');
}

/**
 * Render SARIF 2.1.0 for GitHub Code Scanning integration.
 */
export function formatSarif(report, { toolVersion = '0.1.0', localeFileUri = null } = {}) {
  const uri = localeFileUri || `i18n/${report.locale}.json`;
  const levelMap = { p0: 'error', p1: 'warning', p2: 'note' };
  const rulesMap = new Map();
  for (const f of report.findings) {
    if (!rulesMap.has(f.id)) {
      rulesMap.set(f.id, {
        id: f.id,
        shortDescription: { text: `${f.category}: ${f.id}` },
        defaultConfiguration: { level: levelMap[f.severity] || 'note' },
      });
    }
  }

  const sarif = {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'antigravity-i18n-lqa',
            version: toolVersion,
            informationUri: 'https://github.com/mattheliu/antigravity-i18n-lqa',
            rules: [...rulesMap.values()],
          },
        },
        results: report.findings.map((f) => ({
          ruleId: f.id,
          level: levelMap[f.severity] || 'note',
          message: {
            text: `[${f.locale}][${f.messageId}] ${f.summary} (EN: "${truncate(f.en, 80)}" | Actual: "${truncate(f.actual, 60)}" | Suggestion: "${truncate(f.suggestion, 80)}")`,
          },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri },
              },
            },
          ],
        })),
      },
    ],
  };

  return JSON.stringify(sarif, null, 2);
}
