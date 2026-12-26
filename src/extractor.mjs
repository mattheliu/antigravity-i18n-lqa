import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const ZIP_LOCAL_SIG = 0x04034b50;
const ZIP_CD_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;

/**
 * Auto-detect an installed Google Antigravity desktop app on macOS, Windows, or Linux.
 * Returns { appRoot, binaryPath, asarPath, version } or null if not found.
 */
export function detectAntigravityInstall() {
  const home = os.homedir();
  const candidates = [];

  if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Antigravity.app/Contents/Resources',
      path.join(home, 'Applications/Antigravity.app/Contents/Resources')
    );
  } else if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    candidates.push(
      path.join(localAppData, 'Programs', 'Antigravity', 'resources'),
      path.join(programFiles, 'Antigravity', 'resources')
    );
  } else {
    candidates.push(
      '/opt/Antigravity/resources',
      '/usr/lib/antigravity/resources',
      '/usr/share/antigravity/resources',
      path.join(home, '.local/share/antigravity/resources')
    );
  }

  for (const resDir of candidates) {
    if (!fs.existsSync(resDir)) continue;
    const binDir = path.join(resDir, 'bin');
    const binaryPath = findLanguageServerBinary(binDir);
    const asarPath = path.join(resDir, 'app.asar');
    if (binaryPath) {
      const version = readAsarAppVersion(asarPath) || 'unknown';
      return {
        resourcesDir: resDir,
        binaryPath,
        asarPath: fs.existsSync(asarPath) ? asarPath : null,
        version,
      };
    }
  }
  return null;
}

function findLanguageServerBinary(binDir) {
  if (!fs.existsSync(binDir)) return null;
  const direct = [
    path.join(binDir, 'language_server'),
    path.join(binDir, 'language_server.exe'),
  ];
  for (const p of direct) {
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  }
  const entries = fs.readdirSync(binDir);
  for (const name of entries) {
    if (/^language_server/i.test(name)) {
      const full = path.join(binDir, name);
      if (fs.statSync(full).isFile()) return full;
    }
  }
  return null;
}

/**
 * Load all locale JSON files from a plain directory (e.g. ./i18n/en.json, zh-CN.json).
 */
export function loadLocalesFromDir(i18nDir) {
  const abs = path.resolve(i18nDir);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    throw new Error(`i18n directory not found: ${abs}`);
  }
  const locales = {};
  for (const name of fs.readdirSync(abs).sort()) {
    if (!name.endsWith('.json')) continue;
    const localeCode = name.slice(0, -5);
    const content = fs.readFileSync(path.join(abs, name), 'utf8');
    locales[localeCode] = JSON.parse(content);
  }
  if (!locales.en) {
    throw new Error(`Source locale "en.json" not found in ${abs}`);
  }
  return { locales, source: abs, jsSources: [] };
}

/**
 * Zero-dependency extractor for the embedded ZIP inside Antigravity's language_server binary.
 * Reads i18n/*.json strictly in memory without mutating the binary or leaving temporary files.
 */
export function extractLocalesFromBinary(binaryPath, { includeJsContext = false } = {}) {
  const abs = path.resolve(binaryPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`language_server binary not found: ${abs}`);
  }
  const buf = fs.readFileSync(abs);
  const marker = Buffer.from('i18n/en.json', 'utf8');
  const markerIdx = buf.indexOf(marker);
  if (markerIdx === -1) {
    throw new Error(`Could not locate embedded i18n/en.json archive inside ${abs}`);
  }

  // Locate the ZIP End-of-Central-Directory (EOCD) record following the marker
  const eocdSigBuf = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
  let searchPos = markerIdx;
  let zipRange = null;

  while (searchPos !== -1 && searchPos < buf.length) {
    const eocd = buf.indexOf(eocdSigBuf, searchPos);
    if (eocd === -1) break;
    if (eocd + 22 <= buf.length) {
      const cdSize = buf.readUInt32LE(eocd + 12);
      const cdOffset = buf.readUInt32LE(eocd + 16);
      const commentLen = buf.readUInt16LE(eocd + 20);
      const zipStart = eocd - cdSize - cdOffset;
      if (
        zipStart >= 0 &&
        eocd + 22 + commentLen <= buf.length &&
        buf.readUInt32LE(zipStart) === ZIP_LOCAL_SIG
      ) {
        zipRange = { zipStart, cdStart: zipStart + cdOffset, cdSize };
        break;
      }
    }
    searchPos = eocd + 4;
  }

  if (!zipRange) {
    throw new Error(`Found i18n marker in ${abs}, but could not parse embedded ZIP central directory.`);
  }

  const locales = {};
  const jsSources = [];
  let offset = zipRange.cdStart;
  const cdEnd = zipRange.cdStart + zipRange.cdSize;

  while (offset + 46 <= cdEnd) {
    if (buf.readUInt32LE(offset) !== ZIP_CD_SIG) break;
    const method = buf.readUInt16LE(offset + 10);
    const compSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localHeaderRelOffset = buf.readUInt32LE(offset + 42);
    const fileName = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');

    const wantLocale = fileName.startsWith('i18n/') && fileName.endsWith('.json');
    const wantJs = includeJsContext && fileName.endsWith('.js');

    if (wantLocale || wantJs) {
      const lhAbs = zipRange.zipStart + localHeaderRelOffset;
      if (buf.readUInt32LE(lhAbs) === ZIP_LOCAL_SIG) {
        const lhNameLen = buf.readUInt16LE(lhAbs + 26);
        const lhExtraLen = buf.readUInt16LE(lhAbs + 28);
        const dataStart = lhAbs + 30 + lhNameLen + lhExtraLen;
        const compressed = buf.subarray(dataStart, dataStart + compSize);
        let raw;
        if (method === 0) {
          raw = compressed;
        } else if (method === 8) {
          raw = zlib.inflateRawSync(compressed);
        } else {
          throw new Error(`Unsupported ZIP compression method ${method} for ${fileName}`);
        }
        const text = raw.toString('utf8');
        if (wantLocale) {
          const localeCode = path.basename(fileName, '.json');
          locales[localeCode] = JSON.parse(text);
        } else if (wantJs) {
          jsSources.push({ name: fileName, content: text });
        }
      }
    }

    offset += 46 + nameLen + extraLen + commentLen;
  }

  if (!locales.en) {
    throw new Error(`Embedded ZIP in ${abs} did not contain i18n/en.json`);
  }

  return { locales, source: abs, jsSources };
}

/**
 * Read a single UTF-8 file from an Electron app.asar archive without external dependencies.
 */
export function readFileFromAsar(asarPath, relPath) {
  if (!asarPath || !fs.existsSync(asarPath)) return null;
  const fd = fs.openSync(asarPath, 'r');
  try {
    const sizeBuf = Buffer.alloc(16);
    fs.readSync(fd, sizeBuf, 0, 16, 0);
    const headerSize = sizeBuf.readUInt32LE(12);
    const dataOffset = 16 + headerSize + ((4 - (headerSize % 4)) % 4);
    const headerBuf = Buffer.alloc(headerSize);
    fs.readSync(fd, headerBuf, 0, headerSize, 16);
    const header = JSON.parse(headerBuf.toString('utf8'));
    let cur = header;
    for (const part of relPath.split('/')) {
      if (!cur || !cur.files || !cur.files[part]) return null;
      cur = cur.files[part];
    }
    if (!cur || typeof cur.size !== 'number' || cur.offset === undefined) return null;
    const out = Buffer.alloc(cur.size);
    fs.readSync(fd, out, 0, cur.size, dataOffset + Number(cur.offset));
    return out.toString('utf8');
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

export function readAsarAppVersion(asarPath) {
  const pkgRaw = readFileFromAsar(asarPath, 'package.json');
  if (!pkgRaw) return null;
  try {
    return JSON.parse(pkgRaw).version || null;
  } catch {
    return null;
  }
}

/**
 * Inspect Electron main-process menu/tray files in app.asar for hardcoded English labels.
 */
export function scanAsarHardcodedMenus(asarPath) {
  if (!asarPath || !fs.existsSync(asarPath)) return [];
  const findings = [];
  for (const relPath of ['dist/menu.js', 'dist/tray.js']) {
    const src = readFileFromAsar(asarPath, relPath);
    if (!src) continue;
    const matches = [...src.matchAll(/label:\s*['"]([^'"]+)['"]/g)];
    const labels = [...new Set(matches.map((m) => m[1]).filter((l) => /[A-Za-z]{2,}/.test(l)))];
    if (labels.length > 0) {
      findings.push({ file: relPath, labels });
    }
  }
  return findings;
}
