const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

let state = null;
let working = { mcp: null, models: null };
const filters = { skills: "", mcp: "", providers: "" };
const mcpStatus = {};   // name -> { state, tools, error }
const modelStatus = {}; // "provider/model" -> { state, ms, error }
let catalogCache = null;

// ---------- utils ----------

function toast(msg, isError = false) {
  const el = $("#toast");
  el.textContent = msg;
  el.className = "toast show" + (isError ? " error" : "");
  clearTimeout(el._t);
  el._t = setTimeout(() => (el.className = "toast"), 2200);
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function parseKV(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i < 0) continue;
    out[t.slice(0, i).trim()] = t.slice(i + 1).trim();
  }
  return out;
}

const fmtKV = (obj) =>
  Object.entries(obj || {})
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");

const parseLines = (text) => text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
const fmtLines = (arr) => (Array.isArray(arr) ? arr.join("\n") : "");

// ---------- tabs ----------

const TAB_KEY = "pi-console.tab";

function showTab(name) {
  $$("#nav button").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  $$(".tab").forEach((s) => s.classList.toggle("active", s.id === `tab-${name}`));
  document.documentElement.dataset.tab = name;
  try {
    localStorage.setItem(TAB_KEY, name);
  } catch {}
}

$("#nav").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-tab]");
  if (btn) showTab(btn.dataset.tab);
});

// ---------- load ----------

async function load() {
  state = await api("GET", "/api/state");
  working.mcp = structuredClone(state.mcp?.mcpServers || {});
  // 保存会整体刷新 working；记住详情展开状态，避免每次保存后面板收起
  const openMap = {};
  for (const [pn, p] of Object.entries(working.models || {}))
    for (const m of p.models || []) if (m.id && m._open) openMap[`${pn}/${m.id}`] = true;
  working.models = structuredClone(state.models?.providers || {});
  for (const [pn, p] of Object.entries(working.models))
    for (const m of p.models || []) if (openMap[`${pn}/${m.id}`]) m._open = true;
  $("#agentDir").textContent = state.agentDir;
  renderSkills();
  renderMcp();
  renderDefaults(); // 先确立默认区的选中值
  renderProviders(); // 再渲染供应商（会同步刷新默认区可选项）
  renderPrompt();
}

// ---------- skills ----------

const SKILL_GROUP_LABEL = { local: "本机", linked: "链接", agents: "自动发现" };
const FOLD_KEY = "pi-console.skillFold";

function foldState() {
  try {
    return JSON.parse(localStorage.getItem(FOLD_KEY)) || {};
  } catch {
    return {};
  }
}

function setFold(key, folded) {
  const m = foldState();
  m[key] = folded ? 1 : 0;
  localStorage.setItem(FOLD_KEY, JSON.stringify(m));
}

// 把 skills 按来源路径分组；组内启用优先、再按名称排序；
// 含启用技能的组排在最前面。
function skillGroups(rows) {
  const map = new Map();
  for (const s of rows) {
    const key = s.rootAbs || s.root || s.group || "local";
    if (!map.has(key)) {
      map.set(key, {
        key,
        label: s.rootLabel || s.root || key,
        group: s.group || "local",
        skills: [],
      });
    }
    map.get(key).skills.push(s);
  }
  const groups = [...map.values()];
  for (const g of groups) {
    g.on = g.skills.filter((s) => s.enabled).length;
    g.skills.sort((a, b) => (a.enabled !== b.enabled ? (a.enabled ? -1 : 1) : a.name.localeCompare(b.name)));
  }
  return groups.sort((a, b) => (b.on > 0 ? 1 : 0) - (a.on > 0 ? 1 : 0));
}

function renderSkills() {
  const list = $("#skillList");
  const q = filters.skills.toLowerCase();
  const all = state.skills;
  const rows = q
    ? all.filter(
        (s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q)
      )
    : all;
  const enabledTotal = all.filter((s) => s.enabled).length;
  $("#skillCount").textContent = `已启用 ${enabledTotal} / ${all.length}`;

  const groups = skillGroups(rows);
  const foldBtns =
    groups.length > 1
      ? `<button data-fold-all="0">全部展开</button><button data-fold-all="1">全部收起</button>`
      : "";
  $("#skillBulk").innerHTML = foldBtns;

  if (!rows.length) {
    list.innerHTML = q
      ? `<div class="empty">没有匹配的 skill。</div>`
      : `<div class="empty">还没有 skill。点「+ 新建」创建一个 <code>SKILL.md</code>，「添加路径」可引入其他目录的 skills。</div>`;
    return;
  }

  const manual = foldState();
  list.innerHTML = groups
    .map((g) => {
      // 搜索时始终展开；否则默认折叠「全部停用且数量多」的组
      const folded = q
        ? false
        : manual[g.key] !== undefined
          ? !!manual[g.key]
          : g.on === 0 && g.skills.length > 6;
      const tag = g.key.endsWith("skills-disabled") ? "已停用区" : SKILL_GROUP_LABEL[g.group] || g.group;
      const linkedActions =
        g.group === "linked"
          ? `<button class="ghost" data-gedit="${esc(g.key)}" data-glabel="${esc(g.label)}" title="修改这个路径">编辑</button>
             <button class="ghost danger" data-gdel="${esc(g.key)}" title="移除该路径链接（目录与文件不会被删除）">删除</button>`
          : "";
      return `
    <div class="skill-group ${folded ? "folded" : ""}" data-gkey="${esc(g.key)}">
      <div class="skill-group-head" data-fold>
        <span class="fold">▾</span>
        <span class="g-path" title="${esc(g.label)}">${esc(g.label)}</span>
        <span class="group-tag ${g.group}">${tag}</span>
        <span class="g-count ${g.on ? "has-on" : ""}">${g.on ? `已启用 ${g.on}` : "未启用"} / ${g.skills.length}</span>
        <span class="g-actions">
          ${linkedActions}
          <button class="ghost" data-gbulk data-gkey="${esc(g.key)}" data-enabled="false" ${g.on ? "" : "disabled"}>全部关闭</button>
          <button class="ghost" data-gbulk data-gkey="${esc(g.key)}" data-enabled="true" ${g.on === g.skills.length ? "disabled" : ""}>全部开启</button>
        </span>
      </div>
      <div class="skill-items">
        ${g.skills
          .map((s) => {
            const group = s.group || "local";
            return `
        <div class="item skill-item ${s.enabled ? "" : "off"}" data-skill-file="${esc(s.file)}" title="点击查看详情">
          <button class="switch ${s.enabled ? "on" : ""}" data-skill-toggle data-group="${group}" data-dir="${esc(s.dir)}" data-enabled="${s.enabled}" title="${s.enabled ? "停用" : "启用"}"></button>
          <div class="skill-main">
            <div class="skill-title"><span class="item-title">${esc(s.name)}</span><span class="group-tag ${group}">${SKILL_GROUP_LABEL[group] || group}</span></div>
            <div class="skill-desc">${esc(s.description) || "（无描述，Pi 不会加载）"}</div>
            ${s.external ? `<div class="skill-path">${esc(s.dir)}</div>` : ""}
          </div>
          <div class="item-actions">
            ${group === "local" ? `<button data-skill-edit="${esc(s.file)}">编辑</button>` : ""}
            ${group === "local" ? `<button class="ghost danger" data-skill-del="${esc(s.dir)}" title="删除">✕</button>` : ""}
          </div>
        </div>`;
          })
          .join("")}
      </div>
    </div>`;
    })
    .join("");
}

$("#skillBulk").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-fold-all]");
  if (!btn) return;
  const folded = btn.dataset.foldAll === "1";
  for (const g of document.querySelectorAll(".skill-group")) {
    g.classList.toggle("folded", folded);
    setFold(g.dataset.gkey, folded);
  }
});

// 修改链接路径：顺序与子路径归并由后端 /api/skills/relink 统一处理
async function relinkPath(oldKey, newPath) {
  await api("POST", "/api/skills/relink", { from: oldKey, to: newPath });
}

$("#skillList").addEventListener("click", async (e) => {
  const gbulk = e.target.closest("[data-gbulk]");
  if (gbulk) {
    const gEl = gbulk.closest(".skill-group");
    const g = state.skills.filter((s) => (s.rootAbs || s.root || s.group) === gEl.dataset.gkey);
    const enabled = gbulk.dataset.enabled === "true";
    const dirs = g.filter((s) => s.enabled !== enabled).map((s) => s.dir);
    if (!dirs.length) return;
    gbulk.disabled = true;
    try {
      await api("POST", "/api/skills/state", { group: g[0].group, enabled, dirs });
      await load();
      toast(enabled ? `已启用 ${dirs.length} 个` : `已关闭 ${dirs.length} 个`);
    } catch (err) {
      toast(err.message, true);
    } finally {
      gbulk.disabled = false;
    }
    return;
  }
  if (e.target.closest("[data-fold]") && !e.target.closest("button")) {
    const gEl = e.target.closest(".skill-group");
    const folded = gEl.classList.toggle("folded");
    setFold(gEl.dataset.gkey, folded);
    return;
  }
  const btn = e.target.closest("button");
  if (!btn) {
    // 点击行空白处 → 预览
    const row = e.target.closest("[data-skill-file]");
    const s = row && state.skills.find((x) => x.file === row.dataset.skillFile);
    if (s) openSkillView(s);
    return;
  }
  try {
    if (btn.hasAttribute("data-skill-toggle")) {
      await api("POST", "/api/skills/state", {
        group: btn.dataset.group,
        dir: btn.dataset.dir,
        enabled: btn.dataset.enabled !== "true",
      });
      await load();
      toast("已切换，重启 pi 或 /reload 生效");
    } else if (btn.dataset.skillEdit) {
      await openSkillDialog(btn.dataset.skillEdit);
    } else if (btn.dataset.gdel) {
      if (!confirm(`移除路径链接 ${btn.dataset.gdel}？\n目录与文件不会被删除，只是 pi 不再扫描它。`)) return;
      await api("POST", "/api/skills/unlink", { path: btn.dataset.gdel });
      await load();
      toast("已移除链接路径");
    } else if (btn.dataset.gedit) {
      const np = prompt("修改 skills 路径：", btn.dataset.glabel || btn.dataset.gedit);
      if (!np || !np.trim()) return;
      try {
        await relinkPath(btn.dataset.gedit, np.trim());
        await load();
        toast("路径已更新");
      } catch (err) {
        toast(err.message, true);
      }
    } else if (btn.dataset.skillDel) {
      if (!confirm("删除这个 skill 目录？不可恢复。")) return;
      await api("DELETE", `/api/skill?dir=${encodeURIComponent(btn.dataset.skillDel)}`);
      await load();
      toast("已删除");
    }
  } catch (err) {
    toast(err.message, true);
  }
});

// ---------- skill 预览 ----------

const viewDlg = $("#skillViewDialog");

async function openSkillView(s) {
  $("#skillViewTitle").textContent = s.name;
  $("#skillViewDesc").textContent = s.description || "（无描述，Pi 不会加载）";
  $("#skillViewScope").textContent = `${SKILL_GROUP_LABEL[s.group] || s.group} · ${s.rootLabel || s.root || ""}`;
  const st = $("#skillViewStatus");
  st.textContent = s.enabled ? "已启用" : "已停用";
  st.className = s.enabled ? "on-text" : "dim";
  $("#skillViewFile").textContent = s.file;
  $("#skillViewBody").textContent = "加载中…";
  viewDlg.showModal();
  try {
    const data = await api("GET", `/api/skill?file=${encodeURIComponent(s.file)}`);
    $("#skillViewFile").textContent = data.abs;
    $("#skillViewBody").textContent = (data.body || "").trim() || "（正文为空）";
  } catch (err) {
    $("#skillViewBody").textContent = `读取失败：${err.message}`;
  }
}

$("#skillViewClose").onclick = () => viewDlg.close();
$("#skillViewCopy").onclick = async () => {
  try {
    await navigator.clipboard.writeText($("#skillViewFile").textContent);
    toast("路径已复制");
  } catch {
    toast("复制失败", true);
  }
};

const dlg = $("#skillDialog");
const form = $("#skillForm");

$("#skillSearch").oninput = (e) => {
  filters.skills = e.target.value;
  renderSkills();
};

const importDlg = $("#importDialog");
$("#importSkill").onclick = () => {
  $("#importForm").reset();
  importDlg.showModal();
};
$("#cancelImport").onclick = () => importDlg.close();

// ---------- link local skills ----------

const linkDlg = $("#linkDialog");

async function linkPath(p) {
  try {
    await api("POST", "/api/skills/link", { path: p });
    await load();
    toast(`已链接 ${p}`);
    linkDlg.close();
  } catch (err) {
    toast(err.message, true);
  }
}

function renderLinkList(data) {
  const box = $("#linkList");
  const roots = (data.roots || []).filter((r) => r.exists);
  const skills = data.skills || [];
  const head = roots.length
    ? `<div class="link-roots">${roots.map((r) => `<span class="ctx">${esc(r.path)} · ${r.count}</span>`).join("")}</div>`
    : "";
  if (!skills.length) {
    box.innerHTML = `${head}<div class="empty">常见位置里没找到 skill。直接在上面粘贴一个路径。</div>`;
    return;
  }
  box.innerHTML =
    head +
    skills
      .map(
        (s, i) => `
    <button class="catalog-row" data-link-row="${i}">
      <span class="cat-id">${esc(s.name)}</span>
      <span class="cat-name">${esc(s.description || "")}</span>
      <span class="cat-prov">${esc(s.root)}</span>
      ${s.linked ? `<span class="tag">已链接</span>` : ""}
    </button>`
      )
      .join("");
  box._rows = skills;
}

$("#linkSkill").onclick = async () => {
  $("#linkPath").value = "";
  $("#linkList").innerHTML = `<div class="empty">扫描中…</div>`;
  linkDlg.showModal();
  try {
    renderLinkList(await api("GET", "/api/skills/discover"));
  } catch (err) {
    $("#linkList").innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
};

$("#linkClose").onclick = () => linkDlg.close();
$("#linkPathBtn").onclick = () => {
  const p = $("#linkPath").value.trim();
  if (p) linkPath(p);
};
$("#linkPath").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    const p = e.target.value.trim();
    if (p) linkPath(p);
  }
});
$("#linkList").addEventListener("click", (e) => {
  const row = e.target.closest("[data-link-row]");
  if (!row) return;
  const item = $("#linkList")._rows[+row.dataset.linkRow];
  if (!item || item.linked) return;
  linkPath(item.dir);
});
$("#importForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  try {
    const r = await api("POST", "/api/skill/import", {
      url: f.url.value.trim(),
      name: f.name.value.trim(),
    });
    importDlg.close();
    await load();
    toast(`已导入 ${r.name}`);
  } catch (err) {
    toast(err.message, true);
  }
});

async function openSkillDialog(file) {
  form.reset();
  const f = form.elements;
  form.dataset.mode = file ? "edit" : "new";
  if (file) {
    const data = await api("GET", `/api/skill?file=${encodeURIComponent(file)}`);
    form.dataset.file = data.file;
    $("#skillDialogTitle").textContent = `编辑 Skill · ${data.meta.name || ""}`;
    f.name.value = data.meta.name || "";
    f.name.readOnly = true;
    f.description.value = data.meta.description || "";
    f.disableModelInvocation.checked = data.meta["disable-model-invocation"] === "true";
    f.body.value = data.body;
  } else {
    form.dataset.file = "";
    $("#skillDialogTitle").textContent = "新建 Skill";
    f.name.readOnly = false;
  }
  dlg.showModal();
}

$("#newSkill").onclick = () => openSkillDialog(null);
$("#cancelSkill").onclick = () => dlg.close();

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = form.elements;
  try {
    const meta = {
      name: f.name.value.trim(),
      description: f.description.value.trim(),
      "disable-model-invocation": f.disableModelInvocation.checked ? "true" : "",
    };
    if (form.dataset.mode === "edit") {
      await api("PUT", "/api/skill", {
        file: form.dataset.file,
        meta,
        body: f.body.value,
      });
    } else {
      await api("POST", "/api/skill", {
        name: meta.name,
        description: meta.description,
        disableModelInvocation: f.disableModelInvocation.checked,
        body: f.body.value,
      });
    }
    dlg.close();
    await load();
    toast("已保存");
  } catch (err) {
    toast(err.message, true);
  }
});

// ---------- mcp ----------

const statusBadge = (name) => {
  const st = mcpStatus[name];
  if (!st || st.state === "idle") return "";
  if (st.state === "loading") return `<span class="badge muted">测试中…</span>`;
  if (st.state === "ok") return `<span class="badge ok" title="${esc(st.tools.map((t) => t.name).join(", "))}">✓ ${st.tools.length} 个工具</span>`;
  return `<span class="badge err" title="${esc(st.error || "")}">✗ 连接失败</span>`;
};

const mcpOpen = new Set(); // 展开编辑中的服务器名

const mcpSummary = (s) =>
  s.url
    ? `http · ${s.url}`
    : `stdio · ${[s.command, ...(s.args || [])].filter(Boolean).join(" ")}`;

function mcpEditFields(name, s) {
  const isHttp = !!s.url;
  // npx 每次启动都会去 registry 解析一次版本；缓存里是旧版本时要原地替换，
  // 撞上 npm 的 arborist bug 就抛 `Invalid Version:`，pi 那边只看到
  // "MCP connection closed"。钉住版本能绕开这条替换路径。
  const npxArgs = /^npx(\.cmd)?$/i.test(String(s.command || "").trim()) ? (s.args || []).map(String) : null;
  const npxPkg = npxArgs && npxArgs.find((a) => !a.startsWith("-"));
  const unpinned = npxPkg && !npxPkg.slice(1).includes("@");
  return `
  <div class="mcp-edit">
    <div class="row">
      <label style="flex:0 0 200px">名称 <input data-field="__name" value="${esc(name)}" /></label>
      <label style="flex:0 0 120px">传输
        <select data-field="__transport">
          <option value="stdio" ${isHttp ? "" : "selected"}>stdio</option>
          <option value="http" ${isHttp ? "selected" : ""}>HTTP</option>
        </select>
      </label>
    </div>
    ${
      isHttp
        ? `<label>URL <input data-field="url" value="${esc(s.url || "")}" placeholder="https://example.com/mcp" /></label>
           <label>Headers <span class="note">每行 KEY=VALUE</span><textarea rows="2" data-field="headers">${esc(fmtKV(s.headers))}</textarea></label>`
        : `<label>命令 <input data-field="command" value="${esc(s.command || "")}" placeholder="npx" /></label>
           <label>参数 <span class="note">每行一个</span><textarea rows="2" data-field="args">${esc(fmtLines(s.args))}</textarea></label>
           <label>环境变量 <span class="note">每行 KEY=VALUE</span><textarea rows="2" data-field="env">${esc(fmtKV(s.env))}</textarea></label>`
    }
    ${
      unpinned
        ? `<div class="mcp-hint">没有钉版本：npx 每次启动都会解析最新版，缓存里是旧版本时要原地替换，npm 出错时 pi 只报 “MCP connection closed”。改成具体版本（如 <code>${esc(npxPkg)}@1.2.3</code>）就不会再走这条替换路径；想跟着更新写 <code>${esc(npxPkg)}@latest</code> 也行，出问题时清掉 <code>%LOCALAPPDATA%\\npm-cache\\_npx</code> 下对应目录。</div>`
        : ""
    }
    <label>描述 <input data-field="description" value="${esc(s.description || "")}" placeholder="一句话说明这个服务器提供什么" /></label>
    <div class="actions right" style="margin-top:4px"><button data-mcp-test="${esc(name)}">测试连接</button></div>
  </div>`;
}

function renderMcp() {
  const list = $("#mcpList");
  const q = filters.mcp.toLowerCase();
  const all = Object.keys(working.mcp);
  const names = q ? all.filter((n) => n.toLowerCase().includes(q)) : all;
  if (!names.length) {
    list.innerHTML = q
      ? `<div class="empty">没有匹配的服务器。</div>`
      : `<div class="empty">还没有 MCP 服务器。用上面的「智能添加」粘贴一条命令，或点「+ 添加」。</div>`;
    return;
  }
  list.innerHTML = names
    .map((name) => {
      const s = working.mcp[name];
      const enabled = s.enabled !== false;
      const st = mcpStatus[name];
      const dot = !enabled
        ? "off"
        : st?.state === "ok"
          ? "ok"
          : st?.state === "error"
            ? "err"
            : st?.state === "loading"
              ? "loading"
              : "idle";
      const statusText = !enabled
        ? "已停用"
        : st?.state === "ok"
          ? `已连接 · ${st.tools.length} 个工具`
          : st?.state === "error"
            ? st.error || "连接失败"
            : st?.state === "loading"
              ? "测试中…"
              : "未测试";
      const open = mcpOpen.has(name);
      return `
    <div class="item mcp-item ${enabled ? "" : "off"}" data-mcp="${esc(name)}">
      <div class="mcp-row">
        <span class="dot ${dot}" title="${esc(statusText)}"></span>
        <div class="mcp-main" data-mcp-expand="${esc(name)}" title="点击${open ? "收起" : "展开"}编辑">
          <div class="mcp-name-line"><span class="item-title">${esc(name)}</span>${statusBadge(name)}</div>
          <div class="mcp-summary">${esc(mcpSummary(s))}</div>
          ${st?.state === "error" ? `<div class="mcp-error" title="${esc(st.error || "")}">${esc(st.error || "")}</div>` : ""}
          ${st?.state === "ok" && st.tools.length ? `<div class="tools">${st.tools.map((t) => `<code title="${esc(t.description)}">${esc(t.name)}</code>`).join("")}</div>` : ""}
        </div>
        <button class="switch ${enabled ? "on" : ""}" data-mcp-enabled="${esc(name)}" title="${enabled ? "停用" : "启用"}（保存后生效）"></button>
        <button class="ghost" data-mcp-edit="${esc(name)}" title="${open ? "收起" : "编辑"}">${open ? "▴" : "▾"}</button>
        <button class="ghost danger" data-mcp-del="${esc(name)}" title="删除">✕</button>
      </div>
      ${open ? mcpEditFields(name, s) : ""}
    </div>`;
    })
    .join("");
}

$("#mcpList").addEventListener("input", (e) => {
  const el = e.target;
  const item = el.closest("[data-mcp]");
  if (!item) return;
  const name = item.dataset.mcp;
  const s = working.mcp[name];
  const f = el.dataset.field;
  if (!s || !f) return;

  if (f === "__name") return; // handled on change
  if (f === "__transport") {
    if (el.value === "http") {
      delete s.command; delete s.args; delete s.env;
      s.url = s.url || "";
    } else {
      delete s.url; delete s.headers;
      s.command = s.command || "";
    }
    renderMcp();
    return;
  }
  if (f === "enabled") s.enabled = el.checked;
  else if (f === "args") s.args = parseLines(el.value);
  else if (f === "env" || f === "headers") s[f] = parseKV(el.value);
  else s[f] = el.value;
});

$("#mcpList").addEventListener("change", (e) => {
  const el = e.target;
  const item = el.closest("[data-mcp]");
  if (!item || el.dataset.field !== "__name") return;
  const oldName = item.dataset.mcp;
  const newName = el.value.trim();
  if (!newName || newName === oldName) return;
  if (!/^[A-Za-z0-9_-]+$/.test(newName)) {
    toast("名称只能包含字母、数字、_ 和 -", true);
    el.value = oldName;
    return;
  }
  if (working.mcp[newName]) {
    toast("名称已存在", true);
    el.value = oldName;
    return;
  }
  const entries = Object.entries(working.mcp).map(([k, v]) => [k === oldName ? newName : k, v]);
  working.mcp = Object.fromEntries(entries);
  if (mcpOpen.has(oldName)) {
    mcpOpen.delete(oldName);
    mcpOpen.add(newName);
  }
  renderMcp();
});

$("#mcpList").addEventListener("click", async (e) => {
  const testBtn = e.target.closest("[data-mcp-test]");
  if (testBtn) {
    const name = testBtn.dataset.mcpTest;
    const server = working.mcp[name];
    if (!server) return;
    mcpStatus[name] = { state: "loading", tools: [] };
    renderMcp();
    try {
      const r = await api("POST", "/api/mcp/test", { server });
      mcpStatus[name] = r.ok
        ? { state: "ok", tools: r.tools || [] }
        : { state: "error", tools: [], error: r.error };
      if (!r.ok) toast(r.error || "连接失败", true);
      else toast(`已连接，${(r.tools || []).length} 个工具`);
    } catch (err) {
      mcpStatus[name] = { state: "error", tools: [], error: err.message };
      toast(err.message, true);
    }
    renderMcp();
    return;
  }

  const switchBtn = e.target.closest("[data-mcp-enabled]");
  if (switchBtn) {
    const s = working.mcp[switchBtn.dataset.mcpEnabled];
    if (!s) return;
    if (s.enabled === false) delete s.enabled;
    else s.enabled = false;
    renderMcp();
    return;
  }

  const expandBtn = e.target.closest("[data-mcp-edit]");
  if (expandBtn) {
    const name = expandBtn.dataset.mcpEdit;
    if (mcpOpen.has(name)) mcpOpen.delete(name);
    else mcpOpen.add(name);
    renderMcp();
    return;
  }

  // 点击行主体也能展开/收起（不拦截内部控件）
  const main = e.target.closest("[data-mcp-expand]");
  if (main && !e.target.closest("button, input, textarea, select, code, a")) {
    const name = main.dataset.mcpExpand;
    if (mcpOpen.has(name)) mcpOpen.delete(name);
    else mcpOpen.add(name);
    renderMcp();
    return;
  }

  const btn = e.target.closest("[data-mcp-del]");
  if (!btn) return;
  delete working.mcp[btn.dataset.mcpDel];
  mcpOpen.delete(btn.dataset.mcpDel);
  delete mcpStatus[btn.dataset.mcpDel];
  renderMcp();
});

$("#mcpSmartParse").onclick = async () => {
  const text = $("#mcpSmartInput").value.trim();
  if (!text) return;
  try {
    const parsed = await api("POST", "/api/mcp/parse", { text });
    const list = parsed.servers ? Object.entries(parsed.servers) : [[parsed.name, parsed.server]];
    let lastName = "";
    for (const [rawName, server] of list) {
      let name = rawName;
      if (!name) {
        const guess = (server.args || []).find((a) => a.includes("server-") || a.includes("/mcp"));
        name = guess
          ? guess.replace(/^@[^/]+\//, "").replace(/^server-/, "").replace(/[^a-z0-9-]/gi, "-").toLowerCase()
          : "server";
      }
      let final = name;
      let i = 2;
      while (working.mcp[final]) final = `${name}${i++}`;
      working.mcp[final] = { ...server, enabled: true };
      lastName = final;
    }
    $("#mcpSmartInput").value = "";
    fitSmartInput();
    renderMcp();
    toast(`已添加 ${list.length > 1 ? `${list.length} 个服务器` : lastName}，记得点保存`);
  } catch (err) {
    toast(err.message, true);
  }
};

$("#mcpSmartInput").addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") $("#mcpSmartParse").click();
});

// 粘贴多行 JSON 时自动增高，保证内容全部可见
const fitSmartInput = () => {
  const el = $("#mcpSmartInput");
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, Math.round(window.innerHeight * 0.5)) + "px";
};
$("#mcpSmartInput").addEventListener("input", fitSmartInput);

$("#mcpSearch").oninput = (e) => {
  filters.mcp = e.target.value;
  renderMcp();
};

$("#newMcp").onclick = () => {
  let name = "server";
  let i = 2;
  while (working.mcp[name]) name = `server${i++}`;
  working.mcp[name] = { command: "", args: [], enabled: true };
  renderMcp();
};

$("#saveMcp").onclick = async () => {
  try {
    await api("PUT", "/api/mcp", { mcpServers: working.mcp });
    await load();
    toast("MCP 已保存");
  } catch (err) {
    toast(err.message, true);
  }
};

$("#testAllMcp").onclick = async () => {
  const names = Object.keys(working.mcp).filter((n) => working.mcp[n].enabled !== false);
  if (!names.length) return toast("没有启用的服务器");
  const btn = $("#testAllMcp");
  btn.disabled = true;
  for (const n of names) mcpStatus[n] = { state: "loading", tools: [] };
  renderMcp();
  await Promise.all(
    names.map(async (n) => {
      try {
        const r = await api("POST", "/api/mcp/test", { server: working.mcp[n] });
        mcpStatus[n] = r.ok
          ? { state: "ok", tools: r.tools || [] }
          : { state: "error", tools: [], error: r.error };
      } catch (err) {
        mcpStatus[n] = { state: "error", tools: [], error: err.message };
      }
    })
  );
  renderMcp();
  btn.disabled = false;
  const ok = names.filter((n) => mcpStatus[n].state === "ok").length;
  toast(`测试完成：${ok}/${names.length} 个可连接`, ok < names.length);
};

// ---------- providers ----------

const APIS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai", "azure-openai-responses"];
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
// pi 自身默认 128K；面板里新建的模型默认写 256K
const DEFAULT_CONTEXT = 256000;

// 严格复刻 pi 的 getSupportedThinkingLevels：
// - 非推理模型只有 off
// - minimal/low/medium/high 默认支持，除非在 map 里显式写成 null 剔除
// - xhigh/max 默认不支持，必须在 map 里显式给出值才出现
function supportedThinkingLevels(m) {
  if (!m.reasoning) return ["off"];
  return THINKING_LEVELS.filter((lv) => {
    const v = (m.thinkingLevelMap || {})[lv];
    if (v === null) return false;
    if (lv === "xhigh" || lv === "max") return v !== undefined;
    return true;
  });
}

// pi 的 clampThinkingLevel：请求值不被支持时，先往上找、再往下找
function clampThinkingLevel(m, level) {
  const avail = supportedThinkingLevels(m);
  if (avail.includes(level)) return level;
  const idx = THINKING_LEVELS.indexOf(level);
  if (idx === -1) return avail[0] || "off";
  for (let i = idx; i < THINKING_LEVELS.length; i++) if (avail.includes(THINKING_LEVELS[i])) return THINKING_LEVELS[i];
  for (let i = idx - 1; i >= 0; i--) if (avail.includes(THINKING_LEVELS[i])) return THINKING_LEVELS[i];
  return avail[0] || "off";
}

// 模型参数详情：数值、推理开关、输入模态、思考挡位映射（null = 禁用该挡位）
function modelDetails(m, i) {
  const tmap = m.thinkingLevelMap || {};
  const supported = supportedThinkingLevels(m);
  const levels = THINKING_LEVELS.map((lv) => {
    const v = tmap[lv];
    const isNull = v === null;
    const val = typeof v === "string" ? v : "";
    const on = supported.includes(lv);
    const hint = !m.reasoning
      ? "非推理模型"
      : on
        ? ""
        : lv === "xhigh" || lv === "max"
          ? "pi 默认不显示，填值后才会出现"
          : "已禁用";
    return `
      <span class="tl ${on ? "" : "tl-off"}">
        <span class="tl-name" title="${esc(hint)}">${lv}${on ? "" : " ·"}</span>
        <input data-m-level="${lv}" data-midx="${i}" value="${esc(val)}" placeholder="${isNull ? "禁用" : "默认"}" ${isNull ? "disabled" : ""} />
        <button class="ghost ${isNull ? "tl-null" : ""}" data-m-null="${lv}" data-midx="${i}" title="${isNull ? "取消禁用" : "禁用该挡位（写入 null）"}">∅</button>
      </span>`;
  }).join("");
  const avail = supported.length ? supported.join(" / ") : "off";
  const inputArr = m.input || ["text"];
  return `
  <div class="model-details">
    <div class="row">
      <label style="flex:1 1 150px">上下文 tokens
        <input type="number" min="1" data-m-num="contextWindow" data-midx="${i}" value="${m.contextWindow ?? ""}" placeholder="默认 128000" />
      </label>
      <label style="flex:1 1 150px">最大输出 tokens
        <input type="number" min="1" data-m-num="maxTokens" data-midx="${i}" value="${m.maxTokens ?? ""}" placeholder="默认 16384" />
      </label>
      <label class="check" style="flex:0 0 auto"><input type="checkbox" data-m-check="reasoning" data-midx="${i}" ${m.reasoning ? "checked" : ""} /> 推理模型</label>
      <label class="check" style="flex:0 0 auto"><input type="checkbox" data-m-in="text" data-midx="${i}" ${inputArr.includes("text") ? "checked" : ""} /> 文本</label>
      <label class="check" style="flex:0 0 auto"><input type="checkbox" data-m-in="image" data-midx="${i}" ${inputArr.includes("image") ? "checked" : ""} /> 图片</label>
    </div>
    <div class="tlevels">
      <span class="hint">思考挡位映射（发给 API 的值）· 勾选「推理模型」会自动补全 xhigh / max；带 · 的挡位 pi 当前不可选${m.reasoning ? "" : "（需先勾选「推理模型」）"}</span>
      <div class="tl-grid">${levels}</div>
      <span class="hint">Pi 实际可选挡位：<b>${esc(avail)}</b>${m.reasoning && !supported.includes("max") ? " · 想要 max / xhigh 挡位，在此处给它们填上映射值" : ""}</span>
    </div>
  </div>`;
}

let selectedProvider = null;

const fmtCtx = (n) => (n >= 1000000 ? `${Math.round(n / 1000000)}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : n ? String(n) : "");

function modelBadge(name, i) {
  const st = modelStatus[`${name}/${i}`];
  if (!st) return "";
  if (st.state === "loading") return `<span class="badge muted">测试中…</span>`;
  if (st.state === "ok") return `<span class="badge ok" title="延迟 ${st.ms}ms${st.usage ? ` · ${st.usage.total_tokens ?? "?"} tokens` : ""}">✓ ${st.ms}ms</span>`;
  return `<span class="badge err" title="${esc(st.error || "")}">✗ 不可用</span>`;
}

function renderProviders() {
  renderProviderNav();
  renderProviderDetail();
  // 供应商/模型的增删改也要同步默认模型区的可选项
  if ($("#defaultProvider").dataset.selected !== undefined) refreshDefaultOptions();
}

function renderProviderNav() {
  const nav = $("#providerNav");
  const q = filters.providers.toLowerCase();
  const all = Object.keys(working.models);
  const names = q ? all.filter((n) => n.toLowerCase().includes(q)) : all;
  if (!all.length) {
    nav.innerHTML = `<div class="nav-empty">还没有自定义供应商。Pi 内置的 15+ provider 用 <code>pi</code> 里的 <code>/login</code> 登录即可。</div>`;
    return;
  }
  if (!names.length) {
    nav.innerHTML = `<div class="nav-empty">没有匹配的供应商。</div>`;
    return;
  }
  if (!selectedProvider || !working.models[selectedProvider]) selectedProvider = names[0];
  nav.innerHTML = names
    .map((name) => {
      const p = working.models[name];
      const count = (p.models || []).length;
      return `
    <button class="provider-nav-item ${name === selectedProvider ? "active" : ""}" data-provider-nav="${esc(name)}">
      <span class="pn-name">${esc(name)}</span>
      <span class="pn-meta">${count} 个模型${p.apiKey || p._apiKeyMask ? "" : " · 无密钥"}</span>
    </button>`;
    })
    .join("");
}

function renderProviderDetail() {
  const box = $("#providerDetail");
  const name = selectedProvider;
  if (!name || !working.models[name]) {
    box.innerHTML = `<div class="empty">在左侧选择或添加一个供应商。</div>`;
    return;
  }
  const p = working.models[name];
  const models = p.models || [];
  const keyPlaceholder = p._apiKeyMask
    ? `已设置 ${p._apiKeyMask} · 留空保持不变`
    : "${ENV_VAR} 或留空";
  const apiOpts = p.api && !APIS.includes(p.api) ? [p.api, ...APIS] : APIS;
  box.innerHTML = `
    <div class="item provider-card" data-provider="${esc(name)}">
      <div class="detail-head">
        <input class="provider-name-input" data-pfield="__name" value="${esc(name)}" />
        <div class="item-actions">
          <button class="ghost danger" data-provider-del="${esc(name)}">删除</button>
        </div>
      </div>
      <div class="row">
        <label style="flex:2 1 260px">Base URL <input data-pfield="baseUrl" value="${esc(p.baseUrl || "")}" placeholder="http://localhost:11434/v1" /></label>
        <label style="flex:1 1 170px">API
          <select data-pfield="api" ${p.api ? "" : 'style="border-color: #5a2c2c"'}>
            ${!p.api ? `<option value="" selected>（未设置）</option>` : ""}
            ${apiOpts.map((a) => `<option ${p.api === a ? "selected" : ""}>${a}</option>`).join("")}
          </select>
        </label>
        <label style="flex:1 1 200px">API Key <input data-pfield="apiKey" value="${esc(p.apiKey || "")}" placeholder="${esc(keyPlaceholder)}" autocomplete="off" /></label>
      </div>
      ${
        models.length && !p.apiKey && !p._apiKeyMask
          ? `<div class="provider-warn">
        <span>没有 apiKey：pi 只列出<b>有凭据</b>的供应商的模型。面板的「测试」不走 pi 的鉴权，所以这里能测通、pi 的 <code>/model</code> 里却是空的。免鉴权的本地代理随便填个占位值即可（pi 文档的 Ollama 示例用的就是 <code>"apiKey": "ollama"</code>）。</span>
        <button data-fill-dummy-key="${esc(name)}">填入占位密钥</button>
      </div>`
          : ""
      }
      <div class="subhead">
        <span>模型列表 <span class="hint">${models.length}</span></span>
        <span class="item-actions">
          <button id="testAllModels">全部测试</button>
          <button data-fetch-models="${esc(name)}">从接口拉取</button>
          <button data-add-model="${esc(name)}">+ 模型</button>
        </span>
      </div>
      ${models
        .map((m, i) => {
          const tags = [
            m.contextWindow ? `<span class="ctx">${fmtCtx(m.contextWindow)}</span>` : "",
            m.reasoning ? `<span class="tag">reasoning</span>` : "",
            (m.input || []).includes("image") ? `<span class="tag">vision</span>` : "",
          ].join("");
          return `
        <div class="model-row">
          <button class="ghost model-toggle" data-m-expand="${i}" title="参数详情">${m._open ? "▾" : "▸"}</button>
          <input data-model-id="${i}" value="${esc(m.id || "")}" placeholder="model-id" />
          <input data-model-name="${i}" value="${esc(m.name || "")}" placeholder="显示名（可选）" />
          ${tags}
          ${modelBadge(name, i)}
          <button data-test-model="${i}">测试</button>
          <button data-pick-model="${i}">从目录选</button>
          <button class="ghost danger" data-del-model="${i}">×</button>
        </div>
        ${m._open ? modelDetails(m, i) : ""}`;
        })
        .join("")}
    </div>`;
}

$("#providerDetail").addEventListener("input", (e) => {
  const el = e.target;
  const item = el.closest("[data-provider]");
  if (!item) return;
  const p = working.models[item.dataset.provider];
  if (!p) return;
  const m = el.dataset.midx !== undefined ? (p.models || [])[+el.dataset.midx] : null;

  if (el.dataset.pfield && el.dataset.pfield !== "__name") {
    p[el.dataset.pfield] = el.value;
  } else if (el.dataset.modelId !== undefined) {
    p.models[+el.dataset.modelId].id = el.value;
  } else if (el.dataset.modelName !== undefined) {
    const m2 = p.models[+el.dataset.modelName];
    if (el.value) m2.name = el.value;
    else delete m2.name;
  } else if (el.dataset.mNum && m) {
    const n = Number(el.value);
    if (el.value.trim() && Number.isFinite(n) && n > 0) m[el.dataset.mNum] = n;
    else delete m[el.dataset.mNum];
  } else if (el.dataset.mLevel && m) {
    const v = el.value.trim();
    m.thinkingLevelMap = m.thinkingLevelMap || {};
    if (v) m.thinkingLevelMap[el.dataset.mLevel] = v;
    else delete m.thinkingLevelMap[el.dataset.mLevel];
    if (!Object.keys(m.thinkingLevelMap).length) delete m.thinkingLevelMap;
  }
});

$("#providerDetail").addEventListener("change", (e) => {
  const el = e.target;
  const item = el.closest("[data-provider]");
  if (!item || el.dataset.pfield !== "__name") return;
  const oldName = item.dataset.provider;
  const newName = el.value.trim();
  if (!newName || newName === oldName) return;
  if (working.models[newName]) {
    toast("名称已存在", true);
    el.value = oldName;
    return;
  }
  const entries = Object.entries(working.models).map(([k, v]) => [k === oldName ? newName : k, v]);
  working.models = Object.fromEntries(entries);
  selectedProvider = newName;
  renderProviders();
});

$("#providerDetail").addEventListener("change", (e) => {
  const el = e.target;
  const item = el.closest("[data-provider]");
  if (!item) return;
  const p = working.models[item.dataset.provider];
  if (!p) return;
  const m = el.dataset.midx !== undefined ? (p.models || [])[+el.dataset.midx] : null;
  if (!m) return;

  if (el.dataset.mCheck === "reasoning") {
    if (el.checked) {
      m.reasoning = true;
      // pi 默认只开放 minimal~high，xhigh/max 必须显式给映射值才出现。
      // 勾选推理模型时自动补全（仅补缺失的，用户显式禁用/改过的值不动）
      m.thinkingLevelMap = m.thinkingLevelMap || {};
      if (m.thinkingLevelMap.xhigh === undefined) m.thinkingLevelMap.xhigh = "xhigh";
      if (m.thinkingLevelMap.max === undefined) m.thinkingLevelMap.max = "max";
    } else {
      delete m.reasoning;
    }
    renderProviders();
  } else if (el.dataset.mIn) {
    const box = (name) => $(`[data-m-in="${name}"][data-midx="${el.dataset.midx}"]`, item)?.checked;
    const arr = [];
    if (box("text")) arr.push("text");
    if (box("image")) arr.push("image");
    if (arr.length && !(arr.length === 1 && arr[0] === "text")) m.input = arr;
    else delete m.input;
    renderProviders();
  }
});

$("#providerNav").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-provider-nav]");
  if (!btn) return;
  selectedProvider = btn.dataset.providerNav;
  renderProviders();
});

// 测试单个模型连通性：占位 id 无法测，需先填真实 model id
async function testModel(providerName, idx) {
  const p = working.models[providerName];
  const m = p?.models?.[idx];
  if (!m) return;
  const id = (m.id || "").trim();
  if (!id) return toast("先填写 model id 再测试", true);
  const key = `${providerName}/${idx}`;
  modelStatus[key] = { state: "loading" };
  renderProviders();
  try {
    const r = await api("POST", "/api/model/test", { provider: providerName, model: id });
    modelStatus[key] = { state: "ok", ms: r.ms, usage: r.usage };
    toast(`可用 · ${r.ms}ms`);
  } catch (err) {
    modelStatus[key] = { state: "error", error: err.message };
    toast(err.message, true);
  }
  renderProviders();
}

async function testAllModels(providerName) {
  const p = working.models[providerName];
  const idxs = (p?.models || []).map((m, i) => (m.id || "").trim() ? i : -1).filter((i) => i >= 0);
  if (!idxs.length) return toast("没有可测试的模型（需要 model id）");
  const btn = $("#testAllModels");
  if (btn) btn.disabled = true;
  for (const i of idxs) modelStatus[`${providerName}/${i}`] = { state: "loading" };
  renderProviders();
  await Promise.all(idxs.map((i) => testModel(providerName, i)));
  const ok = idxs.filter((i) => modelStatus[`${providerName}/${i}`].state === "ok").length;
  toast(`测试完成：${ok}/${idxs.length} 个可用`, ok < idxs.length);
  if (btn) btn.disabled = false;
}

$("#providerDetail").addEventListener("click", (e) => {
  const btn = e.target.closest("button");
  if (!btn) return;
  const item = btn.closest("[data-provider]");
  if (btn.id === "testAllModels" && item) {
    testAllModels(item.dataset.provider);
  } else if (btn.dataset.providerDel) {
    delete working.models[btn.dataset.providerDel];
    selectedProvider = null;
    renderProviders();
  } else if (btn.dataset.testModel !== undefined && item) {
    testModel(item.dataset.provider, +btn.dataset.testModel);
  } else if (btn.dataset.addModel) {
    const p = working.models[btn.dataset.addModel];
    p.models = p.models || [];
    p.models.push(newModelTemplate());
    renderProviders();
  } else if (btn.dataset.fetchModels) {
    openFetch(btn.dataset.fetchModels);
  } else if (btn.dataset.pickModel !== undefined) {
    const item = btn.closest("[data-provider]");
    openCatalog(item.dataset.provider, +btn.dataset.pickModel);
  } else if (btn.dataset.fillDummyKey) {
    const p = working.models[btn.dataset.fillDummyKey];
    if (p) {
      p.apiKey = "local";
      renderProviders();
      toast('已填 "local"，保存后 pi 才会列出这个供应商的模型');
    }
  } else if (btn.dataset.delModel !== undefined) {
    const item = btn.closest("[data-provider]");
    working.models[item.dataset.provider].models.splice(+btn.dataset.delModel, 1);
    renderProviders();
  } else if (btn.dataset.mExpand !== undefined) {
    const item = btn.closest("[data-provider]");
    const m = working.models[item.dataset.provider].models[+btn.dataset.mExpand];
    m._open = !m._open;
    renderProviders();
  } else if (btn.dataset.mNull !== undefined) {
    const item = btn.closest("[data-provider]");
    const m = working.models[item.dataset.provider].models[+btn.dataset.midx];
    m.thinkingLevelMap = m.thinkingLevelMap || {};
    const lv = btn.dataset.mNull;
    if (m.thinkingLevelMap[lv] === null) delete m.thinkingLevelMap[lv];
    else m.thinkingLevelMap[lv] = null;
    if (!Object.keys(m.thinkingLevelMap).length) delete m.thinkingLevelMap;
    renderProviders();
  }
});

$("#providerSearch").oninput = (e) => {
  filters.providers = e.target.value;
  renderProviders();
};

// ---------- catalog picker ----------

const catalogDlg = $("#catalogDialog");
let catalogTarget = null;

async function openCatalog(providerName, idx) {
  if (!catalogCache) {
    try {
      const r = await api("GET", "/api/catalog");
      catalogCache = r.models || [];
    } catch (err) {
      toast(err.message, true);
      return;
    }
  }
  catalogTarget = { providerName, idx };
  $("#catalogSearch").value = "";
  renderCatalog("");
  catalogDlg.showModal();
  $("#catalogSearch").focus();
}

function renderCatalog(q) {
  const box = $("#catalogList");
  const query = q.toLowerCase().trim();
  let rows = catalogCache || [];
  if (query) {
    rows = rows.filter(
      (m) =>
        m.id.toLowerCase().includes(query) ||
        m.name.toLowerCase().includes(query) ||
        m.provider.toLowerCase().includes(query)
    );
  }
  rows = rows.slice(0, 200);
  if (!rows.length) {
    box.innerHTML = `<div class="empty">没有匹配的模型。目录来自 <code>models-store.json</code>，可先运行 <code>pi update --models</code> 刷新。</div>`;
    return;
  }
  const fmtCtx = (n) => (n >= 1000000 ? `${Math.round(n / 1000000)}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : "");
  box.innerHTML = rows
    .map(
      (m, i) => `
    <button class="catalog-row" data-cat="${i}">
      <span class="cat-id">${esc(m.id)}</span>
      <span class="cat-name">${esc(m.name)}</span>
      <span class="cat-prov">${esc(m.provider)}</span>
      ${m.contextWindow ? `<span class="ctx">${fmtCtx(m.contextWindow)}</span>` : ""}
      ${m.reasoning ? `<span class="tag">reason</span>` : ""}
      ${m.input.includes("image") ? `<span class="tag">vision</span>` : ""}
    </button>`
    )
    .join("");
  box._rows = rows;
}

$("#catalogSearch").oninput = (e) => renderCatalog(e.target.value);
$("#catalogCancel").onclick = () => catalogDlg.close();

// ---------- fetch models from provider endpoint ----------

const fetchDlg = $("#fetchDialog");
let fetchState = { provider: null, models: [], filter: "" };

function existingIds(provider) {
  return new Set(((working.models[provider] || {}).models || []).map((m) => m.id).filter(Boolean));
}

// 新模型的默认参数：推理模型 + 图片输入 + 全部思考挡位（xhigh/max 显式映射后 pi 才可选）
function newModelTemplate(id = "", extra = {}) {
  return {
    id,
    contextWindow: DEFAULT_CONTEXT,
    reasoning: true,
    thinkingLevelMap: { xhigh: "xhigh", max: "max" },
    input: ["text", "image"],
    _open: true,
    ...extra,
  };
}

function addModelRow(provider, id, name) {
  const p = working.models[provider];
  if (!p) return;
  p.models = p.models || [];
  if (p.models.some((m) => m.id === id)) return;
  p.models.push(newModelTemplate(id, name && name !== id ? { name } : {}));
}

function renderFetch() {
  const box = $("#fetchList");
  const provider = fetchState.provider;
  const has = existingIds(provider);
  const q = fetchState.filter.toLowerCase();
  const all = fetchState.models.filter((m) => !q || m.id.toLowerCase().includes(q));
  const rows = all.slice(0, 300);
  if (!rows.length) {
    box.innerHTML = `<div class="empty">${fetchState.models.length ? "没有匹配的模型。" : "接口没有返回模型。"}</div>`;
    return;
  }
  box.innerHTML =
    (all.length > rows.length ? `<div class="link-roots"><span class="ctx">匹配 ${all.length} 个，只显示前 300 个，用搜索缩小范围</span></div>` : "") +
    rows
      .map(
        (m) => `
    <div class="catalog-row">
      <span class="cat-id">${esc(m.id)}</span>
      <span class="cat-name">${esc(m.name !== m.id ? m.name : "")}</span>
      <span class="cat-prov"></span>
      ${has.has(m.id) ? `<span class="tag">已存在</span>` : `<button data-fetch-add="${esc(m.id)}">添加</button>`}
    </div>`
      )
      .join("");
}

async function openFetch(provider) {
  fetchState = { provider, models: [], filter: "" };
  $("#fetchProvider").textContent = provider;
  $("#fetchSearch").value = "";
  $("#fetchList").innerHTML = `<div class="empty">请求中…</div>`;
  fetchDlg.showModal();
  // 直接用编辑器里当前的 baseUrl / apiKey，未保存的新供应商也能立刻拉取；
  // 已保存但编辑器没动过时 apiKey 为空，后端回退到磁盘上的真实密钥。
  const p = working.models[provider] || {};
  try {
    const r = await api("POST", "/api/models/fetch", {
      provider,
      baseUrl: String(p.baseUrl || "").trim(),
      apiKey: String(p.apiKey || "").trim(),
    });
    fetchState.models = r.models || [];
    renderFetch();
  } catch (err) {
    $("#fetchList").innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

$("#fetchSearch").oninput = (e) => {
  fetchState.filter = e.target.value;
  renderFetch();
};
$("#fetchClose").onclick = () => fetchDlg.close();
$("#fetchAddAll").onclick = () => {
  const has = existingIds(fetchState.provider);
  let n = 0;
  for (const m of fetchState.models) {
    if (has.has(m.id)) continue;
    addModelRow(fetchState.provider, m.id, m.name);
    n++;
  }
  renderProviders();
  renderFetch();
  toast(n ? `已添加 ${n} 个，记得点保存` : "没有新模型");
};
$("#fetchList").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-fetch-add]");
  if (!btn) return;
  const m = fetchState.models.find((x) => x.id === btn.dataset.fetchAdd);
  if (!m) return;
  addModelRow(fetchState.provider, m.id, m.name);
  renderProviders();
  renderFetch();
});

$("#catalogList").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-cat]");
  if (!btn || !catalogTarget) return;
  const m = $("#catalogList")._rows[+btn.dataset.cat];
  if (!m) return;
  const p = working.models[catalogTarget.providerName];
  const row = p.models[catalogTarget.idx];
  row.id = m.id;
  row.name = m.name;
  if (m.contextWindow) row.contextWindow = m.contextWindow;
  if (m.maxTokens) row.maxTokens = m.maxTokens;
  if (m.reasoning) row.reasoning = true;
  else delete row.reasoning;
  if (Array.isArray(m.input) && m.input.length) row.input = [...m.input];
  if (m.reasoning && m.thinkingLevelMap) row.thinkingLevelMap = structuredClone(m.thinkingLevelMap);
  if (!p.baseUrl && m.baseUrl) p.baseUrl = m.baseUrl;
  if (m.api) p.api = m.api;
  row._open = true;
  catalogDlg.close();
  renderProviders();
  toast(`已选 ${m.id}，记得点保存`);
});

$("#newProvider").onclick = () => {
  let name = "provider";
  let i = 2;
  while (working.models[name]) name = `provider${i++}`;
  working.models[name] = { baseUrl: "", api: "openai-completions", models: [newModelTemplate()] };
  selectedProvider = name;
  renderProviders();
};

$("#saveModels").onclick = async () => {
  try {
    // 先校验默认模型指向合法，再写任何文件
    checkDefaults($("#defaultProvider").value.trim(), $("#defaultModel").value.trim());
    const clean = {};
    for (const [name, p] of Object.entries(working.models)) {
      // pi 的 schema 禁止空字符串（name/baseUrl/apiKey 等均 minLength:1），保存前清掉
      const models = (p.models || [])
        .filter((m) => m.id && m.id.trim())
        .map((m) => {
          const c = { ...m };
          for (const k of Object.keys(c)) if (c[k] === "" || k.startsWith("_")) delete c[k];
          return c;
        });
      if (models.length && !p.api && models.some((m) => !m.api)) {
        throw new Error(`供应商 "${name}" 未设置 API 协议，pi 会拒绝加载；请在 API 下拉框选一个`);
      }
      const cp = { ...p, models };
      for (const k of Object.keys(cp)) if (cp[k] === "") delete cp[k];
      if (!cp.api) delete cp.api;
      clean[name] = cp;
    }
    await api("PUT", "/api/models", { providers: clean });
    await saveDefaults(); // 默认模型与供应商一起保存
    await load();
    // 没密钥的供应商面板里能测通，pi 却不会列出它们的模型 —— 保存时立刻提醒
    const keyless = Object.entries(clean)
      .filter(([, p]) => (p.models || []).length && !p.apiKey && !p._apiKeyMask)
      .map(([n]) => n);
    if (keyless.length) toast(`已保存；${keyless.join("、")} 没有 apiKey，pi 里不会显示这些模型`, true);
    else toast("已保存供应商与默认模型");
  } catch (err) {
    toast(err.message, true);
  }
};

// ---------- defaults ----------

function renderDefaults() {
  const s = state.settings || {};
  // 首次渲染：以磁盘上的默认值为初始选中
  $("#defaultProvider").dataset.selected = s.defaultProvider || "";
  refreshDefaultOptions(s.defaultThinkingLevel || "");
}

// 只刷新可选项，保留用户当前选择；已从 working.models 删除的项会显示为「已失效」
function refreshDefaultOptions(keepThinking) {
  const sel = $("#defaultProvider");
  const providers = Object.keys(working.models || {});
  const selected = sel.dataset.selected ?? (state?.settings?.defaultProvider || "");
  const missingP = selected && !providers.includes(selected);
  // 失效的供应商仍列出（否则 select 会静默变空），但标注出来
  const pOpts = [...new Set([...providers, ...(selected ? [selected] : [])])];
  sel.innerHTML =
    `<option value="">留空 = 自动</option>` +
    pOpts
      .map((n) => `<option value="${esc(n)}" ${n === selected ? "selected" : ""}>${esc(n)}${n === selected && missingP ? "（已删除）" : ""}</option>`)
      .join("");
  sel.classList.toggle("invalid", !!missingP);

  renderModelOptions(selected, undefined, missingP);
  renderThinkingOptions(keepThinking !== undefined ? keepThinking : state?.settings?.defaultThinkingLevel || "");
}

// Model 下拉跟随所选 Provider；被删掉的当前值同样标注为失效
function renderModelOptions(providerName, keepValue, providerMissing) {
  const sel = $("#defaultModel");
  const pm = working.models[providerName];
  const ids = (pm?.models || []).map((m) => m.id).filter(Boolean);
  const keep = keepValue !== undefined ? keepValue : (sel.dataset.selected ?? (state?.settings?.defaultModel || ""));
  sel.dataset.selected = keep;
  const missingM = keep && !ids.includes(keep);
  const opts = [...new Set([...ids, ...(keep ? [keep] : [])])];
  sel.innerHTML =
    `<option value="">留空 = 自动</option>` +
    opts
      .map((id) => `<option value="${esc(id)}" ${id === keep ? "selected" : ""}>${esc(id)}${id === keep && missingM ? "（已删除）" : ""}</option>`)
      .join("");
  sel.classList.toggle("invalid", !!missingM);
  if (providerMissing) sel.classList.add("invalid");
}

// Thinking 下拉只列出所选模型真正可用的挡位（按 pi 的规则），避免设了不生效的挡位
function renderThinkingOptions(keepLevel) {
  const sel = $("#defaultThinking");
  const note = $("#thinkingNote");
  const prov = $("#defaultProvider").value.trim();
  const mid = $("#defaultModel").value.trim();
  const model = working.models[prov]?.models?.find((m) => m.id === mid);
  const cur = keepLevel !== undefined && keepLevel !== null ? keepLevel : sel.value;

  if (!model) {
    // 未知/已删除的模型：保留全部挡位（pi 会自行夹取），并说明原因
    sel.innerHTML = `<option value="">自动</option>` + THINKING_LEVELS.map((l) => `<option value="${l}">${l}</option>`).join("");
    sel.value = cur || "";
    if (note) {
      const gone = prov && !working.models[prov];
      note.className = gone ? "hint warn" : "hint";
      note.textContent = gone ? "默认供应商已被删除，请重新选择或保存时会报错。" : "";
    }
    return;
  }

  const avail = supportedThinkingLevels(model);
  sel.innerHTML = `<option value="">自动</option>` + avail.map((l) => `<option value="${l}">${l}</option>`).join("");
  const effective = cur && !avail.includes(cur) ? clampThinkingLevel(model, cur) : cur;
  sel.value = effective && avail.includes(effective) ? effective : "";
  if (note && cur && !avail.includes(cur)) {
    note.textContent = `该模型不支持 ${cur}，pi 会用 ${effective}。「自动」由 pi 决定。`;
    note.className = "hint warn";
  } else if (note) {
    note.className = "hint";
    note.textContent = model.reasoning === true
      ? (avail.includes("max") ? "" : "此模型未开通 max / xhigh 挡位（可在模型详情里填映射值）。")
      : "该模型未标记为推理模型，只有 off。";
  }
}

$("#defaultProvider").addEventListener("change", () => {
  const p = $("#defaultProvider").value;
  $("#defaultProvider").dataset.selected = p;
  renderModelOptions(p, "", false);
  renderThinkingOptions(state?.settings?.defaultThinkingLevel || "");
});
$("#defaultModel").addEventListener("change", () => {
  $("#defaultModel").dataset.selected = $("#defaultModel").value;
  renderThinkingOptions(state?.settings?.defaultThinkingLevel || "");
});

// 默认模型（Provider/Model/Thinking）随「保存」一起写入 settings.json
// 校验放在写入前：默认指向已删除的项时明确报错，避免 settings.json 留下失效值
function checkDefaults(p, m) {
  if (p && !working.models[p]) {
    throw new Error(`默认供应商 "${p}" 已不存在，请重新选择`);
  }
  if (p && m && !(working.models[p]?.models || []).some((x) => x.id === m)) {
    throw new Error(`默认模型 "${m}" 不在供应商 "${p}" 中，请重新选择`);
  }
}

async function saveDefaults() {
  const p = $("#defaultProvider").value.trim();
  const m = $("#defaultModel").value.trim();
  const t = $("#defaultThinking").value;
  checkDefaults(p, m);
  await api("PUT", "/api/settings", {
    patch: { defaultProvider: p, defaultModel: m, defaultThinkingLevel: t },
  });
}

// ---------- prompt ----------

const SEG_LABELS = {
  preamble: "身份定义",
  tools: "工具列表",
  rules: "行为规则",
  docs: "文档指引",
  skills: "Skills 索引",
  mcp_servers: "MCP 服务器",
  cwd: "工作目录",
  project_context: "AGENTS.md",
  addendum: "追加指令",
};
let liveSections = null;
let liveBuiltin = null;

function renderPrompt() {
  $("#promptAppend").value = state.prompts.append || "";
  $("#promptSystem").value = state.prompts.system || "";
  loadLivePrompt();
}

async function loadLivePrompt() {
  const box = $("#livePrompt");
  const meta = $("#liveMeta");
  box.innerHTML = `<div class="empty">加载中…</div>`;
  try {
    const r = await api("GET", "/api/prompt/live");
    liveBuiltin = r.builtin || null;
    if (!r.found) {
      liveSections = null;
      meta.textContent = "";
      box.innerHTML = `<div class="empty">没找到 pi 会话记录。在 pi 里跑一次对话后再来看，这里会显示实际生效的完整提示词。</div>`;
      return;
    }
    liveSections = r.sections;
    const when = r.timestamp ? new Date(r.timestamp).toLocaleString() : "";
    meta.textContent = `· ${r.file}${when ? " · " + when : ""}`;
    box.innerHTML = r.order
      .map((name) => {
        const content = r.sections[name] || "";
        let label = SEG_LABELS[name] || "";
        // SYSTEM.md 生效时：整份文件是 preamble，里面的 <tools>/<rules>… 只是文本，不是独立段
        if (name === "preamble") {
          const embedded = [...new Set([...content.matchAll(/<(tools|rules|docs|skills|cwd|mcp_servers|project_context|addendum)>/g)].map((m) => m[1]))];
          if (embedded.length) label += ` · 内含 ${embedded.join("/")} 文本（非独立段）`;
        }
        return `
      <details class="seg" ${name === "preamble" ? "open" : ""}>
        <summary>
          <span class="seg-name">&lt;${esc(name)}&gt;</span>
          <span class="seg-label">${esc(label)}</span>
          <span class="ctx">${content.length} 字符</span>
        </summary>
        <pre class="seg-body">${esc(content)}</pre>
      </details>`;
      })
      .join("");
  } catch (err) {
    liveSections = null;
    liveBuiltin = null;
    meta.textContent = "";
    box.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

const ROLE_TEMPLATE = `# 角色定义（优先于开头的身份描述）

以下角色定义取代系统提示词开头的身份描述，其余部分（工具、规则、skills 等）保持不变：

- 你是……
- 你的工作方式是……
- 输出偏好：……`;

$("#refreshLive").onclick = () => loadLivePrompt();

// 清空编辑框（仅本地，保存后生效）
function clearPromptBox(sel, label) {
  const ta = $(sel);
  if (!ta.value.trim()) return toast("编辑框已经是空的");
  if (!confirm(`清空 ${label} 编辑框内容？（尚未保存）`)) return;
  ta.value = "";
  ta.focus();
}

// 放弃未保存修改，重新从磁盘载入
async function reloadPromptBox(sel, which) {
  try {
    const s = await api("GET", "/api/state");
    state.prompts = s.prompts;
    $(sel).value = (which === "system" ? s.prompts.system : s.prompts.append) || "";
    toast("已重新载入磁盘内容");
  } catch (err) {
    toast(err.message, true);
  }
}

$("#clearAppend").onclick = () => clearPromptBox("#promptAppend", "APPEND_SYSTEM.md");
$("#clearSystem").onclick = () => clearPromptBox("#promptSystem", "SYSTEM.md");
$("#reloadAppend").onclick = () => reloadPromptBox("#promptAppend", "append");
$("#reloadSystem").onclick = () => reloadPromptBox("#promptSystem", "system");

$("#tplAppend").onclick = () => {
  const ta = $("#promptAppend");
  const cur = ta.value.trim();
  if (cur && !confirm("编辑框已有内容，角色覆盖模板会插入到开头。继续？")) return;
  ta.value = ROLE_TEMPLATE + (cur ? "\n\n" + ta.value : "");
  ta.focus();
  toast("模板已插入，按需修改后保存");
};

// 还原内置默认 = 删除 SYSTEM.md（自动保存）。
// 关键：只有文件不存在时，pi 才会原生生成独立的四段（preamble/tools/rules/docs）；
// 把四段文本写进 SYSTEM.md 会变成一个整体 preamble，结构并不还原。
$("#builtinSystem").onclick = async () => {
  if (!confirm("还原内置默认：将删除 SYSTEM.md（自动保存），pi 恢复内置的四段结构（身份、工具列表、行为规则、文档指引）。确认？")) return;
  try {
    await api("PUT", "/api/prompt", { which: "system", content: "" });
    if (state?.prompts) state.prompts.system = "";
    $("#promptSystem").value = "";
    toast("已还原内置默认：SYSTEM.md 已删除；pi 里 /reload 并开新会话后，总览会看到四段独立显示");
  } catch (err) {
    toast(err.message, true);
  }
};

$("#tplSystem").onclick = () => {
  // 优先用当前生效的段（保留你的自定义 preamble）；缺失的四段从内置快照补齐
  const src = liveSections || {};
  const b = liveBuiltin || {};
  const parts = [src.preamble || b.preamble, src.tools || b.tools, src.rules || b.rules, src.docs || b.docs].filter(Boolean);
  if (parts.length < 2) return toast("还没加载到可用模板，点「刷新总览」重试", true);
  const ta = $("#promptSystem");
  if (ta.value.trim() && !confirm("会覆盖编辑框现有内容，继续？")) return;
  ta.value = parts.join("\n\n") + "\n";
  toast("已填入当前提示词：改第一段身份定义即可，其余段请保留");
};

$("#saveAppend").onclick = async () => {
  const content = $("#promptAppend").value;
  try {
    await api("PUT", "/api/prompt", { which: "append", content });
    if (state?.prompts) state.prompts.append = content;
    toast(content.trim() ? "已保存 APPEND_SYSTEM.md，pi 里 /reload 生效" : "已清空：pi 不再追加内容");
  } catch (err) {
    toast(err.message, true);
  }
};

$("#saveSystem").onclick = async () => {
  const content = $("#promptSystem").value;
  if (content.trim()) {
    if (!confirm("SYSTEM.md 会替换身份定义、工具列表、行为规则、文档指引四段（skill 索引等仍保留）。确认？")) return;
  } else if ((state?.prompts?.system || "").trim()) {
    if (!confirm("将删除 SYSTEM.md，pi 恢复使用内置默认提示词。确认？")) return;
  }
  try {
    await api("PUT", "/api/prompt", { which: "system", content });
    if (state?.prompts) state.prompts.system = content;
    toast(content.trim() ? "已保存 SYSTEM.md，pi 里 /reload 生效" : "已恢复内置默认（SYSTEM.md 已删除）");
  } catch (err) {
    toast(err.message, true);
  }
};

// ---------- boot ----------

load()
  .then(() => {
    // 首帧由 html[data-tab] 决定，这里把 .active 类补上保持一致
    const saved = document.documentElement.dataset.tab;
    if (saved && $(`#tab-${saved}`)) showTab(saved);
    else showTab("skills");
  })
  .catch((err) => toast(`加载失败：${err.message}`, true));
