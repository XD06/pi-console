#!/usr/bin/env node
// Pi Console — minimal local web panel for pi's config files.
// Zero dependencies. Reads/writes only inside the pi agent directory.

import http from "node:http";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { gzip, gzipSync } from "node:zlib";
import { promisify } from "node:util";
import { spawn, spawnSync } from "node:child_process";
import { openSync, closeSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { readFile, writeFile, appendFile, mkdir, readdir, stat, rename, rm, rmdir, access } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const AGENT_DIR =
  process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const PORT = Number(process.env.PORT || 7788);
const HOST = "127.0.0.1";
const PUBLIC_DIR = path.join(import.meta.dirname, "public");
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const PID_FILE = path.join(import.meta.dirname, PORT === 7788 ? ".pi-console.pid" : `.pi-console.${PORT}.pid`);
const LOG_FILE = path.join(import.meta.dirname, PORT === 7788 ? ".pi-console.log" : `.pi-console.${PORT}.log`);
const INSTANCE_TOKEN = crypto.randomBytes(16).toString("hex");

const SKILLS_DIR = path.join(AGENT_DIR, "skills");
const DISABLED_DIR = path.join(AGENT_DIR, "skills-disabled");
const SESSIONS_DIR = path.join(AGENT_DIR, "sessions");
const AGENTS_SKILLS_DIR = path.join(os.homedir(), ".agents", "skills");
// Pi scans ~/.agents/skills automatically. This single exclusion makes startup
// quiet; individual skills are re-enabled with "+<abs path>" entries.
const AGENTS_EXCLUDE = "!**/.agents/skills/**";
const SETTINGS_FILE = path.join(AGENT_DIR, "settings.json");
const PROMPTS_DIR = path.join(AGENT_DIR, "prompts");
const CONSOLE_PREFS_FILE = path.join(AGENT_DIR, "pi-console.json");
const VALID_THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const TEMPLATE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const gzipAsync = promisify(gzip);
const SKIP_SKILL_DIRS = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  "dist",
  "build",
  "__pycache__",
  ".venv",
  "venv",
  ".next",
  ".cache",
  "target",
]);
const STATE_CACHE_TTL_MS = 15000;
let skillsCache = { key: "", at: 0, data: null };
let promptTemplatesCache = { at: 0, data: null };
let catalogFileCache = { mtimeMs: 0, size: 0, data: null };
const sessionDetailCache = new Map();
const staticAssetCache = new Map();

function invalidateStateCaches() {
  skillsCache = { key: "", at: 0, data: null };
  promptTemplatesCache = { at: 0, data: null };
}

function clearSessionDetailCache(full = null) {
  if (!full) {
    sessionDetailCache.clear();
    return;
  }
  const prefix = full + "::";
  for (const k of sessionDetailCache.keys()) {
    if (k.startsWith(prefix)) sessionDetailCache.delete(k);
  }
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

// ---------- path safety ----------

const posix = (p) => String(p).replace(/\\/g, "/");

function isUnder(child, parent) {
  let c = path.resolve(child);
  let p = path.resolve(parent);
  if (process.platform === "win32") {
    c = c.toLowerCase();
    p = p.toLowerCase();
  }
  const rel = path.relative(p, c);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function pathKey(p) {
  const res = posix(path.resolve(p));
  return process.platform === "win32" ? res.toLowerCase() : res;
}

function safePath(rel) {
  const abs = path.resolve(AGENT_DIR, rel);
  if (!isUnder(abs, AGENT_DIR)) {
    throw new Error("path escapes agent directory");
  }
  return abs;
}

function relPath(abs) {
  return path.relative(AGENT_DIR, abs).split(path.sep).join("/");
}

// ---------- file helpers ----------

async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function readText(p, fallback = "") {
  try {
    return await readFile(p, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return fallback;
    throw e;
  }
}

async function readJson(p, fallback = {}) {
  const raw = await readText(p, "");
  if (!raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${relPath(p)} is not valid JSON`);
  }
}

async function writeText(p, text) {
  await mkdir(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, text, "utf8");
    await rename(tmp, p);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

async function writeJson(p, obj) {
  await writeText(p, JSON.stringify(obj, null, 2) + "\n");
}

// ---------- frontmatter ----------

function parseFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let v = kv[2].trim();
    // YAML 块标量：">" 折叠（换行并成空格）、"|" 保留换行；-/ + 为收尾变体
    if (/^[>|][+-]?$/.test(v)) {
      const keepBreaks = v[0] === "|";
      const block = [];
      let indent = null;
      while (i + 1 < lines.length) {
        const next = lines[i + 1];
        if (!next.trim()) {
          block.push("");
          i++;
          continue;
        }
        const ind = /^(\s*)/.exec(next)[1].length;
        if (ind === 0) break;
        if (indent === null) indent = ind;
        block.push(next.slice(Math.min(ind, indent)));
        i++;
      }
      while (block.length && !block[block.length - 1].trim()) block.pop();
      v = keepBreaks
        ? block.join("\n")
        : block
            .reduce((acc, l) => {
              if (!l.trim()) acc.push("\n");
              else if (acc.length && acc[acc.length - 1] === "\n") acc.push(l);
              else acc.push((acc.length ? " " : "") + l);
              return acc;
            }, [])
            .join("");
      v = v.trim();
    } else if (
      (v.startsWith('"') && v.endsWith('"')) ||
      (v.startsWith("'") && v.endsWith("'"))
    ) {
      v = v.slice(1, -1);
    }
    meta[kv[1]] = v;
  }
  return { meta, body: text.slice(m[0].length) };
}

function buildFrontmatter(meta, body) {
  const lines = ["---"];
  for (const [k, v] of Object.entries(meta)) {
    if (v === undefined || v === null || v === "") continue;
    const needsQuote = /[:#]/.test(String(v)) || String(v).includes("\n");
    lines.push(`${k}: ${needsQuote ? JSON.stringify(String(v)) : v}`);
  }
  lines.push("---", "");
  return lines.join("\n") + body.replace(/^\r?\n/, "");
}

// ---------- skills ----------

async function scanSkills(dir, opts = {}) {
  const results = [];
  const seenDirs = new Set();
  const pushSkill = async (full) => {
    const text = await readText(full, "");
    const { meta } = parseFrontmatter(text);
    let mtime = 0;
    try {
      mtime = (await stat(full)).mtimeMs;
    } catch {}
    results.push({
      name: meta.name || path.basename(path.dirname(full)),
      description: meta.description || "",
      file: full,
      dir: path.dirname(full),
      enabled: opts.enabled !== false,
      external: !!opts.external,
      group: opts.group || "local",
      root: opts.root || null,
      rootLabel: opts.rootLabel || opts.root || null,
      mtime,
    });
  };
  // pi 扫描时会跟随符号链接（含目录链接），面板必须保持一致，否则
  // 链接进来的技能在面板里不可见、开关也覆盖不到。seenDirs 防止链接成环。
  const walk = async (d, depth) => {
    if (depth > 5) return;
    const key = pathKey(d);
    if (seenDirs.has(key)) return;
    seenDirs.add(key);
    let entries;
    try {
      entries = await readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    const tasks = [];
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (!SKIP_SKILL_DIRS.has(e.name)) tasks.push(walk(full, depth + 1));
      } else if (e.isSymbolicLink()) {
        tasks.push(
          stat(full)
            .then((st) => {
              if (st.isDirectory()) {
                if (!SKIP_SKILL_DIRS.has(e.name)) return walk(full, depth + 1);
              } else if (st.isFile() && e.name === "SKILL.md") {
                return pushSkill(full);
              }
            })
            .catch(() => {})
        );
      } else if (e.name === "SKILL.md") {
        tasks.push(pushSkill(full));
      }
    }
    if (tasks.length) await Promise.all(tasks);
  };
  if (await exists(dir)) await walk(dir, 0);
  return results;
}

function expandHome(p) {
  const s = String(p).trim();
  if (s === "~") return os.homedir();
  if (s.startsWith("~/") || s.startsWith("~\\")) return path.join(os.homedir(), s.slice(2));
  return path.resolve(AGENT_DIR, s);
}

function skillEntries(settings) {
  return Array.isArray(settings?.skills) ? settings.skills.map((s) => String(s)) : [];
}

// "+<path>" entries force-include a single skill that the blanket
// "!**/.agents/skills/**" exclusion would otherwise hide.
function enabledSkillPaths(settings) {
  const set = new Set();
  for (const entry of skillEntries(settings)) {
    const t = entry.trim();
    if (t.startsWith("+")) set.add(pathKey(expandHome(t.slice(1))));
  }
  return set;
}

async function mutateSettings(fn) {
  const settings = await readJson(SETTINGS_FILE, {});
  const list = fn(skillEntries(settings));
  const next = list.includes(AGENTS_EXCLUDE) ? list : [AGENTS_EXCLUDE, ...list];
  settings.skills = next;
  await writeJson(SETTINGS_FILE, settings);
  return next;
}

// settings.skills entries that point at a real path (not glob / +/- / ! rules)
function linkPathsFrom(settings) {
  return skillEntries(settings).filter((s) => s.trim() && !/^[!+-]/.test(s.trim()));
}

async function listSkills(settings, { force = false } = {}) {
  const cacheKey = JSON.stringify(skillEntries(settings || {}));
  if (!force && skillsCache.data && skillsCache.key === cacheKey && Date.now() - skillsCache.at < STATE_CACHE_TTL_MS) {
    return skillsCache.data;
  }

  const [local, disabled, agents] = await Promise.all([
    scanSkills(SKILLS_DIR, {
      enabled: true,
      group: "local",
      root: posix(SKILLS_DIR),
      rootLabel: "~/.pi/agent/skills",
    }),
    scanSkills(DISABLED_DIR, {
      enabled: false,
      group: "local",
      root: posix(DISABLED_DIR),
      rootLabel: "~/.pi/agent/skills-disabled",
    }),
    scanSkills(AGENTS_SKILLS_DIR, {
      enabled: true,
      group: "agents",
      external: true,
      root: posix(AGENTS_SKILLS_DIR),
      rootLabel: "~/.agents/skills",
    }),
  ]);

  const forced = enabledSkillPaths(settings || {});
  for (const s of agents) s.enabled = forced.has(pathKey(s.dir));

  // "-<dir>" exact force-excludes: the panel's way to disable one skill inside
  // a linked directory (pi applyPatterns step 4 removes it from the set).
  const disabledLinked = new Set(
    skillEntries(settings || {})
      .map((e) => String(e).trim())
      .filter((e) => e.startsWith("-"))
      .map((e) => pathKey(expandHome(e.slice(1))))
  );

  const linkedChunks = await Promise.all(
    linkPathsFrom(settings || {}).map(async (p) => {
      const abs = expandHome(p);
      const st = await stat(abs).catch(() => null);
      if (!st) {
        return [{ name: path.basename(abs), description: "（路径不存在）", file: abs, dir: abs, enabled: false, external: true, group: "linked", root: p, rootLabel: p, rootAbs: posix(abs), missing: true }];
      }
      if (st.isFile()) {
        if (path.basename(abs) !== "SKILL.md" && !abs.endsWith(".md")) return [];
        const text = await readText(abs, "");
        const { meta } = parseFrontmatter(text);
        return [{
          name: meta.name || path.basename(abs, ".md"),
          description: meta.description || "",
          file: abs,
          dir: path.dirname(abs),
          enabled: true,
          external: true,
          group: "linked",
          root: p,
          rootLabel: p,
          rootAbs: posix(abs),
        }];
      }
      const found = await scanSkills(abs, { external: true, group: "linked", root: p, rootLabel: p });
      for (const s of found) s.enabled = !disabledLinked.has(pathKey(s.dir));
      return found;
    })
  );
  const linked = linkedChunks.flat();

  const seen = new Set();
  const all = [...local, ...disabled, ...linked, ...agents].filter((s) => {
    const k = pathKey(s.file);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  const sorted = all
    .map((s) => ({
      ...s,
      rootAbs: s.rootAbs || s.root || posix(path.dirname(s.file)),
      file: s.external ? s.file : relPath(s.file),
      dir: s.external ? s.dir : relPath(s.dir),
    }))
    .sort((a, b) => (a.group === b.group ? a.name.localeCompare(b.name) : a.group.localeCompare(b.group)));
  skillsCache = { key: cacheKey, at: Date.now(), data: sorted };
  return sorted;
}

// ---------- prompt templates & console prefs ----------

async function listPromptTemplates({ force = false } = {}) {
  if (!force && promptTemplatesCache.data && Date.now() - promptTemplatesCache.at < STATE_CACHE_TTL_MS) {
    return promptTemplatesCache.data;
  }
  if (!(await exists(PROMPTS_DIR))) {
    promptTemplatesCache = { at: Date.now(), data: [] };
    return [];
  }
  let entries;
  try {
    entries = await readdir(PROMPTS_DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  const items = await Promise.all(
    entries
      .filter((e) => e.name.endsWith(".md"))
      .map(async (e) => {
        const full = path.join(PROMPTS_DIR, e.name);
        try {
          const st = await stat(full);
          if (!st.isFile()) return null;
          const raw = await readText(full, "");
          const { meta, body } = parseFrontmatter(raw);
          return {
            name: e.name.slice(0, -3),
            description: meta.description || "",
            argumentHint: meta["argument-hint"] || "",
            body,
            mtime: st.mtimeMs,
          };
        } catch {
          return null;
        }
      })
  );
  const sorted = items.filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
  promptTemplatesCache = { at: Date.now(), data: sorted };
  return sorted;
}

function sanitizeConsolePrefs(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const pinnedSeen = new Set();
  const pinnedProjects = [];
  for (const p of Array.isArray(src.pinnedProjects) ? src.pinnedProjects : []) {
    const s = String(p || "").trim();
    if (!s) continue;
    const k = pathKey(s);
    if (pinnedSeen.has(k)) continue;
    pinnedSeen.add(k);
    pinnedProjects.push(s);
    if (pinnedProjects.length >= 50) break;
  }

  const rolePresets = [];
  const usedIds = new Set();
  for (const item of Array.isArray(src.rolePresets) ? src.rolePresets : []) {
    if (!item || typeof item !== "object") continue;
    const name = String(item.name || "").trim();
    const content = String(item.content || "");
    if (!name || !content.trim()) continue;
    let id = String(item.id || "").trim() || crypto.randomBytes(6).toString("hex");
    while (usedIds.has(id)) id = crypto.randomBytes(6).toString("hex");
    usedIds.add(id);
    rolePresets.push({ id, name, content });
    if (rolePresets.length >= 50) break;
  }
  return { pinnedProjects, rolePresets };
}

async function readConsolePrefs() {
  const raw = await readJson(CONSOLE_PREFS_FILE, {});
  return sanitizeConsolePrefs(raw);
}

async function writeConsolePrefs(prefs) {
  const clean = sanitizeConsolePrefs(prefs);
  await writeJson(CONSOLE_PREFS_FILE, clean);
  return clean;
}

// ---------- state ----------

function maskSecret(v) {
  const s = String(v);
  if (s.length <= 4) return "••••";
  return "••••" + s.slice(-4);
}

function maskRecord(obj) {
  const masked = {};
  const masks = {};
  for (const [k, v] of Object.entries(obj || {})) {
    const m = maskSecret(v);
    masked[k] = m;
    masks[k] = m;
  }
  return { masked, masks };
}

function mergeMaskedRecord(nextObj, oldObj) {
  const out = {};
  for (const [k, v] of Object.entries(nextObj || {})) {
    const val = String(v ?? "");
    if (
      oldObj &&
      Object.prototype.hasOwnProperty.call(oldObj, k) &&
      (val === "" || val === maskSecret(oldObj[k]))
    ) {
      out[k] = oldObj[k];
    } else {
      out[k] = v;
    }
  }
  return out;
}

// Never send credentials to the browser. Fields are replaced by a mask and a
// presence flag; PUT merges the real value back from disk when left blank or masked.
function maskMcp(mcp) {
  const copy = structuredClone(mcp || { mcpServers: {} });
  for (const s of Object.values(copy.mcpServers || {})) {
    if (!s || typeof s !== "object") continue;
    if (s.headers && typeof s.headers === "object") {
      const { masked, masks } = maskRecord(s.headers);
      s.headers = masked;
      s._headersMask = masks;
    }
    if (s.env && typeof s.env === "object") {
      const { masked, masks } = maskRecord(s.env);
      s.env = masked;
      s._envMask = masks;
    }
  }
  return copy;
}

function maskModels(models) {
  const copy = structuredClone(models || {});
  for (const p of Object.values(copy.providers || {})) {
    if (p.apiKey) {
      p._apiKeyMask = maskSecret(p.apiKey);
      delete p.apiKey;
    }
    if (p.headers && typeof p.headers === "object") {
      p._headersMask = {};
      for (const [k, v] of Object.entries(p.headers)) {
        p._headersMask[k] = maskSecret(v);
        delete p.headers[k];
      }
    }
  }
  return copy;
}

async function getState({ force = false } = {}) {
  const settings = await readJson(path.join(AGENT_DIR, "settings.json"), {});
  const [skills, mcp, models, promptTemplates, consolePrefs] = await Promise.all([
    listSkills(settings, { force }),
    readJson(path.join(AGENT_DIR, "mcp.json"), { mcpServers: {} }),
    readJson(path.join(AGENT_DIR, "models.json"), { providers: {} }),
    listPromptTemplates({ force }),
    readConsolePrefs(),
  ]);
  const [append, system] = await Promise.all([
    readText(path.join(AGENT_DIR, "APPEND_SYSTEM.md"), ""),
    readText(path.join(AGENT_DIR, "SYSTEM.md"), ""),
  ]);
  return {
    agentDir: AGENT_DIR,
    homeDir: os.homedir(),
    agentsSkillsDir: AGENTS_SKILLS_DIR,
    skills,
    mcp: maskMcp(mcp),
    models: maskModels(models),
    settings,
    prompts: { append, system },
    promptTemplates,
    consolePrefs,
  };
}

// ---------- model catalog ----------

async function getCatalog() {
  const catalogPath = path.join(AGENT_DIR, "models-store.json");
  const st = await stat(catalogPath).catch(() => null);
  if (st && catalogFileCache.data && catalogFileCache.mtimeMs === st.mtimeMs && catalogFileCache.size === st.size) {
    return catalogFileCache.data;
  }
  const raw = await readText(catalogPath, "{}");
  let store;
  try {
    store = JSON.parse(raw);
  } catch {
    return [];
  }
  const out = [];
  for (const [provider, entry] of Object.entries(store || {})) {
    for (const m of entry?.models || []) {
      out.push({
        provider,
        id: m.id,
        name: m.name || m.id,
        api: m.api || "",
        baseUrl: m.baseUrl || "",
        contextWindow: m.contextWindow || 0,
        reasoning: !!m.reasoning,
        input: m.input || ["text"],
        maxTokens: m.maxTokens || 0,
        thinkingLevelMap: m.thinkingLevelMap || null,
      });
    }
  }
  if (st) catalogFileCache = { mtimeMs: st.mtimeMs, size: st.size, data: out };
  return out;
}

// ---------- MCP probe ----------

function timeoutAfter(ms, label) {
  let timer;
  const p = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), ms);
  });
  return { promise: p, cancel: () => clearTimeout(timer) };
}

function killTree(child) {
  try {
    if (process.platform === "win32" && child.pid) {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      child.kill("SIGKILL");
    }
  } catch {}
}

const winQuote = (a) => {
  const s = String(a);
  if (/^".*"$/.test(s)) return s;
  return /[\s&|<>^%"]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s;
};

async function probeStdio(server, timeoutMs) {
  let child;
  try {
    const isWin = process.platform === "win32";
    const cmd = isWin ? winQuote(server.command) : String(server.command);
    const args = isWin ? (server.args || []).map(winQuote) : (server.args || []).map(String);
    child = spawn(cmd, args, {
      cwd: server.cwd || AGENT_DIR,
      env: { ...process.env, ...(server.env || {}) },
      stdio: ["pipe", "pipe", "pipe"],
      shell: isWin,
    });
  } catch (e) {
    throw new Error(`无法启动 ${server.command}：${e.message}`);
  }

  const replies = new Map(); // id -> { resolve, reject }
  let nextId = 1;
  let buf = "";
  let stderr = "";
  let exited = null;

  // 子进程一旦没了就没人回包：立刻把所有在等的请求拒掉，否则只能干等超时，
  // 报错也说不清原因（pi 那边只显示 "MCP connection closed"）。
  const failAll = (message) => {
    for (const entry of replies.values()) entry.reject(new Error(message));
    replies.clear();
  };

  child.on("error", (err) => {
    exited = { error: err.message };
    failAll(`无法启动 ${server.command}：${err.message}`);
  });
  child.on("exit", (code, signal) => {
    exited = { code, signal };
    failAll(`进程已退出（code ${code}${signal ? `, ${signal}` : ""}）`);
  });
  // 子进程先死时写 stdin 会 EPIPE；不吞掉会变成未捕获异常
  child.stdin.on("error", () => {});

  child.stderr.on("data", (d) => {
    stderr += d.toString();
    if (stderr.length > 8000) stderr = stderr.slice(-8000);
  });
  child.stdout.on("data", (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id != null && replies.has(msg.id)) {
        replies.get(msg.id).resolve(msg);
        replies.delete(msg.id);
      }
    }
  });

  const call = (method, params) =>
    new Promise((resolve, reject) => {
      if (exited) {
        reject(new Error(exited.error || `进程已退出（code ${exited.code}）`));
        return;
      }
      const id = nextId++;
      const timer = timeoutAfter(timeoutMs, `${method} 超时`);
      replies.set(id, {
        resolve: (msg) => {
          timer.cancel();
          resolve(msg);
        },
        reject: (err) => {
          timer.cancel();
          reject(err);
        },
      });
      timer.promise.catch((e) => {
        const entry = replies.get(id);
        if (entry) {
          replies.delete(id);
          entry.reject(e);
        }
      });
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      } catch (e) {
        replies.delete(id);
        timer.cancel();
        reject(new Error(`写入 stdin 失败：${e.message}`));
      }
    });

  try {
    const init = await call("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "pi-console", version: "1.0" },
    });
    if (init.error) throw new Error(init.error.message || "initialize failed");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    const list = await call("tools/list", {});
    if (list.error) throw new Error(list.error.message || "tools/list failed");
    return {
      ok: true,
      serverInfo: init.result?.serverInfo || null,
      protocolVersion: init.result?.protocolVersion || null,
      tools: (list.result?.tools || []).map((t) => ({ name: t.name, description: t.description || "" })),
    };
  } catch (e) {
    // npx/npm 的真正错误（例如 "npm error Invalid Version:"）只在 stderr 里
    const hint = stderr.trim().split(/\r?\n/).filter(Boolean).slice(-6).join(" ｜ ");
    throw new Error(hint ? `${e.message}｜${hint}` : e.message);
  } finally {
    killTree(child);
  }
}

async function probeHttp(server, timeoutMs) {
  const baseHeaders = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...(server.headers || {}),
  };

  const post = async (body, extra = {}) => {
    const res = await fetch(server.url, {
      method: "POST",
      headers: { ...baseHeaders, ...extra },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
    const trimmed = text.trim();
    if (trimmed.startsWith("{")) return { json: JSON.parse(trimmed), res };
    const dataLine = trimmed.split(/\r?\n/).find((l) => l.startsWith("data:"));
    if (dataLine) return { json: JSON.parse(dataLine.slice(5).trim()), res };
    throw new Error(`无法解析响应: ${trimmed.slice(0, 120)}`);
  };

  const init = await post({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "pi-console", version: "1.0" },
    },
  });
  if (init.json.error) throw new Error(init.json.error.message || "initialize failed");

  const sessionId = init.res.headers.get("mcp-session-id");
  const extra = sessionId ? { "mcp-session-id": sessionId } : {};

  await post({ jsonrpc: "2.0", method: "notifications/initialized" }, extra).catch(() => {});
  const list = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, extra);
  if (list.json.error) throw new Error(list.json.error.message || "tools/list failed");

  return {
    ok: true,
    serverInfo: init.json.result?.serverInfo || null,
    protocolVersion: init.json.result?.protocolVersion || null,
    tools: (list.json.result?.tools || []).map((t) => ({ name: t.name, description: t.description || "" })),
  };
}

async function probeMcp(server, timeoutMs = 20000) {
  if (!server || (!server.command && !server.url)) throw new Error("需要 command 或 url");
  if (server.url) return probeHttp(server, timeoutMs);
  return probeStdio(server, timeoutMs);
}

// ---------- mcp input parsing ----------

function parseMcpInput(text) {
  const t = String(text || "").trim();
  if (!t) throw new Error("输入为空");

  if (t.startsWith("{") || t.startsWith('"')) {
    let j;
    try {
      j = JSON.parse(t);
    } catch {
      // 容忍复制时丢了外层花括号的片段，如 "mcpServers": { ... }
      try {
        j = JSON.parse(`{${t}}`);
      } catch {
        throw new Error("JSON 解析失败，请检查复制的内容是否完整");
      }
    }
    let servers;
    if (j.mcpServers) {
      servers = j.mcpServers;
    } else if (j.command || j.url) {
      servers = { server: j };
    } else {
      // {"exa": {...}} 形式：本身就是 name -> server 的映射
      const keys = Object.keys(j);
      const isMap =
        keys.length > 0 &&
        keys.every((k) => j[k] && typeof j[k] === "object" && (j[k].command || j[k].url));
      if (!isMap) throw new Error("JSON 里找不到 mcpServers");
      servers = j;
    }
    if (!Object.keys(servers).length) throw new Error("JSON 里找不到 mcpServers");
    return { servers };
  }

  const parts = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(t))) parts.push(m[1] ?? m[2] ?? m[3]);
  if (!parts.length) throw new Error("无法解析命令");
  const [command, ...args] = parts;
  return { name: null, server: { command, args } };
}

// ---------- sessions ----------

const sessionMetaCache = new Map();

function decodeSessionFolder(folder) {
  if (!folder) return "";
  let s = String(folder).replace(/^--/, "").replace(/--$/, "");
  if (/^[a-zA-Z]--/.test(s)) {
    const drive = s[0].toUpperCase();
    const rest = s.slice(3).replace(/-/g, "\\");
    return rest ? `${drive}:\\${rest}` : `${drive}:\\`;
  }
  return s.replace(/-/g, "/");
}

function normalizeCwd(rawCwd, folder) {
  let cwd = String(rawCwd || "").trim() || decodeSessionFolder(folder);
  if (!cwd) return { cwd: "(未知项目)", projectKey: "(unknown)", projectName: "未知项目" };
  if (/^[a-zA-Z]:[\\/]/.test(cwd)) {
    cwd = cwd[0].toUpperCase() + cwd.slice(1).replace(/\//g, "\\").replace(/\\+$/, "");
    if (/^[A-Z]:$/.test(cwd)) cwd += "\\";
  } else if (cwd.length > 1) {
    cwd = cwd.replace(/\/+$/, "");
  }
  const projectKey =
    process.platform === "win32" || /^[A-Z]:\\/.test(cwd)
      ? posix(cwd).toLowerCase()
      : posix(cwd);
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  let projectName;
  if (parts.length <= 1) projectName = cwd;
  else if (parts.length === 2 && /^[A-Za-z]:$/.test(parts[0])) projectName = cwd;
  else if (parts.length === 3 && /^[A-Za-z]:$/.test(parts[0]) && parts[1].toLowerCase() === "users") {
    projectName = cwd;
  } else {
    projectName = parts.slice(-2).join("/");
  }
  return { cwd, projectKey, projectName };
}

function extractTextBlocks(content) {
  if (typeof content === "string") return { text: content, images: 0, thinking: [], toolCalls: [] };
  if (!Array.isArray(content)) return { text: "", images: 0, thinking: [], toolCalls: [] };
  const texts = [];
  const thinking = [];
  const toolCalls = [];
  let images = 0;
  for (const b of content) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "text" && b.text) texts.push(String(b.text));
    else if (b.type === "thinking" && b.thinking) thinking.push(String(b.thinking));
    else if (b.type === "image") images++;
    else if (b.type === "toolCall") {
      toolCalls.push({
        id: b.id || "",
        name: b.name || "tool",
        arguments: b.arguments ?? {},
      });
    }
  }
  return { text: texts.join("\n\n"), images, thinking, toolCalls };
}

async function walkSessionFiles(dir = SESSIONS_DIR, depth = 0, out = []) {
  if (depth > 4) return out;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await walkSessionFiles(full, depth + 1, out);
    else if (e.isFile() && e.name.endsWith(".jsonl")) {
      try {
        const st = await stat(full);
        out.push({ full, mtimeMs: st.mtimeMs, size: st.size, birthtimeMs: st.birthtimeMs });
      } catch {}
    }
  }
  return out;
}

function parseSessionRaw(raw, fileInfo, includeEntries = false) {
  const rel = posix(path.relative(SESSIONS_DIR, fileInfo.full));
  const folder = path.relative(SESSIONS_DIR, path.dirname(fileInfo.full));
  let header = null;
  let sessionName = "";
  let firstUserText = "";
  let firstAssistantText = "";
  let lastTimestamp = null;
  let hasSystemPrompt = false;
  let userTurns = 0;
  let assistantTurns = 0;
  let toolCalls = 0;
  let toolResults = 0;
  let errorCount = 0;
  const models = [];
  const modelSet = new Set();
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
  const bodyChunks = [];
  const entries = includeEntries ? [] : null;

  const pushModel = (provider, modelId) => {
    if (!modelId) return;
    const label = provider ? `${provider}/${modelId}` : modelId;
    if (!modelSet.has(label)) {
      modelSet.add(label);
      models.push(label);
    }
  };

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    if (j.timestamp) lastTimestamp = j.timestamp;

    if (j.type === "session") {
      header = j;
    } else if (j.type === "session_info") {
      sessionName = typeof j.name === "string" ? j.name.trim() : "";
      if (includeEntries && j.name) {
        entries.push({
          kind: "event",
          id: j.id || "",
          timestamp: j.timestamp || null,
          eventType: "session_info",
          label: `会话命名：${j.name}`,
        });
      }
    } else if (j.type === "model_change") {
      pushModel(j.provider, j.modelId);
      if (includeEntries) {
        entries.push({
          kind: "event",
          id: j.id || "",
          timestamp: j.timestamp || null,
          eventType: "model_change",
          label: `切换模型：${j.provider ? j.provider + "/" : ""}${j.modelId || ""}`,
        });
      }
    } else if (j.type === "thinking_level_change") {
      if (includeEntries) {
        entries.push({
          kind: "event",
          id: j.id || "",
          timestamp: j.timestamp || null,
          eventType: "thinking_level_change",
          label: `思考挡位：${j.thinkingLevel || ""}`,
        });
      }
    } else if (j.type === "compaction" || j.type === "branch_summary") {
      if (includeEntries) {
        entries.push({
          kind: "event",
          id: j.id || "",
          timestamp: j.timestamp || null,
          eventType: j.type,
          label: j.summary || (j.type === "compaction" ? "上下文已压缩" : "分支摘要"),
        });
      }
    } else if (j.type === "message" && j.message) {
      const m = j.message;
      const role = m.role;
      const ts = j.timestamp || (m.timestamp ? new Date(m.timestamp).toISOString() : null);

      if (role === "system") {
        hasSystemPrompt = true;
      } else if (role === "user") {
        userTurns++;
        const parsed = extractTextBlocks(m.content);
        const text = parsed.text || (parsed.images ? `[图片 ×${parsed.images}]` : "");
        if (!firstUserText && text) firstUserText = text;
        if (parsed.text) bodyChunks.push(parsed.text);
        if (includeEntries) {
          entries.push({
            kind: "user",
            id: j.id || `u-${userTurns}`,
            timestamp: ts,
            text: parsed.text,
            images: parsed.images,
          });
        }
      } else if (role === "assistant") {
        assistantTurns++;
        pushModel(m.provider, m.model);
        const parsed = extractTextBlocks(m.content);
        toolCalls += parsed.toolCalls.length;
        if (m.stopReason === "error" || m.errorMessage) errorCount++;
        if (m.usage && typeof m.usage === "object") {
          const u = m.usage;
          const inp = Number(u.input) || 0;
          const out = Number(u.output) || 0;
          const cr = Number(u.cacheRead) || 0;
          const cw = Number(u.cacheWrite) || 0;
          const tot = Number(u.totalTokens) || inp + out + cr + cw;
          usage.input += inp;
          usage.output += out;
          usage.cacheRead += cr;
          usage.cacheWrite += cw;
          usage.totalTokens += tot;
          usage.cost += Number(u.cost?.total) || 0;
        }
        if (!firstAssistantText && parsed.text) firstAssistantText = parsed.text;
        if (parsed.text) bodyChunks.push(parsed.text);
        if (m.errorMessage) bodyChunks.push(String(m.errorMessage));
        if (includeEntries) {
          entries.push({
            kind: "assistant",
            id: j.id || `a-${assistantTurns}`,
            timestamp: ts,
            model: m.model || "",
            provider: m.provider || "",
            thinkingLevel: m.thinkingLevel || "",
            durationMs: Number(m.durationMs) || 0,
            stopReason: m.stopReason || "",
            errorMessage: m.errorMessage || "",
            usage: m.usage || null,
            thinking: parsed.thinking,
            text: parsed.text,
            toolCalls: parsed.toolCalls,
          });
        }
      } else if (role === "toolResult") {
        toolResults++;
        if (m.isError) errorCount++;
        const parsed = extractTextBlocks(m.content);
        if (includeEntries) {
          entries.push({
            kind: "toolResult",
            id: j.id || `tr-${toolResults}`,
            timestamp: ts,
            toolCallId: m.toolCallId || "",
            toolName: m.toolName || "",
            isError: !!m.isError,
            durationMs: Number(m.durationMs) || 0,
            text: parsed.text,
            images: parsed.images,
          });
        }
      }
    }
  }

  const proj = normalizeCwd(header?.cwd, folder);
  const cleanFirst = (firstUserText || firstAssistantText).replace(/\s+/g, " ").trim();
  const title = sessionName || (cleanFirst ? cleanFirst.slice(0, 72) : path.basename(fileInfo.full, ".jsonl"));
  const createdAt = header?.timestamp || new Date(fileInfo.birthtimeMs || fileInfo.mtimeMs).toISOString();
  const updatedAt = lastTimestamp || new Date(fileInfo.mtimeMs).toISOString();
  const updatedMs = Date.parse(updatedAt) || fileInfo.mtimeMs;

  const meta = {
    file: rel,
    id: header?.id || path.basename(fileInfo.full, ".jsonl"),
    title,
    sessionName: sessionName || "",
    preview: cleanFirst.slice(0, 160),
    cwd: proj.cwd,
    projectKey: proj.projectKey,
    projectName: proj.projectName,
    createdAt,
    updatedAt,
    updatedMs,
    size: fileInfo.size,
    userTurns,
    assistantTurns,
    toolCalls,
    toolResults,
    errorCount,
    models,
    usage,
    hasSystemPrompt,
  };

  if (includeEntries) return { meta, entries };

  const bodyText = bodyChunks.join("\n");
  const headerText = `${title}\n${proj.cwd}\n${models.join(" ")}`;
  return {
    meta,
    bodyText,
    bodyLower: bodyText.toLowerCase(),
    searchBlob: `${headerText}\n${bodyText}`.toLowerCase(),
  };
}

async function getSessionMeta(fileInfo) {
  const cached = sessionMetaCache.get(fileInfo.full);
  if (cached && cached.mtimeMs === fileInfo.mtimeMs && cached.size === fileInfo.size) {
    return cached.data;
  }
  const raw = await readFile(fileInfo.full, "utf8");
  const data = parseSessionRaw(raw, fileInfo, false);
  sessionMetaCache.set(fileInfo.full, {
    mtimeMs: fileInfo.mtimeMs,
    size: fileInfo.size,
    data,
  });
  return data;
}

async function renameSessionFile(relFile, rawName) {
  const full = resolveSessionFile(relFile);
  if (!(await exists(full))) throw new Error("会话文件不存在");
  const name = String(rawName ?? "").replace(/[\r\n]+/g, " ").trim();
  if (rpcManager.isActiveFile(full)) {
    await rpcManager.sendCommand({ type: "set_session_name", name });
    sessionMetaCache.delete(full);
    clearSessionDetailCache(full);
    const snap = await rpcManager.getSnapshot().catch(() => null);
    if (snap) rpcManager.broadcast("status", snap);
    return { ok: true, file: posix(path.relative(SESSIONS_DIR, full)), name };
  }
  const raw = await readText(full, "");
  const existingIds = new Set();
  let parentId = null;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line);
      if (j.id) existingIds.add(String(j.id));
      if (j.type && j.type !== "session" && j.id) parentId = String(j.id);
    } catch {}
  }
  let id = crypto.randomBytes(4).toString("hex");
  while (existingIds.has(id)) id = crypto.randomBytes(4).toString("hex");
  const entry = {
    type: "session_info",
    id,
    parentId,
    timestamp: new Date().toISOString(),
    name,
  };
  const prefix = raw.length && !raw.endsWith("\n") ? "\n" : "";
  await appendFile(full, prefix + JSON.stringify(entry) + "\n", "utf8");
  sessionMetaCache.delete(full);
  clearSessionDetailCache(full);
  return { ok: true, file: posix(path.relative(SESSIONS_DIR, full)), name };
}

// ---------- pi rpc manager (web chat) ----------

let cachedRpcCommand = null;

function resolvePiRpcCommand() {
  if (cachedRpcCommand) return cachedRpcCommand;
  if (process.platform === "win32") {
    const candidates = [];
    try {
      const w = spawnSync("where", ["pi.cmd"], { encoding: "utf8" });
      for (const l of String(w.stdout || "").split(/\r?\n/)) {
        const t = l.trim();
        if (t) candidates.push(path.dirname(t));
      }
    } catch {}
    try {
      const nr = spawnSync("npm", ["root", "-g"], { encoding: "utf8", shell: true });
      const root = String(nr.stdout || "").trim().split(/\r?\n/)[0];
      if (root) candidates.push(path.dirname(root));
    } catch {}
    for (const dir of candidates) {
      for (const sub of [
        path.join(dir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"),
        path.join(dir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js"),
      ]) {
        try {
          readFileSync(sub);
          cachedRpcCommand = { bin: process.execPath, prefixArgs: [sub] };
          return cachedRpcCommand;
        } catch {}
      }
    }
    cachedRpcCommand = { bin: "cmd.exe", prefixArgs: ["/c", "pi"] };
    return cachedRpcCommand;
  }
  cachedRpcCommand = { bin: "pi", prefixArgs: [] };
  return cachedRpcCommand;
}

class PiRpcManager {
  constructor() {
    this.child = null;
    this.cwd = "";
    this.toolPreset = "default";
    this.noMcp = false;
    this.seq = 1;
    this.pending = new Map();
    this.pendingUi = new Map();
    this.clients = new Set();
    this.isStreaming = false;
    this.sessionFile = "";
    this.stderrTail = [];
    this.startingPromise = null;
  }

  isActiveFile(full) {
    return Boolean(this.child && !this.child.killed && this.sessionFile && pathKey(this.sessionFile) === pathKey(full));
  }

  sessionRelPath() {
    if (!this.sessionFile) return "";
    return isUnder(this.sessionFile, SESSIONS_DIR) ? posix(path.relative(SESSIONS_DIR, this.sessionFile)) : "";
  }

  statusSnapshot(extra = {}) {
    return {
      running: Boolean(this.child && !this.child.killed),
      cwd: this.cwd,
      toolPreset: this.toolPreset,
      noMcp: this.noMcp,
      isStreaming: this.isStreaming,
      sessionFile: this.sessionFile,
      sessionRel: this.sessionRelPath(),
      pendingUi: [...this.pendingUi.values()],
      stderrTail: [...this.stderrTail],
      ...extra,
    };
  }

  broadcast(eventName, payload) {
    if (!this.clients.size) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of [...this.clients]) {
      if (res.writableEnded || res.destroyed) {
        clearInterval(res._pingTimer);
        this.clients.delete(res);
        continue;
      }
      try {
        res.write(frame);
      } catch {
        clearInterval(res._pingTimer);
        this.clients.delete(res);
      }
    }
  }

  closeAllSse() {
    for (const res of [...this.clients]) {
      clearInterval(res._pingTimer);
      try {
        res.end();
      } catch {}
    }
    this.clients.clear();
  }

  handleLine(line) {
    const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg.type === "response") {
      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.success) entry.resolve(msg.data ?? {});
        else entry.reject(new Error(msg.error || `RPC ${msg.command || ""} failed`));
      }
      return;
    }

    if (msg.type === "agent_start") {
      this.isStreaming = true;
    } else if (msg.type === "agent_settled") {
      this.isStreaming = false;
      sessionMetaCache.clear();
      clearSessionDetailCache();
    } else if (msg.type === "agent_end" || msg.type === "session_info_changed") {
      sessionMetaCache.clear();
      clearSessionDetailCache();
    } else if (msg.type === "extension_ui_request") {
      if (["select", "confirm", "input", "editor"].includes(msg.method) && msg.id) {
        this.pendingUi.set(msg.id, msg);
      }
    }
    this.broadcast("rpc", msg);
  }

  sendCommand(cmd, timeoutMs = 30000) {
    if (!this.child || this.child.killed || !this.child.stdin?.writable) {
      return Promise.reject(new Error("pi RPC 进程未启动"));
    }
    const id = `rpc-${this.seq++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`RPC 命令 ${cmd.type} 超时`));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child.stdin.write(JSON.stringify({ ...cmd, id }) + "\n");
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  sendUiResponse(payload) {
    if (!this.child || this.child.killed || !this.child.stdin?.writable) {
      throw new Error("pi RPC 进程未启动");
    }
    const id = String(payload?.id || "").trim();
    if (!id) throw new Error("缺少 extension_ui_response id");
    this.pendingUi.delete(id);
    const record = { type: "extension_ui_response", id };
    if ("value" in payload && payload.value !== undefined) record.value = payload.value;
    if ("confirmed" in payload && payload.confirmed !== undefined) record.confirmed = !!payload.confirmed;
    if (payload.cancelled) record.cancelled = true;
    this.child.stdin.write(JSON.stringify(record) + "\n");
    return { ok: true };
  }

  async stop() {
    const proc = this.child;
    this.child = null;
    this.isStreaming = false;
    this.sessionFile = "";
    this.pendingUi.clear();
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error("pi 后台进程已停止"));
    }
    this.pending.clear();
    if (!proc) {
      this.broadcast("status", this.statusSnapshot({ state: null, messages: [], commands: [], forkMessages: [] }));
      return;
    }
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      proc.once("exit", done);
      try {
        proc.stdin?.end();
      } catch {}
      setTimeout(() => {
        killTree(proc);
        setTimeout(done, 150);
      }, 800).unref();
    });
    this.broadcast("status", this.statusSnapshot({ state: null, messages: [], commands: [], forkMessages: [] }));
  }

  async getSnapshot() {
    if (!this.child || this.child.killed) {
      return this.statusSnapshot({ state: null, messages: [], commands: [], forkMessages: [] });
    }
    const [stateRes, msgRes, cmdRes, forkRes] = await Promise.all([
      this.sendCommand({ type: "get_state" }),
      this.sendCommand({ type: "get_messages" }),
      this.sendCommand({ type: "get_commands" }).catch(() => ({ commands: [] })),
      this.sendCommand({ type: "get_fork_messages" }).catch(() => ({ messages: [] })),
    ]);
    this.sessionFile = stateRes?.sessionFile || this.sessionFile || "";
    this.isStreaming = !!stateRes?.isStreaming;
    return this.statusSnapshot({
      state: stateRes || null,
      messages: Array.isArray(msgRes?.messages) ? msgRes.messages : [],
      commands: Array.isArray(cmdRes?.commands) ? cmdRes.commands : [],
      forkMessages: Array.isArray(forkRes?.messages) ? forkRes.messages : [],
    });
  }

  async ensureStarted(opts = {}) {
    const run = async () => this._ensureStarted(opts);
    const p = this.startingPromise ? this.startingPromise.then(run, run) : run();
    this.startingPromise = p.catch(() => {});
    return p;
  }

  async _ensureStarted(opts = {}) {
    let sessionAbs = null;
    if (opts.sessionFile) {
      sessionAbs = resolveSessionFile(opts.sessionFile);
      if (!(await exists(sessionAbs))) throw new Error("会话文件不存在");
    }

    let rawCwd = String(opts.cwd || "").trim();
    if (!rawCwd && sessionAbs) rawCwd = await readSessionCwd(sessionAbs);
    if (!rawCwd) rawCwd = this.cwd || os.homedir();
    const cwd = rawCwd === "~" || rawCwd.startsWith("~/") || rawCwd.startsWith("~\\")
      ? expandHome(rawCwd)
      : path.resolve(os.homedir(), rawCwd);
    const st = await stat(cwd).catch(() => null);
    if (!st?.isDirectory()) throw new Error(`工作目录不存在：${cwd}`);

    const toolPreset = ["default", "readonly", "notools"].includes(opts.toolPreset)
      ? opts.toolPreset
      : this.child
        ? this.toolPreset
        : "default";
    const noMcp = opts.noMcp !== undefined ? !!opts.noMcp : this.child ? this.noMcp : false;
    const modelStr = String(opts.model || "").trim();
    const thinking = String(opts.thinking || "").trim();

    const canReuse = Boolean(
      this.child &&
        !this.child.killed &&
        pathKey(this.cwd) === pathKey(cwd) &&
        this.toolPreset === toolPreset &&
        this.noMcp === noMcp
    );

    if (!canReuse) {
      await this.stop();
      const { bin, prefixArgs } = resolvePiRpcCommand();
      const rpcArgs = [...prefixArgs, "--mode", "rpc", "--agent-dir", AGENT_DIR];
      if (sessionAbs) rpcArgs.push("--session", sessionAbs);
      if (modelStr) rpcArgs.push("--model", modelStr);
      if (thinking && VALID_THINKING.has(thinking)) rpcArgs.push("--thinking", thinking);
      if (toolPreset === "readonly") rpcArgs.push("--tools", "read,grep,find,ls");
      else if (toolPreset === "notools") rpcArgs.push("--no-tools");
      if (noMcp) rpcArgs.push("--no-mcp");

      const proc = spawn(bin, rpcArgs, {
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: process.env,
      });
      this.child = proc;
      this.cwd = cwd;
      this.toolPreset = toolPreset;
      this.noMcp = noMcp;
      this.sessionFile = sessionAbs || "";
      this.isStreaming = false;
      this.stderrTail = [];
      this.pendingUi.clear();

      const dec = new StringDecoder("utf8");
      let buf = "";
      proc.stdout.on("data", (chunk) => {
        buf += dec.write(chunk);
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          this.handleLine(line);
        }
      });
      proc.stdout.on("end", () => {
        const rest = buf + dec.end();
        if (rest) this.handleLine(rest);
      });

      const errDec = new StringDecoder("utf8");
      let errBuf = "";
      proc.stderr.on("data", (chunk) => {
        errBuf += errDec.write(chunk);
        const lines = errBuf.split(/\r?\n/);
        errBuf = lines.pop() || "";
        for (const l of lines) {
          if (!l.trim()) continue;
          this.stderrTail.push(l);
          if (this.stderrTail.length > 40) this.stderrTail.shift();
        }
      });

      await new Promise((resolve, reject) => {
        let settled = false;
        proc.once("spawn", () => {
          settled = true;
          resolve();
        });
        proc.once("error", (err) => {
          if (!settled) {
            settled = true;
            this.child = null;
            reject(new Error(`启动 pi RPC 失败：${err.message}`));
          }
        });
        proc.on("exit", (code) => {
          const wasCurrent = this.child === proc;
          if (!settled) {
            settled = true;
            reject(new Error(`pi RPC 启动后立即退出 (${code ?? "?"})：${this.stderrTail.slice(-3).join(" | ")}`));
          }
          if (wasCurrent) {
            this.child = null;
            this.isStreaming = false;
            for (const [, entry] of this.pending) {
              clearTimeout(entry.timer);
              entry.reject(new Error("pi 进程意外退出"));
            }
            this.pending.clear();
            this.pendingUi.clear();
            this.broadcast("status", this.statusSnapshot({ state: null, messages: [], commands: [], forkMessages: [] }));
          }
        });
      });
    } else {
      if (sessionAbs && pathKey(this.sessionFile || "") !== pathKey(sessionAbs)) {
        const sw = await this.sendCommand({ type: "switch_session", sessionPath: sessionAbs });
        if (sw?.cancelled) throw new Error("切换会话被扩展取消");
      } else if (opts.newSession) {
        const nw = await this.sendCommand({ type: "new_session" });
        if (nw?.cancelled) throw new Error("新建会话被扩展取消");
      }
      if (modelStr) {
        const slash = modelStr.indexOf("/");
        if (slash > 0) {
          await this.sendCommand({
            type: "set_model",
            provider: modelStr.slice(0, slash),
            modelId: modelStr.slice(slash + 1),
          });
        }
      }
      if (thinking && VALID_THINKING.has(thinking)) {
        await this.sendCommand({ type: "set_thinking_level", level: thinking });
      }
    }

    const snap = await this.getSnapshot();
    this.broadcast("status", snap);
    return snap;
  }
}

const rpcManager = new PiRpcManager();

function resolveSessionFile(raw) {
  const rel = String(raw || "").trim();
  if (!rel) throw new Error("需要 file 参数");
  const full = path.resolve(SESSIONS_DIR, rel);
  if (!isUnder(full, SESSIONS_DIR) || !full.endsWith(".jsonl")) {
    throw new Error("invalid session path");
  }
  return full;
}

async function pruneEmptySessionDir(filePath) {
  const dir = path.dirname(filePath);
  if (pathKey(dir) === pathKey(SESSIONS_DIR) || !isUnder(dir, SESSIONS_DIR)) return;
  try {
    const entries = await readdir(dir);
    if (!entries.length) await rmdir(dir);
  } catch {}
}

// ---------- pi terminal launcher ----------

function psQuote(str) {
  return `'${String(str).replace(/'/g, "''")}'`;
}

function shQuote(str) {
  return `'${String(str).replace(/'/g, "'\"'\"'")}'`;
}

async function readSessionCwd(sessionAbs) {
  const raw = await readText(sessionAbs, "");
  for (const line of raw.split(/\r?\n/).slice(0, 12)) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line);
      if (j.type === "session" && typeof j.cwd === "string" && j.cwd.trim()) {
        return j.cwd.trim();
      }
    } catch {}
  }
  return "";
}

async function buildPiLaunchSpec(body) {
  const mode = String(body?.mode || "new");
  if (mode !== "new" && mode !== "resume" && mode !== "fork") {
    throw new Error("mode 必须是 new / resume / fork");
  }
  let sessionAbs = null;
  if (mode === "resume" || mode === "fork") {
    sessionAbs = resolveSessionFile(body.sessionFile);
    if (!(await exists(sessionAbs))) throw new Error("会话文件不存在");
  }

  let rawCwd = String(body?.cwd || "").trim();
  if (!rawCwd && sessionAbs) rawCwd = await readSessionCwd(sessionAbs);
  if (!rawCwd) rawCwd = os.homedir();
  const cwd = rawCwd.startsWith("~") ? expandHome(rawCwd) : path.resolve(os.homedir(), rawCwd);
  const st = await stat(cwd).catch(() => null);
  if (!st?.isDirectory()) throw new Error(`工作目录不存在：${cwd}`);

  const piArgs = [];
  if (mode === "resume") piArgs.push("--session", sessionAbs);
  else if (mode === "fork") piArgs.push("--fork", sessionAbs);

  const model = String(body?.model || "").replace(/[\r\n]+/g, "").trim();
  if (model) piArgs.push("--model", model);

  const thinking = String(body?.thinking || "").trim();
  if (thinking && VALID_THINKING.has(thinking)) piArgs.push("--thinking", thinking);

  const toolPreset = String(body?.toolPreset || "default");
  if (toolPreset === "readonly") piArgs.push("--tools", "read,grep,find,ls");
  else if (toolPreset === "notools") piArgs.push("--no-tools");

  if (body?.noMcp) piArgs.push("--no-mcp");

  const attachFiles = (Array.isArray(body?.attachFiles) ? body.attachFiles : [])
    .map((f) => String(f || "").replace(/[\r\n]+/g, "").trim())
    .filter(Boolean)
    .slice(0, 20)
    .map((f) => (f.startsWith("@") ? f : `@${f}`));
  const initialPrompt = String(body?.initialPrompt || "").trim();
  if (attachFiles.length || initialPrompt) {
    piArgs.push("--", ...attachFiles, ...(initialPrompt ? [initialPrompt] : []));
  }

  const command =
    process.platform === "win32"
      ? `Set-Location -LiteralPath ${psQuote(cwd)}; pi${piArgs.length ? " " + piArgs.map(psQuote).join(" ") : ""}`
      : `cd ${shQuote(cwd)} && pi${piArgs.length ? " " + piArgs.map(shQuote).join(" ") : ""}`;

  return { cwd, piArgs, command };
}

function launchPiInTerminal(cwd, piArgs) {
  if (process.platform === "win32") {
    const psExe = getWinPsExe();
    const script = `Set-Location -LiteralPath ${psQuote(cwd)}\n& pi${piArgs.length ? " " + piArgs.map(psQuote).join(" ") : ""}\n`;
    const enc = Buffer.from(script, "utf16le").toString("base64");
    const hasWt = spawnSync("where", ["wt.exe"], { stdio: "ignore" }).status === 0;
    if (hasWt) {
      spawn("wt.exe", ["-d", cwd, psExe, "-NoExit", "-EncodedCommand", enc], {
        detached: true,
        stdio: "ignore",
        windowsHide: false,
      }).unref();
      return "Windows Terminal";
    }
    spawn(psExe, ["-NoExit", "-EncodedCommand", enc], {
      cwd,
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    }).unref();
    return psExe;
  }

  if (process.platform === "darwin") {
    const cmdStr = `cd ${shQuote(cwd)} && pi${piArgs.length ? " " + piArgs.map(shQuote).join(" ") : ""}`;
    const apple = `tell application "Terminal"\nactivate\ndo script ${JSON.stringify(cmdStr)}\nend tell`;
    spawn("osascript", ["-e", apple], { detached: true, stdio: "ignore" }).unref();
    return "Terminal.app";
  }

  const shCmd = `cd ${shQuote(cwd)} && pi${piArgs.length ? " " + piArgs.map(shQuote).join(" ") : ""}; exec $SHELL`;
  const candidates = [
    ["x-terminal-emulator", ["-e", "sh", "-lc", shCmd]],
    ["gnome-terminal", ["--working-directory", cwd, "--", "sh", "-lc", shCmd]],
    ["kitty", ["--directory", cwd, "sh", "-lc", shCmd]],
    ["wezterm", ["start", "--cwd", cwd, "--", "sh", "-lc", shCmd]],
  ];
  for (const [bin, termArgs] of candidates) {
    if (spawnSync("which", [bin], { stdio: "ignore" }).status === 0) {
      spawn(bin, termArgs, { cwd, detached: true, stdio: "ignore" }).unref();
      return bin;
    }
  }
  throw new Error("当前系统未找到可用终端，请点击「复制命令」手动运行");
}

let cachedWinPsExe = null;
function getWinPsExe() {
  if (cachedWinPsExe) return cachedWinPsExe;
  cachedWinPsExe =
    spawnSync("where", ["pwsh.exe"], { stdio: "ignore" }).status === 0
      ? "pwsh.exe"
      : "powershell.exe";
  return cachedWinPsExe;
}

async function resolveInitialDir(rawDir) {
  let s = String(rawDir || "").trim();
  if (!s) return os.homedir();
  if (s === "~" || s.startsWith("~/") || s.startsWith("~\\")) s = expandHome(s);
  else s = path.resolve(os.homedir(), s);
  let cur = s;
  for (let i = 0; i < 6; i++) {
    const st = await stat(cur).catch(() => null);
    if (st?.isDirectory()) return cur;
    if (st?.isFile()) return path.dirname(cur);
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return os.homedir();
}

let activePicker = null;
function runPickerProcess(exe, args, envExtra, res, timeoutMs = 300000) {
  if (activePicker) {
    try { activePicker.cancel(); } catch {}
    activePicker = null;
  }
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, {
      env: { ...process.env, ...envExtra },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (d) => { stdout += d; });
    child.stderr?.on("data", (d) => { stderr += d; });

    const cleanup = () => {
      clearTimeout(timer);
      res?.removeListener("close", onAbort);
      if (activePicker?.child === child) activePicker = null;
    };
    const killChild = () => {
      try {
        if (process.platform === "win32" && child.pid) {
          spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
        } else {
          child.kill("SIGTERM");
        }
      } catch {}
    };
    const cancel = () => {
      if (settled) return;
      settled = true;
      killChild();
      cleanup();
      resolve({ code: 0, stdout: "", stderr: "", superseded: true });
    };
    activePicker = { child, cancel };

    const onAbort = () => {
      if (!res?.writableEnded && child.exitCode === null) cancel();
    };
    res?.on("close", onAbort);

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killChild();
      cleanup();
      reject(httpError(408, "文件选择超时，请重试"));
    }, timeoutMs);

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(httpError(500, `无法打开文件管理器：${err.message}`));
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ code, stdout, stderr, superseded: false });
    });
  });
}

const WIN_PICKER_PRELUDE_PS = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "Add-Type -AssemblyName System.Windows.Forms",
  "[System.Windows.Forms.Application]::EnableVisualStyles()",
  "Add-Type -TypeDefinition @'",
  "using System;",
  "using System.Text;",
  "using System.Runtime.InteropServices;",
  "public static class PiPickerFront {",
  "  public delegate bool EnumThreadWndProc(IntPtr hwnd, IntPtr lParam);",
  "  [DllImport(\"kernel32.dll\")] private static extern uint GetCurrentThreadId();",
  "  [DllImport(\"user32.dll\")] private static extern bool EnumThreadWindows(uint dwThreadId, EnumThreadWndProc lpfn, IntPtr lParam);",
  "  [DllImport(\"user32.dll\")] private static extern bool IsWindowVisible(IntPtr hWnd);",
  "  [DllImport(\"user32.dll\", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);",
  "  [DllImport(\"user32.dll\")] private static extern IntPtr GetForegroundWindow();",
  "  [DllImport(\"user32.dll\")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);",
  "  [DllImport(\"user32.dll\")] private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);",
  "  [DllImport(\"user32.dll\")] private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);",
  "  [DllImport(\"user32.dll\")] private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);",
  "  [DllImport(\"user32.dll\")] private static extern bool BringWindowToTop(IntPtr hWnd);",
  "  [DllImport(\"user32.dll\")] private static extern bool SetForegroundWindow(IntPtr hWnd);",
  "  public static bool RaiseDialog() {",
  "    uint curTid = GetCurrentThreadId();",
  "    IntPtr target = IntPtr.Zero;",
  "    EnumThreadWindows(curTid, delegate(IntPtr h, IntPtr l) {",
  "      if (!IsWindowVisible(h)) return true;",
  "      StringBuilder cls = new StringBuilder(64);",
  "      GetClassName(h, cls, cls.Capacity);",
  "      if (cls.ToString() == \"#32770\") { target = h; return false; }",
  "      return true;",
  "    }, IntPtr.Zero);",
  "    if (target == IntPtr.Zero) return false;",
  "    IntPtr fg = GetForegroundWindow();",
  "    uint dummy = 0;",
  "    uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out dummy) : 0;",
  "    bool attached = fgTid != 0 && fgTid != curTid && AttachThreadInput(fgTid, curTid, true);",
  "    try {",
  "      ShowWindow(target, 9);",
  "      SetWindowPos(target, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040);",
  "      BringWindowToTop(target);",
  "      SetForegroundWindow(target);",
  "    } finally {",
  "      if (attached) AttachThreadInput(fgTid, curTid, false);",
  "    }",
  "    return true;",
  "  }",
  "}",
  "'@",
  "$timer = [System.Windows.Forms.Timer]::new()",
  "$timer.Interval = 50",
  "$ticks = 0",
  "$timer.Add_Tick({ try { $script:ticks++; if ([PiPickerFront]::RaiseDialog() -or $script:ticks -ge 50) { $timer.Stop() } } catch { $timer.Stop() } })",
  "$timer.Start()",
].join("\n");

const WIN_FOLDER_PICKER_PS = [
  WIN_PICKER_PRELUDE_PS,
  "$dlg = [System.Windows.Forms.FolderBrowserDialog]::new()",
  "$dlg.Description = $env:PI_PICK_TITLE",
  "$dlg.UseDescriptionForTitle = $true",
  "$dlg.ShowNewFolderButton = $true",
  "$init = $env:PI_PICK_DIR",
  "if ($init -and (Test-Path -LiteralPath $init -PathType Container)) {",
  "  if ($null -ne $dlg.PSObject.Properties['InitialDirectory']) { $dlg.InitialDirectory = $init }",
  "  $dlg.SelectedPath = $init",
  "}",
  "try {",
  "  $res = $dlg.ShowDialog()",
  "  if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) {",
  "    [Console]::Out.Write($dlg.SelectedPath)",
  "  }",
  "} finally {",
  "  $timer.Stop()",
  "  $timer.Dispose()",
  "  $dlg.Dispose()",
  "}",
].join("\n");

const WIN_FILES_PICKER_PS = [
  WIN_PICKER_PRELUDE_PS,
  "$dlg = [System.Windows.Forms.OpenFileDialog]::new()",
  "$dlg.Title = $env:PI_PICK_TITLE",
  "$dlg.Multiselect = $true",
  "$dlg.CheckFileExists = $true",
  "$init = $env:PI_PICK_DIR",
  "if ($init -and (Test-Path -LiteralPath $init -PathType Container)) { $dlg.InitialDirectory = $init }",
  "try {",
  "  $res = $dlg.ShowDialog()",
  "  if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.FileNames.Count -gt 0) {",
  "    [Console]::Out.Write(($dlg.FileNames -join \"`n\"))",
  "  }",
  "} finally {",
  "  $timer.Stop()",
  "  $timer.Dispose()",
  "  $dlg.Dispose()",
  "}",
].join("\n");

const WIN_FOLDER_PICKER_ENC = Buffer.from(WIN_FOLDER_PICKER_PS, "utf16le").toString("base64");
const WIN_FILES_PICKER_ENC = Buffer.from(WIN_FILES_PICKER_PS, "utf16le").toString("base64");

async function pickNativeFolder({ title = "选择项目工作目录", initialDir = "" } = {}, req, res) {
  const initDir = await resolveInitialDir(initialDir);
  const pickTitle = String(title || "选择项目工作目录").slice(0, 120);
  const envExtra = { PI_PICK_TITLE: pickTitle, PI_PICK_DIR: initDir };
  let out;

  if (process.platform === "win32") {
    out = await runPickerProcess(
      getWinPsExe(),
      ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", WIN_FOLDER_PICKER_ENC],
      envExtra,
      res
    );
  } else if (process.platform === "darwin") {
    const script = [
      'set tPrompt to system attribute "PI_PICK_TITLE"',
      'set dPath to system attribute "PI_PICK_DIR"',
      "try",
      "  set chosen to choose folder with prompt tPrompt default location POSIX file dPath",
      "on error errMsg number errNum",
      "  if errNum is -128 then error number -128",
      "  set chosen to choose folder with prompt tPrompt",
      "end try",
      "return POSIX path of chosen",
    ].join("\n");
    out = await runPickerProcess("osascript", ["-e", script], envExtra, res);
    if (out.code !== 0) {
      if (/-128/.test(out.stderr)) return { cancelled: true, path: null };
      throw httpError(500, out.stderr.trim() || "文件选择失败");
    }
  } else {
    const hasZenity = spawnSync("which", ["zenity"], { stdio: "ignore" }).status === 0;
    if (hasZenity) {
      const fn = initDir.endsWith("/") ? initDir : `${initDir}/`;
      out = await runPickerProcess(
        "zenity",
        ["--file-selection", "--directory", `--title=${pickTitle}`, `--filename=${fn}`],
        envExtra,
        res
      );
      if (out.code === 1 || out.code === 5) return { cancelled: true, path: null };
    } else if (spawnSync("which", ["kdialog"], { stdio: "ignore" }).status === 0) {
      out = await runPickerProcess("kdialog", ["--getexistingdirectory", initDir, "--title", pickTitle], envExtra, res);
      if (out.code === 1) return { cancelled: true, path: null };
    } else {
      return { unsupported: true, cancelled: false, path: null, error: "当前系统未安装 zenity 或 kdialog" };
    }
  }

  if (out?.superseded) return { cancelled: true, path: null };
  if (out.code !== 0) {
    throw httpError(500, out.stderr.trim() || "无法打开系统文件夹选择器");
  }
  let selected = String(out.stdout || "").replace(/^\uFEFF/, "").trim();
  if (!selected) return { cancelled: true, path: null };
  if (process.platform === "win32") {
    selected = selected.replace(/\\+$/, "");
    if (/^[A-Za-z]:$/.test(selected)) selected += "\\";
  } else if (selected.length > 1) {
    selected = selected.replace(/\/+$/, "");
  }
  const st = await stat(selected).catch(() => null);
  if (!st?.isDirectory()) throw httpError(400, `所选路径不是有效文件夹：${selected}`);
  return { cancelled: false, path: selected };
}

async function pickNativeFiles({ title = "选择附加文件", initialDir = "" } = {}, req, res) {
  const initDir = await resolveInitialDir(initialDir);
  const pickTitle = String(title || "选择附加文件").slice(0, 120);
  const envExtra = { PI_PICK_TITLE: pickTitle, PI_PICK_DIR: initDir };
  let out;

  if (process.platform === "win32") {
    out = await runPickerProcess(
      getWinPsExe(),
      ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", WIN_FILES_PICKER_ENC],
      envExtra,
      res
    );
  } else if (process.platform === "darwin") {
    const script = [
      'set tPrompt to system attribute "PI_PICK_TITLE"',
      'set dPath to system attribute "PI_PICK_DIR"',
      "try",
      "  set chosen to choose file with prompt tPrompt default location POSIX file dPath with multiple selections allowed",
      "on error errMsg number errNum",
      "  if errNum is -128 then error number -128",
      "  set chosen to choose file with prompt tPrompt with multiple selections allowed",
      "end try",
      'set outLines to ""',
      "repeat with f in chosen",
      "  set outLines to outLines & (POSIX path of f) & linefeed",
      "end repeat",
      "return outLines",
    ].join("\n");
    out = await runPickerProcess("osascript", ["-e", script], envExtra, res);
    if (out.code !== 0) {
      if (/-128/.test(out.stderr)) return { cancelled: true, paths: [] };
      throw httpError(500, out.stderr.trim() || "文件选择失败");
    }
  } else {
    const hasZenity = spawnSync("which", ["zenity"], { stdio: "ignore" }).status === 0;
    if (hasZenity) {
      const fn = initDir.endsWith("/") ? initDir : `${initDir}/`;
      out = await runPickerProcess(
        "zenity",
        ["--file-selection", "--multiple", "--separator=\n", `--title=${pickTitle}`, `--filename=${fn}`],
        envExtra,
        res
      );
      if (out.code === 1 || out.code === 5) return { cancelled: true, paths: [] };
    } else if (spawnSync("which", ["kdialog"], { stdio: "ignore" }).status === 0) {
      out = await runPickerProcess(
        "kdialog",
        ["--getopenfilename", initDir, "--multiple", "--separate-output", "--title", pickTitle],
        envExtra,
        res
      );
      if (out.code === 1) return { cancelled: true, paths: [] };
    } else {
      return { unsupported: true, cancelled: false, paths: [], error: "当前系统未安装 zenity 或 kdialog" };
    }
  }

  if (out?.superseded) return { cancelled: true, paths: [] };
  if (out.code !== 0) {
    throw httpError(500, out.stderr.trim() || "无法打开系统文件选择器");
  }
  const paths = String(out.stdout || "")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean);
  if (!paths.length) return { cancelled: true, paths: [] };
  return { cancelled: false, paths };
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

// ---------- http ----------

function send(res, code, body, type = "application/json; charset=utf-8", req = null) {
  const headers = {
    "content-type": type,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
  let buf = Buffer.isBuffer(body)
    ? body
    : Buffer.from(typeof body === "string" ? body : JSON.stringify(body), "utf8");
  if (req && buf.length >= 2048 && /\bgzip\b/i.test(String(req.headers?.["accept-encoding"] || ""))) {
    buf = gzipSync(buf, { level: 4 });
    headers["content-encoding"] = "gzip";
    headers.vary = "Accept-Encoding";
  }
  res.writeHead(code, headers);
  res.end(buf);
}

async function getStaticAsset(file, rel) {
  const st = await stat(file).catch(() => null);
  if (!st || !st.isFile()) return null;
  const cached = staticAssetCache.get(file);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached;
  }
  const buf = await readFile(file);
  const gzipBuf = buf.length >= 1024 ? await gzipAsync(buf, { level: 6 }) : null;
  const etag = `"${st.size.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}"`;
  const ext = path.extname(file);
  const isVendor = /^[/\\]vendor[/\\]/.test(rel);
  const entry = {
    mtimeMs: st.mtimeMs,
    size: st.size,
    buf,
    gzipBuf,
    etag,
    mime: MIME[ext] || "application/octet-stream",
    cacheControl: isVendor ? "public, max-age=31536000, immutable" : "no-cache",
  };
  staticAssetCache.set(file, entry);
  return entry;
}

async function readBody(req, limit = 4 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("payload too large");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

const routes = {
  "GET /api/health": async () => ({
    ok: true,
    app: "pi-console",
    pid: process.pid,
    port: PORT,
    agentDir: AGENT_DIR,
  }),

  "POST /api/shutdown": async (_q, body) => {
    if (!body || body.token !== INSTANCE_TOKEN) {
      throw httpError(403, "forbidden");
    }
    setTimeout(() => gracefulShutdown(), 20);
    return { ok: true, pid: process.pid };
  },

  "GET /api/state": async (q) => getState({ force: q.get("fresh") === "1" }),

  // 读取最近一次 pi 会话中记录的真实系统提示词（按段返回）。
  // 另外从最近的会话里找一份「内置四段」快照（tools/rules/docs 都在，说明那次用的是
  // pi 内置提示词而非自定义 SYSTEM.md），供面板还原默认使用。
  "GET /api/prompt/live": async () => {
    const files = await walkSessionFiles(SESSIONS_DIR);
    if (!files.length) return { found: false };
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);

    let latest = null;
    let latestFile = null;
    let builtin = null;
    const BUILTIN_KEYS = ["tools", "rules", "docs"];

    for (const f of files.slice(0, 10)) {
      let raw;
      try {
        raw = await readFile(f.full, "utf8");
      } catch {
        continue;
      }
      let msg = null;
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let j;
        try {
          j = JSON.parse(line);
        } catch {
          continue;
        }
        if (j.type === "message" && j.message?.role === "system" && j.message.sections) msg = j;
      }
      if (!msg) continue;
      if (!latest) {
        latest = msg;
        latestFile = f;
      }
      const s = msg.message.sections;
      if (!builtin && BUILTIN_KEYS.every((k) => s[k])) {
        builtin = {
          preamble: s.preamble || "",
          tools: s.tools,
          rules: s.rules,
          docs: s.docs,
          file: relPath(f.full),
          timestamp: msg.timestamp || null,
        };
      }
      if (latest && builtin) break;
    }
    if (!latest) return { found: false };
    return {
      found: true,
      file: relPath(latestFile.full),
      timestamp: latest.timestamp || null,
      order: Object.keys(latest.message.sections),
      sections: latest.message.sections,
      builtin,
    };
  },

  "GET /api/sessions": async (q) => {
    const files = await walkSessionFiles(SESSIONS_DIR);
    const fileSet = new Set(files.map((f) => f.full));
    for (const key of sessionMetaCache.keys()) {
      if (!fileSet.has(key)) sessionMetaCache.delete(key);
    }
    const items = [];
    for (const f of files) {
      try {
        items.push(await getSessionMeta(f));
      } catch {}
    }

    const projectMap = new Map();
    const summary = {
      totalSessions: 0,
      totalProjects: 0,
      totalUserTurns: 0,
      totalAssistantTurns: 0,
      totalToolCalls: 0,
      totalTokens: 0,
      totalCost: 0,
      totalSize: 0,
    };

    for (const { meta } of items) {
      summary.totalSessions++;
      summary.totalUserTurns += meta.userTurns;
      summary.totalAssistantTurns += meta.assistantTurns;
      summary.totalToolCalls += meta.toolCalls;
      summary.totalTokens += meta.usage.totalTokens;
      summary.totalCost += meta.usage.cost;
      summary.totalSize += meta.size;

      let p = projectMap.get(meta.projectKey);
      if (!p) {
        p = {
          key: meta.projectKey,
          cwd: meta.cwd,
          name: meta.projectName,
          sessionCount: 0,
          userTurns: 0,
          assistantTurns: 0,
          totalTokens: 0,
          totalCost: 0,
          totalSize: 0,
          lastUpdatedAt: meta.updatedAt,
          lastUpdatedMs: meta.updatedMs,
        };
        projectMap.set(meta.projectKey, p);
      }
      p.sessionCount++;
      p.userTurns += meta.userTurns;
      p.assistantTurns += meta.assistantTurns;
      p.totalTokens += meta.usage.totalTokens;
      p.totalCost += meta.usage.cost;
      p.totalSize += meta.size;
      if (meta.updatedMs > p.lastUpdatedMs) {
        p.lastUpdatedMs = meta.updatedMs;
        p.lastUpdatedAt = meta.updatedAt;
      }
    }

    summary.totalProjects = projectMap.size;
    const projects = [...projectMap.values()].sort((a, b) => b.lastUpdatedMs - a.lastUpdatedMs);

    const projectFilter = String(q.get("project") || "").trim();
    const queryRaw = String(q.get("q") || "").trim();
    const qLower = queryRaw.toLowerCase();

    const filtered = [];
    for (const item of items) {
      if (projectFilter && item.meta.projectKey !== projectFilter) continue;
      if (qLower && !item.searchBlob.includes(qLower)) continue;
      let matchSnippet = "";
      if (qLower) {
        const idx = item.bodyLower.indexOf(qLower);
        if (idx >= 0) {
          const start = Math.max(0, idx - 36);
          const end = Math.min(item.bodyText.length, idx + qLower.length + 76);
          matchSnippet =
            (start > 0 ? "…" : "") +
            item.bodyText.slice(start, end).replace(/\s+/g, " ").trim() +
            (end < item.bodyText.length ? "…" : "");
        }
      }
      filtered.push({ ...item.meta, ...(matchSnippet ? { matchSnippet } : {}) });
    }
    filtered.sort((a, b) => b.updatedMs - a.updatedMs);

    return { summary, projects, sessions: filtered };
  },

  "GET /api/session": async (q) => {
    const full = resolveSessionFile(q.get("file"));
    if (!(await exists(full))) throw new Error("会话文件不存在");
    const st = await stat(full);
    const cacheKey = `${full}::${st.mtimeMs}::${st.size}`;
    if (sessionDetailCache.has(cacheKey)) {
      const hit = sessionDetailCache.get(cacheKey);
      sessionDetailCache.delete(cacheKey);
      sessionDetailCache.set(cacheKey, hit);
      return hit;
    }
    const text = await readFile(full, "utf8");
    const detail = parseSessionRaw(text, { full, mtimeMs: st.mtimeMs, size: st.size, birthtimeMs: st.birthtimeMs }, true);
    clearSessionDetailCache(full);
    sessionDetailCache.set(cacheKey, detail);
    while (sessionDetailCache.size > 24) {
      sessionDetailCache.delete(sessionDetailCache.keys().next().value);
    }
    return detail;
  },

  "DELETE /api/session": async (q) => {
    const full = resolveSessionFile(q.get("file"));
    if (!(await exists(full))) throw new Error("会话文件不存在");
    await rm(full);
    sessionMetaCache.delete(full);
    clearSessionDetailCache(full);
    await pruneEmptySessionDir(full);
    return { ok: true, file: posix(path.relative(SESSIONS_DIR, full)) };
  },

  "POST /api/sessions/delete": async (_q, body) => {
    if (!Array.isArray(body.files) || !body.files.length) {
      throw new Error("需要 files 列表");
    }
    const resolved = body.files.map((f) => resolveSessionFile(f));
    let deleted = 0;
    for (const full of resolved) {
      if (!(await exists(full))) continue;
      await rm(full);
      sessionMetaCache.delete(full);
      clearSessionDetailCache(full);
      await pruneEmptySessionDir(full);
      deleted++;
    }
    return { ok: true, deleted };
  },

  "GET /api/catalog": async () => ({ models: await getCatalog() }),

  "POST /api/mcp/test": async (_q, body) => {
    try {
      const rawServer = structuredClone(body.server || body);
      const current = await readJson(path.join(AGENT_DIR, "mcp.json"), { mcpServers: {} });
      const old =
        (body.name && current.mcpServers?.[body.name]) ||
        (body.origName && current.mcpServers?.[body.origName]) ||
        null;
      if (rawServer.headers && typeof rawServer.headers === "object") {
        rawServer.headers = mergeMaskedRecord(rawServer.headers, old?.headers);
      }
      if (rawServer.env && typeof rawServer.env === "object") {
        rawServer.env = mergeMaskedRecord(rawServer.env, old?.env);
      }
      const r = await probeMcp(rawServer, Number(body.timeoutMs) || 20000);
      return { ok: true, ...r };
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
  },

  "POST /api/mcp/parse": async (_q, body) => parseMcpInput(body.text),

  "POST /api/skill/import": async (_q, body) => {
    const url = String(body.url || "").trim();
    if (!/^https?:\/\//.test(url)) throw new Error("需要 http(s) URL");
    const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`拉取失败：HTTP ${res.status}`);
    const text = await res.text();
    const { meta } = parseFrontmatter(text);
    let name = String(body.name || meta.name || "").trim();
    if (!name) {
      const base = url.split("/").filter(Boolean).pop() || "imported-skill";
      name = base.replace(/\.md$/i, "").replace(/[^a-z0-9-]/gi, "-").toLowerCase();
    }
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw new Error(`skill 名称不合法：${name}`);
    const dir = path.join(SKILLS_DIR, name);
    if (await exists(dir)) throw new Error(`skill "${name}" 已存在`);
    const finalText = meta.name && meta.description ? text : buildFrontmatter({ name, description: meta.description || body.description || name }, text);
    await writeText(path.join(dir, "SKILL.md"), finalText);
    return { ok: true, dir: relPath(dir), name };
  },

  "GET /api/skill": async (q) => {
    const raw = String(q.get("file") || "");
    const file = path.isAbsolute(raw) ? path.resolve(raw) : safePath(raw);
    if (!/\.md$/i.test(file)) throw new Error("only markdown files are readable");
    const settings = await readJson(SETTINGS_FILE, {});
    const allowedRoots = [
      AGENT_DIR,
      AGENTS_SKILLS_DIR,
      ...linkPathsFrom(settings).map((p) => expandHome(p)),
    ];
    if (!allowedRoots.some((root) => isUnder(file, root))) {
      throw new Error("refusing to read file outside skill directories");
    }
    const text = await readText(file, "");
    const { meta, body } = parseFrontmatter(text);
    return { file: relPath(file), abs: file, meta, body };
  },

  "GET /api/skills/discover": async () => {
    const roots = [
      "~/.claude/skills",
      "~/.agents/skills",
      "~/.config/agents/skills",
      "~/.opencode/skills",
      "~/.codex/skills",
      "~/.local/share/agents/skills",
    ];
    const out = [];
    const rootInfo = [];
    for (const r of roots) {
      const abs = expandHome(r);
      const found = await scanSkills(abs, { enabled: true, external: true, root: r });
      rootInfo.push({ path: r, exists: await exists(abs), count: found.length });
      for (const s of found) out.push({ ...s, root: r });
    }
    const settings = await readJson(SETTINGS_FILE, {});
    const linked = linkPathsFrom(settings).map((p) => expandHome(p));
    return {
      roots: rootInfo,
      skills: out.map((s) => ({
        name: s.name,
        description: s.description,
        dir: s.dir,
        root: s.root,
        linked: linked.some((l) => isUnder(s.dir, l) || pathKey(s.file) === pathKey(l)),
      })),
    };
  },

  "POST /api/skills/link": async (_q, body) => {
    const input = String(body.path || "").trim();
    if (!input) throw new Error("需要路径");
    const abs = expandHome(input);
    if (!(await exists(abs))) throw new Error(`路径不存在：${abs}`);
    const stored = input.startsWith("~") ? input.replace(/\\/g, "/") : posix(abs);
    await mutateSettings((list) => {
      const plain = list
        .map((p) => String(p).trim())
        .filter((p) => p && !/^[!+-]/.test(p))
        .map((p) => expandHome(p));
      // 已被现有链接的父目录覆盖 → 无需新增
      if (plain.some((r) => isUnder(abs, r))) return list;
      // 新路径覆盖了旧的单独链接 → 移除被吞并的条目
      const next = list.filter((p) => {
        const raw = String(p).trim();
        if (!raw || /^[!+-]/.test(raw)) return true;
        return !isUnder(expandHome(raw), abs);
      });
      return [...next, stored];
    });
    return { ok: true, path: stored };
  },

  "POST /api/skills/unlink": async (_q, body) => {
    const raw = String(body.path || "").trim();
    if (!raw) throw new Error("需要 path");
    const inputAbs = expandHome(raw);
    await mutateSettings((list) =>
      list.filter((p) => {
        const t = String(p).trim();
        // 保留 glob 排除规则（如 "!**/.agents/skills/**"）
        if (!t || t.startsWith("!")) return true;
        const e = expandHome(t.replace(/^[+-]/, ""));
        // 级联清理：该路径自身及其子路径的链接/覆盖条目一并移除
        return !isUnder(e, inputAbs);
      })
    );
    return { ok: true };
  },

  // 修改链接路径：from → to。处理 to 在 from 内部 / from 被 to 覆盖 /
  // to 已被其他根覆盖三种情况的顺序与归并。
  "POST /api/skills/relink": async (_q, body) => {
    const fromRaw = String(body.from || "").trim();
    const toRaw = String(body.to || "").trim();
    if (!fromRaw) throw new Error("需要 from");
    if (!toRaw) throw new Error("需要 to");
    const fromAbs = expandHome(fromRaw);
    const toAbs = expandHome(toRaw);
    if (!(await exists(toAbs))) throw new Error(`路径不存在：${toAbs}`);
    const toStored = toRaw.startsWith("~") ? toRaw.replace(/\\/g, "/") : posix(toAbs);
    if (pathKey(toAbs) === pathKey(fromAbs)) return { ok: true, path: toStored };

    const dropSubtree = (list, rootAbs) =>
      list.filter((p) => {
        const t = String(p).trim();
        if (!t || t.startsWith("!")) return true;
        const e = expandHome(t.replace(/^[+-]/, ""));
        return !isUnder(e, rootAbs);
      });

    await mutateSettings((list) => {
      let next = list;
      if (isUnder(toAbs, fromAbs)) {
        // to 在 from 内部：必须先移除 from 子树，再添加 to
        next = dropSubtree(next, fromAbs);
        return next.some((x) => !/^[!+-]/.test(String(x).trim()) && pathKey(expandHome(x)) === pathKey(toAbs))
          ? next
          : [...next, toStored];
      }
      // to 已被现有其他根覆盖 → 不新增，只清理 from 子树
      const covered = next
        .map((p) => String(p).trim())
        .some((p) => {
          if (!p || /^[!+-]/.test(p)) return false;
          const r = expandHome(p);
          return pathKey(r) !== pathKey(fromAbs) && isUnder(toAbs, r);
        });
      if (!covered) {
        next = next.filter((p) => {
          const t = String(p).trim();
          if (!t || /^[!+-]/.test(t)) return true;
          return !isUnder(expandHome(t), toAbs);
        });
        if (!next.some((x) => !/^[!+-]/.test(String(x).trim()) && pathKey(expandHome(x)) === pathKey(toAbs))) {
          next = [...next, toStored];
        }
      }
      return dropSubtree(next, fromAbs);
    });
    return { ok: true, path: toStored };
  },

  // Works for every group: local skills are moved on disk, everything else is
  // recorded as a "+path" override in settings.json.
  "POST /api/skills/state": async (_q, body) => {
    const group = String(body.group || "local");
    const enabled = !!body.enabled;
    const targets = (Array.isArray(body.dirs) ? body.dirs : [body.dir]).filter(Boolean).map(String);
    if (!targets.length) throw new Error("需要 dir");

    if (group === "local") {
      for (const raw of targets) {
        const dir = safePath(raw);
        const target = enabled ? path.join(SKILLS_DIR, path.basename(dir)) : path.join(DISABLED_DIR, path.basename(dir));
        if (pathKey(dir) === pathKey(target)) continue;
        if (await exists(target)) throw new Error(`目标目录已存在：${path.basename(target)}`);
        await mkdir(path.dirname(target), { recursive: true });
        await rename(dir, target);
      }
      return { ok: true };
    }

    const set = targets.map((d) => posix(path.resolve(d)));
    const setKeys = new Set(set.map(pathKey));
    await mutateSettings((list) => {
      const stripKey = (t) => pathKey(expandHome(String(t).trim().replace(/^[+-]/, "")));
      if (group === "linked") {
        // A linked directory is loaded by its plain path entry; toggling one
        // skill inside it only touches pi's "-<dir>" exact force-exclude so
        // the source entry (and the skill's listing) stays intact.
        const kept = list.filter((entry) => {
          const t = String(entry).trim();
          return !(t.startsWith("-") && setKeys.has(stripKey(t)));
        });
        return enabled ? kept : [...kept, ...set.map((d) => "-" + d)];
      }
      const kept = list.filter((entry) => !setKeys.has(stripKey(entry)));
      return enabled ? [...kept, ...set.map((d) => "+" + d)] : kept;
    });
    return { ok: true };
  },

  "POST /api/models/fetch": async (_q, body) => {
    const name = String(body.provider || "");
    const file = path.join(AGENT_DIR, "models.json");
    const modelsJson = await readJson(file, { providers: {} });
    const p =
      modelsJson.providers?.[name] ||
      (body.origProvider ? modelsJson.providers?.[body.origProvider] : null) ||
      {};
    const baseUrl = String(body.baseUrl || p.baseUrl || "").replace(/\/+$/, "");
    if (!baseUrl) throw new Error("这个供应商没有 baseUrl");

    let key = String(body.apiKey || "").trim();
    if (!key || (p.apiKey && key === maskSecret(p.apiKey))) key = String(p.apiKey || "");
    const envMatch = /^\$\{?([A-Za-z0-9_]+)\}?$/.exec(key);
    if (envMatch) key = process.env[envMatch[1]] || "";

    const headers = { accept: "application/json", ...(p.headers || {}) };
    if (key) headers.Authorization = `Bearer ${key}`;

    const res = await fetch(`${baseUrl}/models`, { headers, signal: AbortSignal.timeout(20000) });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);

    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error("返回内容不是 JSON");
    }
    const arr = Array.isArray(json) ? json : json.data || json.models || [];
    return {
      models: arr
        .map((m) => (typeof m === "string" ? { id: m, name: m } : { id: m.id || m.name, name: m.name || m.id }))
        .filter((m) => m.id),
    };
  },

  "POST /api/model/test": async (_q, body) => {
    const name = String(body.provider || "");
    const modelId = String(body.model || "");
    if (!name || !modelId) throw new Error("需要 provider 和 model");
    const file = path.join(AGENT_DIR, "models.json");
    const modelsJson = await readJson(file, { providers: {} });
    const p =
      modelsJson.providers?.[name] ||
      (body.origProvider ? modelsJson.providers?.[body.origProvider] : null) ||
      {};
    const m = (p.models || []).find((x) => x.id === modelId) || {};
    const api = String(body.api || m.api || p.api || "openai-completions");
    const baseUrl = String(body.baseUrl || m.baseUrl || p.baseUrl || "").replace(/\/+$/, "");
    if (!baseUrl) throw new Error("这个模型没有 baseUrl");

    let key = String(body.apiKey || "").trim();
    if (!key || (p.apiKey && key === maskSecret(p.apiKey))) key = String(p.apiKey || "");
    const envMatch = /^\$\{?([A-Za-z0-9_]+)\}?$/.exec(key);
    if (envMatch) key = process.env[envMatch[1]] || "";

    const extraHeaders =
      body.headers && typeof body.headers === "object"
        ? mergeMaskedRecord(body.headers, p.headers)
        : {};
    const headers = {
      accept: "application/json",
      ...(p.headers || {}),
      ...(m.headers || {}),
      ...extraHeaders,
    };
    if (!headers["content-type"]) headers["content-type"] = "application/json";

    let endpoint;
    let payload;
    if (api === "anthropic-messages") {
      endpoint = /\/v1$/i.test(baseUrl) ? `${baseUrl}/messages` : `${baseUrl}/v1/messages`;
      if (key && !headers["x-api-key"]) headers["x-api-key"] = key;
      if (!headers["anthropic-version"]) headers["anthropic-version"] = "2023-06-01";
      payload = { model: modelId, max_tokens: 1, messages: [{ role: "user", content: "ping" }] };
    } else if (api === "openai-responses" || api === "azure-openai-responses") {
      endpoint = `${baseUrl}/responses`;
      if (key && !headers.Authorization) headers.Authorization = `Bearer ${key}`;
      payload = { model: modelId, input: "ping", max_output_tokens: 16 };
    } else if (api === "google-generative-ai") {
      endpoint = `${baseUrl}/models/${encodeURIComponent(modelId)}:generateContent`;
      if (key && !headers["x-goog-api-key"]) headers["x-goog-api-key"] = key;
      payload = {
        contents: [{ role: "user", parts: [{ text: "ping" }] }],
        generationConfig: { maxOutputTokens: 1 },
      };
    } else {
      endpoint = `${baseUrl}/chat/completions`;
      if (key && !headers.Authorization) headers.Authorization = `Bearer ${key}`;
      payload = { model: modelId, messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false };
    }

    const t0 = Date.now();
    const res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(Number(body.timeoutMs) || 30000),
    });
    const text = await res.text();
    const ms = Date.now() - t0;
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}

    let reply = null;
    if (api === "anthropic-messages") {
      reply = json?.content?.find((b) => b.type === "text")?.text?.slice(0, 100) ?? json?.content?.[0]?.text?.slice(0, 100) ?? null;
    } else if (api === "openai-responses" || api === "azure-openai-responses") {
      reply = json?.output_text?.slice(0, 100) ?? json?.output?.[0]?.content?.[0]?.text?.slice(0, 100) ?? null;
    } else if (api === "google-generative-ai") {
      reply = json?.candidates?.[0]?.content?.parts?.[0]?.text?.slice(0, 100) ?? null;
    } else {
      reply = json?.choices?.[0]?.message?.content?.slice(0, 100) ?? null;
    }

    return {
      ok: true,
      ms,
      api,
      model: json?.model || modelId,
      reply,
      usage: json?.usage || json?.usageMetadata || null,
    };
  },

  "POST /api/skill": async (_q, body) => {
    const name = String(body.name || "").trim();
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) {
      throw new Error("name must be lowercase letters, digits, hyphens (max 64)");
    }
    const dir = path.join(SKILLS_DIR, name);
    if (await exists(dir)) throw new Error(`skill "${name}" already exists`);
    const meta = {
      name,
      description: String(body.description || "").trim(),
      ...(body.disableModelInvocation ? { "disable-model-invocation": "true" } : {}),
    };
    await writeText(path.join(dir, "SKILL.md"), buildFrontmatter(meta, String(body.body || "")));
    return { ok: true, dir: relPath(dir) };
  },

  "PUT /api/skill": async (_q, body) => {
    const file = safePath(String(body.file || ""));
    if (path.basename(file) !== "SKILL.md") throw new Error("only SKILL.md is editable");
    const meta = body.meta && typeof body.meta === "object" ? body.meta : {};
    await writeText(file, buildFrontmatter(meta, String(body.body || "")));
    return { ok: true };
  },

  "POST /api/skill/toggle": async (_q, body) => {
    const dir = safePath(String(body.dir || ""));
    const target = body.enabled ? path.join(SKILLS_DIR, path.basename(dir)) : path.join(DISABLED_DIR, path.basename(dir));
    if (pathKey(dir) === pathKey(target)) return { ok: true };
    if (await exists(target)) throw new Error(`目标目录已存在：${path.basename(target)}`);
    await mkdir(path.dirname(target), { recursive: true });
    await rename(dir, target);
    return { ok: true, dir: relPath(target) };
  },

  "DELETE /api/skill": async (q) => {
    const dir = safePath(q.get("dir") || "");
    const parent = path.dirname(dir);
    if (pathKey(parent) !== pathKey(SKILLS_DIR) && pathKey(parent) !== pathKey(DISABLED_DIR)) {
      throw new Error("refusing to delete outside skills directories");
    }
    await rm(dir, { recursive: true, force: true });
    return { ok: true };
  },

  "PUT /api/mcp": async (_q, body) => {
    const servers = body.mcpServers;
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
      throw new Error("mcpServers must be an object");
    }
    const file = path.join(AGENT_DIR, "mcp.json");
    const current = await readJson(file, { mcpServers: {} });
    const outServers = {};
    for (const [name, s] of Object.entries(servers)) {
      if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`invalid server name: ${name}`);
      if (!s || typeof s !== "object") throw new Error(`invalid server: ${name}`);
      if (!s.command && !s.url) throw new Error(`server "${name}" needs command or url`);
      const old = current.mcpServers?.[name] || (s._origName ? current.mcpServers?.[s._origName] : null);
      const clean = {};
      for (const [k, v] of Object.entries(s)) {
        if (!k.startsWith("_")) clean[k] = v;
      }
      if (clean.headers && typeof clean.headers === "object") {
        clean.headers = mergeMaskedRecord(clean.headers, old?.headers);
      }
      if (clean.env && typeof clean.env === "object") {
        clean.env = mergeMaskedRecord(clean.env, old?.env);
      }
      outServers[name] = clean;
    }
    await writeJson(file, { mcpServers: outServers });
    return { ok: true };
  },

  "PUT /api/models": async (_q, body) => {
    const providers = body.providers;
    if (!providers || typeof providers !== "object" || Array.isArray(providers)) {
      throw new Error("providers must be an object");
    }
    const file = path.join(AGENT_DIR, "models.json");
    const current = await readJson(file, { providers: {} });
    const outProviders = {};
    for (const [name, rawP] of Object.entries(providers)) {
      if (!rawP || typeof rawP !== "object") throw new Error(`invalid provider: ${name}`);
      if (rawP.models && !Array.isArray(rawP.models)) throw new Error(`models of "${name}" must be an array`);
      const old =
        current.providers?.[name] ||
        (rawP._origName ? current.providers?.[rawP._origName] : null);
      const p = {};
      for (const [k, v] of Object.entries(rawP)) {
        if (!k.startsWith("_") && v !== "") p[k] = v;
      }
      p.models = (Array.isArray(p.models) ? p.models : [])
        .filter((m) => m && m.id)
        .map((m) => {
          const c = { ...m };
          for (const k of Object.keys(c)) if (c[k] === "" || k.startsWith("_")) delete c[k];
          if (!(Number(c.contextWindow) > 0)) delete c.contextWindow;
          if (!(Number(c.maxTokens) > 0)) delete c.maxTokens;
          if ("reasoning" in c) {
            if (c.reasoning) c.reasoning = true;
            else delete c.reasoning;
          }
          if ("input" in c) {
            const arr = [...new Set((Array.isArray(c.input) ? c.input : []).filter((x) => x === "text" || x === "image"))];
            if (arr.length && !(arr.length === 1 && arr[0] === "text")) c.input = arr;
            else delete c.input;
          }
          if (c.thinkingLevelMap && typeof c.thinkingLevelMap === "object" && !Array.isArray(c.thinkingLevelMap)) {
            const t = {};
            for (const [lv, v] of Object.entries(c.thinkingLevelMap)) {
              if (v === null) t[lv] = null;
              else if (typeof v === "string" && v.trim()) t[lv] = v.trim();
            }
            if (Object.keys(t).length) c.thinkingLevelMap = t;
            else delete c.thinkingLevelMap;
          } else delete c.thinkingLevelMap;
          return c;
        });
      if (p.models.length && !p.api && p.models.some((m) => !m.api)) {
        throw new Error(`provider "${name}": 模型缺少 api，需在 provider 或 model 级指定（如 openai-completions）`);
      }
      if (!p.apiKey || (old?.apiKey && p.apiKey === maskSecret(old.apiKey))) {
        if (old?.apiKey) p.apiKey = old.apiKey;
        else delete p.apiKey;
      }
      // headers are not edited in this UI; keep whatever was on disk
      if (!p.headers || Object.keys(p.headers).length === 0) {
        if (old?.headers) p.headers = old.headers;
        else delete p.headers;
      }
      outProviders[name] = p;
    }
    const out = { $schema: "https://pi.dev/schemas/models.schema.json", providers: outProviders };
    await writeJson(file, out);
    return { ok: true };
  },

  "PUT /api/settings": async (_q, body) => {
    const patch = body.patch;
    if (!patch || typeof patch !== "object") throw new Error("patch must be an object");
    const file = path.join(AGENT_DIR, "settings.json");
    const current = await readJson(file, {});
    const next = { ...current };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || v === null || v === "") delete next[k];
      else next[k] = v;
    }
    if (!next.$schema) next.$schema = "https://pi.dev/schemas/settings.schema.json";
    await writeJson(file, next);
    return { ok: true };
  },

  "PUT /api/prompt": async (_q, body) => {
    const which = body.which;
    const file = which === "system" ? "SYSTEM.md" : "APPEND_SYSTEM.md";
    if (which !== "system" && which !== "append") throw new Error("which must be append|system");
    const content = String(body.content || "");
    const p = path.join(AGENT_DIR, file);
    if (!content.trim()) {
      // 清空 = 删除文件，pi 回到内置默认
      await rm(p, { force: true });
      return { ok: true, removed: true };
    }
    await writeText(p, content);
    return { ok: true };
  },

  "POST /api/launch": async (_q, body) => {
    const spec = await buildPiLaunchSpec(body || {});
    if (body?.dryRun) {
      return { ok: true, launched: false, cwd: spec.cwd, args: spec.piArgs, command: spec.command };
    }
    const terminal = launchPiInTerminal(spec.cwd, spec.piArgs);
    return { ok: true, launched: true, terminal, cwd: spec.cwd, args: spec.piArgs, command: spec.command };
  },

  "POST /api/prompt-template": async (_q, body) => {
    const name = String(body?.name || "").trim();
    const origName = String(body?.origName || "").trim();
    if (!TEMPLATE_NAME_RE.test(name)) {
      throw new Error("模板名称仅支持英文、数字、下划线和连字符（最长 64 字符）");
    }
    if (origName && !TEMPLATE_NAME_RE.test(origName)) {
      throw new Error("原模板名称不合法");
    }
    const description = String(body?.description || "").trim();
    const argumentHint = String(body?.argumentHint || "").trim();
    const templateBody = String(body?.body || "");
    const targetFile = path.join(PROMPTS_DIR, `${name}.md`);

    if (origName && origName !== name && (await exists(targetFile))) {
      throw new Error(`模板 "${name}" 已存在`);
    }

    const content =
      description || argumentHint
        ? buildFrontmatter(
            {
              ...(description ? { description } : {}),
              ...(argumentHint ? { "argument-hint": argumentHint } : {}),
            },
            templateBody
          )
        : templateBody;
    await writeText(targetFile, content);

    if (origName && origName !== name) {
      const oldFile = path.join(PROMPTS_DIR, `${origName}.md`);
      if (pathKey(path.dirname(oldFile)) === pathKey(PROMPTS_DIR)) {
        await rm(oldFile, { force: true });
      }
    }
    return { ok: true, name };
  },

  "DELETE /api/prompt-template": async (q) => {
    const name = String(q.get("name") || "").trim();
    if (!TEMPLATE_NAME_RE.test(name)) throw new Error("模板名称不合法");
    const targetFile = path.join(PROMPTS_DIR, `${name}.md`);
    if (pathKey(path.dirname(targetFile)) !== pathKey(PROMPTS_DIR)) {
      throw new Error("invalid prompt template path");
    }
    await rm(targetFile, { force: true });
    return { ok: true, name };
  },

  "PUT /api/console-prefs": async (_q, body) => {
    const cur = await readConsolePrefs();
    const merged = {
      pinnedProjects: body && "pinnedProjects" in body ? body.pinnedProjects : cur.pinnedProjects,
      rolePresets: body && "rolePresets" in body ? body.rolePresets : cur.rolePresets,
    };
    const consolePrefs = await writeConsolePrefs(merged);
    return { ok: true, consolePrefs };
  },

  "PUT /api/session/rename": async (_q, body) => {
    return renameSessionFile(body?.file, body?.name);
  },

  "GET /api/chat/status": async () => rpcManager.getSnapshot(),

  "POST /api/chat/open": async (_q, body) => {
    return rpcManager.ensureStarted({
      cwd: body?.cwd,
      sessionFile: body?.sessionFile,
      newSession: !!body?.newSession,
      model: body?.model,
      thinking: body?.thinking,
      toolPreset: body?.toolPreset,
      noMcp: body?.noMcp,
    });
  },

  "POST /api/chat/prompt": async (_q, body) => {
    const message = String(body?.message || "");
    const rawImages = Array.isArray(body?.images) ? body.images : [];
    const images = rawImages
      .filter((img) => img && typeof img.data === "string" && typeof img.mimeType === "string" && /^image\//i.test(img.mimeType))
      .slice(0, 5)
      .map((img) => ({ type: "image", data: img.data, mimeType: img.mimeType }));
    if (!message.trim() && !images.length) {
      throw new Error("请输入消息内容或附带图片");
    }
    if (!rpcManager.child || rpcManager.child.killed) {
      await rpcManager.ensureStarted({
        cwd: body?.cwd,
        sessionFile: body?.sessionFile,
        model: body?.model,
        thinking: body?.thinking,
        toolPreset: body?.toolPreset,
        noMcp: body?.noMcp,
      });
    }
    const mode = String(body?.mode || "prompt");
    const cmd = { type: "prompt", message };
    if (images.length) cmd.images = images;
    if (rpcManager.isStreaming) {
      cmd.streamingBehavior = mode === "follow_up" ? "followUp" : "steer";
    }
    const data = await rpcManager.sendCommand(cmd);
    return {
      ok: true,
      disposition: data?.disposition || "started",
      sessionFile: rpcManager.sessionFile,
      sessionRel: rpcManager.sessionRelPath(),
    };
  },

  "POST /api/chat/abort": async () => {
    const restored = await rpcManager.sendCommand({ type: "clear_queue" }).catch(() => ({ steering: [], followUp: [] }));
    await rpcManager.sendCommand({ type: "abort" });
    return { ok: true, restored };
  },

  "POST /api/chat/config": async (_q, body) => {
    if (body?.stop) {
      await rpcManager.stop();
      return { ok: true, stopped: true };
    }
    if (!rpcManager.child || rpcManager.child.killed) {
      throw new Error("pi 后台对话进程尚未启动");
    }
    const extra = {};
    if (body?.model) {
      const m = String(body.model).trim();
      const slash = m.indexOf("/");
      if (slash > 0) {
        extra.model = await rpcManager.sendCommand({
          type: "set_model",
          provider: m.slice(0, slash),
          modelId: m.slice(slash + 1),
        });
      }
    }
    if (body?.thinking && VALID_THINKING.has(String(body.thinking))) {
      await rpcManager.sendCommand({ type: "set_thinking_level", level: String(body.thinking) });
    }
    if (body?.compact) {
      extra.compact = await rpcManager.sendCommand({
        type: "compact",
        ...(body.customInstructions ? { customInstructions: String(body.customInstructions) } : {}),
      }, 120000);
      sessionMetaCache.clear();
    }
    if (body?.clone) {
      extra.clone = await rpcManager.sendCommand({ type: "clone" });
      sessionMetaCache.clear();
    }
    if (body?.forkEntryId) {
      if (rpcManager.isStreaming) {
        throw new Error("生成中无法回退，请先停止当前生成");
      }
      extra.fork = await rpcManager.sendCommand({ type: "fork", entryId: String(body.forkEntryId) });
      sessionMetaCache.clear();
    }
    if ("name" in (body || {})) {
      const name = String(body.name ?? "").replace(/[\r\n]+/g, " ").trim();
      await rpcManager.sendCommand({ type: "set_session_name", name });
      sessionMetaCache.clear();
    }
    const snap = await rpcManager.getSnapshot();
    rpcManager.broadcast("status", snap);
    return { ok: true, ...extra, ...snap };
  },

  "POST /api/chat/ui-response": async (_q, body) => rpcManager.sendUiResponse(body || {}),

  "POST /api/pick-folder": async (_q, body, req, res) => pickNativeFolder(body || {}, req, res),

  "POST /api/pick-files": async (_q, body, req, res) => pickNativeFiles(body || {}, req, res),
};

function openBrowser(url) {
  try {
    if (process.platform === "win32") {
      spawn("cmd", ["/c", "start", "", url], { stdio: "ignore", detached: true }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [url], { stdio: "ignore", detached: true }).unref();
    } else {
      spawn("xdg-open", [url], { stdio: "ignore", detached: true }).unref();
    }
  } catch {}
}

function readPidInfo() {
  try {
    const raw = readFileSync(PID_FILE, "utf8").trim();
    if (!raw) return null;
    if (raw.startsWith("{")) return JSON.parse(raw);
    const pid = Number(raw);
    return Number.isFinite(pid) && pid > 0 ? { pid } : null;
  } catch {
    return null;
  }
}

function removePidFile() {
  try {
    unlinkSync(PID_FILE);
  } catch {}
}

function cleanupOwnPidFile() {
  const info = readPidInfo();
  if (info?.pid === process.pid) removePidFile();
}

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killPid(pid) {
  if (!pid || pid <= 0) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      process.kill(pid, "SIGTERM");
    }
  } catch {}
}

function findListeningPid(port) {
  try {
    if (process.platform === "win32") {
      const res = spawnSync("netstat", ["-ano", "-p", "tcp"], { encoding: "utf8" });
      for (const line of String(res.stdout || "").split(/\r?\n/)) {
        const cols = line.trim().split(/\s+/);
        if (cols.length >= 5 && cols[3] === "LISTENING" && cols[1].endsWith(`:${port}`)) {
          const pid = Number(cols[cols.length - 1]);
          if (Number.isInteger(pid) && pid > 0) return pid;
        }
      }
      return null;
    }
    const res = spawnSync("lsof", [`-tiTCP:${port}`, "-sTCP:LISTEN"], { encoding: "utf8" });
    const first = String(res.stdout || "").trim().split(/\r?\n/)[0];
    const pid = Number(first);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

async function probeHealth() {
  try {
    const res = await fetch(`http://${HOST}:${PORT}/api/health`, {
      headers: { connection: "close" },
      signal: AbortSignal.timeout(1000),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    if (json?.app === "pi-console") {
      return {
        running: true,
        isPiConsole: true,
        legacy: false,
        info: json,
      };
    }
    // 兼容旧版 pi-console（无 /api/health 接口）：通过 /api/state 结构识别
    try {
      const stateRes = await fetch(`http://${HOST}:${PORT}/api/state`, {
        headers: { connection: "close" },
        signal: AbortSignal.timeout(1000),
      });
      if (stateRes.ok) {
        const st = await stateRes.json().catch(() => null);
        if (st && typeof st.agentDir === "string" && Array.isArray(st.skills) && st.prompts) {
          return {
            running: true,
            isPiConsole: true,
            legacy: true,
            info: { pid: findListeningPid(PORT), port: PORT, agentDir: st.agentDir },
          };
        }
      }
    } catch {}
    return {
      running: true,
      isPiConsole: false,
      legacy: false,
      info: json,
    };
  } catch {
    return { running: false, isPiConsole: false, legacy: false, info: null };
  }
}

async function cliStart({ open }) {
  const url = `http://${HOST}:${PORT}`;
  const existing = await probeHealth();
  if (existing.running) {
    if (existing.isPiConsole && existing.legacy) {
      console.log("检测到旧版 pi-console 正在运行，正在切换为新版…");
      const stopped = await cliStop();
      if (!stopped) return 1;
    } else if (existing.isPiConsole) {
      console.log(`pi-console 已在运行 (PID ${existing.info.pid}) → ${url}`);
      if (open) openBrowser(url);
      return 0;
    } else {
      console.error(`端口 ${PORT} 已被其他程序占用，请设置其他 PORT 环境变量`);
      return 1;
    }
  }

  const logFd = openSync(LOG_FILE, "w");
  let childExited = false;
  const child = spawn(process.execPath, [SCRIPT_PATH], {
    detached: true,
    windowsHide: true,
    stdio: ["ignore", logFd, logFd],
    env: process.env,
  });
  closeSync(logFd);
  child.on("exit", () => {
    childExited = true;
  });
  child.unref();

  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const h = await probeHealth();
    if (h.running && h.isPiConsole) {
      console.log(`pi-console 已在后台启动 (PID ${h.info.pid}) → ${url}`);
      console.log(`日志 → ${LOG_FILE}`);
      if (open) openBrowser(url);
      return 0;
    }
    if (childExited) break;
    await new Promise((r) => setTimeout(r, 150));
  }

  console.error("pi-console 启动失败：");
  try {
    const lines = readFileSync(LOG_FILE, "utf8").trim().split(/\r?\n/).slice(-10);
    if (lines.length) console.error(lines.join("\n"));
  } catch {}
  return 1;
}

async function cliStop() {
  const pidInfo = readPidInfo();
  const h = await probeHealth();

  if (h.running && h.isPiConsole) {
    const pid = h.info?.pid || findListeningPid(PORT);
    if (!h.legacy && pidInfo?.token) {
      await fetch(`http://${HOST}:${PORT}/api/shutdown`, {
        method: "POST",
        headers: { "content-type": "application/json", connection: "close" },
        body: JSON.stringify({ token: pidInfo.token }),
        signal: AbortSignal.timeout(1500),
      }).catch(() => {});

      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const check = await probeHealth();
        if (!check.running && (!pid || !isPidAlive(pid))) {
          removePidFile();
          console.log(`pi-console 已停止 (PID ${pid})`);
          return true;
        }
        await new Promise((r) => setTimeout(r, 80));
      }
    }
    if (!pid) {
      console.error(`检测到 pi-console 正在运行，但无法定位进程 PID（端口 ${PORT}）`);
      return false;
    }
    killPid(pid);
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const check = await probeHealth();
      if (!check.running && !isPidAlive(pid)) break;
      await new Promise((r) => setTimeout(r, 80));
    }
    removePidFile();
    console.log(`pi-console 已停止 (PID ${pid}${h.legacy ? "，旧版实例" : ""})`);
    return true;
  }

  if (h.running && !h.isPiConsole) {
    console.error(`端口 ${PORT} 上运行的是其他程序，拒绝停止`);
    return false;
  }

  if (pidInfo?.pid) {
    if (isPidAlive(pidInfo.pid)) {
      killPid(pidInfo.pid);
      removePidFile();
      console.log(`pi-console 已停止 (PID ${pidInfo.pid})`);
      return true;
    }
    removePidFile();
    console.log("pi-console 未运行（已清理过期 PID 文件）");
    return true;
  }

  console.log("pi-console 未运行");
  return true;
}

async function cliStatus() {
  const h = await probeHealth();
  if (h.running && h.isPiConsole) {
    const pidLabel = h.info?.pid ? `PID ${h.info.pid}` : "PID 未知";
    const legacyLabel = h.legacy ? "，旧版实例" : "";
    console.log(`pi-console 运行中 (${pidLabel}${legacyLabel}) → http://${HOST}:${PORT}`);
    console.log(`agent dir → ${h.info.agentDir}`);
    return 0;
  }
  if (h.running) {
    console.log(`端口 ${PORT} 已被其他程序占用`);
    return 1;
  }
  console.log("pi-console 未运行");
  return 0;
}

const args = new Set(process.argv.slice(2));
const wantOpen = args.has("--open") || process.env.OPEN_BROWSER === "1";

let serverRef = null;
let shuttingDown = false;

function gracefulShutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  rpcManager.closeAllSse();
  rpcManager.stop().catch(() => {});
  cleanupOwnPidFile();
  if (serverRef) {
    serverRef.close(() => {
      process.exitCode = 0;
    });
    serverRef.closeIdleConnections?.();
    setTimeout(() => {
      serverRef.closeAllConnections?.();
      process.exit(0);
    }, 600).unref();
  } else {
    process.exitCode = 0;
  }
}

async function startServer() {
  process.on("SIGINT", gracefulShutdown);
  process.on("SIGTERM", gracefulShutdown);

  const server = http.createServer(async (req, res) => {
    try {
      const hostHeader = String(req.headers.host || "");
      const hostMatch = /^(127\.0\.0\.1|localhost)(?::(\d+))?$/i.exec(hostHeader);
      if (!hostMatch || (hostMatch[2] && hostMatch[2] !== String(PORT))) {
        return send(res, 403, { error: "forbidden host" });
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        const origin = req.headers.origin;
        if (origin && origin !== `http://127.0.0.1:${PORT}` && origin !== `http://localhost:${PORT}`) {
          return send(res, 403, { error: "forbidden origin" });
        }
        const secFetchSite = req.headers["sec-fetch-site"];
        if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
          return send(res, 403, { error: "forbidden origin" });
        }
      }

      const url = new URL(req.url, `http://${hostHeader}`);
      const key = `${req.method} ${url.pathname}`;

      if (key === "GET /api/chat/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-store",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        rpcManager.clients.add(res);
        res._pingTimer = setInterval(() => {
          if (!res.writableEnded) res.write(": ping\n\n");
        }, 20000);
        req.on("close", () => {
          clearInterval(res._pingTimer);
          rpcManager.clients.delete(res);
        });
        const snap = await rpcManager.getSnapshot().catch(() =>
          rpcManager.statusSnapshot({ state: null, messages: [], commands: [], forkMessages: [] })
        );
        if (!res.writableEnded) res.write(`event: status\ndata: ${JSON.stringify(snap)}\n\n`);
        return;
      }

      if (key in routes) {
        const body = req.method === "GET" ? {} : await readBody(req);
        const result = await routes[key](url.searchParams, body, req, res);
        if (req.method !== "GET" && /^\/api\/(skill|settings|prompt-template)/.test(url.pathname)) {
          invalidateStateCaches();
        }
        return send(res, 200, result, "application/json; charset=utf-8", req);
      }

      // static
      if (req.method === "GET") {
        const rel = url.pathname === "/" ? "/index.html" : url.pathname;
        const file = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^([/\\])+/, ""));
        if (!isUnder(file, PUBLIC_DIR)) return send(res, 403, { error: "forbidden" });
        const asset = await getStaticAsset(file, rel);
        if (asset) {
          const baseHeaders = {
            "content-type": asset.mime,
            "cache-control": asset.cacheControl,
            etag: asset.etag,
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer",
          };
          if (req.headers["if-none-match"] === asset.etag) {
            res.writeHead(304, baseHeaders);
            return res.end();
          }
          const wantsGzip = asset.gzipBuf && /\bgzip\b/i.test(String(req.headers["accept-encoding"] || ""));
          if (wantsGzip) {
            baseHeaders["content-encoding"] = "gzip";
            baseHeaders.vary = "Accept-Encoding";
          }
          res.writeHead(200, baseHeaders);
          return res.end(wantsGzip ? asset.gzipBuf : asset.buf);
        }
      }

      send(res, 404, { error: "not found" });
    } catch (err) {
      send(res, err.status || 400, { error: err.message || String(err) });
    }
  });
  serverRef = server;

  server.on("error", (err) => {
    cleanupOwnPidFile();
    if (err.code === "EADDRINUSE") {
      console.error(`端口 ${PORT} 已被占用，可先运行 stop.cmd 或设置 PORT 环境变量`);
    } else {
      console.error(`启动失败：${err.message}`);
    }
    process.exitCode = 1;
  });

  await mkdir(AGENT_DIR, { recursive: true });
  server.listen(PORT, HOST, () => {
    try {
      writeFileSync(PID_FILE, JSON.stringify({ pid: process.pid, port: PORT, token: INSTANCE_TOKEN }) + "\n", "utf8");
    } catch {}
    const url = `http://${HOST}:${PORT}`;
    console.log(`pi-console → ${url}`);
    console.log(`agent dir → ${AGENT_DIR}`);
    if (wantOpen) {
      openBrowser(url);
    }
  });
}

if (args.has("--start")) {
  process.exitCode = await cliStart({ open: wantOpen });
} else if (args.has("--stop")) {
  process.exitCode = (await cliStop()) ? 0 : 1;
} else if (args.has("--restart")) {
  const ok = await cliStop();
  process.exitCode = ok ? await cliStart({ open: wantOpen }) : 1;
} else if (args.has("--status")) {
  process.exitCode = await cliStatus();
} else {
  await startServer();
}
