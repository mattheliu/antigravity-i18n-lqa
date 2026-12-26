import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  analyzeLocale,
  formatGithubAnnotations,
  formatJson,
  formatMarkdown,
  formatSarif,
  loadRules,
  shouldFailGate,
} from '../src/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.join(__dirname, '..', 'bin', 'agy-lqa.mjs');

test('detects P0 placeholder, empty, ICU, code-span, and slash-command issues', () => {
  const locales = {
    en: {
      '1': { message: 'Hello $NAME$', placeholders: { NAME: { content: '$1' } } },
      '2': { message: 'Run `/theme` to switch presets.' },
      '3': { message: 'Non-empty source' },
      '4': { message: '{COUNT, plural, =1 {1 item} other {# items}}' },
    },
    'zh-CN': {
      '1': { message: '你好 $USER$', placeholders: { USER: { content: '$1' } } },
      '2': { message: '运行 `主题` 切换预设。' },
      '3': { message: '   ' },
      '4': { message: '{COUNT, plural, =1 {1 项} other {# 项}' },
    },
  };

  const report = analyzeLocale({ locales, targetLocale: 'zh-CN' });
  const ids = new Set(report.findings.map((f) => f.id));
  assert.ok(ids.has('placeholder-mismatch'));
  assert.ok(ids.has('code-span-corrupted'));
  assert.ok(ids.has('slash-command-lost'));
  assert.ok(ids.has('empty-translation'));
  assert.ok(ids.has('icu-brace-unbalanced'));
  assert.equal(report.counts.p0, 5);
  assert.equal(shouldFailGate(report.counts, 'p0'), true);
});

test('allows CLDR extra plural branches in ICU messages without placeholder false positives', () => {
  const locales = {
    en: {
      '9046682089404472502': {
        message: '{COUNT, plural, =1 {Commit # file change to $TARGET_BRANCH$} other {Commit # file changes to $TARGET_BRANCH$}}',
        placeholders: { TARGET_BRANCH: { content: '$1' } },
      },
    },
    de: {
      '9046682089404472502': {
        message: '{COUNT, plural, =1 {# Dateiänderung in $TARGET_BRANCH$ committen} one {# Dateiänderung in $TARGET_BRANCH$ committen} other {# Dateiänderungen in $TARGET_BRANCH$ committen}}',
        placeholders: { TARGET_BRANCH: { content: '$1' } },
      },
    },
  };
  const report = analyzeLocale({ locales, targetLocale: 'de' });
  assert.equal(report.counts.p0, 0);
});

test('distinguishes upstream all-locale untranslated (P0) vs single-locale miss (P1) and allowlist', () => {
  const locales = {
    en: {
      '10': { message: 'Holiday reset gift' },
      '11': { message: 'Notebook' },
      '12': { message: 'OAuth' },
      '13': { message: '$SIZE$ MB', placeholders: { SIZE: { content: '$1' } } },
    },
    'zh-CN': {
      '10': { message: 'Holiday reset gift' },
      '11': { message: 'Notebook' },
      '12': { message: 'OAuth' },
      '13': { message: '$SIZE$ MB', placeholders: { SIZE: { content: '$1' } } },
    },
    'zh-TW': {
      '10': { message: 'Holiday reset gift' },
      '11': { message: '筆記本' },
      '12': { message: 'OAuth' },
      '13': { message: '$SIZE$ MB', placeholders: { SIZE: { content: '$1' } } },
    },
    ja: {
      '10': { message: 'Holiday reset gift' },
      '11': { message: 'ノートブック' },
      '12': { message: 'OAuth' },
      '13': { message: '$SIZE$ MB', placeholders: { SIZE: { content: '$1' } } },
    },
    de: {
      '10': { message: 'Holiday reset gift' },
      '11': { message: 'Notizbuch' },
      '12': { message: 'OAuth' },
      '13': { message: '$SIZE$ MB', placeholders: { SIZE: { content: '$1' } } },
    },
  };

  const report = analyzeLocale({ locales, targetLocale: 'zh-CN', rules: loadRules('zh-CN') });
  const f10 = report.findings.find((f) => f.messageId === '10');
  const f11 = report.findings.find((f) => f.messageId === '11');
  const f12 = report.findings.find((f) => f.messageId === '12');
  const f13 = report.findings.find((f) => f.messageId === '13');

  assert.equal(f10?.id, 'untranslated-upstream');
  assert.equal(f10?.severity, 'p0');
  assert.equal(f11?.id, 'untranslated-locale');
  assert.equal(f11?.severity, 'p1');
  assert.equal(f12, undefined);
  assert.equal(f13, undefined);
});

test('detects glossary drift, pronoun drift, formatting issues, and avoids proxy false positives', () => {
  const locales = {
    en: {
      '20': { message: 'Stop Subagent' },
      '21': { message: 'Subagent status' },
      '22': { message: 'Delete Side Question' },
      '23': { message: 'Open Side Question' },
      '24': { message: 'HTTP proxy for agent requests' },
      '25': { message: 'Your setting A' },
      '26': { message: 'Your setting B' },
      '27': { message: 'Your setting C' },
      '28': { message: 'Your setting D' },
      '29': { message: 'Your setting E' },
      '30': { message: 'Your setting F' },
      '31': { message: 'Your SSH host' },
      '32': { message: 'Example (Dutch (Nederlands))' },
      '33': { message: 'Error while viewing' },
    },
    'zh-CN': {
      '20': { message: '停止子代理' },
      '21': { message: '子智能体状态' },
      '22': { message: '删除分支问题' },
      '23': { message: '打开侧边提问' },
      '24': { message: '用于智能体请求的 HTTP 代理' },
      '25': { message: '您的设置 A' },
      '26': { message: '您的设置 B' },
      '27': { message: '您的设置 C' },
      '28': { message: '您的设置 D' },
      '29': { message: '您的设置 E' },
      '30': { message: '您的设置 F' },
      '31': { message: '你的 SSH 主机' },
      '32': { message: '示例（荷兰语 (Nederlands)）' },
      '33': { message: '查看文件时出错：' },
    },
  };

  const report = analyzeLocale({ locales, targetLocale: 'zh-CN', rules: loadRules('zh-CN') });
  const byId = new Map(report.findings.map((f) => [f.id, f]));

  assert.ok(byId.has('term-subagent'));
  assert.ok(byId.has('term-side-question'));
  assert.equal(byId.has('term-agent'), false, 'HTTP 代理 should not trigger Agent->代理 false positive');
  assert.ok(byId.has('pronoun-tone-drift'));
  assert.ok(byId.has('mixed-parentheses'));
  assert.ok(byId.has('unexpected-trailing-colon'));
});

test('computes incremental baseline diff and formats Markdown, JSON, GitHub, SARIF', () => {
  const baselineLocales = {
    en: { '1': { message: 'Old untranslated' }, '2': { message: 'Removed key' } },
    'zh-CN': { '1': { message: 'Old untranslated' }, '2': { message: '已移除' } },
  };
  const currentLocales = {
    en: { '1': { message: 'Old untranslated' }, '3': { message: 'Brand new key' } },
    'zh-CN': { '1': { message: '现已翻译' }, '3': { message: 'Brand new key' } },
  };

  const report = analyzeLocale({
    locales: currentLocales,
    targetLocale: 'zh-CN',
    baselineLocales,
  });

  assert.equal(report.baselineDiff.addedKeysCount, 1);
  assert.equal(report.baselineDiff.removedKeysCount, 1);
  assert.equal(report.baselineDiff.newlyUntranslatedCount, 1);
  assert.equal(report.baselineDiff.fixedUntranslatedCount, 1);

  const md = formatMarkdown(report, { version: '2.44.0' });
  assert.match(md, /Incremental Release Diff/);

  const parsedJson = JSON.parse(formatJson(report, { version: '2.44.0' }));
  assert.equal(parsedJson.version, '2.44.0');

  const gh = formatGithubAnnotations(report);
  assert.match(gh, /::(error|warning|notice)/);

  const sarif = JSON.parse(formatSarif(report));
  assert.equal(sarif.version, '2.1.0');
  assert.equal(sarif.runs[0].results.length, report.findings.length);
});

test('CLI runs end-to-end on --i18n-dir and enforces --fail-on exit code', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lqa-test-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'en.json'),
      JSON.stringify({ '1': { message: 'Hello $NAME$', placeholders: { NAME: { content: '$1' } } } })
    );
    fs.writeFileSync(
      path.join(tmpDir, 'zh-CN.json'),
      JSON.stringify({ '1': { message: '你好', placeholders: {} } })
    );

    // Should exit 0 with --fail-on none
    const out = execFileSync(process.execPath, [CLI_PATH, '--i18n-dir', tmpDir, '--locale', 'zh-CN', '--format', 'json'], {
      encoding: 'utf8',
    });
    const data = JSON.parse(out);
    assert.equal(data.counts.p0, 1);

    // Should exit 1 with --fail-on p0
    let exitCode = 0;
    try {
      execFileSync(
        process.execPath,
        [CLI_PATH, '--i18n-dir', tmpDir, '--locale', 'zh-CN', '--format', 'github', '--fail-on', 'p0'],
        { encoding: 'utf8', stdio: 'pipe' }
      );
    } catch (err) {
      exitCode = err.status;
      assert.match(err.stdout, /::error title=\[P0\]\[zh-CN\] placeholder-mismatch::/);
    }
    assert.equal(exitCode, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
