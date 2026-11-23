#!/usr/bin/env node
// Pi Console — minimal local web panel for pi's config files.
// Zero dependencies. Reads/writes only inside the pi agent directory.

import http from "node:http";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { readFile, writeFile, mkdir, readdir, stat, rename, rm, access } from "node:fs/promises";

const AGENT_DIR =
  process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const PORT = Number(process.env.PORT || 7788);
const HOST = "127.0.0.1";
const PUBLIC_DIR = path.join(import.meta.dirname, "public");

const SKILLS_DIR = path.join(AGENT_DIR, "skills");
const DISABLED_DIR = path.join(AGENT_DIR, "skills-disabled");
const AGENTS_SKILLS_DIR = path.join(os.homedir(), ".agents", "skills");
// Pi scans ~/.agents/skills automatically. This single exclusion makes startup
// quiet; individual skills are re-enabled with "+<abs path>" entries.
const AGENTS_EXCLUDE = "!**/.agents/skills/**";
const SETTINGS_FILE = path.join(AGENT_DIR, "settings.json");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

// ---------- path safety ----------

function safePath(rel) {
  const abs = path.resolve(AGENT_DIR, rel);
  const prefix = AGENT_DIR.endsWith(path.sep) ? AGENT_DIR : AGENT_DIR + path.sep;
  if (abs !== AGENT_DIR && !abs.startsWith(prefix)) {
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
  const tmp = `${p}.${process.pid}.tmp`;
  await writeFile(tmp, text, "utf8");
  await rename(tmp, p);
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
    const key = path.resolve(d).toLowerCase();
    if (seenDirs.has(key)) return;
    seenDirs.add(key);
    let entries;
    try {
      entries = await readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        await walk(full, depth + 1);
      } else if (e.isSymbolicLink()) {
        const st = await stat(full).catch(() => null);
        if (!st) continue;
        if (st.isDirectory()) await walk(full, depth + 1);
        else if (st.isFile() && e.name === "SKILL.md") await pushSkill(full);
      } else if (e.name === "SKILL.md") {
        await pushSkill(full);
      }
    }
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

const posix = (p) => String(p).replace(/\\/g, "/");

function skillEntries(settings) {
  return Array.isArray(settings?.skills) ? settings.skills.map((s) => String(s)) : [];
}

// "+<path>" entries force-include a single skill that the blanket
// "!**/.agents/skills/**" exclusion would otherwise hide.
function enabledSkillPaths(settings) {
  const set = new Set();
  for (const entry of skillEntries(settings)) {
    const t = entry.trim();
    if (t.startsWith("+")) set.add(posix(path.resolve(expandHome(t.slice(1)))));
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

async function listSkills(settings) {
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
  for (const s of agents) s.enabled = forced.has(posix(s.dir));

  // "-<dir>" exact force-excludes: the panel's way to disable one skill inside
  // a linked directory (pi applyPatterns step 4 removes it from the set).
  const disabledLinked = new Set(
    skillEntries(settings || {})
      .map((e) => String(e).trim())
      .filter((e) => e.startsWith("-"))
      .map((e) => posix(expandHome(e.slice(1))))
  );

  const linked = [];
  for (const p of linkPathsFrom(settings || {})) {
    const abs = expandHome(p);
    if (!(await exists(abs))) {
      linked.push({ name: path.basename(abs), description: "（路径不存在）", file: abs, dir: abs, enabled: false, external: true, group: "linked", root: p, rootLabel: p, rootAbs: posix(abs), missing: true });
      continue;
    }
    const st = await stat(abs).catch(() => null);
    if (st?.isFile()) {
      if (path.basename(abs) !== "SKILL.md" && !abs.endsWith(".md")) continue;
      const text = await readText(abs, "");
      const { meta } = parseFrontmatter(text);
      linked.push({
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
      });
    } else {
      const found = await scanSkills(abs, { external: true, group: "linked", root: p, rootLabel: p });
      for (const s of found) s.enabled = !disabledLinked.has(posix(s.dir));
      linked.push(...found);
    }
  }

  const seen = new Set();
  const all = [...local, ...disabled, ...linked, ...agents].filter((s) => {
    if (seen.has(s.file)) return false;
    seen.add(s.file);
    return true;
  });

  return all
    .map((s) => ({
      ...s,
      rootAbs: s.rootAbs || s.root || posix(path.dirname(s.file)),
      file: s.external ? s.file : relPath(s.file),
      dir: s.external ? s.dir : relPath(s.dir),
    }))
    .sort((a, b) => (a.group === b.group ? a.name.localeCompare(b.name) : a.group.localeCompare(b.group)));
}

// ---------- state ----------

function maskSecret(v) {
  const s = String(v);
  if (s.length <= 4) return "••••";
  return "••••" + s.slice(-4);
}

// Never send credentials to the browser. Fields are replaced by a mask and a
// presence flag; PUT merges the real value back from disk when left blank.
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

async function getState() {
  const settings = await readJson(path.join(AGENT_DIR, "settings.json"), {});
  const [skills, mcp, models] = await Promise.all([
    listSkills(settings),
    readJson(path.join(AGENT_DIR, "mcp.json"), { mcpServers: {} }),
    readJson(path.join(AGENT_DIR, "models.json"), { providers: {} }),
  ]);
  const [append, system] = await Promise.all([
    readText(path.join(AGENT_DIR, "APPEND_SYSTEM.md"), ""),
    readText(path.join(AGENT_DIR, "SYSTEM.md"), ""),
  ]);
  return {
    agentDir: AGENT_DIR,
    agentsSkillsDir: AGENTS_SKILLS_DIR,
    skills,
    mcp,
    models: maskModels(models),
    settings,
    prompts: { append, system },
  };
}

// ---------- model catalog ----------

async function getCatalog() {
  const raw = await readText(path.join(AGENT_DIR, "models-store.json"), "{}");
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

async function probeStdio(server, timeoutMs) {
  let child;
  try {
    child = spawn(server.command, server.args || [], {
      cwd: server.cwd || AGENT_DIR,
      env: { ...process.env, ...(server.env || {}) },
      stdio: ["pipe", "pipe", "pipe"],
      shell: process.platform === "win32",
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

// ---------- http ----------

function send(res, code, body, type = "application/json; charset=utf-8") {
  if (Buffer.isBuffer(body)) {
    res.writeHead(code, { "content-type": type, "cache-control": "no-store" });
    return res.end(body);
  }
  const data = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(code, {
    "content-type": type,
    "cache-control": "no-store",
  });
  res.end(data);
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
  "GET /api/state": async () => getState(),

  // 读取最近一次 pi 会话中记录的真实系统提示词（按段返回）。
  // 另外从最近的会话里找一份「内置四段」快照（tools/rules/docs 都在，说明那次用的是
  // pi 内置提示词而非自定义 SYSTEM.md），供面板还原默认使用。
  "GET /api/prompt/live": async () => {
    const sessionsDir = path.join(AGENT_DIR, "sessions");
    const files = [];
    const walk = async (d, depth) => {
      if (depth > 2) return;
      let entries;
      try {
        entries = await readdir(d, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) await walk(full, depth + 1);
        else if (e.name.endsWith(".jsonl")) {
          try {
            files.push({ full, mtime: (await stat(full)).mtimeMs });
          } catch {}
        }
      }
    };
    await walk(sessionsDir, 0);
    if (!files.length) return { found: false };
    files.sort((a, b) => b.mtime - a.mtime);

    let latest = null;
    let latestFile = null;
    let builtin = null;
    let builtinFile = null;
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
        builtinFile = f;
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

  "GET /api/catalog": async () => ({ models: await getCatalog() }),

  "POST /api/mcp/test": async (_q, body) => {
    try {
      const r = await probeMcp(body.server || body, Number(body.timeoutMs) || 20000);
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
    const settings = await readJson(path.join(AGENT_DIR, "settings.json"), {});
    const linked = new Set(linkPathsFrom(settings).map((p) => expandHome(p)));
    return {
      roots: rootInfo,
      skills: out.map((s) => ({
        name: s.name,
        description: s.description,
        dir: s.dir,
        root: s.root,
        linked: [...linked].some((l) => s.dir === l || s.dir.startsWith(l + path.sep) || s.file === l),
      })),
    };
  },

  "POST /api/skills/link": async (_q, body) => {
    const input = String(body.path || "").trim();
    if (!input) throw new Error("需要路径");
    const abs = expandHome(input);
    if (!(await exists(abs))) throw new Error(`路径不存在：${abs}`);
    const stored = input.startsWith("~") ? input.replace(/\\/g, "/") : posix(abs);
    const absPosix = posix(abs);
    await mutateSettings((list) => {
      const plain = list
        .map((p) => String(p).trim())
        .filter((p) => p && !/^[!+-]/.test(p))
        .map((p) => posix(expandHome(p)));
      // 已被现有链接的父目录覆盖 → 无需新增
      if (plain.some((r) => absPosix === r || absPosix.startsWith(r + "/"))) return list;
      // 新路径覆盖了旧的单独链接 → 移除被吞并的条目
      const next = list.filter((p) => {
        const raw = String(p).trim();
        if (!raw || /^[!+-]/.test(raw)) return true;
        const e = posix(expandHome(raw));
        return !(e === absPosix || e.startsWith(absPosix + "/"));
      });
      return [...next, stored];
    });
    return { ok: true, path: stored };
  },

  "POST /api/skills/unlink": async (_q, body) => {
    const input = posix(expandHome(String(body.path || "").trim()));
    await mutateSettings((list) =>
      list.filter((p) => {
        const t = String(p).trim();
        // 保留 glob 排除规则（如 "!**/.agents/skills/**"）
        if (!t || t.startsWith("!")) return true;
        const e = posix(expandHome(t.replace(/^[+-]/, "")));
        // 级联清理：该路径自身及其子路径的链接/覆盖条目一并移除
        return !(e === input || e.startsWith(input + "/"));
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
    const from = posix(expandHome(fromRaw));
    const toAbs = expandHome(toRaw);
    if (!(await exists(toAbs))) throw new Error(`路径不存在：${toAbs}`);
    const to = posix(toAbs);
    const toStored = toRaw.startsWith("~") ? toRaw.replace(/\\/g, "/") : to;
    if (to === from) return { ok: true, path: toStored };

    const dropSubtree = (list, root) =>
      list.filter((p) => {
        const t = String(p).trim();
        if (!t || t.startsWith("!")) return true;
        const e = posix(expandHome(t.replace(/^[+-]/, "")));
        return !(e === root || e.startsWith(root + "/"));
      });

    await mutateSettings((list) => {
      let next = list;
      if (to.startsWith(from + "/")) {
        // to 在 from 内部：必须先移除 from 子树，再添加 to
        next = dropSubtree(next, from);
        return next.includes(toStored) ? next : [...next, toStored];
      }
      // to 已被现有其他根覆盖 → 不新增，只清理 from 子树
      const covered = next
        .map((p) => String(p).trim())
        .some((p) => {
          if (!p || /^[!+-]/.test(p)) return false;
          const r = posix(expandHome(p));
          return r !== from && (to === r || to.startsWith(r + "/"));
        });
      if (!covered) {
        next = next.filter((p) => {
          const t = String(p).trim();
          if (!t || /^[!+-]/.test(t)) return true;
          const e = posix(expandHome(t));
          return !(e === to || e.startsWith(to + "/"));
        });
        if (!next.includes(toStored)) next = [...next, toStored];
      }
      return dropSubtree(next, from);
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
        if (dir === target) continue;
        await mkdir(path.dirname(target), { recursive: true });
        await rename(dir, target);
      }
      return { ok: true };
    }

    const set = targets.map((d) => posix(path.resolve(d)));
    await mutateSettings((list) => {
      const strip = (t) => posix(expandHome(String(t).trim().replace(/^[+-]/, "")));
      if (group === "linked") {
        // A linked directory is loaded by its plain path entry; toggling one
        // skill inside it only touches pi's "-<dir>" exact force-exclude so
        // the source entry (and the skill's listing) stays intact.
        const kept = list.filter((entry) => {
          const t = String(entry).trim();
          return !(t.startsWith("-") && set.includes(strip(t)));
        });
        return enabled ? kept : [...kept, ...set.map((d) => "-" + d)];
      }
      const kept = list.filter((entry) => !set.includes(strip(entry)));
      return enabled ? [...kept, ...set.map((d) => "+" + d)] : kept;
    });
    return { ok: true };
  },

  "POST /api/models/fetch": async (_q, body) => {
    const name = String(body.provider || "");
    const file = path.join(AGENT_DIR, "models.json");
    const modelsJson = await readJson(file, { providers: {} });
    const p = modelsJson.providers?.[name] || {};
    const baseUrl = String(body.baseUrl || p.baseUrl || "").replace(/\/+$/, "");
    if (!baseUrl) throw new Error("这个供应商没有 baseUrl");

    let key = String(body.apiKey || p.apiKey || "");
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
    const p = modelsJson.providers?.[name] || {};
    const m = (p.models || []).find((x) => x.id === modelId) || {};
    const api = String(m.api || p.api || "");
    const baseUrl = String(m.baseUrl || p.baseUrl || "").replace(/\/+$/, "");
    if (!baseUrl) throw new Error("这个模型没有 baseUrl");

    let key = String(p.apiKey || "");
    const envMatch = /^\$\{?([A-Za-z0-9_]+)\}?$/.exec(key);
    if (envMatch) key = process.env[envMatch[1]] || "";

    const headers = { accept: "application/json", ...(p.headers || {}), ...(m.headers || {}) };
    if (key) headers.Authorization = `Bearer ${key}`;
    if (!headers["content-type"]) headers["content-type"] = "application/json";

    const t0 = Date.now();
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: modelId, messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false }),
      signal: AbortSignal.timeout(Number(body.timeoutMs) || 30000),
    });
    const text = await res.text();
    const ms = Date.now() - t0;
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return {
      ok: true,
      ms,
      model: json?.model || modelId,
      reply: json?.choices?.[0]?.message?.content?.slice(0, 100) ?? null,
      usage: json?.usage || null,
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
    if (dir === target) return { ok: true };
    await mkdir(path.dirname(target), { recursive: true });
    await rename(dir, target);
    return { ok: true, dir: relPath(target) };
  },

  "DELETE /api/skill": async (q) => {
    const dir = safePath(q.get("dir") || "");
    const parent = path.dirname(dir);
    if (parent !== SKILLS_DIR && parent !== DISABLED_DIR) {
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
    for (const [name, s] of Object.entries(servers)) {
      if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`invalid server name: ${name}`);
      if (!s || typeof s !== "object") throw new Error(`invalid server: ${name}`);
      if (!s.command && !s.url) throw new Error(`server "${name}" needs command or url`);
      // merge back masked header values the UI never received
      const old = current.mcpServers?.[name];
      if (s.headers && old?.headers) {
        for (const [k, v] of Object.entries(s.headers)) {
          if (v === "" && old.headers[k]) s.headers[k] = old.headers[k];
        }
      }
    }
    await writeJson(file, { mcpServers: servers });
    return { ok: true };
  },

  "PUT /api/models": async (_q, body) => {
    const providers = body.providers;
    if (!providers || typeof providers !== "object" || Array.isArray(providers)) {
      throw new Error("providers must be an object");
    }
    const file = path.join(AGENT_DIR, "models.json");
    const current = await readJson(file, { providers: {} });
    for (const [name, p] of Object.entries(providers)) {
      if (!p || typeof p !== "object") throw new Error(`invalid provider: ${name}`);
      if (p.models && !Array.isArray(p.models)) throw new Error(`models of "${name}" must be an array`);
      // pi 的 schema 对所有字符串字段要求 minLength: 1，空字符串一律清掉再校验
      for (const k of Object.keys(p)) if (p[k] === "") delete p[k];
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
      delete p._apiKeyMask;
      delete p._headersMask;
      const old = current.providers?.[name];
      if (!p.apiKey) {
        if (old?.apiKey) p.apiKey = old.apiKey;
        else delete p.apiKey;
      }
      // headers are not edited in this UI; keep whatever was on disk
      if (!p.headers || Object.keys(p.headers).length === 0) {
        if (old?.headers) p.headers = old.headers;
        else delete p.headers;
      }
    }
    const out = { $schema: "https://pi.dev/schemas/models.schema.json", providers };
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
};

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const key = `${req.method} ${url.pathname}`;

    if (key in routes) {
      const body = req.method === "GET" ? {} : await readBody(req);
      const result = await routes[key](url.searchParams, body);
      return send(res, 200, result);
    }

    // static
    if (req.method === "GET") {
      const rel = url.pathname === "/" ? "/index.html" : url.pathname;
      const file = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^([/\\])+/, ""));
      if (!file.startsWith(PUBLIC_DIR)) return send(res, 403, { error: "forbidden" });
      if (await exists(file)) {
        const ext = path.extname(file);
        return send(res, 200, await readFile(file), MIME[ext] || "application/octet-stream");
      }
    }

    send(res, 404, { error: "not found" });
  } catch (err) {
    send(res, 400, { error: err.message || String(err) });
  }
});

await mkdir(AGENT_DIR, { recursive: true });
server.listen(PORT, HOST, () => {
  console.log(`pi-console → http://${HOST}:${PORT}`);
  console.log(`agent dir → ${AGENT_DIR}`);
});
