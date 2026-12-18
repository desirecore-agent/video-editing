"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const digest = value => crypto.createHash("sha256").update(value).digest("hex");
const changed = () => Error("Runtime cache content changed; prepare a fresh verified runtime");

// Keep only fingerprints, never replacement paths or SHA values. The installation
// receipt still decides which files, links, and bytes are allowed.
function readIndex(file, context, count) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256 + 70 * count) return;
    const { keys, checksum } = JSON.parse(fs.readFileSync(file, "utf8"));
    if (Array.isArray(keys) && keys.length === count &&
        checksum === digest(context + JSON.stringify(keys))) return keys;
  } catch { /* A missing or unreadable index means a full check. */ }
}

function saveIndex(file, context, keys) {
  const temp = file + "." + crypto.randomUUID();
  let created = false;
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) return;
    const fd = fs.openSync(temp, "wx", 0o600);
    created = true;
    try {
      fs.writeFileSync(fd, JSON.stringify({ keys, checksum: digest(context + JSON.stringify(keys)) }));
    } finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
    created = false;
  } catch { /* A read-only or busy cache must not prevent a verified launch. */ }
  finally {
    if (created) try { fs.unlinkSync(temp); } catch { /* best effort */ }
  }
}

function identity(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mode, stat.nlink,
    stat.birthtimeNs, stat.mtimeNs, stat.ctimeNs].join("/");
}

function hashStableFile(file, before, buffer) {
  const fd = fs.openSync(file, "r");
  try {
    if (identity(fs.fstatSync(fd, { bigint: true })) !== before) throw changed();
    const hash = crypto.createHash("sha256");
    let count;
    while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0)
      hash.update(buffer.subarray(0, count));
    if (identity(fs.fstatSync(fd, { bigint: true })) !== before ||
        identity(fs.lstatSync(file, { bigint: true })) !== before) throw changed();
    return hash.digest("hex");
  } finally { fs.closeSync(fd); }
}

// During setup there is no receipt yet. All other scans compare the *entire*
// ordered inventory, even on a hit. Link targets are always read directly.
function scan(root, expected, browserLog, previous) {
  const files = [], keys = [];
  const verification = { hashedFiles: 0, hashedBytes: 0 };
  let buffer;
  function visit(relative) {
    for (const name of fs.readdirSync(path.join(root, relative)).sort()) {
      const p = relative ? relative + "/" + name : name;
      if (p === "receipt.json") continue;
      const file = path.join(root, p);
      const stat = fs.lstatSync(file, { bigint: true });
      if (p === browserLog) {
        if (!stat.isFile() || stat.nlink !== 1n) throw changed();
        continue;
      }
      if (stat.isDirectory()) { visit(p); continue; }
      const i = files.length, entry = expected?.[i];
      if (expected && entry?.path !== p) throw changed();
      if (stat.isSymbolicLink()) {
        files.push({ path: p, link: fs.readlinkSync(file) });
        keys.push(null);
        continue;
      }
      const size = Number(stat.size);
      if (!stat.isFile() || (expected && entry.size !== size)) throw changed();
      const before = identity(stat);
      // Ambiguous identity, coarse timestamps and shared files are never hits.
      const reusable = stat.ino !== 0n && stat.nlink === 1n && stat.ctimeNs > 0n &&
        stat.ctimeNs % 1000000n !== 0n;
      const key = reusable ? digest(p + "\0" + before) : null;
      let sha256;
      if (key && previous?.[i] === key) {
        sha256 = entry.sha256;
      } else {
        buffer ??= Buffer.allocUnsafe(1024 * 1024);
        sha256 = hashStableFile(file, before, buffer);
        verification.hashedFiles++;
        verification.hashedBytes += size;
      }
      if (expected && sha256 !== entry.sha256) throw changed();
      files.push({ path: p, size, sha256 });
      keys.push(key);
    }
  }
  visit("");
  if (expected && JSON.stringify(files) !== JSON.stringify(expected)) throw changed();
  return { files, keys, verification };
}

// Setup runs from the fixed release directory before the managed process
// receives its environment. Both paths must use the same release identity.
function releaseDigest() {
  if (process.env.DESIRECORE_APP_RELEASE_DIGEST) return process.env.DESIRECORE_APP_RELEASE_DIGEST;
  const file = path.join(__dirname, "..", "app-release.json");
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8")).releaseDigest;
    return typeof value === "string" && /^[a-f0-9]{64}$/.test(value) ? value : null;
  } catch (e) {
    return e.code === "ENOENT" ? "" : null; // standalone source or npm installation
  }
}

function verifyFiles(root, receiptText, files, browserLog, force) {
  if (!Array.isArray(files)) throw changed();
  const index = root + ".verified-v1.json";
  const release = releaseDigest();
  if (release === null) return scan(root, files, browserLog).verification;
  const context = digest(JSON.stringify([require("../package.json").version, release, receiptText]));
  const previous = force ? undefined : readIndex(index, context, files.length);
  const result = scan(root, files, browserLog, previous);
  if (!previous || result.keys.some((key, i) => key !== previous[i]))
    saveIndex(index, context, result.keys);
  return result.verification;
}

module.exports = { collectFiles: root => scan(root).files, verifyFiles };
