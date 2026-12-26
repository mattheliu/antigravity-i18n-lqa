import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUILTIN_RULES_DIR = path.join(__dirname, 'rules');

const HAS_CJK = /[\u4e00-\u9fff]/;
const PLACEHOLDER_RE = /\$[A-Za-z0-9_]+\$/g;
const BACKTICK_RE = /`([^`]+)`/g;
const SLASH_CMD_RE = /(?:^|[\s`"'(\uff08])(\/[a-z][a-z0-9_-]{1,20})\b/g;
const URL_RE = /https?:\/\/\S+/g;

/**
 * Load built-in or user-supplied ruleset JSON for a target locale.
 */
export function loadRules(locale, customRulesPath = null) {
  const base = {
    locale,
    allowUntranslatedExact: [],
    allowUntranslatedRegex: [],
    ignoreDuplicateEn: ['S', 'M', 'T', 'W', 'F'],
    glossary: [],
    pronounCheck: { enabled: false },
    communityIgnoreExact: [],
  };

  const mergeInto = (target, src) => ({
    ...target,
    ...src,
    locale: target.locale,
    allowUntranslatedExact: [...new Set([...(target.allowUntranslatedExact || []), ...(src.allowUntranslatedExact || [])])],
    allowUntranslatedRegex: [...new Set([...(target.allowUntranslatedRegex || []), ...(src.allowUntranslatedRegex || [])])],
    ignoreDuplicateEn: [...new Set([...(target.ignoreDuplicateEn || []), ...(src.ignoreDuplicateEn || [])])],
    glossary: [...(target.glossary || []), ...(src.glossary || [])],
    communityIgnoreExact: [...new Set([...(target.communityIgnoreExact || []), ...(src.communityIgnoreExact || [])])],
  });

  let merged = base;
  const commonPath = path.join(BUILTIN_RULES_DIR, 'common.json');
  if (fs.existsSync(commonPath)) {
    merged = mergeInto(merged, JSON.parse(fs.readFileSync(commonPath, 'utf8')));
  }

  const builtinPath = path.join(BUILTIN_RULES_DIR, `${locale}.json`);
  if (fs.existsSync(builtinPath)) {
    merged = mergeInto(merged, JSON.parse(fs.readFileSync(builtinPath, 'utf8')));
  }

  if (customRulesPath) {
    const abs = path.resolve(customRulesPath);
    merged = mergeInto(merged, JSON.parse(fs.readFileSync(abs, 'utf8')));
  }

  return merged;
}

function countMap(items) {
  const m = new Map();
  for (const item of items) m.set(item, (m.get(item) || 0) + 1);
  return m;
}

function mapsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (b.get(k) !== v) return false;
  }
  return true;
}

function checkBraceBalance(str) {
  let depth = 0;
  for (const ch of str) {
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function isAllowedUntranslated(enMsg, rules) {
  if ((rules.allowUntranslatedExact || []).includes(enMsg)) return true;
  for (const pat of rules.allowUntranslatedRegex || []) {
    if (new RegExp(pat).test(enMsg)) return true;
  }
  const stripped = enMsg.replace(URL_RE, '').replace(PLACEHOLDER_RE, '').trim();
  const alphaWords = stripped.match(/[A-Za-z]{2,}/g) || [];
  return alphaWords.length === 0;
}

/**
 * Run all LQA checks for a single target locale against source `en` and sibling locales.
 */
export function analyzeLocale({
  locales,
  targetLocale = 'zh-CN',
  rules = null,
  communityDicts = [],
  asarMenus = [],
  baselineLocales = null,
}) {
  const en = locales.en;
  const target = locales[targetLocale];
  if (!en) throw new Error('Missing source locale "en".');
  if (!target) {
    const avail = Object.keys(locales).filter((k) => k !== 'en').sort().join(', ');
    throw new Error(`Target locale "${targetLocale}" not found. Available: ${avail}`);
  }

  const effectiveRules = rules || loadRules(targetLocale);
  const otherLocaleCodes = Object.keys(locales).filter((k) => k !== 'en');
  const totalNonEnLocales = otherLocaleCodes.length;
  const isCjkTarget = /^(zh|ja|ko)/i.test(targetLocale);
  const findings = [];

  // Key parity check
  const enKeys = Object.keys(en);
  const targetKeySet = new Set(Object.keys(target));
  let missingKeys = 0;
  let extraKeys = 0;
  for (const k of enKeys) {
    if (!targetKeySet.has(k)) {
      missingKeys++;
      findings.push({
        id: 'missing-key',
        severity: 'p0',
        category: 'placeholders',
        locale: targetLocale,
        messageId: k,
        en: en[k]?.message ?? '',
        actual: '',
        summary: `Key ${k} exists in en.json but is missing in ${targetLocale}.json`,
        suggestion: 'Add missing translation entry.',
      });
    }
  }
  for (const k of targetKeySet) {
    if (!(k in en)) extraKeys++;
  }

  // 1. Per-string structural, untranslated, and formatting checks
  const enToTargetMap = new Map();
  let pronounPreferredCount = 0;
  const pronounDiscouragedHits = [];

  for (const k of enKeys) {
    if (!targetKeySet.has(k)) continue;
    const enObj = en[k] || {};
    const tgtObj = target[k] || {};
    const enMsg = String(enObj.message ?? '');
    const tgtMsg = String(tgtObj.message ?? '');

    // Track duplicate English -> multiple translations
    if (!enToTargetMap.has(enMsg)) enToTargetMap.set(enMsg, new Map());
    const variantsMap = enToTargetMap.get(enMsg);
    if (!variantsMap.has(tgtMsg)) variantsMap.set(tgtMsg, []);
    variantsMap.get(tgtMsg).push(k);

    // 1a. Empty message
    if (enMsg.trim() && !tgtMsg.trim()) {
      findings.push({
        id: 'empty-translation',
        severity: 'p0',
        category: 'placeholders',
        locale: targetLocale,
        messageId: k,
        en: enMsg,
        actual: tgtMsg,
        summary: 'Translation message is empty while English source is non-empty.',
        suggestion: 'Provide a valid localized string.',
      });
      continue;
    }

    // 1b. Placeholder $VAR$ parity & placeholder dict keys
    // For ICU plural/select messages, CLDR locales legitimately have different branch counts
    // (e.g. de/ru add `one`/`few`/`many` branches), so compare unique placeholder sets.
    const isIcuBranchMsg = /\{[A-Za-z0-9_]+\s*,\s*(plural|select|selectordinal)\s*,/i.test(enMsg);
    const enPhList = enMsg.match(PLACEHOLDER_RE) || [];
    const tgtPhList = tgtMsg.match(PLACEHOLDER_RE) || [];
    const enPhs = countMap(enPhList);
    const tgtPhs = countMap(tgtPhList);
    const phMatch = isIcuBranchMsg
      ? [...enPhs.keys()].sort().join(',') === [...tgtPhs.keys()].sort().join(',')
      : mapsEqual(enPhs, tgtPhs);
    const enDictKeys = Object.keys(enObj.placeholders || {}).sort().join(',');
    const tgtDictKeys = Object.keys(tgtObj.placeholders || {}).sort().join(',');
    if (!phMatch || enDictKeys !== tgtDictKeys) {
      findings.push({
        id: 'placeholder-mismatch',
        severity: 'p0',
        category: 'placeholders',
        locale: targetLocale,
        messageId: k,
        en: enMsg,
        actual: tgtMsg,
        summary: 'Placeholder tokens or placeholder map keys do not match English source.',
        suggestion: `Expected placeholders: ${[...enPhs.keys()].join(', ') || '(none)'}`,
      });
    }

    // 1c. ICU brace balance
    if ((enMsg.includes('{') || tgtMsg.includes('{')) && checkBraceBalance(enMsg) && !checkBraceBalance(tgtMsg)) {
      findings.push({
        id: 'icu-brace-unbalanced',
        severity: 'p0',
        category: 'placeholders',
        locale: targetLocale,
        messageId: k,
        en: enMsg,
        actual: tgtMsg,
        summary: 'Unbalanced curly braces in ICU message.',
        suggestion: 'Ensure every "{" has a matching "}".',
      });
    }

    // 1d. Backtick inline code spans accidentally translated or dropped
    const enBt = [...enMsg.matchAll(BACKTICK_RE)].map((m) => m[1]);
    const tgtBt = [...tgtMsg.matchAll(BACKTICK_RE)].map((m) => m[1]);
    if (enBt.length > 0 && (enBt.length !== tgtBt.length || (isCjkTarget && tgtBt.some((x) => HAS_CJK.test(x))))) {
      findings.push({
        id: 'code-span-corrupted',
        severity: 'p0',
        category: 'placeholders',
        locale: targetLocale,
        messageId: k,
        en: enMsg,
        actual: tgtMsg,
        summary: 'Inline backtick code span was altered or translated.',
        suggestion: `Preserve exact code spans: ${enBt.map((x) => `\`${x}\``).join(', ')}`,
      });
    }

    // 1e. Slash command preservation
    const enCmds = [...enMsg.matchAll(SLASH_CMD_RE)].map((m) => m[1]);
    if (enCmds.length > 0) {
      const missingCmds = enCmds.filter((c) => !tgtMsg.includes(c));
      if (missingCmds.length > 0) {
        findings.push({
          id: 'slash-command-lost',
          severity: 'p0',
          category: 'placeholders',
          locale: targetLocale,
          messageId: k,
          en: enMsg,
          actual: tgtMsg,
          summary: `Slash command(s) missing in translation: ${missingCmds.join(', ')}`,
          suggestion: `Keep command literal(s): ${missingCmds.join(', ')}`,
        });
      }
    }

    // 1f. Untranslated detection with cross-locale signal
    if (tgtMsg === enMsg && !isAllowedUntranslated(enMsg, effectiveRules)) {
      let untranslatedLocalesCount = 0;
      for (const code of otherLocaleCodes) {
        if (locales[code]?.[k]?.message === enMsg) untranslatedLocalesCount++;
      }
      const ratio = totalNonEnLocales > 0 ? untranslatedLocalesCount / totalNonEnLocales : 1;
      const isUpstreamAllLocaleMiss = totalNonEnLocales >= 3 && ratio >= 0.85;
      const sampleTranslations = {};
      for (const refCode of ['zh-TW', 'ja', 'ko', 'de']) {
        if (refCode !== targetLocale && locales[refCode]?.[k]?.message && locales[refCode][k].message !== enMsg) {
          sampleTranslations[refCode] = locales[refCode][k].message;
        }
      }
      const communitySuggestion = pickCommunitySuggestion(enMsg, communityDicts);

      findings.push({
        id: isUpstreamAllLocaleMiss ? 'untranslated-upstream' : 'untranslated-locale',
        severity: isUpstreamAllLocaleMiss ? 'p0' : 'p1',
        category: 'untranslated',
        locale: targetLocale,
        messageId: k,
        en: enMsg,
        actual: tgtMsg,
        summary: isUpstreamAllLocaleMiss
          ? `Untranslated across ${untranslatedLocalesCount}/${totalNonEnLocales} non-English locales (upstream extraction/cutoff miss).`
          : `Untranslated in ${targetLocale} (translated in ${totalNonEnLocales - untranslatedLocalesCount}/${totalNonEnLocales} other locales).`,
        suggestion: communitySuggestion || (Object.keys(sampleTranslations).length > 0
          ? `Translated elsewhere, e.g. ${Object.entries(sampleTranslations).map(([l, v]) => `${l}: "${v}"`).join('; ')}`
          : 'Translate into target locale.'),
        meta: {
          untranslatedLocalesCount,
          totalNonEnLocales,
          sampleTranslations,
          communitySuggestion,
        },
      });
    }

    // 1g. Formatting & punctuation checks (CJK-focused)
    if (isCjkTarget && HAS_CJK.test(tgtMsg)) {
      const cleaned = tgtMsg.replace(URL_RE, '').replace(BACKTICK_RE, '');
      if (/（[^）]*\)|\([^)]*）/.test(cleaned)) {
        findings.push({
          id: 'mixed-parentheses',
          severity: 'p2',
          category: 'formatting',
          locale: targetLocale,
          messageId: k,
          en: enMsg,
          actual: tgtMsg,
          summary: 'Mixed full-width and half-width parentheses in the same phrase.',
          suggestion: 'Use consistent parentheses style.',
        });
      }
      if (/[\u4e00-\u9fff][,?!;]/.test(cleaned)) {
        findings.push({
          id: 'halfwidth-cjk-punctuation',
          severity: 'p2',
          category: 'formatting',
          locale: targetLocale,
          messageId: k,
          en: enMsg,
          actual: tgtMsg,
          summary: 'Half-width punctuation directly follows a CJK character.',
          suggestion: 'Use full-width Chinese punctuation (，？！；).',
        });
      }
      if (!enMsg.trimEnd().endsWith(':') && /[：:]$/.test(tgtMsg.trimEnd()) && enMsg.length <= 40) {
        findings.push({
          id: 'unexpected-trailing-colon',
          severity: 'p2',
          category: 'formatting',
          locale: targetLocale,
          messageId: k,
          en: enMsg,
          actual: tgtMsg,
          summary: 'Translation adds a trailing colon not present in the English source.',
          suggestion: 'Remove trailing colon unless required by layout.',
        });
      }
    }

    // 1h. Pronoun consistency tracking (e.g., 您 vs 你)
    if (effectiveRules.pronounCheck?.enabled) {
      const { preferred, discouraged } = effectiveRules.pronounCheck;
      if (tgtMsg.includes(preferred)) pronounPreferredCount++;
      if (tgtMsg.includes(discouraged)) {
        pronounDiscouragedHits.push({ id: k, en: enMsg, actual: tgtMsg });
      }
    }
  }

  // Emit pronoun tone findings when preferred overwhelmingly dominates
  if (effectiveRules.pronounCheck?.enabled && pronounDiscouragedHits.length > 0 && pronounPreferredCount > pronounDiscouragedHits.length * 5) {
    const { preferred, discouraged, severity = 'p1', note } = effectiveRules.pronounCheck;
    for (const hit of pronounDiscouragedHits) {
      findings.push({
        id: 'pronoun-tone-drift',
        severity,
        category: 'terminology',
        locale: targetLocale,
        messageId: hit.id,
        en: hit.en,
        actual: hit.actual,
        summary: `Uses "${discouraged}" while ${pronounPreferredCount} other strings use "${preferred}". ${note || ''}`.trim(),
        suggestion: `Replace "${discouraged}" with "${preferred}" for tone consistency.`,
        meta: { preferredCount: pronounPreferredCount, discouragedCount: pronounDiscouragedHits.length },
      });
    }
  }

  // 2. Glossary / Terminology consistency checks
  const glossaryStats = [];
  for (const rule of effectiveRules.glossary || []) {
    const enRe = new RegExp(rule.enPattern, 'i');
    const excludeEnRe = rule.excludeEnPattern ? new RegExp(rule.excludeEnPattern, 'i') : null;
    const matched = [];
    for (const k of enKeys) {
      if (!targetKeySet.has(k)) continue;
      const enMsg = String(en[k]?.message ?? '');
      const tgtMsg = String(target[k]?.message ?? '');
      if (!enRe.test(enMsg)) continue;
      if (excludeEnRe && excludeEnRe.test(enMsg)) continue;
      matched.push({ id: k, en: enMsg, actual: tgtMsg });
    }

    if (rule.discouraged && rule.discouraged.length > 0) {
      const preferredCount = matched.filter((m) => (rule.preferred || []).some((p) => m.actual.includes(p))).length;
      const badHits = matched.filter((m) => {
        if ((rule.excludeZhSubstrings || []).some((ex) => m.actual.includes(ex))) return false;
        return rule.discouraged.some((d) => m.actual.includes(d));
      });
      glossaryStats.push({
        term: rule.term,
        totalMatched: matched.length,
        preferredCount,
        discouragedCount: badHits.length,
        preferred: rule.preferred,
        discouraged: rule.discouraged,
      });
      if (badHits.length > 0) {
        findings.push({
          id: rule.id || `glossary-${rule.term.toLowerCase().replace(/\s+/g, '-')}`,
          severity: rule.severity || 'p1',
          category: 'terminology',
          locale: targetLocale,
          messageId: badHits.map((h) => h.id).join(', '),
          en: rule.term,
          actual: `${badHits.length} hit(s) using ${rule.discouraged.join('/')} (vs ${preferredCount} using ${(rule.preferred || []).join('/')})`,
          summary: `${rule.term}: ${rule.note || `Unify discouraged term(s) ${rule.discouraged.join('/')}.`}`,
          suggestion: `Standardize on "${(rule.preferred || []).join(' / ')}".`,
          meta: {
            term: rule.term,
            preferredCount,
            discouragedCount: badHits.length,
            samples: badHits.slice(0, 10),
          },
        });
      }
    } else if (rule.variants && rule.variants.length >= 2) {
      const counts = {};
      const sampleIds = {};
      for (const v of rule.variants) {
        const hits = matched.filter((m) => m.actual.includes(v));
        if (hits.length > 0) {
          counts[v] = hits.length;
          sampleIds[v] = hits.slice(0, 5);
        }
      }
      const activeVariants = Object.keys(counts);
      glossaryStats.push({ term: rule.term, totalMatched: matched.length, variants: counts });
      if (activeVariants.length >= 2) {
        const distStr = activeVariants.map((v) => `${v}(${counts[v]})`).join(' vs ');
        findings.push({
          id: rule.id || `glossary-${rule.term.toLowerCase().replace(/\s+/g, '-')}`,
          severity: rule.severity || 'p1',
          category: 'terminology',
          locale: targetLocale,
          messageId: activeVariants.flatMap((v) => sampleIds[v].slice(0, 2).map((h) => h.id)).join(', '),
          en: rule.term,
          actual: distStr,
          summary: `${rule.term}: split across ${activeVariants.length} variants (${distStr}). ${rule.note || ''}`.trim(),
          suggestion: `Pick a single canonical translation among: ${activeVariants.join(' / ')}.`,
          meta: { term: rule.term, counts, sampleIds },
        });
      }
    }
  }

  // 3. Same English -> multiple distinct target translations (excluding contextual allowlist)
  const ignoreDupSet = new Set(effectiveRules.ignoreDuplicateEn || []);
  let duplicateEnSplitCount = 0;
  for (const [enMsg, variantsMap] of enToTargetMap.entries()) {
    if (variantsMap.size <= 1) continue;
    if (ignoreDupSet.has(enMsg)) continue;
    if (enMsg.length <= 2) continue;
    // Skip if one of the variants is already reported as untranslated
    const nonUntranslated = [...variantsMap.keys()].filter((v) => v !== enMsg);
    if (nonUntranslated.length <= 1) continue;

    duplicateEnSplitCount++;
    const countsObj = {};
    const sampleIds = [];
    for (const [v, ids] of variantsMap.entries()) {
      countsObj[v] = ids.length;
      sampleIds.push(ids[0]);
    }
    const totalOcc = [...variantsMap.values()].reduce((s, arr) => s + arr.length, 0);
    // Only emit P2 for high-frequency or multi-way splits to keep report crisp
    if (variantsMap.size >= 3 || totalOcc >= 4) {
      findings.push({
        id: 'duplicate-en-inconsistent',
        severity: 'p2',
        category: 'consistency',
        locale: targetLocale,
        messageId: sampleIds.slice(0, 4).join(', '),
        en: enMsg,
        actual: Object.entries(countsObj).map(([v, c]) => `${v}(${c})`).join(' / '),
        summary: `Identical English string "${enMsg}" has ${variantsMap.size} different translations in ${targetLocale}.`,
        suggestion: 'Verify whether context truly requires distinct translations; otherwise unify.',
        meta: { variants: countsObj, totalOccurrences: totalOcc },
      });
    }
  }

  // 4. Optional community dictionary consensus diff
  let communityMatches = 0;
  let communityConsensusDiffs = 0;
  if (communityDicts.length > 0) {
    const ignoreComm = new Set(effectiveRules.communityIgnoreExact || []);
    for (const k of enKeys) {
      if (!targetKeySet.has(k)) continue;
      const enMsg = String(en[k]?.message ?? '');
      const tgtMsg = String(target[k]?.message ?? '');
      if (tgtMsg === enMsg || ignoreComm.has(enMsg) || enMsg.length > 70) continue;

      const vals = communityDicts.map((d) => d.entries[enMsg]).filter(Boolean);
      if (vals.length === 0) continue;
      communityMatches++;
      // Require consensus when 2+ community dicts are supplied
      const allAgree = vals.length === communityDicts.length && vals.every((v) => v === vals[0]);
      if (!allAgree) continue;
      const consensus = vals[0];
      const norm = (s) => s.replace(/[。！？.!?…\s“”"'（）()]/g, '').replace(/您/g, '你');
      if (norm(consensus) !== norm(tgtMsg)) {
        communityConsensusDiffs++;
        findings.push({
          id: 'community-consensus-diff',
          severity: 'p2',
          category: 'community',
          locale: targetLocale,
          messageId: k,
          en: enMsg,
          actual: tgtMsg,
          summary: `Official translation differs from unanimous community consensus (${communityDicts.map((d) => d.name).join(' + ')}).`,
          suggestion: consensus,
          meta: { communityConsensus: consensus },
        });
      }
    }
  }

  // 5. Optional Electron app.asar hardcoded menu check
  for (const menuHit of asarMenus) {
    findings.push({
      id: 'asar-hardcoded-menu',
      severity: 'p1',
      category: 'asar-menu',
      locale: targetLocale,
      messageId: menuHit.file,
      en: menuHit.labels.join(', '),
      actual: `${menuHit.labels.length} hardcoded English label(s)`,
      summary: `Electron main process file ${menuHit.file} contains hardcoded English menu labels not wired to i18n.`,
      suggestion: 'Route menu labels through the desktop i18n loader.',
      meta: menuHit,
    });
  }

  // 6. Optional baseline release diff (e.g. v2.43.1 vs v2.44.0)
  let baselineDiff = null;
  if (baselineLocales && baselineLocales.en && baselineLocales[targetLocale]) {
    const baseEn = baselineLocales.en;
    const baseTgt = baselineLocales[targetLocale];
    const addedKeys = enKeys.filter((k) => !(k in baseEn));
    const removedKeys = Object.keys(baseEn).filter((k) => !(k in en));
    const newlyUntranslated = addedKeys.filter(
      (k) => target[k]?.message === en[k]?.message && !isAllowedUntranslated(en[k]?.message ?? '', effectiveRules)
    );
    const fixedUntranslated = Object.keys(baseEn).filter(
      (k) =>
        k in en &&
        baseTgt[k]?.message === baseEn[k]?.message &&
        target[k]?.message !== en[k]?.message &&
        !isAllowedUntranslated(en[k]?.message ?? '', effectiveRules)
    );
    const changedTranslations = enKeys.filter(
      (k) => k in baseTgt && baseTgt[k]?.message !== target[k]?.message
    );
    baselineDiff = {
      addedKeysCount: addedKeys.length,
      removedKeysCount: removedKeys.length,
      newlyUntranslatedCount: newlyUntranslated.length,
      fixedUntranslatedCount: fixedUntranslated.length,
      changedTranslationsCount: changedTranslations.length,
      newlyUntranslatedSample: newlyUntranslated.slice(0, 20).map((k) => ({ id: k, en: en[k]?.message })),
      fixedUntranslatedSample: fixedUntranslated.slice(0, 20).map((k) => ({ id: k, en: en[k]?.message, zh: target[k]?.message })),
    };
  }

  // Sort findings by severity (p0 -> p1 -> p2), then category, then id
  const sevRank = { p0: 0, p1: 1, p2: 2 };
  findings.sort((a, b) => sevRank[a.severity] - sevRank[b.severity] || a.category.localeCompare(b.category) || a.id.localeCompare(b.id));

  const counts = {
    p0: findings.filter((f) => f.severity === 'p0').length,
    p1: findings.filter((f) => f.severity === 'p1').length,
    p2: findings.filter((f) => f.severity === 'p2').length,
    total: findings.length,
  };

  return {
    locale: targetLocale,
    stats: {
      sourceKeys: enKeys.length,
      targetKeys: targetKeySet.size,
      missingKeys,
      extraKeys,
      totalNonEnLocales,
      duplicateEnSplitCount,
      communityMatches,
      communityConsensusDiffs,
    },
    counts,
    glossaryStats,
    baselineDiff,
    findings,
  };
}

function pickCommunitySuggestion(enMsg, communityDicts) {
  for (const d of communityDicts) {
    if (d.entries[enMsg]) return d.entries[enMsg];
  }
  return null;
}

/**
 * Determine whether findings violate the configured CI fail threshold.
 * threshold: 'p0' | 'p1' | 'p2' | 'none'
 */
export function shouldFailGate(counts, threshold = 'p0') {
  if (threshold === 'none') return false;
  if (threshold === 'p0') return counts.p0 > 0;
  if (threshold === 'p1') return counts.p0 > 0 || counts.p1 > 0;
  if (threshold === 'p2') return counts.total > 0;
  throw new Error(`Invalid --fail-on threshold "${threshold}". Expected: p0 | p1 | p2 | none`);
}
