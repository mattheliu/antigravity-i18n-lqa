# antigravity-i18n-lqa

[![CI](https://github.com/mattheliu/antigravity-i18n-lqa/actions/workflows/ci.yml/badge.svg)](https://github.com/mattheliu/antigravity-i18n-lqa/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Node.js >= 18](https://img.shields.io/badge/Node.js-%3E%3D%2018-blue.svg)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-brightgreen.svg)](package.json)

**Zero-dependency CLI & GitHub Action CI quality gate for Google Antigravity's 30-language Chrome `i18n` localization catalogs.**  
**零依赖的 Google Antigravity 30 语种官方多语言 LQA 质检 CLI 与 GitHub Actions CI 质量门禁工具。**

---

## Why This Exists / 为什么做这个工具

Google Antigravity Desktop (`v2.43.1+`) ships with 30 official languages (`7,577` Chrome `i18n` messages per locale). Now that third-party desktop patching is retiring, the highest-leverage open-source contribution is **automated localization QA (LQA)** — catching upstream extraction misses, placeholder breakages, terminology drift, and regressions across all 30 locales before or right after each release.

- **Zero dependencies**: Runs directly on Node.js 18+ built-ins (`zlib`, `fs`, `util.parseArgs`) — no `npm install` needed.
- **Compliance-first**: Never redistributes proprietary binaries or full locale files. Audits either a plain `--i18n-dir` in CI or reads an installed local Antigravity `language_server` strictly in memory.
- **CI-native**: Supports `markdown`, `json`, `github` (`::error` / `::warning` annotations + `$GITHUB_STEP_SUMMARY`), and `sarif` (SARIF 2.1.0 for GitHub Code Scanning) with strict `--fail-on p0|p1|p2|none` exit codes.

---

## Real Audit Highlights (`Antigravity v2.43.1`)

Running `agy-lqa` against the official `v2.43.1` desktop release immediately surfaced actionable, zero-false-positive findings (verified against bundled UI source context):

- **[`reports/v2.43.1-zh-CN.md`](./reports/v2.43.1-zh-CN.md)** — Full `zh-CN` LQA report (`25 P0 · 12 P1 · 42 P2`)
- **[`reports/v2.43.1-all-locales.md`](./reports/v2.43.1-all-locales.md)** — 29 non-English locales health matrix

| Severity | Finding | Scope |
| --- | --- | --- |
| **P0** | **25 user-facing strings untranslated across 29/29 non-English locales** (Holiday quota reset banner + `Got it`/`Learn more`, PDF viewer loading/error + `Retry`, `{COUNT, plural, =1 {1 result} other {# results}}`, local-only code search notice, org billing notice, Default Plugins settings) | All 29 locales |
| **P1** | **5 hardcoded English labels in Electron `dist/menu.js`** (`Zoom In`, `New Window`, `Docs`, `Connect to WSL`, `Reopen Locally`) | Desktop menu |
| **P1** | **3 `zh-CN`-only untranslated strings** (`Workforce Identity Federation URL`, `Notebook`, `Drive` — already translated in `zh-TW`/`ja`/`ko`) | `zh-CN` |
| **P1** | **Core terminology & tone splits inside official `zh-CN`**: `Side Question` (3-way: `支线提问` 18 / `侧边提问` 17 / `分支问题` 4), `Orchestrator` (7 `Orchestrator` vs 6 `编排器`), `Subagent` (54 `子智能体` vs 7 `子代理`), `Agent` (232 `智能体` vs 2 `代理`), `Sandbox` (18 `沙箱` vs 4 `沙盒`), `Skill` (52 `Skill`/`skill` vs 2 `技能`), pronoun drift (403 `您` vs 2 `你`) | `zh-CN` |
| **P0** | **0 structural corruptions** (`$VAR$` placeholders, ICU braces, backtick code spans, and `/slash-commands` are 100% intact) | Verified |

---

## Quick Start (CLI)

Requires **Node.js >= 18**.

```bash
# 1. Auto-detect installed Antigravity Desktop (macOS / Windows / Linux) & audit zh-CN + Electron menus
node bin/agy-lqa.mjs --locale zh-CN --check-asar

# 2. Audit all 29 non-English locales in ~1 second
node bin/agy-lqa.mjs --locale all

# 3. Audit a Chrome i18n directory directly (ideal for CI / PR checks)
node bin/agy-lqa.mjs --i18n-dir ./i18n --locale zh-CN --format github --fail-on p0

# 4. Incremental release diff against a previous baseline directory
node bin/agy-lqa.mjs --i18n-dir ./i18n-v2.44 --baseline ./i18n-v2.43 --locale zh-CN

# 5. Cross-check against open-source community reference dictionaries (JSON or JS module)
node bin/agy-lqa.mjs --locale zh-CN \
  --dict ./cn-community-dictionary.js \
  --dict ./ace-dom-translations.json \
  --out reports/community-diff.md

# 6. Export SARIF 2.1.0 for GitHub Code Scanning
node bin/agy-lqa.mjs --i18n-dir ./i18n --locale zh-CN --format sarif --out lqa.sarif
```

---

## Use as a GitHub Actions CI Check

Drop [`action.yml`](./action.yml) straight into any repository containing Chrome `i18n/*.json` files:

```yaml
name: i18n LQA Gate

on:
  pull_request:
    paths:
      - 'i18n/**'

jobs:
  lqa:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - name: Run Antigravity i18n LQA Gate
        uses: mattheliu/antigravity-i18n-lqa@main
        with:
          i18n-dir: ./i18n
          locale: all         # or a specific locale like zh-CN, ja, ko, de
          fail-on: p0         # p0 | p1 | p2 | none
          format: github      # emits PR annotations + writes Job Summary
```

### Automated Release Watcher

This repository also ships [`.github/workflows/release-watch.yml`](./.github/workflows/release-watch.yml), which checks `https://antigravity.google/api/releases.json` daily and automatically generates fresh `v<version>` LQA reports whenever a new Antigravity Desktop release lands (cleaning up all downloaded binaries in a `trap` before finishing).

---

## Checks Performed

| Check Category | Severity | What It Catches |
| --- | :---: | --- |
| `placeholders` | **P0** | Missing keys, empty translations, `$VAR$` placeholder or `placeholders` map mismatch, unbalanced ICU `{...}` braces, translated/dropped inline `` `code` `` spans, lost `/slash-commands` |
| `untranslated` | **P0 / P1** | Cross-locale upstream misses (`>=85%` of non-English locales untranslated → **P0**) vs single-locale misses where sibling locales are translated (**P1**), with universal technical/brand allowlists (`src/rules/common.json`) |
| `terminology` | **P1 / P2** | Configurable per-locale glossary rules (discouraged synonyms & multi-variant splits) and pronoun tone consistency (`您` vs `你`) |
| `asar-menu` | **P1** | Optional scan of Electron `app.asar` (`dist/menu.js`, `dist/tray.js`) for hardcoded English menu labels |
| `consistency` | **P2** | Identical English source strings translated into 2–4 conflicting variants inside the same locale |
| `formatting` | **P2** | Mixed full-width/half-width parentheses `（...)`, half-width punctuation after CJK, unexpected trailing colons |
| `community` | **P2** | Optional unanimous consensus diffs against external community dictionaries (`--dict`) |

---

## Contributing Locale Rules (All 30 Languages Welcome!)

Want to add terminology & tone checks for `zh-TW`, `ja`, `ko`, `de`, `fr`, `es`, `pt-BR`, `ru`, `vi`, etc.?
Add a lightweight JSON rules file at `src/rules/<locale>.json` (see [`src/rules/zh-CN.json`](./src/rules/zh-CN.json) as a template) and run:

```bash
npm test
```

## License

[MIT](./LICENSE)
