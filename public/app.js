const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

let state = null;
let working = { mcp: null, models: null };
const filters = { skills: "", skillState: "all", mcp: "", mcpState: "all", providers: "" };
const mcpStatus = {};   // name -> { state, tools, error }
const modelStatus = {}; // "provider::uid" -> { state, ms, error }
const dirty = { mcp: false, models: false, append: false, system: false };
let catalogCache = null;
let modelUidSeq = 1;
let livePromptLoaded = false;
let sessionsLoaded = false;
const tabNeedsRender = { skills: false, mcp: false, providers: false, prompt: false, sessions: false };
let promptPendingForce = false;
let lastChatSnapSig = "";
const sessionDetailCache = new Map();
const mdProseCache = new Map();
const mermaidSvgCache = new Map();

function invalidateSessionClientCache(file = null) {
  if (!file) {
    sessionDetailCache.clear();
    return;
  }
  const prefix = file + "::";
  for (const k of sessionDetailCache.keys()) {
    if (k.startsWith(prefix)) sessionDetailCache.delete(k);
  }
}

function getSessionCacheKey(file) {
  const meta = (sessionsData?.sessions || []).find((x) => x.file === file);
  return `${file}::${meta?.updatedMs || 0}`;
}

const debounce = (fn, wait = 80) => {
  let timer = 0;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
};

const lruSet = (map, key, val, limit = 24) => {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > limit) map.delete(map.keys().next().value);
};

// ---------- theme, style & reader prefs ----------

const THEME_KEY = "pi-console.theme";
const STYLE_KEY = "pi-console.style";
const READER_SIZE_KEY = "pi-console.readerSize";
const READER_SIZES = [14, 15.5, 17];
const SYSTEM_LIGHT_MQ = window.matchMedia ? window.matchMedia("(prefers-color-scheme: light)") : null;
let readerSize = (() => {
  try {
    const v = parseFloat(localStorage.getItem(READER_SIZE_KEY));
    if (v >= 13 && v <= 20) return v;
  } catch {}
  return 15.5;
})();
let sessionFocus = false;

function resolveTheme(pref) {
  if (pref === "light" || pref === "dark") return pref;
  return SYSTEM_LIGHT_MQ?.matches ? "light" : "dark";
}

function updateMetaThemeColor() {
  const style = document.documentElement.dataset.style || "claude";
  const theme = document.documentElement.dataset.theme || "dark";
  const bgMap = {
    "claude:light": "#faf9f5",
    "claude:dark": "#191816",
    "codex:light": "#f6f7f9",
    "codex:dark": "#0b0c0e",
  };
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", bgMap[`${style}:${theme}`] || "#191816");
}

function withInstantThemeSwitch(fn) {
  const root = document.documentElement;
  root.classList.add("theme-switching");
  try {
    fn();
  } finally {
    void root.offsetHeight;
    requestAnimationFrame(() => root.classList.remove("theme-switching"));
  }
}

function updatePrefsSummary() {
  const style = document.documentElement.dataset.style === "codex" ? "codex" : "claude";
  const pref = document.documentElement.dataset.themePref || "dark";
  const themeLbl = pref === "light" ? "浅色" : pref === "dark" ? "深色" : "自动";
  const badge = $("#sbPrefsBadge");
  if (badge) badge.textContent = `${style === "codex" ? "Codex" : "Claude"} · ${themeLbl}`;
  const titleEl = $("#sbChatsTitle");
  if (titleEl) titleEl.textContent = "项目与对话";
}

function applyStyle(pref, persist = true) {
  const valid = pref === "codex" ? "codex" : "claude";
  withInstantThemeSwitch(() => {
    document.documentElement.dataset.style = valid;
    $$("#styleSwitch button[data-style-pref]").forEach((btn) => {
      const active = btn.dataset.stylePref === valid;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    });
    updateMetaThemeColor();
    updatePrefsSummary();
  });
  if (persist) {
    try {
      localStorage.setItem(STYLE_KEY, valid);
    } catch {}
  }
  if (typeof renderChatRail === "function" && sessionsLoaded) renderChatRail();
  if (typeof renderMermaidIn === "function" && document.querySelector(".md-mermaid")) {
    renderMermaidIn(document, { force: true });
  }
}

function applyTheme(pref, persist = true) {
  const validPref = pref === "light" || pref === "dark" || pref === "system" ? pref : "dark";
  const resolved = resolveTheme(validPref);
  withInstantThemeSwitch(() => {
    document.documentElement.dataset.theme = resolved;
    document.documentElement.dataset.themePref = validPref;
    updateMetaThemeColor();
    $$("#themeSwitch button[data-theme-pref]").forEach((btn) => {
      const active = btn.dataset.themePref === validPref;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    });
    updatePrefsSummary();
  });
  if (persist) {
    try {
      localStorage.setItem(THEME_KEY, validPref);
    } catch {}
  }
  if (typeof renderMermaidIn === "function" && document.querySelector(".md-mermaid")) {
    renderMermaidIn(document, { force: true });
  }
}

function applyReaderSize(px, persist = true) {
  const clamped = Math.min(17, Math.max(14, Number(px) || 15));
  readerSize = clamped;
  document.documentElement.style.setProperty("--reader-size", `${clamped}px`);
  const lbl = $("#sessFontLabel");
  if (lbl) lbl.textContent = `${clamped}`;
  const dec = $("#sessFontDec");
  const inc = $("#sessFontInc");
  if (dec) dec.disabled = clamped <= READER_SIZES[0];
  if (inc) inc.disabled = clamped >= READER_SIZES[READER_SIZES.length - 1];
  if (persist) {
    try {
      localStorage.setItem(READER_SIZE_KEY, String(clamped));
    } catch {}
  }
}

function stepReaderSize(dir) {
  const candidates = dir < 0
    ? READER_SIZES.filter((x) => x < readerSize - 0.05)
    : READER_SIZES.filter((x) => x > readerSize + 0.05);
  if (!candidates.length) return;
  applyReaderSize(dir < 0 ? candidates[candidates.length - 1] : candidates[0]);
}

function toggleSessionFocus(on) {
  sessionFocus = on === undefined ? !sessionFocus : !!on;
  document.documentElement.classList.toggle("session-focus", sessionFocus);
  const btn = $("#sessFocusBtn");
  if (btn) {
    btn.classList.toggle("is-active", sessionFocus);
    btn.setAttribute("aria-pressed", String(sessionFocus));
    btn.textContent = sessionFocus ? "退出专注" : "专注阅读";
  }
}

// ---------- utils ----------

function toast(msg, isError = false) {
  const el = $("#toast");
  el.textContent = msg;
  el.className = "toast show" + (isError ? " error" : "");
  clearTimeout(el._t);
  el._t = setTimeout(() => (el.className = "toast"), 2400);
}

async function copyText(text, okMsg = "已复制") {
  const str = String(text ?? "");
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(str);
    } else {
      throw new Error("clipboard unavailable");
    }
    toast(okMsg);
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = str;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      if (!ok) throw new Error("execCommand failed");
      toast(okMsg);
    } catch {
      toast("复制失败，请手动选中复制", true);
    }
  }
}

const confirmDlg = $("#confirmDialog");
let confirmResolve = null;
function uiConfirm(message, { title = "确认操作", danger = false, okText = "确认" } = {}) {
  return new Promise((resolve) => {
    confirmResolve = resolve;
    $("#confirmTitle").textContent = title;
    $("#confirmMsg").textContent = message;
    const okBtn = $("#confirmOk");
    okBtn.textContent = okText;
    okBtn.className = danger ? "primary danger" : "primary";
    confirmDlg.showModal();
  });
}
$("#confirmCancel").onclick = () => {
  const r = confirmResolve;
  confirmResolve = null;
  confirmDlg.close();
  if (r) r(false);
};
$("#confirmForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const r = confirmResolve;
  confirmResolve = null;
  confirmDlg.close();
  if (r) r(true);
});
confirmDlg.addEventListener("close", () => {
  if (confirmResolve) {
    const r = confirmResolve;
    confirmResolve = null;
    r(false);
  }
});

const promptDlg = $("#promptDialog");
let promptResolve = null;
function uiPrompt(title, defaultValue = "", note = "", { allowEmpty = false } = {}) {
  return new Promise((resolve) => {
    promptResolve = resolve;
    $("#promptTitle").textContent = title;
    const noteEl = $("#promptNote");
    if (note) {
      noteEl.textContent = note;
      noteEl.style.display = "block";
    } else {
      noteEl.style.display = "none";
    }
    const input = $("#promptInput");
    input.required = !allowEmpty;
    input.value = defaultValue;
    promptDlg.showModal();
    input.focus();
    input.select();
  });
}
$("#promptCancel").onclick = () => {
  const r = promptResolve;
  promptResolve = null;
  promptDlg.close();
  if (r) r(null);
};
$("#promptForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const val = $("#promptInput").value;
  const r = promptResolve;
  promptResolve = null;
  promptDlg.close();
  if (r) r(val);
});
promptDlg.addEventListener("close", () => {
  if (promptResolve) {
    const r = promptResolve;
    promptResolve = null;
    r(null);
  }
});

const FOLDER_ICON_SVG =
  '<svg viewBox="0 0 16 16" width="13.5" height="13.5" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.8l1.2 1.5h5A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z"/></svg>';

async function pickFolderNative({
  title = "选择项目工作目录",
  initialDir = "",
  fallbackNote = "必须是本机已存在的文件夹路径",
  triggerBtn = null,
} = {}) {
  const prevDisabled = triggerBtn ? triggerBtn.disabled : false;
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.setAttribute("data-picking", "1");
  }
  try {
    const res = await api("POST", "/api/pick-folder", { title, initialDir });
    if (res?.unsupported) {
      const manual = await uiPrompt(title, initialDir, fallbackNote);
      return manual && manual.trim() ? manual.trim() : null;
    }
    if (res?.cancelled || !res?.path) return null;
    return res.path;
  } catch (err) {
    toast(err.message || "无法打开文件管理器", true);
    return null;
  } finally {
    if (triggerBtn) {
      triggerBtn.disabled = prevDisabled;
      triggerBtn.removeAttribute("data-picking");
    }
  }
}

async function pickFilesNative({
  title = "选择附加文件",
  initialDir = "",
  triggerBtn = null,
} = {}) {
  const prevDisabled = triggerBtn ? triggerBtn.disabled : false;
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.setAttribute("data-picking", "1");
  }
  try {
    const res = await api("POST", "/api/pick-files", { title, initialDir });
    if (res?.unsupported) {
      toast(res.error || "当前系统不支持原生文件选择窗口，请直接填写路径", true);
      return [];
    }
    if (res?.cancelled || !Array.isArray(res?.paths)) return [];
    return res.paths;
  } catch (err) {
    toast(err.message || "无法打开文件管理器", true);
    return [];
  } finally {
    if (triggerBtn) {
      triggerBtn.disabled = prevDisabled;
      triggerBtn.removeAttribute("data-picking");
    }
  }
}

// ---------- 统一样式自定义下拉选择框（保留原生 select 语义与事件） ----------

const CHECK_ICON_SVG =
  '<svg class="pi-sel-check" viewBox="0 0 16 16" width="13.5" height="13.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.2 8.4 6.5 11.7 12.8 4.5"/></svg>';
const CHEV_DOWN_SVG =
  '<svg class="pi-sel-chev" viewBox="0 0 16 16" width="12.5" height="12.5" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.2 6.2 8 10l3.8-3.8"/></svg>';

const customSelectMap = new WeakMap();
let activeSelectOwner = null;
let piSelectMenuEl = null;

function ensurePiSelectMenu() {
  if (piSelectMenuEl) return piSelectMenuEl;
  const menu = document.createElement("div");
  menu.id = "piSelectMenu";
  menu.className = "pi-sel-menu";
  menu.setAttribute("role", "listbox");
  menu.hidden = true;
  document.body?.appendChild(menu);
  piSelectMenuEl = menu;
  return menu;
}

function getSelectSelectedLabel(sel) {
  const opts = Array.from(sel.options || []);
  const idx = typeof sel.selectedIndex === "number" ? sel.selectedIndex : -1;
  const chosen =
    (idx >= 0 && opts[idx]) ||
    opts.find((o) => o.value === sel.value) ||
    opts[0];
  return chosen ? String(chosen.textContent || "").trim() : "";
}

function syncCustomSelect(sel) {
  const rec = customSelectMap.get(sel);
  if (!rec) return;
  const { wrap, trigger, labelEl } = rec;
  const text = getSelectSelectedLabel(sel);
  labelEl.textContent = text;
  const isHidden = !!(sel.hidden || sel.style?.display === "none");
  wrap.hidden = isHidden;
  trigger.disabled = !!sel.disabled;
  trigger.classList.toggle("is-invalid", !!sel.classList?.contains("is-invalid"));
  trigger.classList.toggle("is-placeholder", sel.value === "" && optsHasEmptyPlaceholder(sel));
  const title = sel.title || text;
  if (title) trigger.title = title;
  const aria = sel.getAttribute("aria-label") || title || "";
  if (aria) trigger.setAttribute("aria-label", aria);
  if (activeSelectOwner === sel && piSelectMenuEl && !piSelectMenuEl.hidden) {
    renderSelectMenuOptions(sel);
    positionCustomSelectMenu();
  }
}

function optsHasEmptyPlaceholder(sel) {
  const cur = String(sel.value ?? "");
  return cur === "" && Array.from(sel.options || []).some((o) => o.value === "");
}

function positionCustomSelectMenu() {
  if (!activeSelectOwner || !piSelectMenuEl || piSelectMenuEl.hidden) return;
  const rec = customSelectMap.get(activeSelectOwner);
  if (!rec) return;
  const rect = rec.trigger.getBoundingClientRect();
  const vh = window.innerHeight || 800;
  const vw = window.innerWidth || 1280;
  const isGhost = rec.wrap.classList.contains("is-ghost");
  const isCompact = rec.wrap.classList.contains("is-compact");
  const minW = Math.max(rect.width, isGhost || isCompact ? 184 : rect.width);
  const maxW = Math.min(360, vw - 16);
  const menuW = Math.min(maxW, Math.max(minW, Math.ceil(rect.width)));
  piSelectMenuEl.style.minWidth = `${Math.round(menuW)}px`;
  piSelectMenuEl.style.maxWidth = `${Math.round(maxW)}px`;

  const spaceBelow = Math.max(0, vh - rect.bottom - 10);
  const spaceAbove = Math.max(0, rect.top - 10);
  const naturalH = piSelectMenuEl.scrollHeight || 220;
  const openUp = spaceBelow < Math.min(naturalH, 220) && spaceAbove > spaceBelow;
  const availH = Math.max(120, Math.min(310, openUp ? spaceAbove - 6 : spaceBelow - 6));
  piSelectMenuEl.style.maxHeight = `${Math.round(availH)}px`;

  const renderedW = Math.min(maxW, Math.max(menuW, piSelectMenuEl.offsetWidth || menuW));
  let left = rect.left;
  if (left + renderedW > vw - 8) left = Math.max(8, rect.right - renderedW);
  left = Math.max(8, Math.min(left, vw - renderedW - 8));
  piSelectMenuEl.style.left = `${Math.round(left)}px`;

  const renderedH = Math.min(availH, piSelectMenuEl.scrollHeight || availH);
  if (openUp) {
    piSelectMenuEl.dataset.side = "top";
    piSelectMenuEl.style.top = `${Math.max(8, Math.round(rect.top - renderedH - 6))}px`;
  } else {
    piSelectMenuEl.dataset.side = "bottom";
    piSelectMenuEl.style.top = `${Math.min(vh - renderedH - 8, Math.round(rect.bottom + 6))}px`;
  }
}

function renderSelectMenuOptions(sel) {
  const menu = ensurePiSelectMenu();
  const curVal = String(sel.value ?? "");
  const parts = [];
  let idx = 0;

  const pushOpt = (opt) => {
    const val = String(opt.value ?? "");
    const label = String(opt.textContent || "").trim();
    const isAction = val === "__custom__";
    const isSel = !isAction && val === curVal;
    const isDis = !!opt.disabled;
    if (isAction && idx > 0) {
      parts.push('<div class="pi-sel-sep" role="separator"></div>');
    }
    const cls = [
      "pi-sel-opt",
      isSel ? "is-selected" : "",
      isAction ? "is-action" : "",
    ]
      .filter(Boolean)
      .join(" ");
    parts.push(
      `<button type="button" class="${cls}" role="option" data-sel-idx="${idx}" data-sel-val="${esc(val)}" aria-selected="${isSel ? "true" : "false"}" ${isDis ? "disabled" : ""}>` +
        `<span class="pi-sel-opt-main">${isAction ? FOLDER_ICON_SVG : ""}<span class="pi-sel-opt-text">${esc(label)}</span></span>` +
        `${isSel ? CHECK_ICON_SVG : '<span class="pi-sel-check-spacer" aria-hidden="true"></span>'}` +
      `</button>`
    );
    idx++;
  };

  for (const child of Array.from(sel.children || [])) {
    if (child.tagName === "OPTGROUP") {
      if (child.label) parts.push(`<div class="pi-sel-group">${esc(child.label)}</div>`);
      for (const opt of Array.from(child.children || [])) {
        if (opt.tagName === "OPTION") pushOpt(opt);
      }
    } else if (child.tagName === "OPTION") {
      pushOpt(child);
    }
  }
  if (!idx) {
    parts.push('<div class="pi-sel-empty">暂无可选项</div>');
  }
  menu.innerHTML = parts.join("");
}

function closeCustomSelectMenu({ restoreFocus = false } = {}) {
  const prev = activeSelectOwner;
  if (prev) {
    const rec = customSelectMap.get(prev);
    if (rec) {
      rec.trigger.setAttribute("aria-expanded", "false");
      rec.wrap.classList.remove("is-open");
      if (restoreFocus) rec.trigger.focus();
    }
  }
  activeSelectOwner = null;
  if (piSelectMenuEl) piSelectMenuEl.hidden = true;
}

function openCustomSelectMenu(sel, focusFirst = false) {
  const rec = customSelectMap.get(sel);
  if (!rec || sel.disabled) return;
  if (activeSelectOwner && activeSelectOwner !== sel) {
    closeCustomSelectMenu();
  }
  const menu = ensurePiSelectMenu();
  const dlg = typeof sel.closest === "function" ? sel.closest("dialog[open]") : null;
  const host = dlg || document.body;
  if (host && menu.parentNode !== host) host.appendChild(menu);

  activeSelectOwner = sel;
  rec.trigger.setAttribute("aria-expanded", "true");
  rec.wrap.classList.add("is-open");
  renderSelectMenuOptions(sel);
  menu.hidden = false;
  positionCustomSelectMenu();

  const curBtn = menu.querySelector(".pi-sel-opt.is-selected");
  if (curBtn?.scrollIntoView) curBtn.scrollIntoView({ block: "nearest" });
  if (focusFirst) {
    const target = curBtn || menu.querySelector(".pi-sel-opt:not([disabled])");
    target?.focus();
  }
}

function commitCustomSelectOption(sel, optEl, viaMouse = false) {
  if (!optEl || optEl.disabled) return;
  const rec = customSelectMap.get(sel);
  const val = optEl.dataset.selVal ?? "";
  closeCustomSelectMenu({ restoreFocus: !viaMouse });
  if (viaMouse) rec?.trigger?.blur();
  sel.value = val;
  sel.dispatchEvent(new Event("change", { bubbles: true }));
  syncCustomSelect(sel);
}

function enhanceSelect(sel) {
  if (!sel || customSelectMap.has(sel) || sel.multiple || (Number(sel.size) || 0) > 1) return;
  if (!sel.parentNode) return;

  const wrap = document.createElement("span");
  wrap.className = "pi-sel-wrap";
  if (sel.classList.contains("composer-ghost-sel")) wrap.classList.add("is-ghost");
  else if (sel.classList.contains("compact-select")) wrap.classList.add("is-compact");
  else wrap.classList.add("is-field");

  for (const cls of [
    "chat-cwd-sel",
    "chat-tools-sel",
    "chat-model-sel",
    "chat-think-sel",
    "chat-stream-mode",
    "project-select",
    "turn-select",
  ]) {
    if (sel.classList.contains(cls)) wrap.classList.add(cls);
  }

  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "pi-sel-trigger";
  trigger.setAttribute("role", "combobox");
  trigger.setAttribute("aria-haspopup", "listbox");
  trigger.setAttribute("aria-expanded", "false");
  trigger.innerHTML = `<span class="pi-sel-label"></span>${CHEV_DOWN_SVG}`;
  const labelEl = trigger.firstElementChild;

  sel.parentNode.insertBefore(wrap, sel);
  wrap.appendChild(trigger);
  wrap.appendChild(sel);

  sel.classList.add("pi-sel-native");
  sel.tabIndex = -1;
  sel.setAttribute("aria-hidden", "true");

  customSelectMap.set(sel, { wrap, trigger, labelEl });

  if (typeof HTMLSelectElement !== "undefined") {
    const valDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
    if (valDesc?.get && valDesc?.set) {
      Object.defineProperty(sel, "value", {
        configurable: true,
        get() {
          return valDesc.get.call(this);
        },
        set(v) {
          valDesc.set.call(this, v);
          syncCustomSelect(this);
        },
      });
    }
    const idxDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "selectedIndex");
    if (idxDesc?.get && idxDesc?.set) {
      Object.defineProperty(sel, "selectedIndex", {
        configurable: true,
        get() {
          return idxDesc.get.call(this);
        },
        set(v) {
          idxDesc.set.call(this, v);
          syncCustomSelect(this);
        },
      });
    }
  }

  trigger.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (activeSelectOwner === sel && piSelectMenuEl && !piSelectMenuEl.hidden) {
      closeCustomSelectMenu();
    } else {
      openCustomSelectMenu(sel, false);
    }
  });

  trigger.addEventListener("keydown", (e) => {
    if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) {
      e.preventDefault();
      e.stopPropagation();
      openCustomSelectMenu(sel, true);
    } else if (e.key === "Escape" && activeSelectOwner === sel) {
      e.preventDefault();
      closeCustomSelectMenu({ restoreFocus: true });
    }
  });

  sel.addEventListener("change", () => syncCustomSelect(sel));

  if (typeof MutationObserver !== "undefined") {
    const mo = new MutationObserver(() => syncCustomSelect(sel));
    mo.observe(sel, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["disabled", "style", "class", "hidden", "title", "aria-label"],
    });
  }

  syncCustomSelect(sel);
}

let customSelectsReady = false;
function initCustomSelects() {
  if (customSelectsReady) return;
  customSelectsReady = true;
  if (typeof document === "undefined" || !document.body) return;

  const menu = ensurePiSelectMenu();
  menu.addEventListener("click", (e) => {
    const opt = e.target.closest?.(".pi-sel-opt");
    if (!opt || !activeSelectOwner) return;
    e.preventDefault();
    e.stopPropagation();
    commitCustomSelectOption(activeSelectOwner, opt, e.detail > 0);
  });

  menu.addEventListener("keydown", (e) => {
    if (!activeSelectOwner) return;
    const opts = Array.from(menu.querySelectorAll(".pi-sel-opt:not([disabled])"));
    const idx = opts.indexOf(document.activeElement);
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeCustomSelectMenu({ restoreFocus: true });
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      opts[(idx + 1 + opts.length) % opts.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      opts[(idx - 1 + opts.length) % opts.length]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      opts[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      opts[opts.length - 1]?.focus();
    } else if (e.key === "Enter" || e.key === " ") {
      const active = document.activeElement?.closest?.(".pi-sel-opt");
      if (active) {
        e.preventDefault();
        commitCustomSelectOption(activeSelectOwner, active, false);
      }
    } else if (e.key === "Tab") {
      closeCustomSelectMenu();
    }
  });

  document.addEventListener("pointerdown", (e) => {
    if (!activeSelectOwner || !piSelectMenuEl || piSelectMenuEl.hidden) return;
    const rec = customSelectMap.get(activeSelectOwner);
    if (piSelectMenuEl.contains(e.target) || rec?.wrap?.contains(e.target)) return;
    closeCustomSelectMenu();
  });

  window.addEventListener("resize", () => {
    if (activeSelectOwner && piSelectMenuEl && !piSelectMenuEl.hidden) positionCustomSelectMenu();
  });
  window.addEventListener(
    "scroll",
    (e) => {
      if (!activeSelectOwner || !piSelectMenuEl || piSelectMenuEl.hidden) return;
      if (e.target === piSelectMenuEl || piSelectMenuEl.contains(e.target)) return;
      closeCustomSelectMenu();
    },
    true
  );

  for (const sel of document.querySelectorAll("select")) enhanceSelect(sel);

  if (typeof MutationObserver !== "undefined") {
    const bodyObs = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (!node || node.nodeType !== 1) continue;
          if (node.tagName === "SELECT") enhanceSelect(node);
          else if (node.querySelectorAll) {
            for (const s of node.querySelectorAll("select")) enhanceSelect(s);
          }
        }
      }
    });
    bodyObs.observe(document.body, { childList: true, subtree: true });
  }
}

function setDirty(key, val) {
  dirty[key] = !!val;
  const setBtn = (id, isDirty) => {
    const btn = $(id);
    if (!btn) return;
    btn.classList.toggle("dirty", isDirty);
    btn.textContent = isDirty ? "保存 *" : "保存";
  };
  if (key === "mcp") {
    $('#nav button[data-tab="mcp"]')?.classList.toggle("dirty", dirty.mcp);
    setBtn("#saveMcp", dirty.mcp);
    const dock = $("#mcpDirtyDock");
    if (dock) dock.hidden = !dirty.mcp;
  } else if (key === "models") {
    $('#nav button[data-tab="providers"]')?.classList.toggle("dirty", dirty.models);
    setBtn("#saveModels", dirty.models);
    const dock = $("#modelsDirtyDock");
    if (dock) dock.hidden = !dirty.models;
  } else if (key === "append" || key === "system") {
    $('#nav button[data-tab="prompt"]')?.classList.toggle("dirty", dirty.append || dirty.system);
    setBtn("#saveAppend", dirty.append);
    setBtn("#saveSystem", dirty.system);
  }
}

window.addEventListener("beforeunload", (e) => {
  if (Object.values(dirty).some(Boolean)) {
    e.preventDefault();
    e.returnValue = "";
  }
});

document.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "s") return;
  e.preventDefault();
  if ($("#skillDialog")?.open) {
    $("#skillForm").requestSubmit();
    return;
  }
  if ($("#templateDialog")?.open) {
    $("#templateForm").requestSubmit();
    return;
  }
  const tab = document.documentElement.dataset.tab;
  if (tab === "mcp") $("#saveMcp").click();
  else if (tab === "providers") $("#saveModels").click();
  else if (tab === "prompt") {
    if (document.activeElement === $("#promptSystem") || (dirty.system && !dirty.append)) {
      $("#saveSystem").click();
    } else {
      $("#saveAppend").click();
    }
  }
});

const fmtNum = (n) => {
  const v = Number(n) || 0;
  if (v >= 1000000) return (v / 1000000).toFixed(2).replace(/\.00$/, "") + "M";
  if (v >= 1000) return (v / 1000).toFixed(1).replace(/\.0$/, "") + "K";
  return String(v);
};

const fmtBytes = (b) => {
  const v = Number(b) || 0;
  if (v >= 1048576) return (v / 1048576).toFixed(1) + " MB";
  if (v >= 1024) return (v / 1024).toFixed(1) + " KB";
  return `${v} B`;
};

const fmtTime = (iso) => {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString();
};

const fmtRelTime = (iso) => {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  const diff = Date.now() - ms;
  if (diff >= 0 && diff < 60000) return "刚刚";
  if (diff >= 0 && diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff >= 0 && diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
  if (diff >= 0 && diff < 86400000 * 7) return `${Math.floor(diff / 86400000)} 天前`;
  const d = new Date(ms);
  const pad = (x) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const estTokens = (text) => {
  const s = String(text || "");
  if (!s) return 0;
  const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length;
  return Math.ceil(cjk * 1.5 + (s.length - cjk) / 4);
};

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
  if (name !== "sessions" && sessionFocus) toggleSessionFocus(false);
  if (name !== "sessions" && sessionSettingsOpen) setSessionSettingsOpen(false);
  if (typeof setPrefsPopoverOpen === "function") setPrefsPopoverOpen(false);
  $("#appSidebar")?.classList.remove("mobile-chats-open");
  document.documentElement.classList.toggle("on-sessions-tab", name === "sessions");
  document.documentElement.classList.toggle("on-chat-tab", name === "chat");
  document.documentElement.classList.toggle("on-workbench-tab", name === "mcp" || name === "providers");
  $$("#nav button").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  $$(".tab").forEach((s) => s.classList.toggle("active", s.id === `tab-${name}`));
  document.documentElement.dataset.tab = name;
  if (location.hash !== `#${name}`) {
    try {
      history.replaceState(null, "", `#${name}`);
    } catch {}
  }
  try {
    localStorage.setItem(TAB_KEY, name);
  } catch {}
  if (name === "chat") initChatWorkbench();
  if (name === "skills" && tabNeedsRender.skills && state) {
    tabNeedsRender.skills = false;
    renderSkills();
  }
  if (name === "mcp" && tabNeedsRender.mcp && state) {
    tabNeedsRender.mcp = false;
    renderMcp();
  }
  if (name === "providers" && tabNeedsRender.providers && state) {
    tabNeedsRender.providers = false;
    renderProviders();
  }
  if (name === "prompt") {
    if (tabNeedsRender.prompt && state) {
      tabNeedsRender.prompt = false;
      const forcePrompt = promptPendingForce;
      promptPendingForce = false;
      renderPrompt(forcePrompt);
      renderPromptTemplates();
      renderRolePresets();
    }
    if (!livePromptLoaded) loadLivePrompt();
  }
  if (name === "sessions") {
    if (tabNeedsRender.sessions && sessionsData) {
      tabNeedsRender.sessions = false;
      renderSessionsView();
    } else if (!sessionsLoaded) {
      loadSessions();
    }
  }
}

window.addEventListener("hashchange", () => {
  const h = location.hash ? location.hash.slice(1) : "";
  if (h && $(`#tab-${h}`)) showTab(h);
});

$("#nav").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-tab]");
  if (btn) showTab(btn.dataset.tab);
});

// ---------- load ----------

async function load(opts = {}) {
  state = await api("GET", "/api/state");
  const activeTab = document.documentElement.dataset.tab || "chat";
  $("#agentDir").textContent = state.agentDir;

  if (activeTab === "skills") {
    tabNeedsRender.skills = false;
    renderSkills();
  } else {
    tabNeedsRender.skills = true;
  }

  if (opts.force || opts.only === "mcp" || !dirty.mcp) {
    working.mcp = structuredClone(state.mcp?.mcpServers || {});
    if (opts.force || opts.only === "mcp") setDirty("mcp", false);
    if (activeTab === "mcp") {
      tabNeedsRender.mcp = false;
      renderMcp();
    } else {
      tabNeedsRender.mcp = true;
    }
  }

  if (opts.force || opts.only === "models" || !dirty.models) {
    // 保存会整体刷新 working；记住详情展开状态，避免每次保存后面板收起
    const openMap = {};
    for (const [pn, p] of Object.entries(working.models || {})) {
      for (const m of p.models || []) if (m.id && m._open) openMap[`${pn}/${m.id}`] = true;
    }
    working.models = structuredClone(state.models?.providers || {});
    for (const [pn, p] of Object.entries(working.models)) {
      for (const m of p.models || []) {
        m._uid = modelUidSeq++;
        if (openMap[`${pn}/${m.id}`]) m._open = true;
      }
    }
    if (opts.force || opts.only === "models") setDirty("models", false);
    renderDefaults(); // 先确立默认区的选中值
    if (activeTab === "providers") {
      tabNeedsRender.providers = false;
      renderProviders();
    } else {
      tabNeedsRender.providers = true;
    }
    renderEnabledModels();
  }

  renderQuickModelBar();
  if (opts.force) promptPendingForce = true;
  if (activeTab === "prompt") {
    tabNeedsRender.prompt = false;
    const forcePrompt = promptPendingForce;
    promptPendingForce = false;
    renderPrompt(forcePrompt);
    renderPromptTemplates();
    renderRolePresets();
  } else {
    tabNeedsRender.prompt = true;
    if (opts.force || !dirty.append) {
      $("#promptAppend").value = state.prompts?.append || "";
      setDirty("append", false);
    }
    if (opts.force || !dirty.system) {
      $("#promptSystem").value = state.prompts?.system || "";
      setDirty("system", false);
    }
  }
  if (typeof syncChatSelectors === "function") syncChatSelectors();
  if (!sessionsLoaded) loadSessions({ silent: true });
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
  const stFilter = filters.skillState || "all";
  const all = state.skills;
  let rows = q
    ? all.filter(
        (s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q)
      )
    : all;
  if (stFilter === "enabled") rows = rows.filter((s) => s.enabled);
  else if (stFilter === "disabled") rows = rows.filter((s) => !s.enabled);

  const enabledTotal = all.filter((s) => s.enabled).length;
  $("#skillCount").textContent = `已启用 ${enabledTotal} / ${all.length}`;

  const groups = skillGroups(rows);
  $("#skillFilterHint").textContent =
    q || stFilter !== "all" ? `匹配 ${rows.length} 项` : "";
  $("#skillFoldBtns").innerHTML =
    groups.length > 1
      ? `<button data-fold-all="0">全部展开</button><button data-fold-all="1">全部收起</button>`
      : "";

  if (!rows.length) {
    list.innerHTML =
      q || stFilter !== "all"
        ? `<div class="empty">没有匹配的 skill。</div>`
        : `<div class="empty">还没有 skill。点「+ 新建」创建一个 <code>SKILL.md</code>，「添加路径」可引入其他目录的 skills。</div>`;
    return;
  }

  const manual = foldState();
  list.innerHTML = groups
    .map((g) => {
      // 搜索或筛选时始终展开；否则默认折叠「全部停用且数量多」的组
      const folded =
        q || stFilter !== "all"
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

$("#skillFilters").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-sfilter]");
  if (!btn) return;
  filters.skillState = btn.dataset.sfilter;
  $$("#skillFilters button").forEach((b) => b.classList.toggle("active", b === btn));
  renderSkills();
});

$("#skillFoldBtns").addEventListener("click", (e) => {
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
      if (!(await uiConfirm(`移除路径链接 ${btn.dataset.gdel}？\n目录与文件不会被删除，只是 pi 不再扫描它。`, { danger: true, okText: "移除" }))) return;
      await api("POST", "/api/skills/unlink", { path: btn.dataset.gdel });
      await load();
      toast("已移除链接路径");
    } else if (btn.dataset.gedit) {
      const curLabel = btn.dataset.glabel || btn.dataset.gedit;
      const np = await pickFolderNative({
        title: "选择新的 Skills 目录",
        initialDir: curLabel || state?.homeDir || "",
        fallbackNote: "输入或选择本机已有 Skills 目录路径",
        triggerBtn: btn,
      });
      if (!np || !np.trim() || np.trim() === curLabel) return;
      try {
        await relinkPath(btn.dataset.gedit, np.trim());
        await load();
        toast("路径已更新");
      } catch (err) {
        toast(err.message, true);
      }
    } else if (btn.dataset.skillDel) {
      if (!(await uiConfirm("删除这个 skill 目录？不可恢复。", { danger: true, okText: "删除" }))) return;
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
  viewDlg._skill = s;
  $("#skillViewTitle").textContent = s.name;
  $("#skillViewDesc").textContent = s.description || "（无描述，Pi 不会加载）";
  $("#skillViewScope").textContent = `${SKILL_GROUP_LABEL[s.group] || s.group} · ${s.rootLabel || s.root || ""}`;
  const st = $("#skillViewStatus");
  st.textContent = s.enabled ? "已启用" : "已停用";
  st.className = s.enabled ? "on-text" : "dim";
  $("#skillViewFile").textContent = s.file;
  $("#skillViewChars").textContent = "";
  $("#skillViewBody").textContent = "加载中…";
  $("#skillViewEdit").style.display = s.group === "local" ? "" : "none";
  viewDlg.showModal();
  try {
    const data = await api("GET", `/api/skill?file=${encodeURIComponent(s.file)}`);
    const bodyText = (data.body || "").trim();
    $("#skillViewFile").textContent = data.abs;
    $("#skillViewChars").textContent = `· ${bodyText.length} 字符`;
    $("#skillViewBody").textContent = bodyText || "（正文为空）";
  } catch (err) {
    $("#skillViewBody").textContent = `读取失败：${err.message}`;
  }
}

$("#skillViewEdit").onclick = async () => {
  const s = viewDlg._skill;
  viewDlg.close();
  if (s) await openSkillDialog(s.file);
};
$("#skillViewClose").onclick = () => viewDlg.close();
$("#skillViewCopy").onclick = () => copyText($("#skillViewFile").textContent, "路径已复制");

const dlg = $("#skillDialog");
const form = $("#skillForm");

const debouncedRenderSkills = debounce(renderSkills, 80);
$("#skillSearch").oninput = (e) => {
  filters.skills = e.target.value;
  debouncedRenderSkills();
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
$("#linkPickDir")?.addEventListener("click", async () => {
  const btn = $("#linkPickDir");
  const picked = await pickFolderNative({
    title: "选择 Skills 目录",
    initialDir: $("#linkPath").value.trim() || state?.homeDir || "",
    triggerBtn: btn,
  });
  if (!picked) return;
  $("#linkPath").value = picked;
  $("#linkPathBtn")?.focus();
});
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
    form._origMeta = { ...(data.meta || {}) };
    $("#skillDialogTitle").textContent = `编辑 Skill · ${data.meta.name || ""}`;
    f.name.value = data.meta.name || "";
    f.name.readOnly = true;
    f.description.value = data.meta.description || "";
    f.disableModelInvocation.checked = data.meta["disable-model-invocation"] === "true";
    f.body.value = data.body;
  } else {
    form.dataset.file = "";
    form._origMeta = {};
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
      ...(form._origMeta || {}),
      name: f.name.value.trim(),
      description: f.description.value.trim(),
    };
    if (f.disableModelInvocation.checked) meta["disable-model-invocation"] = "true";
    else delete meta["disable-model-invocation"];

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

let selectedMcp = null;
let mcpToolQuery = "";

const MCP_IMPORT_EXAMPLES = {
  filesystem: "npx -y @modelcontextprotocol/server-filesystem C:\\\\path\\\\to\\\\dir",
  http: "https://mcp.example.com/sse",
  json: JSON.stringify(
    {
      mcpServers: {
        filesystem: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
          env: {},
        },
      },
    },
    null,
    2
  ),
};

const statusBadge = (name) => {
  const st = mcpStatus[name];
  if (!st || st.state === "idle") return "";
  if (st.state === "loading") return `<span class="badge muted">测试中…</span>`;
  if (st.state === "ok") return `<span class="badge ok" title="${esc(st.tools.map((t) => t.name).join(", "))}">✓ ${st.tools.length} 个工具</span>`;
  return `<span class="badge err" title="${esc(st.error || "")}">✗ 连接失败</span>`;
};

const mcpSummary = (s) =>
  s.url
    ? `http · ${s.url}`
    : `stdio · ${[s.command, ...(s.args || [])].filter(Boolean).join(" ")}`;

function mcpNpxInfo(s) {
  if (!s || s.url) return { npxPkg: "", unpinned: false };
  const npxArgs = /^npx(\.cmd)?$/i.test(String(s.command || "").trim()) ? (s.args || []).map(String) : null;
  const npxPkg = npxArgs && npxArgs.find((a) => !a.startsWith("-"));
  return {
    npxPkg: npxPkg || "",
    unpinned: Boolean(npxPkg && !npxPkg.slice(1).includes("@")),
  };
}

function mcpRowMeta(name, s) {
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
  return { enabled, st, dot, statusText };
}

function mcpToolCardsHtml(tools) {
  const q = mcpToolQuery.trim().toLowerCase();
  const rows = q
    ? tools.filter((t) => t.name.toLowerCase().includes(q) || (t.description || "").toLowerCase().includes(q))
    : tools;
  if (!rows.length) {
    return `<div class="empty">${tools.length ? "没有匹配的工具名称或描述。" : "连接成功，但服务器未返回工具列表。"}</div>`;
  }
  return rows
    .map(
      (t) => `
    <div class="mcp-tool-card">
      <div class="mcp-tool-name">${esc(t.name)}</div>
      <div class="mcp-tool-desc" title="${esc(t.description || "")}">${esc(t.description || "无描述")}</div>
    </div>`
    )
    .join("");
}

function renderMcpHealthHtml(name) {
  const st = mcpStatus[name];
  if (!st || st.state === "idle") return "";
  if (st.state === "loading") {
    return `<div class="wb-section mcp-health-section"><div class="mcp-loading-strip"><span class="dot loading"></span><span>正在连接并探测可用工具…</span></div></div>`;
  }
  if (st.state === "error") {
    return `<div class="wb-section mcp-health-section">
      <div class="wb-section-head">
        <span>连接失败</span>
        <button type="button" data-mcp-test="${esc(name)}">重试连接</button>
      </div>
      <div class="mcp-error">${esc(st.error || "连接失败")}</div>
    </div>`;
  }
  const tools = st.tools || [];
  return `<div class="wb-section mcp-health-section">
    <div class="wb-section-head">
      <span>可用工具 <span class="hint" id="mcpToolsCount">· ${tools.length} 个</span></span>
      ${tools.length > 6 ? `<input class="search model-search-input" id="mcpToolSearch" value="${esc(mcpToolQuery)}" placeholder="筛选工具…" />` : ""}
    </div>
    <div class="mcp-tools-grid" id="mcpToolsGrid">${mcpToolCardsHtml(tools)}</div>
  </div>`;
}

function kvRowsHtml(obj, isHttp) {
  const entries = Object.entries(obj || {});
  const rows = entries.length ? entries : [["", ""]];
  const keyPh = isHttp ? "Authorization" : "API_KEY";
  const valPh = isHttp ? "Bearer ..." : "值（保持 •••• 掩码或留空则保留原值）";
  return rows
    .map(
      ([k, v]) => `
    <div class="kv-row">
      <input class="mono-input" data-kv-key value="${esc(k)}" placeholder="${keyPh}" spellcheck="false" />
      <input class="mono-input" data-kv-val value="${esc(v ?? "")}" placeholder="${valPh}" spellcheck="false" autocomplete="off" />
      <button type="button" class="ghost danger" data-kv-del title="删除该项">×</button>
    </div>`
    )
    .join("");
}

function syncMcpKv(editor, server, field) {
  if (!editor || !server || !field) return;
  const next = {};
  for (const row of $$(".kv-row", editor)) {
    const k = $("[data-kv-key]", row)?.value.trim() || "";
    const v = $("[data-kv-val]", row)?.value ?? "";
    if (!k) continue;
    next[k] = v;
  }
  if (Object.keys(next).length) server[field] = next;
  else delete server[field];
}

function renderMcpDetail() {
  const box = $("#mcpDetail");
  if (!box) return;
  const allNames = Object.keys(working.mcp || {});
  if (!allNames.length) {
    box.innerHTML = `<div class="wb-empty">
      <div class="wb-empty-title">还没有配置 MCP 服务器</div>
      <div class="wb-empty-sub">粘贴一条 <code>npx</code> 命令、远程 HTTP 地址或 <code>mcpServers</code> JSON 即可快速导入。</div>
      <div class="wb-empty-actions">
        <button type="button" class="primary" data-open-mcp-import>智能导入命令 / JSON</button>
        <button type="button" data-new-mcp-inline>手动新建服务器</button>
      </div>
    </div>`;
    return;
  }
  const name = selectedMcp;
  const s = name ? working.mcp[name] : null;
  if (!s) {
    box.innerHTML = `<div class="wb-empty">
      <div class="wb-empty-title">没有匹配筛选条件的服务器</div>
      <div class="wb-empty-sub">在左侧搜索框清空关键词或切换状态筛选即可查看全部服务器。</div>
    </div>`;
    return;
  }

  const isHttp = Boolean(s.url !== undefined && (s.url || !s.command));
  const { enabled, dot, statusText } = mcpRowMeta(name, s);
  const { npxPkg, unpinned } = mcpNpxInfo(s);
  const args = Array.isArray(s.args) ? s.args : [];
  const kvField = isHttp ? "headers" : "env";

  box.innerHTML = `<div class="wb-detail-stack" data-mcp-detail="${esc(name)}">
    <div class="wb-section wb-detail-head">
      <div class="wb-detail-title">
        <span class="dot ${dot}" id="mcpDetailDot" title="${esc(statusText)}"></span>
        <input class="wb-title-input" data-field="__name" value="${esc(name)}" aria-label="服务器名称" />
      </div>
      <div class="wb-detail-actions">
        <div class="seg-filter wb-seg-sm" role="group" aria-label="传输协议">
          <button type="button" class="${isHttp ? "" : "active"}" data-mcp-transport="stdio">stdio</button>
          <button type="button" class="${isHttp ? "active" : ""}" data-mcp-transport="http">HTTP</button>
        </div>
        <button type="button" class="switch ${enabled ? "on" : ""}" data-mcp-enabled="${esc(name)}" title="${enabled ? "停用" : "启用"}（保存后生效）"></button>
        <button type="button" data-mcp-test="${esc(name)}">测试连接</button>
        <button type="button" class="ghost" data-mcp-copy="${esc(name)}">复制 JSON</button>
        <button type="button" class="ghost danger" data-mcp-del="${esc(name)}">删除</button>
      </div>
    </div>
    <div id="mcpHealthSlot">${renderMcpHealthHtml(name)}</div>
    <div class="wb-section">
      <div class="wb-section-head"><span>${isHttp ? "HTTP 端点配置" : "进程与参数配置"}</span></div>
      ${
        isHttp
          ? `<div class="wb-grid-2">
              <label>Endpoint URL <input class="mono-input" data-field="url" value="${esc(s.url || "")}" placeholder="https://example.com/mcp" /></label>
              <label>说明 <input data-field="description" value="${esc(s.description || "")}" placeholder="一句话说明这个服务器提供什么" /></label>
            </div>`
          : `<div class="wb-grid-2">
              <label>启动命令 <input class="mono-input" data-field="command" value="${esc(s.command || "")}" placeholder="npx" /></label>
              <label>说明 <input data-field="description" value="${esc(s.description || "")}" placeholder="一句话说明这个服务器提供什么" /></label>
            </div>
            <div class="arg-editor">
              <div class="wb-subhead">
                <span>启动参数 <code>args</code></span>
                <button type="button" class="ghost" data-arg-add>+ 添加参数</button>
              </div>
              <div class="arg-list">
                ${
                  args.length
                    ? args
                        .map(
                          (arg, i) => `
                  <div class="arg-row">
                    <span class="arg-idx">${i + 1}</span>
                    <input class="mono-input" data-arg-input="${i}" value="${esc(arg)}" placeholder="-y 或包名/路径" spellcheck="false" />
                    <button type="button" class="ghost" data-arg-up="${i}" ${i === 0 ? "disabled" : ""} title="上移">↑</button>
                    <button type="button" class="ghost" data-arg-down="${i}" ${i === args.length - 1 ? "disabled" : ""} title="下移">↓</button>
                    <button type="button" class="ghost danger" data-arg-del="${i}" title="移除">×</button>
                  </div>`
                        )
                        .join("")
                    : `<div class="kv-empty">暂无启动参数，可点击右侧「+ 添加参数」添加。</div>`
                }
              </div>
              <div class="mcp-cmd-preview" id="mcpCmdPreview">${esc(mcpSummary(s))}</div>
            </div>
            ${
              unpinned
                ? `<div class="mcp-hint">
                    <span>没有钉版本：<code>npx</code> 每次启动都会解析最新版，缓存里是旧版本时可能报错 “MCP connection closed”。建议钉住版本或改为 <code>${esc(npxPkg)}@latest</code>。</span>
                    <button type="button" data-mcp-pin-latest="${esc(npxPkg)}">改为 @latest</button>
                  </div>`
                : ""
            }`
      }
    </div>
    <div class="wb-section">
      <div class="wb-section-head">
        <span>${isHttp ? "请求头 headers" : "环境变量 env"}</span>
        <button type="button" class="ghost" data-kv-add>${isHttp ? "+ 添加请求头" : "+ 添加变量"}</button>
      </div>
      <p class="note" style="margin:0 0 8px">保持 <code>••••</code> 掩码或留空则保留磁盘原值；可在 Key 栏直接粘贴多行 <code>KEY=VALUE</code> 自动拆行。</p>
      <div class="kv-editor" data-kv-field="${kvField}">${kvRowsHtml(s[kvField], isHttp)}</div>
    </div>
  </div>`;
}

function patchMcpNavItem(name) {
  const s = working.mcp?.[name];
  if (!s) return;
  const card = $$(`#mcpList [data-mcp]`).find((el) => el.dataset.mcp === name);
  if (card) {
    const sub = $(".mcp-nav-sub", card);
    if (sub) sub.textContent = mcpSummary(s);
  }
  const preview = $("#mcpCmdPreview");
  if (preview && selectedMcp === name) preview.textContent = mcpSummary(s);
}

function renderMcpStats() {
  const stats = $("#mcpStats");
  if (!stats) return;
  const all = Object.keys(working.mcp || {});
  const enabledCount = all.filter((n) => working.mcp[n]?.enabled !== false).length;
  let okCount = 0;
  let toolCount = 0;
  for (const n of all) {
    if (mcpStatus[n]?.state === "ok") {
      okCount++;
      toolCount += (mcpStatus[n].tools || []).length;
    }
  }
  if (!all.length) {
    stats.textContent = "0 个服务器";
  } else if (okCount > 0) {
    stats.textContent = `${enabledCount}/${all.length} 已启用 · ${okCount} 已连接 (${toolCount} 工具)`;
  } else {
    stats.textContent = `${enabledCount}/${all.length} 已启用`;
  }
}

function patchMcpStatus(name) {
  renderMcpStats();
  const s = working.mcp?.[name];
  if (!s) return renderMcp();
  const { st, dot, statusText } = mcpRowMeta(name, s);
  const card = $$(`#mcpList [data-mcp]`).find((el) => el.dataset.mcp === name);
  if (card) {
    const dotEl = $(".dot", card);
    if (dotEl) {
      dotEl.className = `dot ${dot}`;
      dotEl.title = statusText;
    }
    const footEl = $(".mcp-nav-foot", card);
    if (footEl) {
      const badge = statusBadge(name);
      footEl.innerHTML = `<span class="tag">${s.url !== undefined && (s.url || !s.command) ? "HTTP" : "stdio"}</span>${badge}`;
    }
  }
  if (selectedMcp === name) {
    const dDot = $("#mcpDetailDot");
    if (dDot) {
      dDot.className = `dot ${dot}`;
      dDot.title = statusText;
    }
    const slot = $("#mcpHealthSlot");
    if (slot) slot.innerHTML = renderMcpHealthHtml(name);
    else renderMcpDetail();
  }
}

function renderMcp() {
  renderMcpStats();
  const list = $("#mcpList");
  const q = filters.mcp.trim().toLowerCase();
  const fState = filters.mcpState || "all";
  const all = Object.keys(working.mcp || {});
  const names = all.filter((n) => {
    const s = working.mcp[n];
    const enabled = s?.enabled !== false;
    if (fState === "enabled" && !enabled) return false;
    if (fState === "disabled" && enabled) return false;
    if (!q) return true;
    if (n.toLowerCase().includes(q) || mcpSummary(s).toLowerCase().includes(q) || (s.description || "").toLowerCase().includes(q)) {
      return true;
    }
    const tools = mcpStatus[n]?.tools || [];
    return tools.some((t) => t.name.toLowerCase().includes(q) || (t.description || "").toLowerCase().includes(q));
  });

  if (names.length) {
    if (!selectedMcp || !names.includes(selectedMcp)) selectedMcp = names[0];
  } else {
    selectedMcp = null;
  }

  if (!names.length) {
    list.innerHTML = `<div class="nav-empty">${
      all.length
        ? "没有匹配的 MCP 服务器。"
        : "还没有配置 MCP 服务器。"
    }</div>`;
    renderMcpDetail();
    return;
  }

  list.innerHTML = names
    .map((name) => {
      const s = working.mcp[name];
      const { enabled, dot, statusText } = mcpRowMeta(name, s);
      const isHttp = Boolean(s.url !== undefined && (s.url || !s.command));
      return `
    <div class="mcp-nav-card ${name === selectedMcp ? "active" : ""} ${enabled ? "" : "off"}" data-mcp="${esc(name)}" data-mcp-select="${esc(name)}" role="button" tabindex="0">
      <div class="mcp-nav-top">
        <span class="dot ${dot}" title="${esc(statusText)}"></span>
        <span class="mcp-nav-title">${esc(name)}</span>
        <button type="button" class="switch ${enabled ? "on" : ""}" data-mcp-enabled="${esc(name)}" title="${enabled ? "停用" : "启用"}（保存后生效）"></button>
      </div>
      <div class="mcp-nav-sub">${esc(mcpSummary(s))}</div>
      <div class="mcp-nav-foot">
        <span class="tag">${isHttp ? "HTTP" : "stdio"}</span>
        ${statusBadge(name)}
      </div>
    </div>`;
    })
    .join("");
  renderMcpDetail();
}

$("#mcpList").addEventListener("click", (e) => {
  const switchBtn = e.target.closest("[data-mcp-enabled]");
  if (switchBtn) {
    e.stopPropagation();
    const s = working.mcp[switchBtn.dataset.mcpEnabled];
    if (!s) return;
    if (s.enabled === false) delete s.enabled;
    else s.enabled = false;
    setDirty("mcp", true);
    renderMcp();
    return;
  }
  const card = e.target.closest("[data-mcp-select]");
  if (!card) return;
  const name = card.dataset.mcpSelect;
  if (selectedMcp !== name) {
    selectedMcp = name;
    mcpToolQuery = "";
    renderMcp();
  }
});

$("#mcpList").addEventListener("keydown", (e) => {
  if (e.key !== "Enter" && e.key !== " ") return;
  if (e.target.closest("button")) return;
  const card = e.target.closest("[data-mcp-select]");
  if (!card) return;
  e.preventDefault();
  selectedMcp = card.dataset.mcpSelect;
  mcpToolQuery = "";
  renderMcp();
});

$("#mcpFilterSeg")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-mfilter]");
  if (!btn) return;
  filters.mcpState = btn.dataset.mfilter;
  $$("#mcpFilterSeg button").forEach((b) => b.classList.toggle("active", b === btn));
  renderMcp();
});

$("#mcpDetail").addEventListener("input", (e) => {
  const el = e.target;
  if (el.id === "mcpToolSearch") {
    mcpToolQuery = el.value;
    const grid = $("#mcpToolsGrid");
    const tools = mcpStatus[selectedMcp]?.tools || [];
    if (grid) grid.innerHTML = mcpToolCardsHtml(tools);
    return;
  }
  const box = el.closest("[data-mcp-detail]");
  if (!box) return;
  const name = box.dataset.mcpDetail;
  const s = working.mcp[name];
  if (!s) return;

  if (el.dataset.argInput !== undefined) {
    s.args = Array.isArray(s.args) ? s.args : [];
    s.args[+el.dataset.argInput] = el.value;
    setDirty("mcp", true);
    patchMcpNavItem(name);
    return;
  }
  if (el.dataset.kvKey !== undefined || el.dataset.kvVal !== undefined) {
    const editor = el.closest(".kv-editor");
    if (editor) {
      syncMcpKv(editor, s, editor.dataset.kvField);
      setDirty("mcp", true);
    }
    return;
  }
  const f = el.dataset.field;
  if (!f) return;
  if (f === "__name") {
    setDirty("mcp", true);
    return;
  }
  s[f] = el.value;
  setDirty("mcp", true);
  patchMcpNavItem(name);
});

$("#mcpDetail").addEventListener("change", (e) => {
  const el = e.target;
  const box = el.closest("[data-mcp-detail]");
  if (!box) return;
  const oldName = box.dataset.mcpDetail;
  if (el.dataset.field === "__name") {
    const newName = el.value.trim();
    if (!newName || newName === oldName) {
      el.value = oldName;
      return;
    }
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
    const entries = Object.entries(working.mcp).map(([k, v]) => {
      if (k !== oldName) return [k, v];
      return [newName, { ...v, _origName: v._origName || oldName }];
    });
    working.mcp = Object.fromEntries(entries);
    if (mcpStatus[oldName]) {
      mcpStatus[newName] = mcpStatus[oldName];
      delete mcpStatus[oldName];
    }
    selectedMcp = newName;
    setDirty("mcp", true);
    renderMcp();
    return;
  }
  if (el.dataset.field === "command" || el.dataset.argInput !== undefined) {
    renderMcpDetail();
  }
});

$("#mcpDetail").addEventListener("paste", (e) => {
  const el = e.target;
  if (!el.matches("[data-kv-key]")) return;
  const text = e.clipboardData?.getData("text") || "";
  if (!text.includes("\n") && !text.includes("=")) return;
  const parsed = parseKV(text);
  const pairs = Object.entries(parsed);
  if (!pairs.length) return;
  e.preventDefault();
  const box = el.closest("[data-mcp-detail]");
  const editor = el.closest(".kv-editor");
  const name = box?.dataset.mcpDetail;
  const s = name ? working.mcp[name] : null;
  if (!s || !editor) return;
  const field = editor.dataset.kvField;
  s[field] = { ...(s[field] || {}), ...parsed };
  setDirty("mcp", true);
  renderMcpDetail();
  toast(`已导入 ${pairs.length} 项键值`);
});

$("#mcpDetail").addEventListener("click", async (e) => {
  const btn = e.target.closest("button");
  if (!btn) return;
  if (btn.hasAttribute("data-open-mcp-import")) {
    openMcpImportDialog();
    return;
  }
  if (btn.hasAttribute("data-new-mcp-inline")) {
    $("#newMcp")?.click();
    return;
  }
  const box = btn.closest("[data-mcp-detail]");
  if (!box) return;
  const name = box.dataset.mcpDetail;
  const s = working.mcp[name];
  if (!s) return;

  if (btn.dataset.mcpTest) {
    mcpStatus[name] = { state: "loading", tools: [] };
    patchMcpStatus(name);
    try {
      const r = await api("POST", "/api/mcp/test", { name, origName: s._origName, server: s });
      mcpStatus[name] = r.ok
        ? { state: "ok", tools: r.tools || [] }
        : { state: "error", tools: [], error: r.error };
      if (!r.ok) toast(r.error || "连接失败", true);
      else toast(`已连接，${(r.tools || []).length} 个工具`);
    } catch (err) {
      mcpStatus[name] = { state: "error", tools: [], error: err.message };
      toast(err.message, true);
    }
    patchMcpStatus(name);
    return;
  }

  if (btn.dataset.mcpCopy) {
    const clean = {};
    for (const [k, v] of Object.entries(s)) if (!k.startsWith("_")) clean[k] = v;
    copyText(JSON.stringify({ mcpServers: { [name]: clean } }, null, 2), "已复制 MCP 配置 JSON");
    return;
  }

  if (btn.dataset.mcpEnabled) {
    if (s.enabled === false) delete s.enabled;
    else s.enabled = false;
    setDirty("mcp", true);
    renderMcp();
    return;
  }

  if (btn.dataset.mcpTransport) {
    const next = btn.dataset.mcpTransport;
    if (next === "http") {
      delete s.command;
      delete s.args;
      delete s.env;
      s.url = s.url || "";
    } else {
      delete s.url;
      delete s.headers;
      s.command = s.command || "";
      s.args = Array.isArray(s.args) ? s.args : [];
    }
    setDirty("mcp", true);
    renderMcp();
    return;
  }

  if (btn.dataset.mcpDel) {
    if (!(await uiConfirm(`删除 MCP 服务器 "${name}"？保存后生效。`, { danger: true, okText: "删除" }))) return;
    delete working.mcp[name];
    delete mcpStatus[name];
    selectedMcp = Object.keys(working.mcp)[0] || null;
    setDirty("mcp", true);
    renderMcp();
    return;
  }

  if (btn.hasAttribute("data-arg-add")) {
    s.args = Array.isArray(s.args) ? s.args : [];
    s.args.push("");
    setDirty("mcp", true);
    renderMcpDetail();
    const inputs = $$("[data-arg-input]", $("#mcpDetail"));
    inputs[inputs.length - 1]?.focus();
    return;
  }
  if (btn.dataset.argUp !== undefined) {
    const idx = +btn.dataset.argUp;
    if (idx > 0 && Array.isArray(s.args)) {
      [s.args[idx - 1], s.args[idx]] = [s.args[idx], s.args[idx - 1]];
      setDirty("mcp", true);
      patchMcpNavItem(name);
      renderMcpDetail();
    }
    return;
  }
  if (btn.dataset.argDown !== undefined) {
    const idx = +btn.dataset.argDown;
    if (Array.isArray(s.args) && idx < s.args.length - 1) {
      [s.args[idx], s.args[idx + 1]] = [s.args[idx + 1], s.args[idx]];
      setDirty("mcp", true);
      patchMcpNavItem(name);
      renderMcpDetail();
    }
    return;
  }
  if (btn.dataset.argDel !== undefined) {
    const idx = +btn.dataset.argDel;
    if (Array.isArray(s.args)) {
      s.args.splice(idx, 1);
      setDirty("mcp", true);
      patchMcpNavItem(name);
      renderMcpDetail();
    }
    return;
  }

  if (btn.dataset.mcpPinLatest) {
    const pkg = btn.dataset.mcpPinLatest;
    if (Array.isArray(s.args)) {
      const i = s.args.findIndex((a) => String(a) === pkg);
      if (i >= 0) s.args[i] = `${pkg}@latest`;
      setDirty("mcp", true);
      patchMcpNavItem(name);
      renderMcpDetail();
      toast(`已更新为 ${pkg}@latest`);
    }
    return;
  }

  if (btn.hasAttribute("data-kv-add")) {
    const isHttp = Boolean(s.url !== undefined && (s.url || !s.command));
    const editor = $(".kv-editor", $("#mcpDetail"));
    if (!editor) return;
    const keyPh = isHttp ? "Authorization" : "API_KEY";
    const valPh = isHttp ? "Bearer ..." : "值（保持 •••• 掩码或留空则保留原值）";
    editor.insertAdjacentHTML(
      "beforeend",
      `<div class="kv-row">
        <input class="mono-input" data-kv-key value="" placeholder="${keyPh}" spellcheck="false" />
        <input class="mono-input" data-kv-val value="" placeholder="${valPh}" spellcheck="false" autocomplete="off" />
        <button type="button" class="ghost danger" data-kv-del title="删除该项">×</button>
      </div>`
    );
    const keys = $$("[data-kv-key]", editor);
    keys[keys.length - 1]?.focus();
    return;
  }

  if (btn.hasAttribute("data-kv-del")) {
    const editor = btn.closest(".kv-editor");
    const row = btn.closest(".kv-row");
    row?.remove();
    if (editor) {
      syncMcpKv(editor, s, editor.dataset.kvField);
      if (!$(".kv-row", editor)) renderMcpDetail();
      setDirty("mcp", true);
    }
  }
});

const mcpImportDlg = $("#mcpImportDialog");

function openMcpImportDialog() {
  if (!mcpImportDlg) return;
  mcpImportDlg.showModal();
  $("#mcpSmartInput")?.focus();
}

$("#mcpImportOpenBtn")?.addEventListener("click", openMcpImportDialog);
$("#mcpImportCancel")?.addEventListener("click", () => mcpImportDlg?.close());

$("#mcpImportDialog")?.addEventListener("click", (e) => {
  const ex = e.target.closest("[data-mcp-example]");
  if (!ex) return;
  const val = MCP_IMPORT_EXAMPLES[ex.dataset.mcpExample];
  if (!val) return;
  const ta = $("#mcpSmartInput");
  if (ta) {
    ta.value = val;
    fitSmartInput();
    ta.focus();
  }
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
    mcpImportDlg?.close();
    selectedMcp = lastName || selectedMcp;
    setDirty("mcp", true);
    renderMcp();
    toast(`已添加 ${list.length > 1 ? `${list.length} 个服务器` : lastName}，记得点保存`);
  } catch (err) {
    toast(err.message, true);
  }
};

$("#mcpSmartInput").addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") $("#mcpSmartParse").click();
});

const fitSmartInput = () => {
  const el = $("#mcpSmartInput");
  if (!el) return;
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, Math.round(window.innerHeight * 0.45)) + "px";
};
$("#mcpSmartInput").addEventListener("input", fitSmartInput);

const debouncedRenderMcp = debounce(renderMcp, 80);
$("#mcpSearch").oninput = (e) => {
  filters.mcp = e.target.value;
  debouncedRenderMcp();
};

$("#newMcp").onclick = () => {
  let name = "server";
  let i = 2;
  while (working.mcp[name]) name = `server${i++}`;
  working.mcp[name] = { command: "", args: [], enabled: true };
  selectedMcp = name;
  setDirty("mcp", true);
  renderMcp();
  $("#mcpDetail [data-field='command']")?.focus();
};

$("#saveMcp").onclick = async () => {
  try {
    await api("PUT", "/api/mcp", { mcpServers: working.mcp });
    setDirty("mcp", false);
    await load({ only: "mcp", force: true });
    toast("MCP 已保存");
  } catch (err) {
    toast(err.message, true);
  }
};

$("#mcpDockSaveBtn")?.addEventListener("click", () => $("#saveMcp").click());
$("#mcpDiscardBtn")?.addEventListener("click", () => {
  working.mcp = structuredClone(state?.mcp?.mcpServers || {});
  setDirty("mcp", false);
  renderMcp();
  toast("已放弃未保存的 MCP 更改");
});

$("#testAllMcp").onclick = async () => {
  const names = Object.keys(working.mcp).filter((n) => working.mcp[n].enabled !== false);
  if (!names.length) return toast("没有启用的服务器");
  const btn = $("#testAllMcp");
  btn.disabled = true;
  for (const n of names) {
    mcpStatus[n] = { state: "loading", tools: [] };
    patchMcpStatus(n);
  }
  await Promise.all(
    names.map(async (n) => {
      const server = working.mcp[n];
      try {
        const r = await api("POST", "/api/mcp/test", { name: n, origName: server._origName, server });
        mcpStatus[n] = r.ok
          ? { state: "ok", tools: r.tools || [] }
          : { state: "error", tools: [], error: r.error };
      } catch (err) {
        mcpStatus[n] = { state: "error", tools: [], error: err.message };
      }
      patchMcpStatus(n);
    })
  );
  btn.disabled = false;
  const ok = names.filter((n) => mcpStatus[n].state === "ok").length;
  toast(`测试完成：${ok}/${names.length} 个可连接`, ok < names.length);
};

// ---------- providers ----------

const APIS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai", "azure-openai-responses"];
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
// pi 自身默认 128K；面板里新建的模型默认写 256K
const DEFAULT_CONTEXT = 256000;

const PROVIDER_PRESETS = {
  openai: {
    name: "openai",
    baseUrl: "https://api.openai.com/v1",
    api: "openai-completions",
    apiKey: "",
    models: [{ id: "gpt-4o", contextWindow: 128000, reasoning: false, input: ["text", "image"] }],
  },
  litellm: {
    name: "litellm",
    baseUrl: "http://127.0.0.1:4000/v1",
    api: "openai-completions",
    apiKey: "",
    models: [{ id: "" }],
  },
  anthropic: {
    name: "anthropic",
    baseUrl: "https://api.anthropic.com",
    api: "anthropic-messages",
    apiKey: "",
    models: [{ id: "claude-sonnet-4-5", contextWindow: 200000, reasoning: true, thinkingLevelMap: { xhigh: "xhigh", max: "max" }, input: ["text", "image"] }],
  },
  gemini: {
    name: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    api: "google-generative-ai",
    apiKey: "",
    models: [{ id: "gemini-2.5-pro", contextWindow: 1000000, reasoning: true, thinkingLevelMap: { xhigh: "xhigh", max: "max" }, input: ["text", "image"] }],
  },
  ollama: {
    name: "ollama",
    baseUrl: "http://127.0.0.1:11434/v1",
    api: "openai-completions",
    apiKey: "ollama",
    models: [{ id: "qwen3:8b", contextWindow: 32768, reasoning: true }],
  },
  openrouter: {
    name: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    api: "openai-completions",
    apiKey: "",
    models: [{ id: "anthropic/claude-sonnet-4.5", contextWindow: 200000, reasoning: true, input: ["text", "image"] }],
  },
  custom: {
    name: "provider",
    baseUrl: "",
    api: "openai-completions",
    apiKey: "",
    models: [{}],
  },
};

function apiShortLabel(api) {
  const map = {
    "openai-completions": "OpenAI",
    "openai-responses": "Responses",
    "anthropic-messages": "Anthropic",
    "google-generative-ai": "Gemini",
    "azure-openai-responses": "Azure",
  };
  return map[api] || api || "未设协议";
}

function baseUrlHost(url) {
  const s = String(url || "").trim();
  if (!s) return "未填写 Base URL";
  try {
    return new URL(s).host || s;
  } catch {
    return s.replace(/^https?:\/\//i, "").split("/")[0] || s;
  }
}

let selectedProvider = null;
let providerModelFilter = "";
let providerCapFilter = "all";
const providerKeyVisible = new Set();
let defaultsDrawerOpen = false;

function setDefaultsDrawerOpen(open) {
  defaultsDrawerOpen = open === undefined ? !defaultsDrawerOpen : !!open;
  const panel = $("#defaultsPanel");
  const btn = $("#defaultsDrawerBtn");
  if (panel) panel.hidden = !defaultsDrawerOpen;
  if (btn) {
    btn.classList.toggle("is-active", defaultsDrawerOpen);
    btn.setAttribute("aria-expanded", String(defaultsDrawerOpen));
  }
}

function updateDefaultsSummaryPill() {
  const el = $("#defaultsSummaryText");
  if (!el) return;
  const p = ($("#defaultProvider")?.value ?? state?.settings?.defaultProvider ?? "").trim();
  const m = ($("#defaultModel")?.value ?? state?.settings?.defaultModel ?? "").trim();
  const t = ($("#defaultThinking")?.value ?? state?.settings?.defaultThinkingLevel ?? "").trim();
  const rotCount = Array.isArray(state?.settings?.enabledModels) ? state.settings.enabledModels.length : 0;
  let text = p && m ? `${p}/${m}${t ? ` · ${t}` : ""}` : p ? `${p} · 自动` : "自动";
  if (rotCount > 0) text += ` · ${rotCount} 轮换`;
  el.textContent = text;
}

function isModelInRotation(providerName, modelId) {
  if (!providerName || !modelId) return false;
  const list = Array.isArray(state?.settings?.enabledModels) ? state.settings.enabledModels : [];
  const exact = `${providerName}/${modelId}`;
  return list.some((entry) => entry === exact || entry.startsWith(`${exact}:`));
}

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

// 模型参数详情：基础标识、数值预设、推理与输入模态、思考挡位映射
function modelDetails(providerName, m, i) {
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
        <button type="button" class="ghost ${isNull ? "tl-null" : ""}" data-m-null="${lv}" data-midx="${i}" title="${isNull ? "取消禁用" : "禁用该挡位（写入 null）"}">∅</button>
      </span>`;
  }).join("");
  const avail = supported.length ? supported.join(" / ") : "off";
  const inputArr = m.input || ["text"];
  const inRot = isModelInRotation(providerName, m.id);
  const ctxPresets = [
    [128000, "128K"],
    [200000, "200K"],
    [256000, "256K"],
    [1000000, "1M"],
  ];
  const outPresets = [
    [16384, "16K"],
    [32768, "32K"],
    [65536, "64K"],
  ];
  return `
  <div class="model-details">
    <div class="wb-grid-3 model-id-grid">
      <label>Model ID <input class="mono-input" data-model-id="${i}" value="${esc(m.id || "")}" placeholder="model-id" spellcheck="false" /></label>
      <label>显示名称（可选） <input data-model-name="${i}" value="${esc(m.name || "")}" placeholder="展示别称" /></label>
      <div class="md-pick-wrap">
        <span class="hint">从 pi 内置目录套用参数</span>
        <button type="button" data-pick-model="${i}">从官方目录选…</button>
      </div>
    </div>
    <div class="wb-grid-2">
      <div class="num-with-presets">
        <label>上下文 tokens
          <input type="number" min="1" data-m-num="contextWindow" data-midx="${i}" value="${m.contextWindow ?? ""}" placeholder="默认 128000" />
        </label>
        <div class="preset-pills">
          ${ctxPresets.map(([v, l]) => `<button type="button" class="ghost ${m.contextWindow === v ? "is-active" : ""}" data-m-ctx-preset="${v}" data-midx="${i}">${l}</button>`).join("")}
        </div>
      </div>
      <div class="num-with-presets">
        <label>最大输出 tokens
          <input type="number" min="1" data-m-num="maxTokens" data-midx="${i}" value="${m.maxTokens ?? ""}" placeholder="默认 16384" />
        </label>
        <div class="preset-pills">
          ${outPresets.map(([v, l]) => `<button type="button" class="ghost ${m.maxTokens === v ? "is-active" : ""}" data-m-out-preset="${v}" data-midx="${i}">${l}</button>`).join("")}
        </div>
      </div>
    </div>
    <div class="model-cap-bar">
      <label class="check"><input type="checkbox" data-m-check="reasoning" data-midx="${i}" ${m.reasoning ? "checked" : ""} /> 推理模型</label>
      <label class="check"><input type="checkbox" data-m-in="text" data-midx="${i}" ${inputArr.includes("text") ? "checked" : ""} /> 文本输入</label>
      <label class="check"><input type="checkbox" data-m-in="image" data-midx="${i}" ${inputArr.includes("image") ? "checked" : ""} /> 图片输入</label>
      <button type="button" class="ghost ${inRot ? "is-active" : ""}" data-toggle-enabled-model="${i}" style="margin-left:auto">${inRot ? "✓ 已在 Ctrl+P 轮换" : "+ 加入 Ctrl+P 轮换"}</button>
    </div>
    <div class="tlevels">
      <span class="hint">思考挡位映射（发给 API 的值）· 勾选「推理模型」会自动补全 xhigh / max；带 · 的挡位 pi 当前不可选${m.reasoning ? "" : "（需先勾选「推理模型」）"}</span>
      <div class="tl-grid">${levels}</div>
      <span class="hint">Pi 实际可选挡位：<b>${esc(avail)}</b>${m.reasoning && !supported.includes("max") ? " · 想要 max / xhigh 挡位，在此处给它们填上映射值" : ""}</span>
    </div>
  </div>`;
}

const fmtCtx = (n) => (n >= 1000000 ? `${Math.round(n / 1000000)}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : n ? String(n) : "");

function modelBadge(name, m) {
  const st = modelStatus[`${name}::${m._uid}`];
  if (!st) return "";
  if (st.state === "loading") return `<span class="badge muted">测试中…</span>`;
  if (st.state === "ok") return `<span class="badge ok" title="延迟 ${st.ms}ms${st.usage ? ` · ${st.usage.total_tokens ?? st.usage.totalTokens ?? "?"} tokens` : ""}">✓ ${st.ms}ms</span>`;
  return `<span class="badge err" title="${esc(st.error || "")}">✗ 不可用</span>`;
}

function patchModelBadge(name, m) {
  const slot = $(`[data-model-badge="${m._uid}"]`);
  if (!slot) return;
  slot.innerHTML = modelBadge(name, m);
}

function providerWarnHtml(name, p) {
  const models = p.models || [];
  if (!(models.length && !p.apiKey && !p._apiKeyMask)) return "";
  return `<div class="provider-warn">
    <span>没有 apiKey：pi 只列出<b>有凭据</b>的供应商的模型。面板的「测试」不走 pi 的鉴权，所以这里能测通、pi 的 <code>/model</code> 里却是空的。免鉴权的本地代理随便填个占位值即可（pi 文档的 Ollama 示例用的就是 <code>"apiKey": "ollama"</code>）。</span>
    <button type="button" data-fill-dummy-key="${esc(name)}">填入占位密钥</button>
  </div>`;
}

function patchProviderIndicators(name) {
  const p = working.models[name];
  if (!p) return;
  const box = $(`#providerDetail [data-provider]`);
  if (box && box.dataset.provider === name) {
    const apiSel = $(`[data-pfield="api"]`, box);
    if (apiSel) apiSel.classList.toggle("is-invalid", !p.api);
    const warnBox = $("#providerWarnBox", box);
    if (warnBox) warnBox.innerHTML = providerWarnHtml(name, p);
    const keyPill = $("#providerKeyPill", box);
    if (keyPill) {
      const hasKey = Boolean(p.apiKey || p._apiKeyMask);
      keyPill.className = `badge ${hasKey ? "ok" : "err"}`;
      keyPill.textContent = hasKey ? "已设密钥" : "无密钥";
    }
  }
  const navBtn = $$(`#providerNav [data-provider-nav]`).find((b) => b.dataset.providerNav === name);
  if (navBtn) {
    const hostEl = $(".pn-host", navBtn);
    if (hostEl) hostEl.textContent = baseUrlHost(p.baseUrl);
    const apiTag = $(".pn-top .tag", navBtn);
    if (apiTag) apiTag.textContent = apiShortLabel(p.api);
    const footEl = $(".pn-foot", navBtn);
    if (footEl) {
      const count = (p.models || []).length;
      const hasKey = Boolean(p.apiKey || p._apiKeyMask);
      const defProv = $("#defaultProvider")?.value || state?.settings?.defaultProvider || "";
      footEl.innerHTML = `<span class="pn-meta">${count} 个模型</span>${!hasKey ? `<span class="tag is-warn">无密钥</span>` : ""}${defProv === name ? `<span class="tag is-accent">★ 默认</span>` : ""}`;
    }
  }
}

function renderProviders() {
  renderProviderNav();
  renderProviderDetail();
  // 供应商/模型的增删改也要同步默认模型区的可选项
  if ($("#defaultProvider").dataset.selected !== undefined) refreshDefaultOptions();
  updateDefaultsSummaryPill();
}

function renderProviderNav() {
  const stats = $("#providerStats");
  const nav = $("#providerNav");
  const q = filters.providers.trim().toLowerCase();
  const all = Object.keys(working.models || {});
  const totalModels = all.reduce((sum, n) => sum + ((working.models[n]?.models || []).length), 0);
  if (stats) stats.textContent = `${all.length} 个供应商 · ${totalModels} 个模型`;

  const names = q
    ? all.filter((n) => {
        if (n.toLowerCase().includes(q)) return true;
        const ms = working.models[n]?.models || [];
        return ms.some((m) => (m.id || "").toLowerCase().includes(q) || (m.name || "").toLowerCase().includes(q));
      })
    : all;

  if (!all.length) {
    selectedProvider = null;
    nav.innerHTML = `<div class="nav-empty">还没有自定义供应商。Pi 内置的 15+ provider 用 <code>pi</code> 里的 <code>/login</code> 登录即可。</div>`;
    return;
  }
  if (!names.length) {
    selectedProvider = null;
    nav.innerHTML = `<div class="nav-empty">没有匹配的供应商或模型。</div>`;
    return;
  }
  if (!selectedProvider || !names.includes(selectedProvider)) selectedProvider = names[0];
  const defProv = ($("#defaultProvider")?.value ?? state?.settings?.defaultProvider ?? "").trim();

  nav.innerHTML = names
    .map((name) => {
      const p = working.models[name];
      const count = (p.models || []).length;
      const hasKey = Boolean(p.apiKey || p._apiKeyMask);
      const isDefault = defProv === name;
      return `
    <button type="button" class="provider-nav-item ${name === selectedProvider ? "active" : ""}" data-provider-nav="${esc(name)}">
      <div class="pn-top">
        <span class="pn-name">${esc(name)}</span>
        <span class="tag">${esc(apiShortLabel(p.api))}</span>
      </div>
      <div class="pn-host">${esc(baseUrlHost(p.baseUrl))}</div>
      <div class="pn-foot">
        <span class="pn-meta">${count} 个模型</span>
        ${!hasKey ? `<span class="tag is-warn">无密钥</span>` : ""}
        ${isDefault ? `<span class="tag is-accent">★ 默认</span>` : ""}
      </div>
    </button>`;
    })
    .join("");
}

function filteredProviderModels(p) {
  const models = p?.models || [];
  const q = providerModelFilter.trim().toLowerCase();
  const out = [];
  for (let idx = 0; idx < models.length; idx++) {
    const m = models[idx];
    if (providerCapFilter === "reasoning" && !m.reasoning) continue;
    if (providerCapFilter === "vision" && !(m.input || []).includes("image")) continue;
    if (q && !(m.id || "").toLowerCase().includes(q) && !(m.name || "").toLowerCase().includes(q)) continue;
    out.push({ m, idx });
  }
  return out;
}

function modelCardHtml(name, m, i) {
  if (!m._uid) m._uid = modelUidSeq++;
  const defProv = ($("#defaultProvider")?.value ?? state?.settings?.defaultProvider ?? "").trim();
  const defMid = ($("#defaultModel")?.value ?? state?.settings?.defaultModel ?? "").trim();
  const isDef = Boolean(m.id && defProv === name && defMid === m.id);
  const inRot = Boolean(m.id && isModelInRotation(name, m.id));
  const idText = (m.id || "").trim();
  const aliasText = m.name && m.name !== m.id ? m.name : "";
  return `
  <div class="model-card ${m._open ? "is-open" : ""}" data-model-card="${i}">
    <div class="model-card-head" data-m-row-toggle="${i}">
      <button type="button" class="ghost model-toggle" data-m-expand="${i}" title="展开/收起参数详情">${m._open ? "▾" : "▸"}</button>
      <span class="mc-id ${idText ? "" : "is-empty"}">${esc(idText || "未命名模型")}</span>
      ${aliasText ? `<span class="mc-alias">${esc(aliasText)}</span>` : `<span class="mc-alias" hidden></span>`}
      <div class="mc-tags">
        ${m.contextWindow ? `<span class="ctx">${fmtCtx(m.contextWindow)}</span>` : ""}
        ${m.reasoning ? `<span class="tag">推理</span>` : ""}
        ${(m.input || []).includes("image") ? `<span class="tag">视觉</span>` : ""}
        ${isDef ? `<span class="tag is-accent">★ 默认</span>` : ""}
        ${inRot ? `<span class="tag">Ctrl+P</span>` : ""}
      </div>
      <span data-model-badge="${m._uid}">${modelBadge(name, m)}</span>
      <div class="mc-actions">
        <button type="button" class="ghost mc-star ${isDef ? "is-default" : ""}" data-set-default-model="${i}" title="${isDef ? "当前已是默认模型" : "设为默认模型"}">${isDef ? "★" : "☆"}</button>
        <button type="button" data-test-model="${i}">测试</button>
        <button type="button" class="ghost danger" data-del-model="${i}" title="删除模型">×</button>
      </div>
    </div>
    ${m._open ? modelDetails(name, m, i) : ""}
  </div>`;
}

function renderProviderModelsListOnly() {
  const name = selectedProvider;
  const p = name ? working.models[name] : null;
  const listEl = $("#providerModelsList");
  const countEl = $("#providerModelCount");
  if (!p || !listEl) return;
  const models = p.models || [];
  const rows = filteredProviderModels(p);
  if (countEl) {
    countEl.textContent = rows.length === models.length ? `${models.length}` : `${rows.length}/${models.length}`;
  }
  if (!models.length) {
    listEl.innerHTML = `<div class="wb-empty wb-empty-compact">
      <div class="wb-empty-title">该供应商下还没有模型</div>
      <div class="wb-empty-sub">点击上方「从接口拉取」自动探测可用模型，或点「+ 添加模型」手动添加。</div>
    </div>`;
    return;
  }
  if (!rows.length) {
    listEl.innerHTML = `<div class="empty">没有符合当前筛选条件的模型。</div>`;
    return;
  }
  listEl.innerHTML = rows.map(({ m, idx }) => modelCardHtml(name, m, idx)).join("");
}

function renderProviderDetail() {
  const box = $("#providerDetail");
  if (!box) return;
  const all = Object.keys(working.models || {});
  if (!all.length) {
    box.innerHTML = `<div class="wb-empty">
      <div class="wb-empty-title">还没有自定义供应商</div>
      <div class="wb-empty-sub">支持 OpenAI 兼容、LiteLLM、Anthropic、Gemini、Ollama 与 OpenRouter。</div>
      <div class="wb-empty-actions">
        <button type="button" class="primary" data-open-provider-preset>+ 添加供应商</button>
      </div>
    </div>`;
    return;
  }
  const name = selectedProvider;
  if (!name || !working.models[name]) {
    box.innerHTML = `<div class="wb-empty">
      <div class="wb-empty-title">没有匹配搜索词的供应商或模型</div>
      <div class="wb-empty-sub">清空左侧搜索框或在左侧选择一个供应商即可编辑。</div>
    </div>`;
    return;
  }
  const p = working.models[name];
  const models = p.models || [];
  const filtered = filteredProviderModels(p);
  const hasKey = Boolean(p.apiKey || p._apiKeyMask);
  const keyVis = providerKeyVisible.has(name);
  const keyPlaceholder = p._apiKeyMask
    ? `${p._apiKeyMask} · 留空保持不变`
    : "${ENV_VAR} 或留空";
  const apiOpts = p.api && !APIS.includes(p.api) ? [p.api, ...APIS] : APIS;

  box.innerHTML = `
    <div class="wb-detail-stack" data-provider="${esc(name)}">
      <div class="wb-section provider-config-card">
        <div class="wb-detail-head">
          <div class="wb-detail-title">
            <input class="wb-title-input" data-pfield="__name" value="${esc(name)}" aria-label="供应商名称" />
            <span class="badge ${hasKey ? "ok" : "err"}" id="providerKeyPill">${hasKey ? "已设密钥" : "无密钥"}</span>
          </div>
          <div class="wb-detail-actions">
            <button type="button" data-fetch-models="${esc(name)}">从接口拉取</button>
            <button type="button" class="ghost danger" data-provider-del="${esc(name)}">删除</button>
          </div>
        </div>
        <div class="wb-grid-3">
          <label>Base URL
            <input class="mono-input" data-pfield="baseUrl" value="${esc(p.baseUrl || "")}" placeholder="http://127.0.0.1:11434/v1" spellcheck="false" />
          </label>
          <label>API 协议
            <select data-pfield="api" class="${p.api ? "" : "is-invalid"}">
              ${!p.api ? `<option value="" selected>（未设置）</option>` : ""}
              ${apiOpts.map((a) => `<option ${p.api === a ? "selected" : ""}>${a}</option>`).join("")}
            </select>
          </label>
          <label>API Key
            <div class="input-with-action">
              <input type="${keyVis ? "text" : "password"}" class="mono-input" data-pfield="apiKey" value="${esc(p.apiKey || "")}" placeholder="${esc(keyPlaceholder)}" autocomplete="off" spellcheck="false" />
              <button type="button" class="ghost" data-toggle-key-vis="${esc(name)}" title="显示或隐藏密钥文本">${keyVis ? "隐藏" : "显示"}</button>
            </div>
          </label>
        </div>
        <div id="providerWarnBox">${providerWarnHtml(name, p)}</div>
      </div>

      <div class="wb-section provider-models-section">
        <div class="models-toolbar">
          <div class="models-toolbar-left">
            <span class="subhead-title">模型列表 <span class="hint" id="providerModelCount">${filtered.length === models.length ? models.length : `${filtered.length}/${models.length}`}</span></span>
            <input class="search model-search-input" id="providerModelFilter" value="${esc(providerModelFilter)}" placeholder="筛选当前模型…" />
            <div class="seg-filter wb-seg-sm" id="providerCapSeg" role="group" aria-label="能力筛选">
              <button type="button" class="${providerCapFilter === "all" ? "active" : ""}" data-cap-filter="all">全部</button>
              <button type="button" class="${providerCapFilter === "reasoning" ? "active" : ""}" data-cap-filter="reasoning">推理</button>
              <button type="button" class="${providerCapFilter === "vision" ? "active" : ""}" data-cap-filter="vision">视觉</button>
            </div>
          </div>
          <div class="models-toolbar-right">
            <button type="button" id="testAllModels">全部测试</button>
            <button type="button" data-add-model="${esc(name)}">+ 添加模型</button>
          </div>
        </div>
        <div class="models-list" id="providerModelsList"></div>
      </div>
    </div>`;

  renderProviderModelsListOnly();
}

function patchModelRowDisplay(item, m, idx) {
  const card = $(`[data-model-card="${idx}"]`, item);
  if (!card) return;
  const idEl = $(".mc-id", card);
  if (idEl) {
    const idText = (m.id || "").trim();
    idEl.textContent = idText || "未命名模型";
    idEl.classList.toggle("is-empty", !idText);
  }
  const aliasEl = $(".mc-alias", card);
  if (aliasEl) {
    const aliasText = m.name && m.name !== m.id ? m.name : "";
    aliasEl.textContent = aliasText;
    aliasEl.hidden = !aliasText;
  }
  const tagsEl = $(".mc-tags", card);
  if (tagsEl) {
    const prov = item.dataset.provider;
    const defProv = ($("#defaultProvider")?.value ?? state?.settings?.defaultProvider ?? "").trim();
    const defMid = ($("#defaultModel")?.value ?? state?.settings?.defaultModel ?? "").trim();
    const isDef = Boolean(m.id && defProv === prov && defMid === m.id);
    const inRot = Boolean(m.id && isModelInRotation(prov, m.id));
    tagsEl.innerHTML = [
      m.contextWindow ? `<span class="ctx">${fmtCtx(m.contextWindow)}</span>` : "",
      m.reasoning ? `<span class="tag">推理</span>` : "",
      (m.input || []).includes("image") ? `<span class="tag">视觉</span>` : "",
      isDef ? `<span class="tag is-accent">★ 默认</span>` : "",
      inRot ? `<span class="tag">Ctrl+P</span>` : "",
    ].join("");
  }
}

const scheduleProviderModelFilter = debounce(() => renderProviderModelsListOnly(), 80);

$("#providerDetail").addEventListener("input", (e) => {
  const el = e.target;
  if (el.id === "providerModelFilter") {
    providerModelFilter = el.value;
    scheduleProviderModelFilter();
    return;
  }
  const item = el.closest("[data-provider]");
  if (!item) return;
  const provName = item.dataset.provider;
  const p = working.models[provName];
  if (!p) return;
  const cardEl = el.closest("[data-model-card]");
  const cardIdx = cardEl ? +cardEl.dataset.modelCard : undefined;
  const midx = el.dataset.midx !== undefined ? +el.dataset.midx : cardIdx;
  const m = midx !== undefined ? (p.models || [])[midx] : null;

  if (el.dataset.pfield === "__name") {
    setDirty("models", true);
    return;
  }
  if (el.dataset.pfield) {
    p[el.dataset.pfield] = el.value;
    setDirty("models", true);
    patchProviderIndicators(provName);
  } else if (el.dataset.modelId !== undefined) {
    const idx = +el.dataset.modelId;
    p.models[idx].id = el.value;
    setDirty("models", true);
    patchModelRowDisplay(item, p.models[idx], idx);
    if ($("#defaultProvider").dataset.selected !== undefined) refreshDefaultOptions();
    updateDefaultsSummaryPill();
  } else if (el.dataset.modelName !== undefined) {
    const idx = +el.dataset.modelName;
    const m2 = p.models[idx];
    if (el.value) m2.name = el.value;
    else delete m2.name;
    setDirty("models", true);
    patchModelRowDisplay(item, m2, idx);
  } else if (el.dataset.mNum && m) {
    const n = Number(el.value);
    if (el.value.trim() && Number.isFinite(n) && n > 0) m[el.dataset.mNum] = n;
    else delete m[el.dataset.mNum];
    setDirty("models", true);
    patchModelRowDisplay(item, m, midx);
  } else if (el.dataset.mLevel && m) {
    const v = el.value.trim();
    m.thinkingLevelMap = m.thinkingLevelMap || {};
    if (v) m.thinkingLevelMap[el.dataset.mLevel] = v;
    else delete m.thinkingLevelMap[el.dataset.mLevel];
    if (!Object.keys(m.thinkingLevelMap).length) delete m.thinkingLevelMap;
    setDirty("models", true);
  }
});

$("#providerDetail").addEventListener("change", (e) => {
  const el = e.target;
  const item = el.closest("[data-provider]");
  if (!item) return;
  if (el.dataset.pfield === "__name") {
    const oldName = item.dataset.provider;
    const newName = el.value.trim();
    if (!newName || newName === oldName) {
      el.value = oldName;
      return;
    }
    if (working.models[newName]) {
      toast("名称已存在", true);
      el.value = oldName;
      return;
    }
    const entries = Object.entries(working.models).map(([k, v]) => {
      if (k !== oldName) return [k, v];
      return [newName, { ...v, _origName: v._origName || oldName }];
    });
    working.models = Object.fromEntries(entries);
    for (const k of Object.keys(modelStatus)) {
      if (k.startsWith(oldName + "::")) {
        modelStatus[newName + "::" + k.slice(oldName.length + 2)] = modelStatus[k];
        delete modelStatus[k];
      }
    }
    if (providerKeyVisible.has(oldName)) {
      providerKeyVisible.delete(oldName);
      providerKeyVisible.add(newName);
    }
    if ($("#defaultProvider").dataset.selected === oldName) {
      $("#defaultProvider").dataset.selected = newName;
    }
    selectedProvider = newName;
    setDirty("models", true);
    renderProviders();
    return;
  }
  const p = working.models[item.dataset.provider];
  if (!p) return;
  if (el.dataset.pfield === "api") {
    p.api = el.value;
    setDirty("models", true);
    patchProviderIndicators(item.dataset.provider);
    return;
  }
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
    setDirty("models", true);
    renderProviders();
  } else if (el.dataset.mIn) {
    const box = (name) => $(`[data-m-in="${name}"][data-midx="${el.dataset.midx}"]`, item)?.checked;
    const arr = [];
    if (box("text")) arr.push("text");
    if (box("image")) arr.push("image");
    if (arr.length && !(arr.length === 1 && arr[0] === "text")) m.input = arr;
    else delete m.input;
    setDirty("models", true);
    renderProviders();
  }
});

$("#providerNav").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-provider-nav]");
  if (!btn) return;
  const next = btn.dataset.providerNav;
  if (next !== selectedProvider) {
    selectedProvider = next;
    providerModelFilter = "";
    providerCapFilter = "all";
    renderProviders();
  }
});

// 测试单个模型连通性：支持未保存草稿（baseUrl / api / apiKey）与多协议
async function testModel(providerName, idx) {
  const p = working.models[providerName];
  const m = p?.models?.[idx];
  if (!m) return;
  if (!m._uid) m._uid = modelUidSeq++;
  const id = (m.id || "").trim();
  if (!id) return toast("先填写 model id 再测试", true);
  const key = `${providerName}::${m._uid}`;
  modelStatus[key] = { state: "loading" };
  patchModelBadge(providerName, m);
  try {
    const r = await api("POST", "/api/model/test", {
      provider: providerName,
      origProvider: p._origName,
      model: id,
      baseUrl: String(m.baseUrl || p.baseUrl || "").trim(),
      api: String(m.api || p.api || "").trim(),
      apiKey: String(p.apiKey || "").trim(),
    });
    modelStatus[key] = { state: "ok", ms: r.ms, usage: r.usage };
    toast(`可用 · ${r.ms}ms`);
  } catch (err) {
    modelStatus[key] = { state: "error", error: err.message };
    toast(err.message, true);
  }
  patchModelBadge(providerName, m);
}

async function testAllModels(providerName) {
  const p = working.models[providerName];
  const idxs = (p?.models || []).map((m, i) => ((m.id || "").trim() ? i : -1)).filter((i) => i >= 0);
  if (!idxs.length) return toast("没有可测试的模型（需要 model id）");
  const btn = $("#testAllModels");
  if (btn) btn.disabled = true;
  for (const i of idxs) {
    const m = p.models[i];
    if (!m._uid) m._uid = modelUidSeq++;
    modelStatus[`${providerName}::${m._uid}`] = { state: "loading" };
    patchModelBadge(providerName, m);
  }
  await Promise.all(idxs.map((i) => testModel(providerName, i)));
  const ok = idxs.filter((i) => modelStatus[`${providerName}::${p.models[i]._uid}`]?.state === "ok").length;
  toast(`测试完成：${ok}/${idxs.length} 个可用`, ok < idxs.length);
  if (btn) btn.disabled = false;
}

$("#providerDetail").addEventListener("click", async (e) => {
  const capBtn = e.target.closest("[data-cap-filter]");
  if (capBtn) {
    providerCapFilter = capBtn.dataset.capFilter;
    $$("#providerCapSeg button").forEach((b) => b.classList.toggle("active", b === capBtn));
    renderProviderModelsListOnly();
    return;
  }

  const presetBtn = e.target.closest("[data-open-provider-preset]");
  if (presetBtn) {
    openProviderPresetDialog();
    return;
  }

  const btn = e.target.closest("button");
  const item = e.target.closest("[data-provider]");
  if (!btn) {
    const head = e.target.closest("[data-m-row-toggle]");
    if (head && item && !e.target.closest("button, input, select, a")) {
      const m = working.models[item.dataset.provider]?.models?.[+head.dataset.mRowToggle];
      if (m) {
        m._open = !m._open;
        renderProviderModelsListOnly();
      }
    }
    return;
  }
  if (!item) return;
  const prov = item.dataset.provider;

  if (btn.id === "testAllModels") {
    testAllModels(prov);
  } else if (btn.dataset.providerDel) {
    const name = btn.dataset.providerDel;
    if (!(await uiConfirm(`删除供应商 "${name}"？保存后生效。`, { danger: true, okText: "删除" }))) return;
    delete working.models[name];
    providerKeyVisible.delete(name);
    selectedProvider = null;
    setDirty("models", true);
    renderProviders();
  } else if (btn.dataset.toggleKeyVis) {
    const kName = btn.dataset.toggleKeyVis;
    const inp = $(`[data-pfield="apiKey"]`, item);
    if (providerKeyVisible.has(kName)) providerKeyVisible.delete(kName);
    else providerKeyVisible.add(kName);
    const vis = providerKeyVisible.has(kName);
    if (inp) inp.type = vis ? "text" : "password";
    btn.textContent = vis ? "隐藏" : "显示";
  } else if (btn.dataset.testModel !== undefined) {
    testModel(prov, +btn.dataset.testModel);
  } else if (btn.dataset.setDefaultModel !== undefined) {
    const m = working.models[prov]?.models?.[+btn.dataset.setDefaultModel];
    const mid = (m?.id || "").trim();
    if (!mid) return toast("请先填写 Model ID", true);
    const pSel = $("#defaultProvider");
    const mSel = $("#defaultModel");
    if (pSel) {
      pSel.value = prov;
      pSel.dataset.selected = prov;
    }
    renderModelOptions(prov, mid, false);
    if (mSel) {
      mSel.value = mid;
      mSel.dataset.selected = mid;
    }
    renderThinkingOptions();
    setDirty("models", true);
    renderProviderNav();
    renderProviderModelsListOnly();
    updateDefaultsSummaryPill();
    toast(`已设为默认模型：${prov}/${mid}（保存后生效）`);
  } else if (btn.dataset.toggleEnabledModel !== undefined) {
    const m = working.models[prov]?.models?.[+btn.dataset.toggleEnabledModel];
    const mid = (m?.id || "").trim();
    if (!mid) return toast("请先填写 Model ID", true);
    const exact = `${prov}/${mid}`;
    const cur = Array.isArray(state?.settings?.enabledModels) ? state.settings.enabledModels : [];
    const next = isModelInRotation(prov, mid)
      ? cur.filter((entry) => entry !== exact && !entry.startsWith(`${exact}:`))
      : [...cur, exact];
    await saveEnabledModels(next);
    renderProviderModelsListOnly();
    updateDefaultsSummaryPill();
  } else if (btn.dataset.mCtxPreset !== undefined) {
    const m = working.models[prov]?.models?.[+btn.dataset.midx];
    if (m) {
      m.contextWindow = +btn.dataset.mCtxPreset;
      setDirty("models", true);
      renderProviderModelsListOnly();
    }
  } else if (btn.dataset.mOutPreset !== undefined) {
    const m = working.models[prov]?.models?.[+btn.dataset.midx];
    if (m) {
      m.maxTokens = +btn.dataset.mOutPreset;
      setDirty("models", true);
      renderProviderModelsListOnly();
    }
  } else if (btn.dataset.addModel) {
    const p = working.models[btn.dataset.addModel];
    p.models = p.models || [];
    p.models.push(newModelTemplate());
    providerModelFilter = "";
    providerCapFilter = "all";
    setDirty("models", true);
    renderProviders();
    const idInputs = $$("[data-model-id]", $("#providerDetail"));
    idInputs[idInputs.length - 1]?.focus();
  } else if (btn.dataset.fetchModels) {
    openFetch(btn.dataset.fetchModels);
  } else if (btn.dataset.pickModel !== undefined) {
    openCatalog(prov, +btn.dataset.pickModel);
  } else if (btn.dataset.fillDummyKey) {
    const p = working.models[btn.dataset.fillDummyKey];
    if (p) {
      p.apiKey = "local";
      setDirty("models", true);
      renderProviders();
      toast('已填 "local"，保存后 pi 才会列出这个供应商的模型');
    }
  } else if (btn.dataset.delModel !== undefined) {
    const removed = working.models[prov].models.splice(+btn.dataset.delModel, 1)[0];
    if (removed?._uid) delete modelStatus[`${prov}::${removed._uid}`];
    setDirty("models", true);
    renderProviders();
  } else if (btn.dataset.mExpand !== undefined) {
    const m = working.models[prov].models[+btn.dataset.mExpand];
    m._open = !m._open;
    renderProviderModelsListOnly();
  } else if (btn.dataset.mNull !== undefined) {
    const m = working.models[prov].models[+btn.dataset.midx];
    m.thinkingLevelMap = m.thinkingLevelMap || {};
    const lv = btn.dataset.mNull;
    if (m.thinkingLevelMap[lv] === null) delete m.thinkingLevelMap[lv];
    else m.thinkingLevelMap[lv] = null;
    if (!Object.keys(m.thinkingLevelMap).length) delete m.thinkingLevelMap;
    setDirty("models", true);
    renderProviderModelsListOnly();
  }
});

const debouncedRenderProviders = debounce(renderProviders, 80);
$("#providerSearch").oninput = (e) => {
  filters.providers = e.target.value;
  debouncedRenderProviders();
};

$("#defaultsDrawerBtn")?.addEventListener("click", () => setDefaultsDrawerOpen());
$("#defaultsDrawerClose")?.addEventListener("click", () => setDefaultsDrawerOpen(false));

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
    _uid: modelUidSeq++,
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
      origProvider: p._origName,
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
  if (n) setDirty("models", true);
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
  setDirty("models", true);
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
  setDirty("models", true);
  renderProviders();
  toast(`已选 ${m.id}，记得点保存`);
});

const providerPresetDlg = $("#providerPresetDialog");

function openProviderPresetDialog() {
  if (!providerPresetDlg) return;
  providerPresetDlg.showModal();
}

$("#providerPresetCancel")?.addEventListener("click", () => providerPresetDlg?.close());

$("#providerPresetDialog")?.addEventListener("click", (e) => {
  const card = e.target.closest("[data-provider-preset]");
  if (!card) return;
  const preset = PROVIDER_PRESETS[card.dataset.providerPreset] || PROVIDER_PRESETS.custom;
  let name = preset.name;
  let i = 2;
  while (working.models[name]) name = `${preset.name}${i++}`;
  working.models[name] = {
    baseUrl: preset.baseUrl || "",
    api: preset.api || "openai-completions",
    ...(preset.apiKey ? { apiKey: preset.apiKey } : {}),
    models: (preset.models || [{}]).map((m) => newModelTemplate(m.id || "", { _open: true, ...m })),
  };
  providerPresetDlg?.close();
  selectedProvider = name;
  providerModelFilter = "";
  providerCapFilter = "all";
  setDirty("models", true);
  renderProviders();
  const focusSel = preset.baseUrl ? `[data-pfield="apiKey"]` : `[data-pfield="baseUrl"]`;
  $(`#providerDetail ${focusSel}`)?.focus();
});

$("#newProvider").onclick = openProviderPresetDialog;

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
    setDirty("models", false);
    await load({ only: "models", force: true });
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

$("#modelsDockSaveBtn")?.addEventListener("click", () => $("#saveModels").click());
$("#modelsDiscardBtn")?.addEventListener("click", () => {
  working.models = structuredClone(state?.models?.providers || {});
  for (const p of Object.values(working.models)) {
    for (const m of p.models || []) m._uid = modelUidSeq++;
  }
  setDirty("models", false);
  renderDefaults();
  renderProviders();
  toast("已放弃未保存的供应商与模型更改");
});

// ---------- defaults ----------

function getAllConfiguredModels() {
  const providers = working.models || state?.models?.providers || {};
  const out = [];
  for (const [provider, p] of Object.entries(providers)) {
    for (const m of p?.models || []) {
      if (!m?.id) continue;
      out.push({ provider, id: m.id, name: m.name || m.id, value: `${provider}/${m.id}`, model: m });
    }
  }
  return out;
}

function renderQuickModelBar() {
  const mSel = $("#quickModelSelect");
  const tSel = $("#quickThinkingSelect");
  if (!mSel || !tSel) return;

  const s = state?.settings || {};
  const prov = String(s.defaultProvider || "").trim();
  const mid = String(s.defaultModel || "").trim();
  const curVal = prov && mid ? `${prov}/${mid}` : "";
  const all = getAllConfiguredModels();
  const hasCur = !curVal || all.some((x) => x.value === curVal);

  mSel.innerHTML =
    `<option value="">默认：自动</option>` +
    all.map((x) => `<option value="${esc(x.value)}">${esc(x.value)}</option>`).join("") +
    (!hasCur ? `<option value="${esc(curVal)}">${esc(curVal)}（失效）</option>` : "");
  mSel.value = curVal;

  const providers = state?.models?.providers || working.models || {};
  const modelObj = prov && mid ? providers[prov]?.models?.find((m) => m.id === mid) : null;
  const avail = modelObj ? supportedThinkingLevels(modelObj) : THINKING_LEVELS;
  const curT = String(s.defaultThinkingLevel || "").trim();
  const effectiveT = curT && modelObj && !avail.includes(curT) ? clampThinkingLevel(modelObj, curT) : curT;

  tSel.innerHTML =
    `<option value="">思考：自动</option>` +
    avail.map((l) => `<option value="${l}">${l}</option>`).join("");
  tSel.value = effectiveT && avail.includes(effectiveT) ? effectiveT : "";
}

$("#quickModelSelect")?.addEventListener("change", async (e) => {
  const val = e.target.value;
  let p = "";
  let m = "";
  if (val) {
    const slash = val.indexOf("/");
    if (slash > 0) {
      p = val.slice(0, slash);
      m = val.slice(slash + 1);
    }
  }
  const providers = state?.models?.providers || working.models || {};
  const modelObj = p && m ? providers[p]?.models?.find((x) => x.id === m) : null;
  let t = String(state?.settings?.defaultThinkingLevel || "").trim();
  if (t && modelObj) t = clampThinkingLevel(modelObj, t);
  try {
    await api("PUT", "/api/settings", {
      patch: { defaultProvider: p, defaultModel: m, defaultThinkingLevel: t },
    });
    state.settings = state.settings || {};
    state.settings.defaultProvider = p || undefined;
    state.settings.defaultModel = m || undefined;
    state.settings.defaultThinkingLevel = t || undefined;
    if (!dirty.models) renderDefaults();
    renderQuickModelBar();
    toast(val ? `默认模型已切换为 ${val}` : "默认模型已恢复自动");
  } catch (err) {
    renderQuickModelBar();
    toast(err.message, true);
  }
});

$("#quickThinkingSelect")?.addEventListener("change", async (e) => {
  const t = e.target.value;
  try {
    await api("PUT", "/api/settings", { patch: { defaultThinkingLevel: t } });
    state.settings = state.settings || {};
    state.settings.defaultThinkingLevel = t || undefined;
    if (!dirty.models) renderDefaults();
    renderQuickModelBar();
    toast(t ? `默认思考挡位已设为 ${t}` : "默认思考挡位已恢复自动");
  } catch (err) {
    renderQuickModelBar();
    toast(err.message, true);
  }
});

function renderEnabledModels() {
  const chips = $("#enabledModelsChips");
  const hint = $("#enabledModelsHint");
  const pick = $("#enabledModelsPick");
  if (!chips || !pick) return;

  const list = Array.isArray(state?.settings?.enabledModels) ? state.settings.enabledModels : [];
  if (hint) {
    hint.textContent = list.length ? `已限定 ${list.length} 项，pi 内按 Ctrl+P 循环切换` : "留空 = 全部可用模型";
  }
  chips.innerHTML = list
    .map(
      (pat, i) => `
    <span class="em-chip">
      <span class="em-chip-text">${esc(pat)}</span>
      <button type="button" class="em-chip-del" data-em-del="${i}" aria-label="移除" title="从轮换列表移除">✕</button>
    </span>`
    )
    .join("");

  const all = getAllConfiguredModels();
  const prevPick = pick.value;
  pick.innerHTML =
    `<option value="">选择模型…</option>` +
    all.map((x) => `<option value="${esc(x.value)}">${esc(x.value)}</option>`).join("");
  if (prevPick && all.some((x) => x.value === prevPick)) pick.value = prevPick;
  updateDefaultsSummaryPill();
}

async function saveEnabledModels(next) {
  const clean = [...new Set(next.map((s) => String(s || "").trim()).filter(Boolean))];
  try {
    await api("PUT", "/api/settings", {
      patch: { enabledModels: clean.length ? clean : null },
    });
    state.settings = state.settings || {};
    if (clean.length) state.settings.enabledModels = clean;
    else delete state.settings.enabledModels;
    renderEnabledModels();
    toast(clean.length ? `Ctrl+P 轮换列表已更新（${clean.length} 项）` : "已清空轮换限制（恢复全部可用模型）");
  } catch (err) {
    toast(err.message, true);
  }
}

$("#enabledModelsAdd")?.addEventListener("click", () => {
  const modelVal = $("#enabledModelsPick").value.trim();
  if (!modelVal) return toast("请先选一个模型", true);
  const thinkVal = $("#enabledModelsThink").value.trim();
  const entry = thinkVal ? `${modelVal}:${thinkVal}` : modelVal;
  const cur = Array.isArray(state?.settings?.enabledModels) ? state.settings.enabledModels : [];
  if (cur.includes(entry)) return toast("该条已在轮换列表中");
  saveEnabledModels([...cur, entry]);
});

$("#enabledModelsAddCustom")?.addEventListener("click", () => {
  const raw = $("#enabledModelsCustom").value.trim();
  if (!raw) return toast("请输入模型模式，例如 litellm/*", true);
  const cur = Array.isArray(state?.settings?.enabledModels) ? state.settings.enabledModels : [];
  if (cur.includes(raw)) return toast("该模式已在轮换列表中");
  $("#enabledModelsCustom").value = "";
  saveEnabledModels([...cur, raw]);
});

$("#enabledModelsCustom")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    $("#enabledModelsAddCustom").click();
  }
});

$("#enabledModelsChips")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-em-del]");
  if (!btn) return;
  const idx = +btn.dataset.emDel;
  const cur = Array.isArray(state?.settings?.enabledModels) ? state.settings.enabledModels : [];
  saveEnabledModels(cur.filter((_, i) => i !== idx));
});

$("#enabledModelsClear")?.addEventListener("click", async () => {
  const cur = Array.isArray(state?.settings?.enabledModels) ? state.settings.enabledModels : [];
  if (!cur.length) return toast("轮换列表已经是空的");
  if (!(await uiConfirm("清空 Ctrl+P 轮换列表，恢复使用全部可用模型？"))) return;
  saveEnabledModels([]);
});

function renderDefaults() {
  const s = state.settings || {};
  // 首次渲染：以磁盘上的默认值为初始选中
  $("#defaultProvider").dataset.selected = s.defaultProvider || "";
  $("#defaultModel").dataset.selected = s.defaultModel || "";
  refreshDefaultOptions(s.defaultThinkingLevel || "");
  updateDefaultsSummaryPill();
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
  setDirty("models", true);
  renderModelOptions(p, "", false);
  renderThinkingOptions(state?.settings?.defaultThinkingLevel || "");
  renderProviderNav();
  renderProviderModelsListOnly();
  updateDefaultsSummaryPill();
});
$("#defaultModel").addEventListener("change", () => {
  $("#defaultModel").dataset.selected = $("#defaultModel").value;
  setDirty("models", true);
  renderThinkingOptions(state?.settings?.defaultThinkingLevel || "");
  renderProviderNav();
  renderProviderModelsListOnly();
  updateDefaultsSummaryPill();
});
$("#defaultThinking").addEventListener("change", () => {
  setDirty("models", true);
  updateDefaultsSummaryPill();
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
let liveOrder = null;
let liveBuiltin = null;

function updatePromptStats(which) {
  const ta = which === "system" ? $("#promptSystem") : $("#promptAppend");
  const el = which === "system" ? $("#systemStats") : $("#appendStats");
  if (!ta || !el) return;
  const text = ta.value;
  el.textContent = text ? `· ${text.length} 字符 · ≈ ${estTokens(text)} tokens` : "";
}

function renderPrompt(force = false) {
  if (force || !dirty.append) {
    $("#promptAppend").value = state.prompts.append || "";
    setDirty("append", false);
    updatePromptStats("append");
  }
  if (force || !dirty.system) {
    $("#promptSystem").value = state.prompts.system || "";
    setDirty("system", false);
    updatePromptStats("system");
  }
}

$("#promptAppend").addEventListener("input", () => {
  setDirty("append", $("#promptAppend").value !== (state?.prompts?.append || ""));
  updatePromptStats("append");
});
$("#promptSystem").addEventListener("input", () => {
  setDirty("system", $("#promptSystem").value !== (state?.prompts?.system || ""));
  updatePromptStats("system");
});

async function loadLivePrompt() {
  livePromptLoaded = true;
  const box = $("#livePrompt");
  const meta = $("#liveMeta");
  box.innerHTML = `<div class="empty">加载中…</div>`;
  try {
    const r = await api("GET", "/api/prompt/live");
    liveBuiltin = r.builtin || null;
    if (!r.found) {
      liveSections = null;
      liveOrder = null;
      meta.textContent = "";
      box.innerHTML = `<div class="empty">没找到 pi 会话记录。在 pi 里跑一次对话后再来看，这里会显示实际生效的完整提示词。</div>`;
      return;
    }
    liveSections = r.sections;
    liveOrder = r.order;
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
    liveOrder = null;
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
$("#liveExpandAll").onclick = () => $$("#livePrompt details.seg").forEach((d) => (d.open = true));
$("#liveCollapseAll").onclick = () => $$("#livePrompt details.seg").forEach((d) => (d.open = false));
$("#liveCopyAll").onclick = () => {
  if (!liveSections || !liveOrder?.length) return toast("还没有可复制的提示词", true);
  const full = liveOrder
    .map((k) => `<${k}>\n${liveSections[k] || ""}\n</${k}>`)
    .join("\n\n");
  copyText(full, "已复制完整系统提示词");
};

// 清空编辑框（仅本地，保存后生效）
async function clearPromptBox(sel, label, which) {
  const ta = $(sel);
  if (!ta.value.trim()) return toast("编辑框已经是空的");
  if (!(await uiConfirm(`清空 ${label} 编辑框内容？（尚未保存）`))) return;
  ta.value = "";
  ta.focus();
  setDirty(which, ta.value !== (state?.prompts?.[which] || ""));
  updatePromptStats(which);
}

// 放弃未保存修改，重新从磁盘载入
async function reloadPromptBox(sel, which) {
  try {
    const s = await api("GET", "/api/state");
    state.prompts = s.prompts;
    $(sel).value = (which === "system" ? s.prompts.system : s.prompts.append) || "";
    setDirty(which, false);
    updatePromptStats(which);
    toast("已重新载入磁盘内容");
  } catch (err) {
    toast(err.message, true);
  }
}

$("#clearAppend").onclick = () => clearPromptBox("#promptAppend", "APPEND_SYSTEM.md", "append");
$("#clearSystem").onclick = () => clearPromptBox("#promptSystem", "SYSTEM.md", "system");
$("#reloadAppend").onclick = () => reloadPromptBox("#promptAppend", "append");
$("#reloadSystem").onclick = () => reloadPromptBox("#promptSystem", "system");

$("#tplAppend").onclick = async () => {
  const ta = $("#promptAppend");
  const cur = ta.value.trim();
  if (cur && !(await uiConfirm("编辑框已有内容，角色覆盖模板会插入到开头。继续？"))) return;
  ta.value = ROLE_TEMPLATE + (cur ? "\n\n" + ta.value : "");
  ta.focus();
  setDirty("append", true);
  updatePromptStats("append");
  toast("模板已插入，按需修改后保存");
};

// 还原内置默认 = 删除 SYSTEM.md（自动保存）。
// 关键：只有文件不存在时，pi 才会原生生成独立的四段（preamble/tools/rules/docs）；
// 把四段文本写进 SYSTEM.md 会变成一个整体 preamble，结构并不还原。
$("#builtinSystem").onclick = async () => {
  if (!(await uiConfirm("还原内置默认：将删除 SYSTEM.md（自动保存），pi 恢复内置的四段结构（身份、工具列表、行为规则、文档指引）。确认？", { danger: true, okText: "还原默认" }))) return;
  try {
    await api("PUT", "/api/prompt", { which: "system", content: "" });
    if (state?.prompts) state.prompts.system = "";
    $("#promptSystem").value = "";
    setDirty("system", false);
    updatePromptStats("system");
    toast("已还原内置默认：SYSTEM.md 已删除；pi 里 /reload 并开新会话后，总览会看到四段独立显示");
  } catch (err) {
    toast(err.message, true);
  }
};

$("#tplSystem").onclick = async () => {
  // 优先用当前生效的段（保留你的自定义 preamble）；缺失的四段从内置快照补齐
  const src = liveSections || {};
  const b = liveBuiltin || {};
  const parts = [src.preamble || b.preamble, src.tools || b.tools, src.rules || b.rules, src.docs || b.docs].filter(Boolean);
  if (parts.length < 2) return toast("还没加载到可用模板，点「刷新总览」重试", true);
  const ta = $("#promptSystem");
  if (ta.value.trim() && !(await uiConfirm("会覆盖编辑框现有内容，继续？"))) return;
  ta.value = parts.join("\n\n") + "\n";
  setDirty("system", true);
  updatePromptStats("system");
  toast("已填入当前提示词：改第一段身份定义即可，其余段请保留");
};

$("#saveAppend").onclick = async () => {
  const content = $("#promptAppend").value;
  try {
    await api("PUT", "/api/prompt", { which: "append", content });
    if (state?.prompts) state.prompts.append = content;
    setDirty("append", false);
    toast(content.trim() ? "已保存 APPEND_SYSTEM.md，pi 里 /reload 生效" : "已清空：pi 不再追加内容");
  } catch (err) {
    toast(err.message, true);
  }
};

$("#saveSystem").onclick = async () => {
  const content = $("#promptSystem").value;
  if (content.trim()) {
    if (!(await uiConfirm("SYSTEM.md 会替换身份定义、工具列表、行为规则、文档指引四段（skill 索引等仍保留）。确认？"))) return;
  } else if ((state?.prompts?.system || "").trim()) {
    if (!(await uiConfirm("将删除 SYSTEM.md，pi 恢复使用内置默认提示词。确认？", { danger: true, okText: "删除并还原" }))) return;
  }
  try {
    await api("PUT", "/api/prompt", { which: "system", content });
    if (state?.prompts) state.prompts.system = content;
    setDirty("system", false);
    toast(content.trim() ? "已保存 SYSTEM.md，pi 里 /reload 生效" : "已恢复内置默认（SYSTEM.md 已删除）");
  } catch (err) {
    toast(err.message, true);
  }
};

// ---------- prompt templates & role presets ----------

function renderPromptTemplates() {
  const listEl = $("#templateList");
  const countEl = $("#templateCount");
  if (!listEl) return;
  const rows = state?.promptTemplates || [];
  if (countEl) countEl.textContent = rows.length ? `· ${rows.length} 个` : "";
  if (!rows.length) {
    listEl.innerHTML = `<div class="empty">还没有 Prompt 模板。点右上角「+ 新建模板」，保存后可在 pi 中输入 <code>/名称</code> 秒发常用提示。</div>`;
    return;
  }
  listEl.innerHTML = rows
    .map(
      (tpl) => `
    <div class="template-item">
      <div class="template-main">
        <div class="template-head">
          <span class="template-cmd">/${esc(tpl.name)}</span>
          ${tpl.argumentHint ? `<span class="template-arg">${esc(tpl.argumentHint)}</span>` : ""}
          ${tpl.description ? `<span class="template-desc">${esc(tpl.description)}</span>` : ""}
        </div>
        <div class="template-preview">${esc(tpl.body)}</div>
      </div>
      <div class="item-actions">
        <button type="button" class="ghost" data-tpl-copy="${esc(tpl.name)}">复制命令</button>
        <button type="button" class="ghost" data-tpl-edit="${esc(tpl.name)}">编辑</button>
        <button type="button" class="ghost danger" data-tpl-del="${esc(tpl.name)}">删除</button>
      </div>
    </div>`
    )
    .join("");
}

const templateDlg = $("#templateDialog");
const templateForm = $("#templateForm");

function openTemplateDialog(tpl = null) {
  $("#templateDialogTitle").textContent = tpl ? `编辑模板 /${tpl.name}` : "新建 Prompt 模板";
  templateForm.origName.value = tpl ? tpl.name : "";
  templateForm.name.value = tpl ? tpl.name : "";
  templateForm.argumentHint.value = tpl ? tpl.argumentHint || "" : "";
  templateForm.description.value = tpl ? tpl.description || "" : "";
  templateForm.body.value = tpl ? tpl.body || "" : "";
  templateDlg.showModal();
}

$("#newTemplate")?.addEventListener("click", () => openTemplateDialog(null));
$("#cancelTemplate")?.addEventListener("click", () => templateDlg.close());

templateForm?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = templateForm.name.value.trim();
  try {
    await api("POST", "/api/prompt-template", {
      origName: templateForm.origName.value.trim(),
      name,
      argumentHint: templateForm.argumentHint.value.trim(),
      description: templateForm.description.value.trim(),
      body: templateForm.body.value,
    });
    templateDlg.close();
    await load({ force: true });
    toast(`模板 /${name} 已保存，pi 里 /reload 后生效`);
  } catch (err) {
    toast(err.message, true);
  }
});

$("#templateList")?.addEventListener("click", async (e) => {
  const copyBtn = e.target.closest("[data-tpl-copy]");
  if (copyBtn) {
    copyText(`/${copyBtn.dataset.tplCopy} `, `已复制 /${copyBtn.dataset.tplCopy}`);
    return;
  }
  const editBtn = e.target.closest("[data-tpl-edit]");
  if (editBtn) {
    const tpl = (state?.promptTemplates || []).find((x) => x.name === editBtn.dataset.tplEdit);
    if (tpl) openTemplateDialog(tpl);
    return;
  }
  const delBtn = e.target.closest("[data-tpl-del]");
  if (delBtn) {
    const name = delBtn.dataset.tplDel;
    if (!(await uiConfirm(`确定删除模板 /${name}（prompts/${name}.md）？`, { title: "删除模板", danger: true, okText: "删除" }))) return;
    try {
      await api("DELETE", `/api/prompt-template?name=${encodeURIComponent(name)}`);
      await load({ force: true });
      toast(`已删除模板 /${name}`);
    } catch (err) {
      toast(err.message, true);
    }
  }
});

function renderRolePresets() {
  const box = $("#rolePresetChips");
  if (!box) return;
  const presets = state?.consolePrefs?.rolePresets || [];
  if (!presets.length) {
    box.innerHTML = `<span class="hint">暂无预设（编辑好指令后点右侧可存为预设）</span>`;
    return;
  }
  box.innerHTML = presets
    .map(
      (p) => `
    <span class="preset-chip">
      <button type="button" class="preset-use" data-preset-use="${esc(p.id)}" title="${esc(p.content.slice(0, 120))}">${esc(p.name)}</button>
      <button type="button" class="preset-del" data-preset-del="${esc(p.id)}" aria-label="删除预设" title="删除预设">✕</button>
    </span>`
    )
    .join("");
}

$("#rolePresetChips")?.addEventListener("click", async (e) => {
  const useBtn = e.target.closest("[data-preset-use]");
  if (useBtn) {
    const p = (state?.consolePrefs?.rolePresets || []).find((x) => x.id === useBtn.dataset.presetUse);
    if (!p) return;
    if (dirty.append && !(await uiConfirm("追加指令编辑框有未保存改动，载入预设将覆盖当前内容，继续？"))) return;
    const ta = $("#promptAppend");
    ta.value = p.content;
    setDirty("append", ta.value !== (state?.prompts?.append || ""));
    updatePromptStats("append");
    toast(`已载入预设「${p.name}」，点击「保存」生效`);
    return;
  }
  const delBtn = e.target.closest("[data-preset-del]");
  if (delBtn) {
    const id = delBtn.dataset.presetDel;
    const presets = state?.consolePrefs?.rolePresets || [];
    const target = presets.find((x) => x.id === id);
    if (!target) return;
    if (!(await uiConfirm(`删除角色预设「${target.name}」？`, { danger: true, okText: "删除" }))) return;
    try {
      const r = await api("PUT", "/api/console-prefs", {
        rolePresets: presets.filter((x) => x.id !== id),
      });
      state.consolePrefs = r.consolePrefs;
      renderRolePresets();
      toast(`已删除预设「${target.name}」`);
    } catch (err) {
      toast(err.message, true);
    }
  }
});

$("#saveRolePreset")?.addEventListener("click", async () => {
  const content = $("#promptAppend").value;
  if (!content.trim()) return toast("追加指令编辑框为空，请先写内容", true);
  const name = await uiPrompt("保存为角色预设", "", "给这套 APPEND_SYSTEM 指令起一个好记的名称");
  if (!name || !name.trim()) return;
  const presets = state?.consolePrefs?.rolePresets || [];
  try {
    const r = await api("PUT", "/api/console-prefs", {
      rolePresets: [...presets, { name: name.trim(), content }],
    });
    state.consolePrefs = r.consolePrefs;
    renderRolePresets();
    toast(`已保存角色预设「${name.trim()}」`);
  } catch (err) {
    toast(err.message, true);
  }
});

// ---------- sessions ----------

let sessionsData = null;
const sessionFilter = { project: "", q: "", sort: "updated" };
let selectedSessionFile = null;
let selectedSessionDetail = null;
const sessionOpts = { showThinking: false, showTools: false };
let sessionSettingsOpen = false;
let activeSessionTurns = [];
const selectedMsgIds = new Set();
let sessionBatchMode = false;
const batchSelectedFiles = new Set();
let sessionCompareMode = false;
let compareFiles = [null, null];
const compareCache = new Map();

function toggleSessionBatch(on) {
  sessionBatchMode = !!on;
  if (sessionBatchMode && sessionCompareMode) toggleSessionCompare(false, true);
  if (!sessionBatchMode) batchSelectedFiles.clear();
  const btn = $("#sessionBatchToggle");
  if (btn) {
    btn.classList.toggle("active", sessionBatchMode);
    btn.textContent = sessionBatchMode ? "退出批量" : "批量管理";
  }
  renderSessionsView();
}

function toggleSessionCompare(on, silent = false) {
  sessionCompareMode = !!on;
  if (sessionCompareMode && sessionBatchMode) {
    sessionBatchMode = false;
    batchSelectedFiles.clear();
    const bBtn = $("#sessionBatchToggle");
    if (bBtn) {
      bBtn.classList.remove("active");
      bBtn.textContent = "批量管理";
    }
  }
  const btn = $("#sessionCompareToggle");
  if (btn) {
    btn.classList.toggle("active", sessionCompareMode);
    btn.textContent = sessionCompareMode ? "退出对比" : "对比模式";
  }
  if (sessionCompareMode) {
    if (!compareFiles[0] && selectedSessionFile) {
      compareFiles[0] = selectedSessionFile;
      if (selectedSessionDetail?.meta?.file === selectedSessionFile) {
        compareCache.set(selectedSessionFile, selectedSessionDetail);
      }
    }
    if (compareFiles[0] && !compareCache.has(compareFiles[0])) openCompareSlot(0, compareFiles[0]);
    if (compareFiles[1] && !compareCache.has(compareFiles[1])) openCompareSlot(1, compareFiles[1]);
  }
  if (!silent) {
    renderSessionsView();
    renderSessionDetail();
  }
}

function renderCompareBar() {
  const bar = $("#sessionCompareBar");
  if (!bar) return;
  if (!sessionCompareMode) {
    bar.style.display = "none";
    bar.innerHTML = "";
    return;
  }
  const labelFor = (file) => {
    if (!file) return "未选";
    const m = (sessionsData?.sessions || []).find((x) => x.file === file) || compareCache.get(file)?.meta;
    const model = m?.models?.length ? m.models[m.models.length - 1].split("/").pop() : "";
    const card = m ? formatCardTitle(m.title) : null;
    return model || card?.fileTag || card?.text?.slice(0, 12) || "已选";
  };
  bar.style.display = "flex";
  bar.innerHTML = `
    <span class="si-slot-badge slot-a">A</span><span class="hint">${esc(labelFor(compareFiles[0]))}</span>
    <span class="si-slot-badge slot-b">B</span><span class="hint">${esc(labelFor(compareFiles[1]))}</span>
    <div class="actions" style="margin-left:auto">
      <button type="button" class="ghost" id="cmpBarSwap" ${compareFiles[0] || compareFiles[1] ? "" : "disabled"}>互换</button>
      <button type="button" class="ghost" id="cmpBarClear" ${compareFiles[0] || compareFiles[1] ? "" : "disabled"}>清空</button>
    </div>
  `;
}

async function openCompareSlot(slotIdx, file) {
  compareFiles[slotIdx] = file;
  renderCompareBar();
  renderSessionsView();
  if (!file) {
    renderSessionCompare();
    return;
  }
  if (!compareCache.has(file)) {
    renderSessionCompare();
    try {
      const detail = await api("GET", `/api/session?file=${encodeURIComponent(file)}`);
      compareCache.set(file, detail);
    } catch (err) {
      compareCache.set(file, { error: err.message });
    }
  }
  if (sessionCompareMode) renderSessionCompare();
}

function renderBatchBar(rows) {
  const bar = $("#sessionBatchBar");
  if (!bar) return;
  if (!sessionBatchMode) {
    bar.style.display = "none";
    bar.innerHTML = "";
    return;
  }
  const visibleSet = new Set(rows.map((r) => r.file));
  for (const f of [...batchSelectedFiles]) {
    if (!visibleSet.has(f)) batchSelectedFiles.delete(f);
  }
  const count = batchSelectedFiles.size;
  bar.style.display = "flex";
  bar.innerHTML = `
    <span class="hint">已选 ${count} / ${rows.length}</span>
    <button class="ghost" id="sessBatchAll" ${rows.length ? "" : "disabled"}>全选</button>
    <button class="ghost" id="sessBatchNone" ${count ? "" : "disabled"}>清空</button>
    <button class="primary danger" id="sessBatchDel" ${count ? "" : "disabled"}>删除已选${count ? ` (${count})` : ""}</button>
  `;
}

async function deleteSingleSession(file, meta) {
  const title = meta?.title || file;
  const cwd = meta?.cwd || "";
  const msg = `确定删除会话「${title}」？${cwd ? `\n项目：${cwd}` : ""}\n\n对应的 .jsonl 文件将被永久删除，不可恢复。`;
  if (!(await uiConfirm(msg, { title: "删除会话", danger: true, okText: "永久删除" }))) return;

  const rows = filteredSessions();
  const idx = rows.findIndex((r) => r.file === file);
  const nextRow = idx >= 0 ? rows[idx + 1] || rows[idx - 1] || null : null;

  try {
    await api("DELETE", `/api/session?file=${encodeURIComponent(file)}`);
    batchSelectedFiles.delete(file);
    compareCache.delete(file);
    invalidateSessionClientCache(file);
    compareFiles = compareFiles.map((f) => (f === file ? null : f));
    livePromptLoaded = false;
    if (selectedSessionFile === file) {
      selectedSessionFile = nextRow ? nextRow.file : null;
      selectedSessionDetail = null;
    }
    await loadSessions();
    if (sessionCompareMode) renderSessionCompare();
    toast("已删除会话");
  } catch (err) {
    toast(err.message, true);
  }
}

async function deleteBatchSessions() {
  const files = [...batchSelectedFiles];
  if (!files.length) return;
  const msg = `确定永久删除选中的 ${files.length} 条会话记录？\n\n对应的 .jsonl 文件将被永久删除，不可恢复。`;
  if (!(await uiConfirm(msg, { title: "批量删除会话", danger: true, okText: `删除 ${files.length} 条` }))) return;

  try {
    const r = await api("POST", "/api/sessions/delete", { files });
    batchSelectedFiles.clear();
    for (const f of files) {
      compareCache.delete(f);
      invalidateSessionClientCache(f);
    }
    compareFiles = compareFiles.map((f) => (files.includes(f) ? null : f));
    livePromptLoaded = false;
    if (selectedSessionFile && files.includes(selectedSessionFile)) {
      selectedSessionFile = null;
      selectedSessionDetail = null;
    }
    await loadSessions();
    if (sessionCompareMode) renderSessionCompare();
    toast(`已删除 ${r.deleted} 条会话`);
  } catch (err) {
    toast(err.message, true);
  }
}

function highlightSnippet(text, q) {
  if (!q) return esc(text);
  const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "ig");
  let out = "";
  let last = 0;
  for (const m of text.matchAll(re)) {
    out += esc(text.slice(last, m.index)) + `<mark>${esc(m[0])}</mark>`;
    last = m.index + m[0].length;
  }
  return out + esc(text.slice(last));
}

async function loadSessions({ silent = false } = {}) {
  sessionsLoaded = true;
  const listEl = $("#sessionList");
  const onSessions = document.documentElement.dataset.tab === "sessions";
  if (onSessions && !silent && !sessionsData) listEl.innerHTML = `<div class="empty">正在扫描会话记录…</div>`;
  try {
    const q = sessionFilter.q.trim();
    const qs = q ? `?q=${encodeURIComponent(q)}` : "";
    sessionsData = await api("GET", `/api/sessions${qs}`);
    if (document.documentElement.dataset.tab === "sessions") {
      tabNeedsRender.sessions = false;
      renderSessionsView();
    } else {
      tabNeedsRender.sessions = true;
    }
    if (typeof renderChatRail === "function") renderChatRail();
    if (typeof renderChatCwdSelect === "function") renderChatCwdSelect();
  } catch (err) {
    if (onSessions && !silent) listEl.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

async function applySessionRename(file, rawName) {
  const name = String(rawName ?? "").replace(/[\r\n]+/g, " ").trim();
  try {
    const r = await api("PUT", "/api/session/rename", { file, name });
    const nextName = r.name || "";
    const updateMeta = (meta) => {
      if (!meta) return;
      meta.sessionName = nextName;
      meta.title = nextName || (meta.preview ? meta.preview.slice(0, 72) : meta.id);
    };
    if (selectedSessionDetail?.meta?.file === file) updateMeta(selectedSessionDetail.meta);
    const cached = compareCache.get(file);
    if (cached?.meta) updateMeta(cached.meta);
    invalidateSessionClientCache(file);
    if (typeof chatState !== "undefined" && chatState.sessionRel === file) {
      chatState.sessionName = nextName;
      updateChatTopBar();
    }
    await loadSessions({ silent: true });
    if (document.documentElement.dataset.tab === "sessions") renderSessionDetail();
    toast(nextName ? "会话标题已更新" : "已恢复默认标题");
  } catch (err) {
    toast(err.message, true);
  }
}

async function renameSession(file, currentTitle = "", currentSessionName = "") {
  const val = await uiPrompt(
    "重命名会话标题",
    currentSessionName || currentTitle || "",
    "留空保存将恢复显示首条消息摘要",
    { allowEmpty: true }
  );
  if (val === null) return;
  await applySessionRename(file, val);
}

function renameCurrentChatTitle() {
  if (chatState.sessionRel) {
    const meta = (sessionsData?.sessions || []).find((x) => x.file === chatState.sessionRel);
    renameSession(chatState.sessionRel, meta?.title || "", chatState.sessionName || meta?.sessionName || "");
  } else if (chatState.running) {
    uiPrompt("命名当前对话", chatState.sessionName || "", "命名将在发送首条消息或会话落盘后保存", { allowEmpty: true }).then((val) => {
      if (val === null) return;
      api("POST", "/api/chat/config", { name: val }).then(applyChatSnapshot).catch((err) => toast(err.message, true));
    });
  } else {
    toast("请先打开或开始一个对话", true);
  }
}

function filteredSessions() {
  if (!sessionsData) return [];
  let rows = sessionsData.sessions || [];
  if (sessionFilter.project) {
    rows = rows.filter((s) => s.projectKey === sessionFilter.project);
  }
  const copy = [...rows];
  if (sessionFilter.sort === "turns") {
    copy.sort((a, b) => b.userTurns - a.userTurns || b.updatedMs - a.updatedMs);
  } else if (sessionFilter.sort === "tokens") {
    copy.sort((a, b) => (b.usage?.totalTokens || 0) - (a.usage?.totalTokens || 0) || b.updatedMs - a.updatedMs);
  } else {
    copy.sort((a, b) => b.updatedMs - a.updatedMs);
  }
  return copy;
}

function formatCardTitle(rawTitle) {
  const s = String(rawTitle || "").trim();
  if (!s) return { fileTag: "", fullPath: "", text: "（无标题）" };
  let m = /^["']((?:[a-zA-Z]:\\|\\\\|\/|~\/)[^"'\r\n]+)["']\s*(.*)$/.exec(s);
  if (!m) {
    m = /^((?:[a-zA-Z]:\\|\\\\|~\/|\/)[^\s"']+)\s+(.+)$/.exec(s);
  }
  if (m) {
    const fullPath = m[1];
    const parts = fullPath.split(/[\\/]/).filter(Boolean);
    const fileTag = parts[parts.length - 1] || fullPath;
    const rest = (m[2] || "").trim().replace(/^[，,：:\-—\s]+/, "");
    return { fileTag, fullPath, text: rest || fileTag };
  }
  if (s.length > 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return { fileTag: "", fullPath: "", text: s.slice(1, -1) };
  }
  return { fileTag: "", fullPath: "", text: s };
}

function switchAdjacentSession(delta) {
  const rows = filteredSessions();
  if (!rows.length) return;
  const idx = rows.findIndex((r) => r.file === selectedSessionFile);
  const nextIdx = idx < 0 ? 0 : idx + delta;
  if (nextIdx < 0 || nextIdx >= rows.length) return;
  const target = rows[nextIdx];
  openSession(target.file).then(() => {
    const el = $$("#sessionList .session-item").find((n) => n.dataset.sessionFile === target.file);
    if (el) el.scrollIntoView({ block: "nearest" });
  });
}

function renderSessionsView() {
  const s = sessionsData?.summary || {
    totalSessions: 0,
    totalProjects: 0,
    totalUserTurns: 0,
    totalAssistantTurns: 0,
    totalToolCalls: 0,
    totalTokens: 0,
    totalCost: 0,
    totalSize: 0,
  };
  const rows = filteredSessions();
  const projects = sessionsData?.projects || [];

  const filteredTurns = rows.reduce((acc, x) => acc + (x.userTurns || 0), 0);
  const filteredTokens = rows.reduce((acc, x) => acc + (x.usage?.totalTokens || 0), 0);
  const isFiltered = !!(sessionFilter.project || sessionFilter.q.trim());

  const tokTotal = isFiltered ? filteredTokens : s.totalTokens;
  const turnsTotal = isFiltered ? filteredTurns : s.totalUserTurns;
  const summaryParts = [
    isFiltered ? `${rows.length}/${s.totalSessions} 会话` : `${s.totalSessions} 会话`,
    `${s.totalProjects} 项目`,
    `${fmtNum(turnsTotal)} 轮`,
    `${fmtNum(tokTotal)} tokens`,
    fmtBytes(s.totalSize),
  ];
  if (s.totalCost > 0) summaryParts.push(`$${s.totalCost.toFixed(4)}`);
  $("#sessionStats").textContent = summaryParts.join(" · ");

  const projSel = $("#sessionProjectSelect");
  if (projSel) {
    const valid = projects.some((p) => p.key === sessionFilter.project);
    if (sessionFilter.project && !valid) sessionFilter.project = "";
    projSel.innerHTML =
      `<option value="">全部项目 (${s.totalSessions})</option>` +
      projects
        .map((p) => `<option value="${esc(p.key)}">${esc(p.name)} (${p.sessionCount})</option>`)
        .join("");
    projSel.value = sessionFilter.project || "";
  }

  const listEl = $("#sessionList");
  renderCompareBar();
  renderBatchBar(rows);
  if (!rows.length) {
    listEl.innerHTML = `<div class="empty">${isFiltered ? "没有匹配的会话记录。" : "还没有 pi 会话记录。"}</div>`;
    if (!selectedSessionFile || !rows.some((r) => r.file === selectedSessionFile)) {
      selectedSessionFile = null;
      selectedSessionDetail = null;
      if (!sessionCompareMode) {
        $("#sessionDetail").innerHTML = `<div class="empty">没有可展示的会话。</div>`;
      }
    }
    return;
  }

  const q = sessionFilter.q.trim();
  listEl.innerHTML = rows
    .map((item) => {
      const slotIdx = sessionCompareMode ? compareFiles.indexOf(item.file) : -1;
      const active = !sessionCompareMode && item.file === selectedSessionFile;
      const checked = sessionBatchMode && batchSelectedFiles.has(item.file);
      const modelShort = item.models?.length ? item.models[item.models.length - 1].split("/").pop() : "";
      const cardTitle = formatCardTitle(item.title);
      const slotClass = slotIdx === 0 ? "is-slot-a" : slotIdx === 1 ? "is-slot-b" : "";
      const slotBadge =
        slotIdx === 0
          ? `<span class="si-slot-badge slot-a">A</span>`
          : slotIdx === 1
            ? `<span class="si-slot-badge slot-b">B</span>`
            : "";
      return `
      <div class="session-item ${active ? "active" : ""} ${checked ? "checked" : ""} ${slotClass}" role="button" tabindex="0" data-session-file="${esc(item.file)}">
        <div class="${sessionBatchMode ? "si-row" : ""}">
          ${sessionBatchMode ? `<input type="checkbox" class="si-check" data-batch-check="${esc(item.file)}" ${checked ? "checked" : ""} aria-label="选择会话" />` : ""}
          <div class="si-content">
            <div class="si-top">
              <div class="si-top-meta">
                ${slotBadge}
                ${modelShort ? `<span class="si-model" title="${esc(item.models.join(", "))}">${esc(modelShort)}</span>` : ""}
                <span class="si-time">${esc(fmtRelTime(item.updatedAt))}</span>
              </div>
              ${!sessionBatchMode && !sessionCompareMode ? `<button type="button" class="ghost danger si-del" data-session-del="${esc(item.file)}" aria-label="删除会话" title="删除会话">✕</button>` : ""}
            </div>
            <div class="si-title-row">
              <div class="si-title" title="${esc(item.title)}">${
                cardTitle.fileTag && cardTitle.text !== cardTitle.fileTag
                  ? `<span class="si-file-tag" title="${esc(cardTitle.fullPath)}">${esc(cardTitle.fileTag)}</span>${esc(cardTitle.text)}`
                  : esc(cardTitle.text)
              }</div>
            </div>
            <div class="si-meta">
              <span class="si-proj" title="${esc(item.cwd)}">${esc(item.projectName)}</span>
              <span class="si-metrics">${item.userTurns} 轮${item.usage?.totalTokens ? ` · ${fmtNum(item.usage.totalTokens)} tok` : ""}</span>
            </div>
            ${item.matchSnippet ? `<div class="si-snippet">${highlightSnippet(item.matchSnippet, q)}</div>` : ""}
          </div>
        </div>
      </div>`;
    })
    .join("");

  if (sessionCompareMode) {
    renderSessionCompare();
    return;
  }

  if (!selectedSessionFile || !rows.some((r) => r.file === selectedSessionFile)) {
    openSession(rows[0].file);
  } else if (selectedSessionDetail?.meta?.file !== selectedSessionFile) {
    openSession(selectedSessionFile);
  }
}

async function openSession(file) {
  selectedSessionFile = file;
  selectedMsgIds.clear();
  sessionSettingsOpen = false;
  $$("#sessionList .session-item").forEach((el) =>
    el.classList.toggle("active", el.dataset.sessionFile === file)
  );
  const cacheKey = getSessionCacheKey(file);
  if (sessionDetailCache.has(cacheKey)) {
    const hit = sessionDetailCache.get(cacheKey);
    lruSet(sessionDetailCache, cacheKey, hit, 24);
    selectedSessionDetail = hit;
    renderSessionDetail();
    return;
  }
  const detail = $("#sessionDetail");
  detail.innerHTML = `<div class="empty">加载会话内容…</div>`;
  try {
    const data = await api("GET", `/api/session?file=${encodeURIComponent(file)}`);
    lruSet(sessionDetailCache, getSessionCacheKey(file), data, 24);
    if (selectedSessionFile === file) {
      selectedSessionDetail = data;
      renderSessionDetail();
    }
  } catch (err) {
    if (selectedSessionFile === file) detail.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

let renderedCodeBlocks = [];

function renderInlineMd(str) {
  const parts = String(str || "").split(/(`[^`\n]+`)/g);
  return parts
    .map((part, i) => {
      if (i % 2 === 1 && part.length >= 2) {
        return `<code>${esc(part.slice(1, -1))}</code>`;
      }
      let s = esc(part);
      const links = [];
      s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)<>]+)\)/g, (_, label, href) => {
        const token = `\u0002LINK${links.length}\u0003`;
        links.push({ label, href });
        return token;
      });
      s = s
        .replace(/&lt;br\s*\/?&gt;/gi, "<br />")
        .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
        .replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
      if (links.length) {
        s = s.replace(/\u0002LINK(\d+)\u0003/g, (_, idx) => {
          const { label, href } = links[+idx];
          const safeLabel = label
            .replace(/&lt;br\s*\/?&gt;/gi, "<br />")
            .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
            .replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
          return `<a class="md-link" href="${href}" target="_blank" rel="noopener noreferrer">${safeLabel}</a>`;
        });
      }
      return s;
    })
    .join("");
}

function isMdHr(trimmed) {
  return /^(?:-\s*){3,}$|^(?:\*\s*){3,}$|^(?:_\s*){3,}$/.test(trimmed);
}

function isMdTableSep(line) {
  return /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/.test(line) || /^\s*\|\s*:?-{2,}:?\s*\|\s*$/.test(line);
}

function parseMdTableAlign(sepLine) {
  const cleaned = String(sepLine || "").trim().replace(/^\|/, "").replace(/\|$/, "");
  return cleaned.split("|").map((cell) => {
    const c = cell.trim();
    const left = c.startsWith(":");
    const right = c.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    if (left) return "left";
    return "";
  });
}

function splitMdTableRow(line) {
  const escPipe = "\u0001";
  const cleaned = String(line || "").replace(/\\\|/g, escPipe).trim().replace(/^\|/, "").replace(/\|$/, "");
  return cleaned.split("|").map((c) => renderInlineMd(c.replace(/\u0001/g, "|").trim()));
}

function renderMdProse(prose, depth = 0) {
  const raw = String(prose || "");
  const cacheKey = `${depth}:${raw}`;
  if (mdProseCache.has(cacheKey)) return mdProseCache.get(cacheKey);
  const lines = raw.split(/\r?\n/);
  const html = [];
  let pBuf = [];
  let listType = null;
  let listStart = 1;
  let listItems = [];
  let quoteLines = [];

  const flushP = () => {
    if (!pBuf.length) return;
    html.push(`<p class="md-p">${pBuf.map(renderInlineMd).join("<br />")}</p>`);
    pBuf = [];
  };
  const flushList = () => {
    if (!listType) return;
    const tag = listType === "ol" ? "ol" : "ul";
    const startAttr = listType === "ol" && listStart > 1 ? ` start="${listStart}"` : "";
    const itemsHtml = listItems
      .map((item) => {
        const subCls = item.sub ? " md-li-sub" : "";
        if (item.task) {
          return `<li class="md-task${item.done ? " is-done" : ""}${subCls}"><span class="md-task-box" aria-hidden="true">${item.done ? "✓" : ""}</span><span>${renderInlineMd(item.text)}</span></li>`;
        }
        return `<li${subCls ? ` class="${subCls.trim()}"` : ""}>${renderInlineMd(item.text)}</li>`;
      })
      .join("");
    html.push(`<${tag} class="md-${tag}"${startAttr}>${itemsHtml}</${tag}>`);
    listType = null;
    listStart = 1;
    listItems = [];
  };
  const flushQuote = () => {
    if (!quoteLines.length) return;
    html.push(`<blockquote class="md-quote">${renderMdProse(quoteLines.join("\n"), depth + 1)}</blockquote>`);
    quoteLines = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      flushP();
      flushList();
      flushQuote();
      continue;
    }
    if (depth < 3) {
      const qm = /^>\s?(.*)$/.exec(trimmed);
      if (qm) {
        flushP();
        flushList();
        quoteLines.push(qm[1]);
        continue;
      }
    }
    flushQuote();

    if (isMdHr(trimmed)) {
      flushP();
      flushList();
      html.push(`<hr class="md-hr" />`);
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length && isMdTableSep(lines[i + 1])) {
      flushP();
      flushList();
      const headCells = splitMdTableRow(line);
      const aligns = parseMdTableAlign(lines[i + 1]);
      const bodyRows = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        bodyRows.push(splitMdTableRow(lines[i]));
        i++;
      }
      i--;
      const alignStyle = (ci) => (aligns[ci] ? ` style="text-align:${aligns[ci]}"` : "");
      const thead = `<thead><tr>${headCells.map((c, ci) => `<th${alignStyle(ci)}>${c}</th>`).join("")}</tr></thead>`;
      const tbody = bodyRows.length
        ? `<tbody>${bodyRows.map((r) => `<tr>${headCells.map((_, ci) => `<td${alignStyle(ci)}>${r[ci] ?? ""}</td>`).join("")}</tr>`).join("")}</tbody>`
        : "";
      html.push(`<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`);
      continue;
    }

    const hm = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (hm) {
      flushP();
      flushList();
      const lv = hm[1].length;
      const tagLv = Math.min(6, lv + 2);
      html.push(`<h${tagLv} class="md-h md-h${lv}">${renderInlineMd(hm[2])}</h${tagLv}>`);
      continue;
    }
    const ulm = /^(\s*)[-*•]\s+(.+)$/.exec(line);
    if (ulm) {
      flushP();
      if (listType !== "ul") {
        flushList();
        listType = "ul";
      }
      const sub = ulm[1].length >= 2;
      const rawItem = ulm[2];
      const tm = /^\[([ xX])\]\s+(.*)$/.exec(rawItem);
      if (tm) {
        listItems.push({ task: true, done: tm[1].toLowerCase() === "x", text: tm[2], sub });
      } else {
        listItems.push({ task: false, text: rawItem, sub });
      }
      continue;
    }
    const olm = /^(\s*)(\d+)\.\s+(.+)$/.exec(line);
    if (olm) {
      flushP();
      if (listType !== "ol") {
        flushList();
        listType = "ol";
        listStart = Number(olm[2]) || 1;
      }
      listItems.push({ task: false, text: olm[3], sub: olm[1].length >= 2 });
      continue;
    }
    flushList();
    pBuf.push(line);
  }
  flushP();
  flushList();
  flushQuote();
  const out = html.join("");
  lruSet(mdProseCache, cacheKey, out, 400);
  return out;
}

function buildMdFenceHtml(lang, code, copyAttr, idx, { streaming = false } = {}) {
  const isMermaid = String(lang || "").trim().toLowerCase() === "mermaid";
  if (isMermaid && !streaming) {
    return `
      <div class="md-mermaid">
        <div class="md-mermaid-head">
          <span class="md-code-lang">mermaid</span>
          <div class="md-mermaid-actions">
            <button type="button" class="ghost" data-mermaid-toggle="1">源码</button>
            <button type="button" class="ghost" data-mermaid-zoom="1">放大</button>
            <button type="button" class="ghost" ${copyAttr}="${idx}">复制代码</button>
          </div>
        </div>
        <div class="md-mermaid-stage"><span class="md-mermaid-loading">渲染图表中…</span></div>
        <pre class="md-code-pre md-mermaid-src" hidden><code>${esc(code)}</code></pre>
      </div>`;
  }
  const label = isMermaid && streaming ? "mermaid · 生成中…" : lang || "code";
  return `
      <div class="md-code">
        <div class="md-code-head">
          <span class="md-code-lang">${esc(label)}</span>
          <button type="button" class="ghost" ${copyAttr}="${idx}">复制代码</button>
        </div>
        <pre class="md-code-pre"><code>${esc(code)}</code></pre>
      </div>`;
}

function renderMarkdownSafe(text, { codeStore = renderedCodeBlocks, copyAttr = "data-code-copy", streaming = false } = {}) {
  const raw = String(text || "");
  if (!raw.trim()) return "";
  const fenceRe = /```([^\r\n`]*)\r?\n([\s\S]*?)```/g;
  const out = [];
  let last = 0;
  for (const m of raw.matchAll(fenceRe)) {
    if (m.index > last) out.push(renderMdProse(raw.slice(last, m.index)));
    const lang = (m[1] || "").trim();
    const code = m[2].replace(/\r?\n$/, "");
    const idx = codeStore.push(code) - 1;
    out.push(buildMdFenceHtml(lang, code, copyAttr, idx, { streaming }));
    last = m.index + m[0].length;
  }
  if (last < raw.length) {
    const tail = raw.slice(last);
    const openFence = streaming ? /(?:^|\r?\n)```([^\r\n`]*)\r?\n([\s\S]*)$/.exec(tail) : null;
    if (openFence) {
      const before = tail.slice(0, openFence.index);
      if (before.trim()) out.push(renderMdProse(before));
      const lang = (openFence[1] || "").trim();
      const code = openFence[2];
      const idx = codeStore.push(code) - 1;
      out.push(buildMdFenceHtml(lang, code, copyAttr, idx, { streaming: true }));
    } else {
      out.push(renderMdProse(tail));
    }
  }
  return out.join("");
}

let mermaidLoadPromise = null;
let mermaidRenderQueue = Promise.resolve();
let mermaidRenderSeq = 0;

function loadMermaidLib() {
  if (typeof window !== "undefined" && window.mermaid) return Promise.resolve(window.mermaid);
  if (mermaidLoadPromise) return mermaidLoadPromise;
  mermaidLoadPromise = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "/vendor/mermaid.min.js";
    s.async = true;
    s.onload = () => {
      if (window.mermaid) resolve(window.mermaid);
      else reject(new Error("Mermaid 初始化失败"));
    };
    s.onerror = () => {
      mermaidLoadPromise = null;
      reject(new Error("无法加载本地 Mermaid 库"));
    };
    document.head.appendChild(s);
  });
  return mermaidLoadPromise;
}

function getMermaidThemeKey() {
  const style = document.documentElement.dataset.style || "claude";
  const theme = document.documentElement.dataset.theme || "dark";
  return `${style}:${theme}`;
}

function getMermaidConfig() {
  const key = getMermaidThemeKey();
  const palettes = {
    "claude:light": {
      darkMode: false,
      background: "#ffffff",
      primaryColor: "#f4efe6",
      primaryTextColor: "#1f1d1a",
      primaryBorderColor: "#c6613f",
      secondaryColor: "#faf9f5",
      secondaryTextColor: "#4a453e",
      secondaryBorderColor: "#cfc6b8",
      tertiaryColor: "#f7eee8",
      tertiaryTextColor: "#1f1d1a",
      lineColor: "#686259",
      textColor: "#1f1d1a",
      mainBkg: "#f4efe6",
      nodeBorder: "#c6613f",
      clusterBkg: "#faf9f5",
      clusterBorder: "#d7cfc2",
      edgeLabelBackground: "#ffffff",
      noteBkgColor: "#f7eee8",
      noteBorderColor: "#c6613f",
      noteTextColor: "#1f1d1a",
    },
    "claude:dark": {
      darkMode: true,
      background: "#21201d",
      primaryColor: "#2c2723",
      primaryTextColor: "#faf6f0",
      primaryBorderColor: "#df8464",
      secondaryColor: "#1b1a17",
      secondaryTextColor: "#f0e8dc",
      secondaryBorderColor: "#504a42",
      tertiaryColor: "#34312c",
      tertiaryTextColor: "#faf6f0",
      lineColor: "#b8afa2",
      textColor: "#faf6f0",
      mainBkg: "#2c2723",
      nodeBorder: "#df8464",
      clusterBkg: "#191816",
      clusterBorder: "#454039",
      edgeLabelBackground: "#21201d",
      noteBkgColor: "#2c2723",
      noteBorderColor: "#df8464",
      noteTextColor: "#faf6f0",
    },
    "codex:light": {
      darkMode: false,
      background: "#ffffff",
      primaryColor: "#eef4ff",
      primaryTextColor: "#14181f",
      primaryBorderColor: "#2563eb",
      secondaryColor: "#f6f7f9",
      secondaryTextColor: "#374151",
      secondaryBorderColor: "#cbd5e1",
      tertiaryColor: "#f2f4f8",
      tertiaryTextColor: "#14181f",
      lineColor: "#4b5563",
      textColor: "#14181f",
      mainBkg: "#eef4ff",
      nodeBorder: "#2563eb",
      clusterBkg: "#f8fafc",
      clusterBorder: "#cbd5e1",
      edgeLabelBackground: "#ffffff",
      noteBkgColor: "#eef4ff",
      noteBorderColor: "#2563eb",
      noteTextColor: "#14181f",
    },
    "codex:dark": {
      darkMode: true,
      background: "#14171c",
      primaryColor: "#1a212e",
      primaryTextColor: "#eef2f7",
      primaryBorderColor: "#6e9bf5",
      secondaryColor: "#0f1115",
      secondaryTextColor: "#cbd5e1",
      secondaryBorderColor: "#334155",
      tertiaryColor: "#1b1f27",
      tertiaryTextColor: "#eef2f7",
      lineColor: "#94a3b8",
      textColor: "#eef2f7",
      mainBkg: "#1a212e",
      nodeBorder: "#6e9bf5",
      clusterBkg: "#0f1115",
      clusterBorder: "#2d3544",
      edgeLabelBackground: "#14171c",
      noteBkgColor: "#1a212e",
      noteBorderColor: "#6e9bf5",
      noteTextColor: "#eef2f7",
    },
  };
  return {
    startOnLoad: false,
    securityLevel: "strict",
    theme: "base",
    flowchart: { htmlLabels: true, curve: "basis" },
    themeVariables: {
      fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif',
      fontSize: "13px",
      ...(palettes[key] || palettes["claude:light"]),
    },
  };
}

function renderMermaidIn(root = document, { force = false } = {}) {
  const scope = root || document;
  const blocks = $$(".md-mermaid", scope);
  if (!blocks.length) return Promise.resolve();

  const themeKey = getMermaidThemeKey();
  const pending = [];
  for (const block of blocks) {
    if (!block.isConnected || (!force && block.dataset.mermaidTheme === themeKey)) continue;
    const stage = $(".md-mermaid-stage", block);
    const srcEl = $(".md-mermaid-src", block);
    const src = srcEl?.querySelector("code")?.textContent || "";
    if (!stage || !src.trim()) continue;
    const cacheKey = `${themeKey}::${src}`;
    if (mermaidSvgCache.has(cacheKey)) {
      stage.innerHTML = mermaidSvgCache.get(cacheKey);
      block.dataset.mermaidTheme = themeKey;
      block.classList.remove("is-err");
      continue;
    }
    pending.push(block);
  }
  if (!pending.length) return Promise.resolve();

  mermaidRenderQueue = mermaidRenderQueue.then(async () => {
    const activePending = pending.filter(
      (b) => b.isConnected && (force || b.dataset.mermaidTheme !== themeKey)
    );
    if (!activePending.length) return;
    let mm;
    try {
      mm = await loadMermaidLib();
      mm.initialize(getMermaidConfig());
    } catch (err) {
      for (const block of activePending) {
        if (!block.isConnected) continue;
        const stage = $(".md-mermaid-stage", block);
        const srcEl = $(".md-mermaid-src", block);
        if (stage) stage.innerHTML = `<div class="md-mermaid-err">${esc(err.message || "Mermaid 加载失败")}</div>`;
        if (srcEl) srcEl.hidden = false;
      }
      return;
    }

    for (const block of activePending) {
      if (!block.isConnected) continue;
      const stage = $(".md-mermaid-stage", block);
      const srcEl = $(".md-mermaid-src", block);
      const src = srcEl?.querySelector("code")?.textContent || "";
      if (!stage || !src.trim()) continue;
      const cacheKey = `${themeKey}::${src}`;
      if (mermaidSvgCache.has(cacheKey)) {
        stage.innerHTML = mermaidSvgCache.get(cacheKey);
        block.dataset.mermaidTheme = themeKey;
        block.classList.remove("is-err");
        continue;
      }
      const svgId = `mm-svg-${++mermaidRenderSeq}`;
      try {
        const { svg } = await mm.render(svgId, src);
        lruSet(mermaidSvgCache, cacheKey, svg, 80);
        if (!block.isConnected) continue;
        stage.innerHTML = svg;
        block.dataset.mermaidTheme = themeKey;
        block.classList.remove("is-err");
      } catch (err) {
        const stray = document.getElementById(`d${svgId}`);
        if (stray) stray.remove();
        if (!block.isConnected) continue;
        stage.innerHTML = `<div class="md-mermaid-err">Mermaid 渲染失败：${esc(err?.message || "语法错误")}</div>`;
        block.classList.add("is-err");
        if (srcEl) srcEl.hidden = false;
      }
    }
  });
  return mermaidRenderQueue;
}

(function initMermaidUi() {
  const dlg = $("#mermaidZoomDialog");
  const body = $("#mzBody");
  const scaleLbl = $("#mzScaleLabel");
  let mzScale = 1;
  let mzBaseWidth = 640;

  const applyScale = (next) => {
    mzScale = Math.min(2.6, Math.max(0.4, Number(next) || 1));
    if (scaleLbl) scaleLbl.textContent = `${Math.round(mzScale * 100)}%`;
    const svg = body?.querySelector("svg");
    if (svg) {
      svg.style.width = `${Math.round(mzBaseWidth * mzScale)}px`;
      svg.style.height = "auto";
      svg.style.maxWidth = "none";
    }
  };

  document.addEventListener("click", (e) => {
    const toggleBtn = e.target.closest("[data-mermaid-toggle]");
    if (toggleBtn) {
      const card = toggleBtn.closest(".md-mermaid");
      const stage = $(".md-mermaid-stage", card);
      const src = $(".md-mermaid-src", card);
      if (!stage || !src) return;
      const showSrc = src.hidden;
      src.hidden = !showSrc;
      stage.hidden = showSrc;
      toggleBtn.textContent = showSrc ? "预览" : "源码";
      return;
    }

    const zoomBtn = e.target.closest("[data-mermaid-zoom]");
    if (zoomBtn && dlg && body) {
      const card = zoomBtn.closest(".md-mermaid");
      const svg = $(".md-mermaid-stage svg", card);
      if (!svg) return toast("图表尚未渲染完成", true);
      body.innerHTML = "";
      const clone = svg.cloneNode(true);
      const vb = svg.viewBox?.baseVal;
      const rect = svg.getBoundingClientRect();
      mzBaseWidth = Math.max(320, Math.round((vb && vb.width > 0 ? vb.width : rect.width) || 640));
      clone.removeAttribute("height");
      body.appendChild(clone);
      dlg.showModal();
      applyScale(1);
    }
  });

  $("#mzZoomIn")?.addEventListener("click", () => applyScale(mzScale + 0.2));
  $("#mzZoomOut")?.addEventListener("click", () => applyScale(mzScale - 0.2));
  $("#mzZoomReset")?.addEventListener("click", () => applyScale(1));
  $("#mzClose")?.addEventListener("click", () => dlg?.close());
  dlg?.addEventListener("click", (e) => {
    if (e.target === dlg) dlg.close();
  });
})();

function visibleSessionEntries(detail = selectedSessionDetail) {
  if (!detail?.entries) return [];
  let seenMessage = false;
  const raw = detail.entries
    .map((e, idx) => ({ e, idx }))
    .filter(({ e }) => {
      if (e.kind === "user" || e.kind === "assistant") {
        seenMessage = true;
      }
      if (e.kind === "toolResult") return sessionOpts.showTools;
      if (e.kind === "event") {
        if (sessionOpts.showTools) return true;
        return seenMessage && e.eventType === "model_change";
      }
      if (e.kind === "assistant" && !sessionOpts.showTools) {
        const hasText = !!(e.text && e.text.trim()) || !!e.errorMessage;
        const hasThinking = sessionOpts.showThinking && e.thinking?.length;
        return hasText || hasThinking;
      }
      return true;
    });

  // 合并连续相同错误的空重试卡片，避免报错重试刷屏
  const out = [];
  for (const item of raw) {
    const { e } = item;
    const isPureErr =
      e.kind === "assistant" &&
      !(e.text && e.text.trim()) &&
      !!e.errorMessage &&
      !(sessionOpts.showThinking && e.thinking?.length) &&
      !(sessionOpts.showTools && e.toolCalls?.length);
    const prev = out[out.length - 1];
    if (isPureErr && prev?.isPureErr && prev.e.errorMessage === e.errorMessage) {
      prev.repeatCount++;
      prev.lastTimestamp = e.timestamp || prev.lastTimestamp;
      continue;
    }
    out.push({ ...item, isPureErr, repeatCount: 1, lastTimestamp: e.timestamp });
  }
  return out;
}

function formatEntryMarkdown(e, { includeThinking = false, includeTools = false } = {}) {
  const timeStr = e.timestamp ? ` (${fmtTime(e.timestamp)})` : "";
  if (e.kind === "user") {
    const body = [e.text, e.images ? `[图片 ×${e.images}]` : ""].filter(Boolean).join("\n\n");
    return `## 用户${timeStr}\n\n${body}`;
  }
  if (e.kind === "assistant") {
    const modelStr = e.provider && e.model ? `${e.provider}/${e.model}` : e.model || "";
    const parts = [`## 助手${modelStr ? ` · ${modelStr}` : ""}${timeStr}`];
    if (includeThinking && e.thinking?.length) {
      parts.push(`<details>\n<summary>思考过程</summary>\n\n${e.thinking.join("\n\n")}\n\n</details>`);
    }
    if (e.text) parts.push(e.text);
    if (e.errorMessage) parts.push(`> 错误：${e.errorMessage}`);
    if (includeTools && e.toolCalls?.length) {
      for (const tc of e.toolCalls) {
        parts.push(`**工具调用 \`${tc.name}\`**\n\`\`\`json\n${JSON.stringify(tc.arguments ?? {}, null, 2)}\n\`\`\``);
      }
    }
    return parts.join("\n\n");
  }
  if (e.kind === "toolResult") {
    const body = [e.text, e.images ? `[图片 ×${e.images}]` : ""].filter(Boolean).join("\n");
    return `### 工具结果：${e.toolName}${e.isError ? "（失败）" : ""}\n\`\`\`\n${body}\n\`\`\``;
  }
  return `> [${e.label}]`;
}

function copyCleanConversation(detail = selectedSessionDetail) {
  if (!detail?.entries) return;
  const blocks = detail.entries
    .filter((e) => e.kind === "user" || (e.kind === "assistant" && (e.text?.trim() || e.errorMessage)))
    .map((e) => formatEntryMarkdown(e, { includeThinking: false, includeTools: false }));
  if (!blocks.length) return toast("这个会话里没有可复制的对话文本", true);
  copyText(blocks.join("\n\n---\n\n"), `已复制纯对话（${blocks.length} 条消息）`);
}

function copyFullConversation() {
  if (!selectedSessionDetail) return;
  const m = selectedSessionDetail.meta;
  const header = [
    `# ${m.title}`,
    "",
    `- 项目目录：\`${m.cwd}\``,
    `- 创建时间：${fmtTime(m.createdAt)}`,
    `- 更新时间：${fmtTime(m.updatedAt)}`,
    m.models?.length ? `- 模型：${m.models.join(", ")}` : "",
    `- 轮次：用户 ${m.userTurns} / 助手 ${m.assistantTurns} · Tokens：${m.usage?.totalTokens || 0}`,
  ]
    .filter(Boolean)
    .join("\n");
  const blocks = selectedSessionDetail.entries.map((e) =>
    formatEntryMarkdown(e, { includeThinking: true, includeTools: true })
  );
  copyText(`${header}\n\n---\n\n${blocks.join("\n\n---\n\n")}`, "已复制完整会话 Markdown");
}

function copySelectedMessages() {
  if (!selectedSessionDetail || !selectedMsgIds.size) return;
  const idxs = [...selectedMsgIds].sort((a, b) => a - b);
  const blocks = idxs
    .map((i) => selectedSessionDetail.entries[i])
    .filter(Boolean)
    .map((e) =>
      formatEntryMarkdown(e, {
        includeThinking: sessionOpts.showThinking,
        includeTools: sessionOpts.showTools,
      })
    );
  if (!blocks.length) return;
  copyText(blocks.join("\n\n---\n\n"), `已复制选中的 ${blocks.length} 条消息`);
}

function cleanSnippetText(text, maxLen = 110) {
  const flat = String(text || "")
    .replace(/```[\s\S]*?```/g, " [代码] ")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (!flat) return "";
  return flat.length > maxLen ? `${flat.slice(0, maxLen).trimEnd()}…` : flat;
}

function fmtShortDateTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (x) => String(x).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function buildSessionMessagesHtml(detail, { prefix = "", selectable = false } = {}) {
  const rows = visibleSessionEntries(detail);
  const turns = [];
  let userTurnNum = 0;
  const html = rows.length
    ? rows
        .map(({ e, idx, isPureErr, repeatCount, lastTimestamp }) => {
          if (e.kind === "event") {
            return `<div class="msg-event"><span>${esc(e.label)}</span></div>`;
          }
          if (e.kind === "toolResult") {
            const body = [e.text, e.images ? `[图片 ×${e.images}]` : ""].filter(Boolean).join("\n") || "（空输出）";
            return `
            <div class="msg-card msg-tool ${e.isError ? "is-err" : ""}">
              <div class="msg-head">
                <span class="role-badge tool">工具结果 · ${esc(e.toolName)}</span>
                ${e.isError ? `<span class="badge err">失败</span>` : ""}
                ${e.durationMs ? `<span class="ctx">${e.durationMs}ms</span>` : ""}
                <div class="actions"><button class="ghost" data-msg-copy="${idx}">复制</button></div>
              </div>
              <details class="msg-sub" ${e.isError ? "open" : ""}>
                <summary>输出内容（${body.length} 字符）</summary>
                <pre class="msg-sub-body">${esc(body)}</pre>
              </details>
            </div>`;
          }
          if (e.kind === "user") {
            userTurnNum += 1;
            const body = [e.text, e.images ? `[图片 ×${e.images}]` : ""].filter(Boolean).join("\n\n");
            const checked = selectable && selectedMsgIds.has(idx);
            const previewFlat = String(e.text || "").replace(/\s+/g, " ").trim();
            const preview = previewFlat.length > 24 ? `${previewFlat.slice(0, 24)}…` : previewFlat || "（空消息）";
            const userSnippet = cleanSnippetText(body || "（空消息）", 480) || "（空消息）";
            turns.push({
              num: userTurnNum,
              preview,
              userText: userSnippet,
              replyText: "",
              timestamp: e.timestamp || "",
            });
            return `
            <div class="msg-card msg-user" id="${prefix}turn-${userTurnNum}">
              <div class="msg-head">
                <label class="msg-check">
                  ${selectable ? `<input type="checkbox" data-msg-check="${idx}" ${checked ? "checked" : ""} />` : ""}
                  <span class="turn-num">#${userTurnNum}</span>
                  <span class="role-badge user">用户</span>
                </label>
                ${e.timestamp ? `<span class="ctx">${esc(fmtTime(e.timestamp))}</span>` : ""}
                <div class="actions"><button class="ghost" data-msg-copy="${idx}">复制</button></div>
              </div>
              <div class="msg-body is-plain">${esc(body || "（空消息）")}</div>
            </div>`;
          }
          if (isPureErr && repeatCount > 1) {
            if (turns.length > 0 && !turns[turns.length - 1].replyText && e.errorMessage) {
              turns[turns.length - 1].replyText = cleanSnippetText(e.errorMessage, 48);
            }
            const modelShort = e.model || "";
            const timeSpan = e.timestamp && lastTimestamp && e.timestamp !== lastTimestamp
              ? `${fmtTime(e.timestamp)} ~ ${fmtTime(lastTimestamp)}`
              : fmtTime(e.timestamp);
            return `
            <div class="msg-err-collapsed">
              <div class="msg-head">
                <span class="role-badge err">连续失败 ×${repeatCount}</span>
                ${modelShort ? `<span class="tag">${esc(modelShort)}</span>` : ""}
                ${timeSpan ? `<span class="ctx">${esc(timeSpan)}</span>` : ""}
                <div class="actions"><button class="ghost" data-msg-copy="${idx}">复制</button></div>
              </div>
              <div class="msg-error" style="margin-top:0">${esc(e.errorMessage)}</div>
            </div>`;
          }
          const checked = selectable && selectedMsgIds.has(idx);
          const modelShort = e.model || "";
          const tok = e.usage?.totalTokens || 0;
          const thinkingText = (e.thinking || []).join("\n\n");
          if (turns.length > 0 && !turns[turns.length - 1].replyText) {
            const rawReply = e.text || e.errorMessage || "";
            if (rawReply.trim()) turns[turns.length - 1].replyText = cleanSnippetText(rawReply, 48);
          }
          return `
          <div class="msg-card msg-assistant">
            <div class="msg-head">
              <label class="msg-check">
                ${selectable ? `<input type="checkbox" data-msg-check="${idx}" ${checked ? "checked" : ""} />` : ""}
                <span class="role-badge assistant">助手</span>
              </label>
              ${modelShort ? `<span class="tag">${esc(modelShort)}</span>` : ""}
              ${e.thinkingLevel ? `<span class="ctx">${esc(e.thinkingLevel)}</span>` : ""}
              ${e.durationMs ? `<span class="ctx">${(e.durationMs / 1000).toFixed(1)}s</span>` : ""}
              ${tok ? `<span class="ctx">${fmtNum(tok)} tok</span>` : ""}
              ${!sessionOpts.showTools && e.toolCalls?.length ? `<span class="group-tag linked">含 ${e.toolCalls.length} 次工具调用</span>` : ""}
              ${e.timestamp ? `<span class="ctx">${esc(fmtTime(e.timestamp))}</span>` : ""}
              <div class="actions"><button class="ghost" data-msg-copy="${idx}">复制</button></div>
            </div>
            ${
              sessionOpts.showThinking && thinkingText
                ? `<details class="msg-sub" open>
                     <summary>思考过程（${thinkingText.length} 字符）<button type="button" class="ghost" data-think-copy="${idx}">复制思考</button></summary>
                     <pre class="msg-sub-body">${esc(thinkingText)}</pre>
                   </details>`
                : ""
            }
            ${e.text ? `<div class="msg-body">${renderMarkdownSafe(e.text)}</div>` : ""}
            ${e.errorMessage ? `<div class="msg-error">${esc(e.errorMessage)}</div>` : ""}
            ${
              sessionOpts.showTools && e.toolCalls?.length
                ? e.toolCalls
                    .map(
                      (tc, ti) => `
                  <details class="msg-sub">
                    <summary>调用工具 · <code>${esc(tc.name)}</code><button type="button" class="ghost" data-tool-copy="${idx}:${ti}">复制参数</button></summary>
                    <pre class="msg-sub-body">${esc(JSON.stringify(tc.arguments ?? {}, null, 2))}</pre>
                  </details>`
                    )
                    .join("")
                : ""
            }
          </div>`;
        })
        .join("")
    : `<div class="empty">当前视图下没有可显示的对话内容（可勾选上方「显示思考过程」或「显示工具调用」查看完整记录）。</div>`;
  return { html, turns };
}

function renderSessionCompare() {
  const box = $("#sessionDetail");
  renderedCodeBlocks = [];

  const slots = [0, 1].map((si) => {
    const file = compareFiles[si];
    if (!file) return { state: "empty" };
    const cached = compareCache.get(file);
    if (!cached) return { state: "loading", file };
    if (cached.error) return { state: "error", file, error: cached.error };
    const prefix = si === 0 ? "cmp-a-" : "cmp-b-";
    const built = buildSessionMessagesHtml(cached, { prefix, selectable: false });
    return { state: "ready", file, detail: cached, ...built };
  });

  const maxTurns = Math.max(
    slots[0].turns?.length || 0,
    slots[1].turns?.length || 0
  );
  const baseTurns = (slots[0].turns?.length || 0) >= (slots[1].turns?.length || 0) ? slots[0].turns || [] : slots[1].turns || [];

  const renderCol = (si) => {
    const slot = slots[si];
    const badgeCls = si === 0 ? "slot-a" : "slot-b";
    const badgeLabel = si === 0 ? "A" : "B";
    if (slot.state === "empty") {
      return `
      <div class="compare-col">
        <div class="msg-scroll">
          <div class="empty">${si === 0 ? "在左侧点选第 1 条会话放入对比栏 A。" : "在左侧再点选一条会话即可并排对照阅读（推荐同项目的不同模型会话）。"}</div>
        </div>
      </div>`;
    }
    if (slot.state === "loading") {
      return `<div class="compare-col"><div class="msg-scroll"><div class="empty">加载会话 ${badgeLabel} 中…</div></div></div>`;
    }
    if (slot.state === "error") {
      return `<div class="compare-col"><div class="msg-scroll"><div class="empty">${esc(slot.error)}</div></div></div>`;
    }
    const m = slot.detail.meta;
    const modelShort = m.models?.length ? m.models[m.models.length - 1] : "";
    const u = m.usage || {};
    return `
    <div class="compare-col" data-cmp-slot="${si}">
      <div class="compare-col-head">
        <div class="compare-col-title-row">
          <div class="si-top-meta">
            <span class="si-slot-badge ${badgeCls}">${badgeLabel}</span>
            ${modelShort ? `<span class="tag">${esc(modelShort)}</span>` : ""}
            <span class="hint">${esc(m.projectName)}</span>
          </div>
          <div class="actions">
            <button type="button" class="ghost" data-cmp-resume="${si}">终端续聊</button>
            <button type="button" class="primary" data-cmp-copy="${si}">复制纯对话</button>
          </div>
        </div>
        <div class="compare-col-meta">
          <span>${esc(fmtTime(m.createdAt))}</span>
          <span>提问 ${m.userTurns} 轮 · 回复 ${m.assistantTurns} 次</span>
          <span>Tokens ${fmtNum(u.totalTokens)}</span>
          ${u.cost > 0 ? `<span>$${u.cost.toFixed(4)}</span>` : ""}
        </div>
      </div>
      <div class="msg-scroll">
        <div class="msg-list">${slot.html}</div>
      </div>
    </div>`;
  };

  box.innerHTML = `
  <div class="compare-shell">
    <div class="compare-top">
      <div class="session-toggles">
        <label class="check"><input type="checkbox" id="sessShowThinking" ${sessionOpts.showThinking ? "checked" : ""} /> 显示思考过程</label>
        <label class="check"><input type="checkbox" id="sessShowTools" ${sessionOpts.showTools ? "checked" : ""} /> 显示工具调用</label>
        <div class="font-stepper" role="group" aria-label="正文字号">
          <button type="button" id="sessFontDec" ${readerSize <= READER_SIZES[0] ? "disabled" : ""} title="减小字号">A-</button>
          <span class="font-size-label" id="sessFontLabel">${readerSize}</span>
          <button type="button" id="sessFontInc" ${readerSize >= READER_SIZES[READER_SIZES.length - 1] ? "disabled" : ""} title="增大字号">A+</button>
        </div>
        ${
          maxTurns >= 1
            ? `<select class="compact-select turn-select" id="compareTurnJump" aria-label="同步跳转轮次">
                 <option value="">同步跳转轮次 (${maxTurns})</option>
                 ${Array.from({ length: maxTurns }, (_, i) => {
                   const t = baseTurns[i];
                   return `<option value="${i + 1}">#${i + 1}${t ? " " + esc(t.preview) : ""}</option>`;
                 }).join("")}
               </select>`
            : ""
        }
      </div>
      <div class="sd-nav-btns">
        <button type="button" class="ghost" id="cmpSwap" ${compareFiles[0] || compareFiles[1] ? "" : "disabled"}>互换 A/B</button>
        <button type="button" id="sessFocusBtn" class="${sessionFocus ? "is-active" : ""}" aria-pressed="${sessionFocus}" title="专注对比阅读 (F / Esc 退出)">${sessionFocus ? "退出专注" : "专注对比"}</button>
      </div>
    </div>
    <div class="compare-grid">
      ${renderCol(0)}
      ${renderCol(1)}
    </div>
  </div>`;
  renderMermaidIn(box);
}

function setSessionSettingsOpen(open) {
  sessionSettingsOpen = !!open;
  const pop = $("#sessSettingsPopover");
  const btn = $("#sessSettingsBtn");
  if (pop) pop.classList.toggle("open", sessionSettingsOpen);
  if (btn) {
    btn.classList.toggle("is-active", sessionSettingsOpen);
    btn.setAttribute("aria-expanded", String(sessionSettingsOpen));
  }
}

function hideTurnPreview() {
  const pop = $("#turnPreviewPopover");
  if (!pop) return;
  pop.classList.remove("visible");
  pop.setAttribute("aria-hidden", "true");
}

function setActiveTurnTick(num) {
  $$("#sessTurnRail .turn-tick").forEach((el) => {
    el.classList.toggle("is-active", Number(el.dataset.turnNum) === num);
  });
}

function scrollToSessionTurn(num) {
  const scroller = $("#sessionMsgScroll");
  const target = $(`#turn-${num}`, $("#sessionDetail"));
  if (!target) return;
  if (window.innerWidth <= 980 || !scroller || scroller.scrollHeight <= scroller.clientHeight + 2) {
    target.scrollIntoView({ behavior: "smooth", block: "start" });
  } else {
    const delta = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    scroller.scrollTo({ top: Math.max(0, scroller.scrollTop + delta - 12), behavior: "smooth" });
  }
  setActiveTurnTick(num);
  hideTurnPreview();
  $$("#sessionMessages .msg-card.is-jump-highlight").forEach((el) => el.classList.remove("is-jump-highlight"));
  target.classList.add("is-jump-highlight");
  clearTimeout(target._jumpTimer);
  target._jumpTimer = setTimeout(() => target.classList.remove("is-jump-highlight"), 900);
}

function initSessionTurnRail() {
  const scroller = $("#sessionMsgScroll");
  const rail = $("#sessTurnRail");
  const pop = $("#turnPreviewPopover");
  if (!scroller || !rail || !activeSessionTurns.length) return;

  const updateActiveFromScroll = () => {
    if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 24) {
      setActiveTurnTick(activeSessionTurns[activeSessionTurns.length - 1].num);
      return;
    }
    const baseTop = scroller.getBoundingClientRect().top;
    let activeNum = activeSessionTurns[0].num;
    for (const t of activeSessionTurns) {
      const card = $(`#turn-${t.num}`, scroller);
      if (!card) continue;
      if (card.getBoundingClientRect().top - baseTop <= 84) activeNum = t.num;
      else break;
    }
    setActiveTurnTick(activeNum);
  };

  let rafPending = false;
  scroller.addEventListener("scroll", () => {
    if (!rail.matches(":hover")) hideTurnPreview();
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      updateActiveFromScroll();
    });
  }, { passive: true });
  updateActiveFromScroll();

  if (!pop) return;
  const showForTick = (tick) => {
    const num = Number(tick.dataset.turnNum);
    const turn = activeSessionTurns.find((t) => t.num === num);
    if (!turn) return;
    const clock = fmtShortDateTime(turn.timestamp);
    pop.innerHTML = `
      <div class="tp-meta"><span>#${turn.num}</span>${clock ? `<span>${esc(clock)}</span>` : ""}</div>
      <div class="tp-user">${esc(turn.userText)}</div>
      ${turn.replyText ? `<div class="tp-reply">${esc(turn.replyText)}</div>` : ""}`;
    pop.classList.add("visible");
    pop.setAttribute("aria-hidden", "false");
    const tickRect = tick.getBoundingClientRect();
    const popW = pop.offsetWidth || 300;
    const popH = pop.offsetHeight || 110;
    const left = Math.max(12, tickRect.left - popW - 12);
    const top = Math.min(window.innerHeight - popH - 12, Math.max(12, tickRect.top + tickRect.height / 2 - popH / 2));
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
  };

  rail.addEventListener("mouseover", (e) => {
    const tick = e.target.closest(".turn-tick");
    if (tick) showForTick(tick);
  });
  rail.addEventListener("focusin", (e) => {
    const tick = e.target.closest(".turn-tick");
    if (tick) showForTick(tick);
  });
  rail.addEventListener("mouseleave", hideTurnPreview);
  rail.addEventListener("focusout", (e) => {
    if (!rail.contains(e.relatedTarget)) hideTurnPreview();
  });
}

function renderSessionDetail() {
  if (sessionCompareMode) {
    renderSessionCompare();
    return;
  }
  const box = $("#sessionDetail");
  renderedCodeBlocks = [];
  if (!selectedSessionDetail) {
    activeSessionTurns = [];
    box.innerHTML = `<div class="empty">在左侧选择一个会话查看完整对话。</div>`;
    return;
  }
  const m = selectedSessionDetail.meta;
  const u = m.usage || {};
  const tokenTitle = `输入 ${u.input || 0} · 输出 ${u.output || 0} · 缓存读 ${u.cacheRead || 0} · 缓存写 ${u.cacheWrite || 0}`;
  const listRows = filteredSessions();
  const curIdx = listRows.findIndex((r) => r.file === m.file);
  const hasPrev = curIdx > 0;
  const hasNext = curIdx >= 0 && curIdx < listRows.length - 1;

  const { html: msgHtml, turns } = buildSessionMessagesHtml(selectedSessionDetail, {
    prefix: "",
    selectable: true,
  });
  activeSessionTurns = turns;
  const hasFilter = !!(sessionOpts.showThinking || sessionOpts.showTools);

  box.innerHTML = `
    <div class="session-detail-top">
      <div class="session-detail-head">
        <div class="sd-head-row">
          <h2 class="sd-title" id="sessDetailTitle" title="双击可重命名会话标题">${esc(m.title)}</h2>
          <div class="sd-nav-btns">
            ${
              selectedMsgIds.size
                ? `<button type="button" class="primary" id="sessCopySelected">复制已选 (${selectedMsgIds.size})</button>
                   <button type="button" class="ghost" id="sessClearSel">取消</button>`
                : ""
            }
            <button type="button" class="ghost" id="sessPrev" ${hasPrev ? "" : "disabled"} title="上一条会话 ([)">‹ 上一条</button>
            <button type="button" class="ghost" id="sessNext" ${hasNext ? "" : "disabled"} title="下一条会话 (])">下一条 ›</button>
            <button type="button" id="sessFocusBtn" class="${sessionFocus ? "is-active" : ""}" aria-pressed="${sessionFocus}" title="专注阅读模式 (F / Esc 退出)">${sessionFocus ? "退出专注" : "专注阅读"}</button>
            <div class="sd-settings-wrap">
              <button type="button" class="sd-settings-btn ${sessionSettingsOpen ? "is-active" : ""} ${hasFilter ? "has-filter" : ""}" id="sessSettingsBtn" aria-haspopup="true" aria-expanded="${sessionSettingsOpen}" aria-label="会话设置与操作" title="阅读设置与会话操作">
                <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="2.2"/><path d="M8 1.6v1.3M8 13.1v1.3M3.47 3.47l.92.92M11.61 11.61l.92.92M1.6 8h1.3M13.1 8h1.3M3.47 12.53l.92-.92M11.61 4.39l.92-.92"/></svg>
              </button>
              <div class="sess-popover ${sessionSettingsOpen ? "open" : ""}" id="sessSettingsPopover" role="dialog" aria-label="会话设置与操作">
                <div class="sess-pop-group">
                  <div class="sess-pop-label">阅读显示</div>
                  <label class="check"><input type="checkbox" id="sessShowThinking" ${sessionOpts.showThinking ? "checked" : ""} /> 显示思考过程</label>
                  <label class="check"><input type="checkbox" id="sessShowTools" ${sessionOpts.showTools ? "checked" : ""} /> 显示工具调用 (${m.toolCalls})</label>
                  <div class="sess-pop-row">
                    <span class="hint">正文字号</span>
                    <div class="font-stepper" role="group" aria-label="正文字号">
                      <button type="button" id="sessFontDec" ${readerSize <= READER_SIZES[0] ? "disabled" : ""} title="减小字号">A-</button>
                      <span class="font-size-label" id="sessFontLabel">${readerSize}</span>
                      <button type="button" id="sessFontInc" ${readerSize >= READER_SIZES[READER_SIZES.length - 1] ? "disabled" : ""} title="增大字号">A+</button>
                    </div>
                  </div>
                  ${
                    turns.length >= 2
                      ? `<div class="sess-pop-turn-jump">
                           <select class="compact-select" id="sessTurnJump" aria-label="跳转提问轮次">
                             <option value="">跳转提问轮次 (${turns.length})</option>
                             ${turns.map((t) => `<option value="turn-${t.num}">#${t.num} ${esc(t.preview)}</option>`).join("")}
                           </select>
                         </div>`
                      : ""
                  }
                </div>
                <div class="sess-pop-group">
                  <div class="sess-pop-label">继续对话</div>
                  <div class="sess-pop-grid">
                    <button type="button" id="sessChatResumeBtn" title="在网页对话页接续这段对话">在网页续聊</button>
                    <button type="button" id="sessResumeTerm" title="在终端里执行 pi --session 接续对话">终端续聊</button>
                    <button type="button" id="sessForkTerm" title="保留当前上下文分叉出新会话">分叉</button>
                    <button type="button" id="sessRerunBtn" title="用其他模型或参数带首条提问重新运行">换模型重跑</button>
                  </div>
                </div>
                <div class="sess-pop-group">
                  <div class="sess-pop-label">复制与管理</div>
                  <div class="sess-pop-grid">
                    <button type="button" class="primary" id="sessCopyClean" title="只复制用户提问和助手回答，不含思考过程与工具日志">复制纯对话</button>
                    <button type="button" id="sessCopyFull" title="复制包含元数据、思考与工具调用的完整 Markdown">复制完整记录</button>
                    <button type="button" id="sessCopyCmd" title="复制终端恢复命令">复制命令</button>
                    <button type="button" id="sessCopyPath" title="复制会话文件完整路径">复制路径</button>
                    <button type="button" id="sessRenameBtn" title="重命名此会话标题">重命名</button>
                    <button type="button" class="ghost danger" id="sessDeleteOne" title="永久删除此会话文件">删除</button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
        <div class="sd-meta">
          <code class="sd-cwd" id="sessCopyCwd" title="点击复制项目路径">${esc(m.cwd)}</code>
          <span>${esc(fmtTime(m.createdAt))}</span>
          <span>提问 ${m.userTurns} 轮 · 回复 ${m.assistantTurns} 次</span>
          <span title="${esc(tokenTitle)}">Tokens ${fmtNum(u.totalTokens)}</span>
          ${u.cost > 0 ? `<span>费用 \$${u.cost.toFixed(4)}</span>` : ""}
          <span>${fmtBytes(m.size)}</span>
          ${m.models?.length ? `<span class="sd-tags">${m.models.map((x) => `<span class="tag">${esc(x)}</span>`).join("")}</span>` : ""}
        </div>
      </div>
    </div>
    <div class="session-body-wrap ${turns.length ? "has-turn-rail" : ""}">
      <div class="msg-scroll" id="sessionMsgScroll">
        <div class="msg-list" id="sessionMessages">
          ${msgHtml}
        </div>
      </div>
      ${
        turns.length
          ? `<nav class="turn-rail" id="sessTurnRail" aria-label="用户消息基线">
               ${turns
                 .map(
                   (t, idx) =>
                     `<button type="button" class="turn-tick ${idx === 0 ? "is-active" : ""}" data-turn-num="${t.num}" aria-label="跳转到第 ${t.num} 轮提问"><span class="turn-tick-bar"></span></button>`
                 )
                 .join("")}
             </nav>
             <div class="turn-preview-pop" id="turnPreviewPopover" role="tooltip" aria-hidden="true"></div>`
          : ""
      }
    </div>`;
  initSessionTurnRail();
  renderMermaidIn(box);
}

let sessionSearchTimer = null;
$("#sessionSearch").addEventListener("input", (e) => {
  sessionFilter.q = e.target.value;
  clearTimeout(sessionSearchTimer);
  sessionSearchTimer = setTimeout(() => loadSessions(), 220);
});
$("#sessionSort").addEventListener("change", (e) => {
  sessionFilter.sort = e.target.value;
  renderSessionsView();
});
$("#refreshSessions").onclick = () => loadSessions();
$("#sessionCompareToggle").onclick = () => toggleSessionCompare(!sessionCompareMode);
$("#sessionBatchToggle").onclick = () => toggleSessionBatch(!sessionBatchMode);

$("#sessionCompareBar").addEventListener("click", (e) => {
  const id = e.target.id;
  if (id === "cmpBarSwap") {
    compareFiles = [compareFiles[1], compareFiles[0]];
    renderCompareBar();
    renderSessionsView();
  } else if (id === "cmpBarClear") {
    compareFiles = [null, null];
    renderCompareBar();
    renderSessionsView();
  }
});

$("#sessionBatchBar").addEventListener("click", (e) => {
  const id = e.target.id;
  if (id === "sessBatchAll") {
    for (const r of filteredSessions()) batchSelectedFiles.add(r.file);
    renderSessionsView();
  } else if (id === "sessBatchNone") {
    batchSelectedFiles.clear();
    renderSessionsView();
  } else if (id === "sessBatchDel") {
    deleteBatchSessions();
  }
});

$("#sessionProjectSelect").addEventListener("change", (e) => {
  sessionFilter.project = e.target.value;
  renderSessionsView();
});

$("#sessionList").addEventListener("click", (e) => {
  const delBtn = e.target.closest("[data-session-del]");
  if (delBtn) {
    e.stopPropagation();
    const file = delBtn.dataset.sessionDel;
    const meta = (sessionsData?.sessions || []).find((x) => x.file === file);
    deleteSingleSession(file, meta);
    return;
  }
  const item = e.target.closest("[data-session-file]");
  if (!item) return;
  const file = item.dataset.sessionFile;
  if (sessionBatchMode) {
    const chk = e.target.closest("[data-batch-check]");
    const next = chk ? chk.checked : !batchSelectedFiles.has(file);
    if (next) batchSelectedFiles.add(file);
    else batchSelectedFiles.delete(file);
    item.classList.toggle("checked", next);
    const box = $("[data-batch-check]", item);
    if (box && box !== chk) box.checked = next;
    renderBatchBar(filteredSessions());
    return;
  }
  if (sessionCompareMode) {
    const existingSlot = compareFiles.indexOf(file);
    if (existingSlot >= 0) {
      if (existingSlot === 0 && compareFiles[1]) {
        compareFiles = [compareFiles[1], null];
      } else {
        compareFiles[existingSlot] = null;
      }
      renderCompareBar();
      renderSessionsView();
      return;
    }
    const targetSlot = !compareFiles[0] ? 0 : 1;
    openCompareSlot(targetSlot, file);
    return;
  }
  openSession(file);
});

$("#sessionList").addEventListener("keydown", (e) => {
  if (e.key !== "Enter" && e.key !== " ") return;
  if (e.target.closest("button, input")) return;
  const item = e.target.closest("[data-session-file]");
  if (!item) return;
  e.preventDefault();
  item.click();
});

(function initSessionHoverPrefetch() {
  const list = $("#sessionList");
  if (!list) return;
  let timer = 0;
  let inflight = "";
  const schedulePrefetch = (item) => {
    clearTimeout(timer);
    if (!item) return;
    const file = item.dataset.sessionFile;
    if (!file || file === selectedSessionFile) return;
    const key = getSessionCacheKey(file);
    if (sessionDetailCache.has(key) || inflight === file) return;
    timer = setTimeout(async () => {
      if (!item.isConnected) return;
      if (!item.matches(":hover") && document.activeElement !== item) return;
      const k2 = getSessionCacheKey(file);
      if (sessionDetailCache.has(k2)) return;
      inflight = file;
      try {
        const data = await api("GET", `/api/session?file=${encodeURIComponent(file)}`);
        lruSet(sessionDetailCache, getSessionCacheKey(file), data, 24);
      } catch {}
      if (inflight === file) inflight = "";
    }, 120);
  };
  list.addEventListener("mouseover", (e) => schedulePrefetch(e.target.closest("[data-session-file]")));
  list.addEventListener("focusin", (e) => schedulePrefetch(e.target.closest("[data-session-file]")));
  list.addEventListener("mouseleave", () => clearTimeout(timer));
})();

$("#sessionDetail").addEventListener("change", (e) => {
  const el = e.target;
  if (el.id === "sessShowThinking") {
    sessionOpts.showThinking = el.checked;
    renderSessionDetail();
  } else if (el.id === "sessShowTools") {
    sessionOpts.showTools = el.checked;
    renderSessionDetail();
  } else if (el.id === "sessTurnJump") {
    if (el.value) {
      const num = Number(el.value.replace("turn-", ""));
      if (num) scrollToSessionTurn(num);
      else {
        const target = $(`#${el.value}`, $("#sessionDetail"));
        if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
      }
      setSessionSettingsOpen(false);
      el.value = "";
    }
  } else if (el.id === "compareTurnJump") {
    const num = el.value;
    if (num) {
      for (const targetId of [`#cmp-a-turn-${num}`, `#cmp-b-turn-${num}`]) {
        const t = $(targetId, $("#sessionDetail"));
        const scroller = t?.closest(".msg-scroll");
        if (t && scroller) {
          const top = t.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - 8;
          scroller.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
        }
      }
      el.value = "";
    }
  } else if (el.dataset.msgCheck !== undefined) {
    const idx = +el.dataset.msgCheck;
    if (el.checked) selectedMsgIds.add(idx);
    else selectedMsgIds.delete(idx);
    renderSessionDetail();
  }
});

async function launchSessionAction(mode, file, cwd, dryRun = false) {
  try {
    const r = await api("POST", "/api/launch", { mode, sessionFile: file, cwd, dryRun });
    if (dryRun) {
      copyText(r.command, "终端启动命令已复制");
    } else {
      toast(`已在 ${r.terminal} 启动 pi（${mode === "fork" ? "分叉会话" : "接续对话"}）`);
    }
  } catch (err) {
    toast(err.message, true);
  }
}

$("#sessionDetail").addEventListener("click", (e) => {
  const tick = e.target.closest(".turn-tick");
  if (tick) {
    scrollToSessionTurn(Number(tick.dataset.turnNum));
    return;
  }
  const id = e.target.closest("button[id], #sessCopyCwd")?.id || e.target.id;
  if (id === "sessSettingsBtn") {
    e.stopPropagation();
    setSessionSettingsOpen(!sessionSettingsOpen);
    return;
  }
  if (id === "sessPrev") return switchAdjacentSession(-1);
  if (id === "sessNext") return switchAdjacentSession(1);
  if (id === "sessFocusBtn") return toggleSessionFocus();
  if (id === "sessFontDec") return stepReaderSize(-1);
  if (id === "sessFontInc") return stepReaderSize(1);
  if (id === "cmpSwap") {
    compareFiles = [compareFiles[1], compareFiles[0]];
    renderCompareBar();
    renderSessionsView();
    return;
  }

  const cmpCopy = e.target.closest("[data-cmp-copy]");
  if (cmpCopy) {
    const detail = compareCache.get(compareFiles[+cmpCopy.dataset.cmpCopy]);
    if (detail) copyCleanConversation(detail);
    return;
  }
  const cmpResume = e.target.closest("[data-cmp-resume]");
  if (cmpResume) {
    const detail = compareCache.get(compareFiles[+cmpResume.dataset.cmpResume]);
    if (detail?.meta) launchSessionAction("resume", detail.meta.file, detail.meta.cwd, false);
    return;
  }

  if (id === "sessChatResumeBtn" && selectedSessionDetail?.meta) {
    setSessionSettingsOpen(false);
    return openSessionInChat(selectedSessionDetail.meta.file, selectedSessionDetail.meta.cwd);
  }
  if (id === "sessRenameBtn" && selectedSessionDetail?.meta) {
    setSessionSettingsOpen(false);
    return renameSession(selectedSessionDetail.meta.file, selectedSessionDetail.meta.title, selectedSessionDetail.meta.sessionName);
  }
  if (id === "sessResumeTerm" && selectedSessionDetail?.meta) {
    setSessionSettingsOpen(false);
    return launchSessionAction("resume", selectedSessionDetail.meta.file, selectedSessionDetail.meta.cwd, false);
  }
  if (id === "sessForkTerm" && selectedSessionDetail?.meta) {
    setSessionSettingsOpen(false);
    return launchSessionAction("fork", selectedSessionDetail.meta.file, selectedSessionDetail.meta.cwd, false);
  }
  if (id === "sessCopyCmd" && selectedSessionDetail?.meta) {
    setSessionSettingsOpen(false);
    return launchSessionAction("resume", selectedSessionDetail.meta.file, selectedSessionDetail.meta.cwd, true);
  }
  if (id === "sessRerunBtn" && selectedSessionDetail?.meta) {
    setSessionSettingsOpen(false);
    const firstUser = selectedSessionDetail.entries.find((x) => x.kind === "user" && x.text?.trim());
    return openLaunchDialog({
      cwd: selectedSessionDetail.meta.cwd,
      initialPrompt: firstUser?.text || "",
    });
  }

  if (id === "sessCopyCwd" && selectedSessionDetail?.meta?.cwd) {
    copyText(selectedSessionDetail.meta.cwd, "项目路径已复制");
    return;
  }
  if (id === "sessCopyPath" && selectedSessionDetail?.meta?.file) {
    setSessionSettingsOpen(false);
    const sep = state?.agentDir?.includes("\\") ? "\\" : "/";
    const full = `${state.agentDir}${sep}sessions${sep}${selectedSessionDetail.meta.file.replace(/\//g, sep)}`;
    copyText(full, "会话文件路径已复制");
    return;
  }
  if (id === "sessCopyClean") {
    setSessionSettingsOpen(false);
    return copyCleanConversation();
  }
  if (id === "sessCopyFull") {
    setSessionSettingsOpen(false);
    return copyFullConversation();
  }
  if (id === "sessCopySelected") return copySelectedMessages();
  if (id === "sessDeleteOne" && selectedSessionDetail?.meta?.file) {
    setSessionSettingsOpen(false);
    return deleteSingleSession(selectedSessionDetail.meta.file, selectedSessionDetail.meta);
  }
  if (id === "sessClearSel") {
    selectedMsgIds.clear();
    renderSessionDetail();
    return;
  }

  const cmpCol = e.target.closest("[data-cmp-slot]");
  const activeDetail = cmpCol ? compareCache.get(compareFiles[+cmpCol.dataset.cmpSlot]) : selectedSessionDetail;

  const msgBtn = e.target.closest("[data-msg-copy]");
  if (msgBtn && activeDetail?.entries) {
    const entry = activeDetail.entries[+msgBtn.dataset.msgCopy];
    if (!entry) return;
    if (entry.kind === "user") copyText(entry.text || "", "已复制用户消息");
    else if (entry.kind === "assistant") copyText(entry.text || entry.errorMessage || "", "已复制助手回答");
    else if (entry.kind === "toolResult") copyText(entry.text || "", "已复制工具输出");
    return;
  }

  const thinkBtn = e.target.closest("[data-think-copy]");
  if (thinkBtn && activeDetail?.entries) {
    e.preventDefault();
    e.stopPropagation();
    const entry = activeDetail.entries[+thinkBtn.dataset.thinkCopy];
    if (entry?.thinking?.length) copyText(entry.thinking.join("\n\n"), "已复制思考过程");
    return;
  }

  const toolBtn = e.target.closest("[data-tool-copy]");
  if (toolBtn && activeDetail?.entries) {
    e.preventDefault();
    e.stopPropagation();
    const [ei, ti] = toolBtn.dataset.toolCopy.split(":").map(Number);
    const tc = activeDetail.entries[ei]?.toolCalls?.[ti];
    if (tc) copyText(JSON.stringify(tc.arguments ?? {}, null, 2), `已复制 ${tc.name} 参数`);
    return;
  }

  const codeBtn = e.target.closest("[data-code-copy]");
  if (codeBtn) {
    const code = renderedCodeBlocks[+codeBtn.dataset.codeCopy];
    if (code !== undefined) copyText(code, "已复制代码");
  }
});

$("#sessionDetail").addEventListener("dblclick", (e) => {
  if (e.target.closest("#sessDetailTitle") && selectedSessionDetail?.meta) {
    renameSession(selectedSessionDetail.meta.file, selectedSessionDetail.meta.title, selectedSessionDetail.meta.sessionName);
  }
});

// ---------- quick launcher ----------

const launchDlg = $("#launchDialog");
const launchForm = $("#launchForm");
let launchToolPreset = "default";

function isWinPlatform() {
  return Boolean(state?.agentDir?.includes("\\") || navigator.platform?.toLowerCase().includes("win"));
}

function psQuoteClient(str) {
  return `'${String(str).replace(/'/g, "''")}'`;
}

function shQuoteClient(str) {
  return `'${String(str).replace(/'/g, "'\"'\"'")}'`;
}

function pathNormKey(p) {
  const s = String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");
  return isWinPlatform() ? s.toLowerCase() : s;
}

function projectShortName(p) {
  const parts = String(p || "").replace(/\\/g, "/").split("/").filter(Boolean);
  if (!parts.length) return String(p || "");
  return parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : parts[0];
}

function renderLaunchProjects() {
  const box = $("#launchProjectChips");
  if (!box) return;
  const pinned = state?.consolePrefs?.pinnedProjects || [];
  const pinnedSet = new Set(pinned.map(pathNormKey));
  const recent = [];
  const seen = new Set();

  for (const p of pinned) {
    const k = pathNormKey(p);
    if (!seen.has(k)) {
      seen.add(k);
      recent.push({ cwd: p, pinned: true });
    }
  }
  for (const proj of sessionsData?.projects || []) {
    const k = pathNormKey(proj.cwd);
    if (!seen.has(k)) {
      seen.add(k);
      recent.push({ cwd: proj.cwd, pinned: pinnedSet.has(k) });
    }
    if (recent.length >= 12) break;
  }
  const curCwd = $("#launchCwd").value.trim();
  if (curCwd && !seen.has(pathNormKey(curCwd))) {
    seen.add(pathNormKey(curCwd));
    recent.unshift({ cwd: curCwd, pinned: pinnedSet.has(pathNormKey(curCwd)) });
  }
  if (!recent.length && state?.homeDir) {
    recent.push({ cwd: state.homeDir, pinned: false });
  }

  box.innerHTML = recent.length
    ? recent
        .map(
          (item) => `
      <span class="launch-proj-chip ${item.pinned ? "is-pinned" : ""}">
        <button type="button" class="lp-star" data-pin-cwd="${esc(item.cwd)}" title="${item.pinned ? "取消收藏" : "收藏此目录"}">${item.pinned ? "★" : "☆"}</button>
        <button type="button" class="lp-dir" data-use-cwd="${esc(item.cwd)}" title="${esc(item.cwd)}">${esc(projectShortName(item.cwd))}</button>
      </span>`
        )
        .join("")
    : `<span class="hint">可点击下方「选择目录」从文件管理器选取，或直接输入路径</span>`;
}

function syncLaunchThinkingOptions(keepLevel) {
  const sel = $("#launchThinking");
  if (!sel) return;
  const val = $("#launchModel").value;
  let modelObj = null;
  if (val) {
    const slash = val.indexOf("/");
    if (slash > 0) {
      const p = val.slice(0, slash);
      const mid = val.slice(slash + 1);
      modelObj = (working.models || state?.models?.providers)?.[p]?.models?.find((m) => m.id === mid) || null;
    }
  }
  const avail = modelObj ? supportedThinkingLevels(modelObj) : THINKING_LEVELS;
  const cur = keepLevel !== undefined ? keepLevel : sel.value;
  sel.innerHTML = `<option value="">默认</option>` + avail.map((l) => `<option value="${l}">${l}</option>`).join("");
  const effective = cur && modelObj && !avail.includes(cur) ? clampThinkingLevel(modelObj, cur) : cur;
  sel.value = effective && avail.includes(effective) ? effective : "";
}

function updateLaunchCmdPreview() {
  const pre = $("#launchCmdPreview");
  if (!pre) return;
  const cwd = $("#launchCwd").value.trim() || state?.homeDir || "~";
  const model = $("#launchModel").value.trim();
  const thinking = $("#launchThinking").value.trim();
  const noMcp = $("#launchNoMcp").checked;
  const files = parseLines($("#launchFiles").value).slice(0, 20).map((f) => (f.startsWith("@") ? f : `@${f}`));
  const prompt = $("#launchPrompt").value.trim();

  const args = [];
  if (model) args.push("--model", model);
  if (thinking) args.push("--thinking", thinking);
  if (launchToolPreset === "readonly") args.push("--tools", "read,grep,find,ls");
  else if (launchToolPreset === "notools") args.push("--no-tools");
  if (noMcp) args.push("--no-mcp");
  if (files.length || prompt) args.push("--", ...files, ...(prompt ? [prompt] : []));

  const q = isWinPlatform() ? psQuoteClient : shQuoteClient;
  pre.textContent = isWinPlatform()
    ? `Set-Location -LiteralPath ${q(cwd)}; pi${args.length ? " " + args.map(q).join(" ") : ""}`
    : `cd ${q(cwd)} && pi${args.length ? " " + args.map(q).join(" ") : ""}`;
}

function openLaunchDialog(prefill = {}) {
  const pinned = state?.consolePrefs?.pinnedProjects || [];
  const defaultCwd =
    prefill.cwd ||
    selectedSessionDetail?.meta?.cwd ||
    pinned[0] ||
    sessionsData?.projects?.[0]?.cwd ||
    state?.homeDir ||
    "";
  $("#launchCwd").value = defaultCwd;

  const allModels = getAllConfiguredModels();
  const s = state?.settings || {};
  const defModel = s.defaultProvider && s.defaultModel ? `${s.defaultProvider}/${s.defaultModel}` : "";
  const mSel = $("#launchModel");
  const wantModel = prefill.model !== undefined ? prefill.model : defModel;
  mSel.innerHTML =
    `<option value="">跟随默认设置${defModel ? ` (${esc(defModel)})` : ""}</option>` +
    allModels.map((x) => `<option value="${esc(x.value)}">${esc(x.value)}</option>`).join("");
  mSel.value = wantModel && allModels.some((x) => x.value === wantModel) ? wantModel : "";

  syncLaunchThinkingOptions(prefill.thinking !== undefined ? prefill.thinking : "");

  launchToolPreset = prefill.toolPreset || "default";
  $$(".launch-seg [data-tool-preset]").forEach((b) =>
    b.classList.toggle("active", b.dataset.toolPreset === launchToolPreset)
  );
  $("#launchNoMcp").checked = !!prefill.noMcp;
  $("#launchFiles").value = prefill.attachFiles || "";
  $("#launchPrompt").value = prefill.initialPrompt || "";

  const tplPick = $("#launchTemplatePick");
  const templates = state?.promptTemplates || [];
  tplPick.innerHTML =
    `<option value="">插入模板…</option>` +
    templates.map((t) => `<option value="${esc(t.name)}">/${esc(t.name)}${t.description ? ` · ${esc(t.description.slice(0, 20))}` : ""}</option>`).join("");

  renderLaunchProjects();
  updateLaunchCmdPreview();
  launchDlg.showModal();

  if (!sessionsLoaded && !sessionsData) {
    api("GET", "/api/sessions")
      .then((res) => {
        if (!sessionsData) sessionsData = res;
        renderLaunchProjects();
      })
      .catch(() => {});
  }
}

$("#openLauncherBtn")?.addEventListener("click", () => openLaunchDialog());
$("#launchCancel")?.addEventListener("click", () => launchDlg.close());

$("#launchProjectChips")?.addEventListener("click", async (e) => {
  const useBtn = e.target.closest("[data-use-cwd]");
  if (useBtn) {
    $("#launchCwd").value = useBtn.dataset.useCwd;
    updateLaunchCmdPreview();
    return;
  }
  const pinBtn = e.target.closest("[data-pin-cwd]");
  if (pinBtn) {
    const cwd = pinBtn.dataset.pinCwd;
    const pinned = state?.consolePrefs?.pinnedProjects || [];
    const k = pathNormKey(cwd);
    const exists = pinned.some((x) => pathNormKey(x) === k);
    const nextPinned = exists ? pinned.filter((x) => pathNormKey(x) !== k) : [cwd, ...pinned];
    try {
      const r = await api("PUT", "/api/console-prefs", { pinnedProjects: nextPinned });
      state.consolePrefs = r.consolePrefs;
      renderLaunchProjects();
      toast(exists ? "已取消收藏目录" : "已收藏常用目录");
    } catch (err) {
      toast(err.message, true);
    }
  }
});

$("#launchCwd")?.addEventListener("input", updateLaunchCmdPreview);
$("#launchPickCwd")?.addEventListener("click", async () => {
  const btn = $("#launchPickCwd");
  const picked = await pickFolderNative({
    title: "选择项目工作目录",
    initialDir: $("#launchCwd").value.trim() || state?.homeDir || "",
    triggerBtn: btn,
  });
  if (!picked) return;
  $("#launchCwd").value = picked;
  renderLaunchProjects();
  updateLaunchCmdPreview();
});
$("#launchPickFiles")?.addEventListener("click", async () => {
  const btn = $("#launchPickFiles");
  const picked = await pickFilesNative({
    title: "选择要附加的文件",
    initialDir: $("#launchCwd").value.trim() || state?.homeDir || "",
    triggerBtn: btn,
  });
  if (!picked.length) return;
  const area = $("#launchFiles");
  const existing = area.value
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const seen = new Set(existing.map((s) => pathNormKey(s)));
  for (const p of picked) {
    const k = pathNormKey(p);
    if (seen.has(k)) continue;
    seen.add(k);
    existing.push(p);
  }
  area.value = existing.join("\n");
  updateLaunchCmdPreview();
});
$("#launchModel")?.addEventListener("change", () => {
  syncLaunchThinkingOptions();
  updateLaunchCmdPreview();
});
$("#launchThinking")?.addEventListener("change", updateLaunchCmdPreview);
$("#launchNoMcp")?.addEventListener("change", updateLaunchCmdPreview);
$("#launchFiles")?.addEventListener("input", updateLaunchCmdPreview);
$("#launchPrompt")?.addEventListener("input", updateLaunchCmdPreview);

$(".launch-seg")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-tool-preset]");
  if (!btn) return;
  launchToolPreset = btn.dataset.toolPreset;
  $$(".launch-seg [data-tool-preset]").forEach((b) =>
    b.classList.toggle("active", b === btn)
  );
  updateLaunchCmdPreview();
});

$("#launchTemplatePick")?.addEventListener("change", (e) => {
  const name = e.target.value;
  if (!name) return;
  const tpl = (state?.promptTemplates || []).find((x) => x.name === name);
  if (tpl) {
    const ta = $("#launchPrompt");
    ta.value = ta.value.trim() ? `${ta.value.trimEnd()}\n\n${tpl.body}` : tpl.body;
    updateLaunchCmdPreview();
    ta.focus();
  }
  e.target.value = "";
});

$("#launchCopyCmd")?.addEventListener("click", () => {
  copyText($("#launchCmdPreview").textContent, "启动命令已复制");
});

launchForm?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const submitBtn = $("#launchSubmit");
  submitBtn.disabled = true;
  try {
    const r = await api("POST", "/api/launch", {
      mode: "new",
      cwd: $("#launchCwd").value.trim(),
      model: $("#launchModel").value.trim(),
      thinking: $("#launchThinking").value.trim(),
      toolPreset: launchToolPreset,
      noMcp: $("#launchNoMcp").checked,
      attachFiles: parseLines($("#launchFiles").value),
      initialPrompt: $("#launchPrompt").value.trim(),
    });
    launchDlg.close();
    toast(`已在 ${r.terminal} 启动 pi`);
  } catch (err) {
    toast(err.message, true);
  } finally {
    submitBtn.disabled = false;
  }
});

$("#themeSwitch").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-theme-pref]");
  if (!btn) return;
  applyTheme(btn.dataset.themePref);
});

$("#styleSwitch")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-style-pref]");
  if (!btn) return;
  applyStyle(btn.dataset.stylePref);
});

if (SYSTEM_LIGHT_MQ) {
  SYSTEM_LIGHT_MQ.addEventListener("change", () => {
    if (document.documentElement.dataset.themePref === "system") applyTheme("system", false);
  });
}

document.addEventListener("click", (e) => {
  if (sessionSettingsOpen && e.target.isConnected && !e.target.closest(".sd-settings-wrap") && !e.target.closest("#piSelectMenu")) {
    setSessionSettingsOpen(false);
  }
  if (!e.target.closest("#sbPrefsWrap") && !e.target.closest("#piSelectMenu")) setPrefsPopoverOpen(false);
});

document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
    e.preventDefault();
    if ($("dialog[open]")) return;
    const tab = document.documentElement.dataset.tab || "chat";
    if (tab === "chat") {
      const box = $("#sbChatsFilter");
      const btn = $("#sbChatsFilterBtn");
      if (box && box.hidden) {
        box.hidden = false;
        btn?.classList.add("is-active");
        btn?.setAttribute("aria-expanded", "true");
      }
      $("#chatRailSearch")?.focus();
      $("#chatRailSearch")?.select();
    } else if (tab === "sessions") {
      $("#sessionSearch")?.focus();
      $("#sessionSearch")?.select();
    } else if (tab === "mcp") {
      $("#mcpSearch")?.focus();
      $("#mcpSearch")?.select();
    } else if (tab === "providers") {
      $("#providerSearch")?.focus();
      $("#providerSearch")?.select();
    } else if (tab === "skills") {
      $("#skillSearch")?.focus();
      $("#skillSearch")?.select();
    }
    return;
  }
  if (e.key === "Escape" && !($("dialog[open]"))) {
    if ($("#appPrefsPopover")?.classList.contains("open")) {
      e.preventDefault();
      setPrefsPopoverOpen(false);
      return;
    }
  }
  if (e.key === "Escape" && sessionSettingsOpen && !$("dialog[open]")) {
    e.preventDefault();
    setSessionSettingsOpen(false);
    return;
  }
  if (e.key === "Escape" && sessionFocus && !$("dialog[open]")) {
    e.preventDefault();
    toggleSessionFocus(false);
    return;
  }
  if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
  const activeTag = document.activeElement?.tagName;
  if (activeTag === "INPUT" || activeTag === "TEXTAREA" || activeTag === "SELECT" || document.activeElement?.isContentEditable) return;
  if ($("dialog[open]")) return;
  if (document.documentElement.dataset.tab !== "sessions") return;
  if (e.key === "f" || e.key === "F") {
    e.preventDefault();
    toggleSessionFocus();
  } else if (e.key === "[") {
    e.preventDefault();
    switchAdjacentSession(-1);
  } else if (e.key === "]") {
    e.preventDefault();
    switchAdjacentSession(1);
  }
});

// ---------- web chat workbench (pi --mode rpc + sse) ----------

const chatState = {
  inited: false,
  sseConnected: false,
  running: false,
  cwd: "",
  toolPreset: "default",
  noMcp: false,
  sessionFile: "",
  sessionRel: "",
  sessionName: "",
  selectedModel: "",
  thinkingLevel: "",
  isStreaming: false,
  isCompacting: false,
  retryNote: "",
  messages: [],
  commands: [],
  queue: { steering: [], followUp: [] },
  pendingUi: [],
  pendingImages: [],
  forkMessages: [],
  streamMode: "steer",
  activeStream: null,
  activeTools: new Map(),
  railProject: "",
  railQuery: "",
  slashItems: [],
  slashIdx: 0,
};

let chatEventSource = null;
let chatCodeBlocks = [];
let chatStreamRaf = 0;

function ensureChatSse() {
  if (chatEventSource) return;
  chatEventSource = new EventSource("/api/chat/events");
  chatEventSource.addEventListener("open", () => {
    chatState.sseConnected = true;
    updateChatStatusUI();
  });
  chatEventSource.addEventListener("error", () => {
    chatState.sseConnected = false;
    updateChatStatusUI();
  });
  chatEventSource.addEventListener("status", (ev) => {
    try {
      applyChatSnapshot(JSON.parse(ev.data));
    } catch {}
  });
  chatEventSource.addEventListener("rpc", (ev) => {
    try {
      handleChatRpcEvent(JSON.parse(ev.data));
    } catch {}
  });
}

function buildChatSnapSig(snap) {
  const msgs = Array.isArray(snap.messages) ? snap.messages : chatState.messages;
  const last = msgs[msgs.length - 1];
  const lastContent = last ? JSON.stringify(last.content ?? last.text ?? "").slice(-48) : "";
  const fm = Array.isArray(snap.forkMessages) ? snap.forkMessages.length : chatState.forkMessages.length;
  return `${!!snap.running}|${!!snap.isStreaming}|${snap.sessionRel || ""}|${snap.state?.sessionName || ""}|${msgs.length}|${lastContent}|${fm}|${chatState.activeStream ? 1 : 0}`;
}

function applyChatSnapshot(snap) {
  if (!snap) return;
  const nextSig = buildChatSnapSig(snap);
  chatState.running = !!snap.running;
  if (snap.cwd) chatState.cwd = snap.cwd;
  if (snap.toolPreset) chatState.toolPreset = snap.toolPreset;
  chatState.noMcp = !!snap.noMcp;
  chatState.isStreaming = !!snap.isStreaming;
  chatState.sessionFile = snap.sessionFile || "";
  chatState.sessionRel = snap.sessionRel || "";
  if (snap.state) {
    chatState.sessionName = snap.state.sessionName || "";
    chatState.isCompacting = !!snap.state.isCompacting;
    if (snap.state.model?.provider && snap.state.model?.id) {
      chatState.selectedModel = `${snap.state.model.provider}/${snap.state.model.id}`;
    }
    if (snap.state.thinkingLevel) chatState.thinkingLevel = snap.state.thinkingLevel;
  } else if (!snap.running) {
    chatState.sessionName = "";
    chatState.isCompacting = false;
  }
  if (Array.isArray(snap.messages)) {
    chatState.messages = normalizeAgentMessages(snap.messages);
  }
  if (Array.isArray(snap.commands)) {
    chatState.commands = snap.commands;
  }
  chatState.forkMessages = Array.isArray(snap.forkMessages) ? snap.forkMessages : [];
  chatState.pendingUi = Array.isArray(snap.pendingUi) ? snap.pendingUi : [];
  syncChatSelectors();
  updateChatTopBar();
  updateChatStatusUI();
  renderChatExtUi();
  renderChatRail();
  const feedEl = $("#chatFeedInner");
  if (nextSig !== lastChatSnapSig || !feedEl?.innerHTML) {
    lastChatSnapSig = nextSig;
    renderChatFeed();
  }
}

function extractChatContent(content) {
  if (typeof content === "string") {
    return { text: content, thinking: [], toolCalls: [], images: [] };
  }
  const textParts = [];
  const thinking = [];
  const toolCalls = [];
  const images = [];
  for (const b of Array.isArray(content) ? content : []) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "text" && b.text) textParts.push(b.text);
    else if (b.type === "thinking" && b.thinking) thinking.push(b.thinking);
    else if (b.type === "toolCall") {
      toolCalls.push({
        id: b.id || "",
        name: b.name || "tool",
        args: b.arguments ?? b.args ?? {},
        status: "ok",
        output: "",
        isError: false,
        durationMs: 0,
      });
    } else if (b.type === "image" && b.data) {
      images.push({ data: b.data, mimeType: b.mimeType || "image/png" });
    }
  }
  return { text: textParts.join("\n"), thinking, toolCalls, images };
}

function extractToolResultText(result) {
  if (!result) return "";
  if (typeof result === "string") return result;
  const parts = [];
  for (const b of Array.isArray(result.content) ? result.content : []) {
    if (b?.type === "text" && b.text) parts.push(b.text);
    else if (b?.type === "image") parts.push("[图片结果]");
  }
  return parts.join("\n") || (result.details ? JSON.stringify(result.details, null, 2) : "");
}

function normalizeAgentMessages(rawMessages) {
  const out = [];
  const toolMap = new Map();
  for (const m of Array.isArray(rawMessages) ? rawMessages : []) {
    if (!m || typeof m !== "object") continue;
    if (m.role === "user") {
      const parsed = extractChatContent(m.content);
      out.push({
        kind: "user",
        text: parsed.text,
        images: parsed.images,
        timestamp: m.timestamp || null,
      });
    } else if (m.role === "assistant") {
      const parsed = extractChatContent(m.content);
      const item = {
        kind: "assistant",
        model: m.provider && m.model ? `${m.provider}/${m.model}` : m.model || "",
        thinkingLevel: m.thinkingLevel || "",
        durationMs: Number(m.durationMs) || 0,
        usage: m.usage || null,
        thinking: parsed.thinking.join("\n\n"),
        text: parsed.text,
        toolCalls: parsed.toolCalls,
        errorMessage: m.errorMessage || "",
        stopReason: m.stopReason || "",
        timestamp: m.timestamp || null,
      };
      for (const tc of item.toolCalls) {
        if (tc.id) {
          tc.status = "running";
          toolMap.set(tc.id, tc);
        }
      }
      out.push(item);
    } else if (m.role === "toolResult") {
      const output = extractToolResultText(m);
      const existing = m.toolCallId ? toolMap.get(m.toolCallId) : null;
      if (existing) {
        existing.status = m.isError ? "error" : "ok";
        existing.isError = !!m.isError;
        existing.output = output;
        existing.durationMs = Number(m.durationMs) || existing.durationMs || 0;
      } else {
        out.push({
          kind: "tool",
          name: m.toolName || "tool",
          isError: !!m.isError,
          output,
          durationMs: Number(m.durationMs) || 0,
        });
      }
    } else if (m.role === "compactionSummary") {
      out.push({ kind: "event", label: `上下文已压缩：${String(m.summary || "").slice(0, 120)}` });
    } else if (m.role === "branchSummary") {
      out.push({ kind: "event", label: `分支摘要：${String(m.summary || "").slice(0, 120)}` });
    } else if (m.role === "custom" && m.display !== false) {
      const parsed = extractChatContent(m.content);
      if (parsed.text) out.push({ kind: "event", label: parsed.text.slice(0, 160) });
    }
  }
  return out;
}

function formatToolArgPreview(args) {
  if (!args || typeof args !== "object") return "";
  for (const k of ["path", "filePath", "Path", "command", "CommandLine", "query", "pattern", "url"]) {
    if (args[k]) return String(args[k]).replace(/\s+/g, " ").trim().slice(0, 80);
  }
  const s = JSON.stringify(args);
  return s && s !== "{}" ? s.slice(0, 80) : "";
}

function isChatFeedNearBottom() {
  const feed = $("#chatFeed");
  if (!feed) return true;
  return feed.scrollHeight - feed.scrollTop - feed.clientHeight < 90;
}

function scrollChatToBottom() {
  const feed = $("#chatFeed");
  if (feed) feed.scrollTop = feed.scrollHeight;
}

function formatLiveToolLabel(tc) {
  const status = tc?.status || "ok";
  if (status === "running") {
    const target = shortToolTarget(tc?.args ?? tc?.arguments);
    const name = String(tc?.name || "tool");
    if (name === "read") return `正在读取 ${target || "文件"}`;
    if (name === "edit") return `正在编辑 ${target || "文件"}`;
    if (name === "write") return `正在写入 ${target || "文件"}`;
    if (name === "bash") return `正在运行 ${target || "命令"}`;
    if (name === "codemode") return `正在执行脚本${target ? ` · ${target}` : ""}`;
    return `正在调用 ${name}${target ? `: ${target}` : ""}`;
  }
  return summarizeToolBatch([tc]);
}

function renderChatToolRows(toolCalls, liveMap = null, opts = {}) {
  if (!toolCalls?.length) return "";
  const { liveLabel = false, openIds = null } = opts;
  return `<div class="chat-tool-list">${toolCalls
    .map((tc) => {
      const live = liveMap && tc.id ? liveMap.get(tc.id) : null;
      const merged = live ? { ...tc, ...live } : tc;
      const status = merged.status || "ok";
      const dotCls = status === "error" ? "err" : status === "running" ? "loading" : "ok";
      const preview = formatToolArgPreview(merged.args ?? merged.arguments);
      const argsStr = JSON.stringify(merged.args ?? merged.arguments ?? {}, null, 2);
      const isOpen = status === "error" || Boolean(merged.id && openIds?.has(merged.id));
      const labelHtml = liveLabel
        ? `<span class="csl-tool-label">${esc(formatLiveToolLabel(merged))}</span>`
        : `<code>${esc(merged.name)}</code><span class="chat-tool-arg">${esc(preview)}</span>`;
      return `
      <details class="chat-tool-row" ${merged.id ? `data-tool-id="${esc(merged.id)}"` : ""} ${isOpen ? "open" : ""}>
        <summary>
          <span class="dot ${dotCls}"></span>
          ${labelHtml}
          ${merged.durationMs ? `<span class="ctx">${merged.durationMs}ms</span>` : ""}
        </summary>
        <div class="chat-tool-detail">
          ${argsStr && argsStr !== "{}" ? `<pre>${esc(argsStr)}</pre>` : ""}
          ${merged.output ? `<pre>${esc(merged.output)}</pre>` : ""}
        </div>
      </details>`;
    })
    .join("")}</div>`;
}

function formatThinkSummary(thinking) {
  const flat = String(thinking || "")
    .replace(/\r?\n+/g, " ")
    .replace(/^\s{0,3}#{1,6}\s+/, "")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (!flat) return "思考过程";
  return flat.length > 52 ? `${flat.slice(0, 52).trimEnd()}…` : flat;
}

function shortToolTarget(args) {
  if (!args || typeof args !== "object") return "";
  for (const k of ["path", "filePath", "Path"]) {
    if (args[k]) {
      const parts = String(args[k]).split(/[\\/]/).filter(Boolean);
      return parts[parts.length - 1] || String(args[k]);
    }
  }
  for (const k of ["command", "CommandLine", "query", "pattern", "url"]) {
    if (args[k]) {
      const s = String(args[k]).replace(/\s+/g, " ").trim();
      return s.length > 34 ? `${s.slice(0, 34).trimEnd()}…` : s;
    }
  }
  return "";
}

function summarizeToolBatch(calls) {
  if (!calls?.length) return "";
  const errCount = calls.filter((c) => c.status === "error" || c.isError).length;
  if (calls.length === 1) {
    const c = calls[0];
    const target = shortToolTarget(c.args ?? c.arguments);
    const name = String(c.name || "tool");
    const suffix = errCount ? "（失败）" : "";
    if (name === "read") return `已读取 ${target || "文件"}${suffix}`;
    if (name === "edit") return `已编辑 ${target || "文件"}${suffix}`;
    if (name === "write") return `已写入 ${target || "文件"}${suffix}`;
    if (name === "bash") return `已运行 ${target || "命令"}${suffix}`;
    if (name === "codemode") return `已执行脚本${target ? ` · ${target}` : ""}${suffix}`;
    return `已使用 ${name}${target ? `: ${target}` : ""}${suffix}`;
  }
  const order = [];
  const counts = new Map();
  for (const c of calls) {
    const k = String(c.name || "tool");
    if (!counts.has(k)) order.push(k);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const phrases = order.map((k) => {
    const n = counts.get(k);
    if (k === "read") return `读取 ${n} 个文件`;
    if (k === "edit") return `编辑 ${n} 处`;
    if (k === "write") return `写入 ${n} 个文件`;
    if (k === "bash") return `运行 ${n} 次命令`;
    if (k === "codemode") return `执行 ${n} 次脚本`;
    return `${k} ×${n}`;
  });
  return `已${phrases.join("、")}${errCount ? ` · ${errCount} 项失败` : ""}`;
}

function renderActivityDisclosure(items, stepCount = 0) {
  if (!items?.length) return "";
  const toolCalls = [];
  const innerParts = [];
  for (const it of items) {
    if (it.type === "think" && it.text) {
      innerParts.push(`<pre class="csl-think-pre">${esc(it.text)}</pre>`);
    } else if (it.type === "note" && it.text) {
      innerParts.push(`<div class="csl-note">${renderMarkdownSafe(it.text, { codeStore: chatCodeBlocks, copyAttr: "data-chat-code-copy" })}</div>`);
    } else if (it.type === "tool" && it.tc) {
      toolCalls.push(it.tc);
      innerParts.push(renderChatToolRows([it.tc]));
    }
  }
  if (!innerParts.length) return "";
  let label = "";
  let hasErr = false;
  if (!toolCalls.length && items.length === 1 && items[0].type === "think") {
    label = formatThinkSummary(items[0].text);
  } else if (toolCalls.length) {
    hasErr = toolCalls.some((c) => c.status === "error" || c.isError);
    const batch = summarizeToolBatch(toolCalls);
    label = stepCount > 1 ? `执行 ${stepCount} 步 · ${batch}` : batch;
  } else {
    label = `思考过程（${items.length} 段）`;
  }
  return `
  <details class="chat-step-line ${hasErr ? "has-err" : ""}">
    <summary><span class="csl-label">${esc(label)}</span><span class="csl-chev" aria-hidden="true">›</span></summary>
    <div class="csl-body">${innerParts.join("")}</div>
  </details>`;
}

let chatTurnCopies = [];

function matchForkEntryIds(userBlocks, forkMessages) {
  const uLen = userBlocks.length;
  const fLen = Array.isArray(forkMessages) ? forkMessages.length : 0;
  const out = new Array(uLen).fill("");
  if (!uLen || !fLen) return out;
  if (fLen >= uLen) {
    const offset = fLen - uLen;
    for (let i = 0; i < uLen; i++) out[i] = forkMessages[offset + i]?.entryId || "";
    return out;
  }
  const offset = uLen - fLen;
  for (let j = 0; j < fLen; j++) out[offset + j] = forkMessages[j]?.entryId || "";
  return out;
}

function getActiveTurnCommittedSteps() {
  if (!chatState.isStreaming && !chatState.activeStream) return [];
  const steps = [];
  for (let i = chatState.messages.length - 1; i >= 0; i--) {
    const m = chatState.messages[i];
    if (m.kind === "assistant" || m.kind === "tool") steps.unshift(m);
    else break;
  }
  return steps;
}

function captureLiveOpenState() {
  const root = $("#chatActiveTurn");
  const toolIds = new Set();
  const stepIdxs = new Set();
  let liveStreamOpen = false;
  if (root) {
    for (const d of $$("details.chat-tool-row[open]", root)) {
      if (d.dataset.toolId) toolIds.add(d.dataset.toolId);
    }
    for (const d of $$("details.is-live-step[open]", root)) {
      if (d.dataset.liveStepIdx !== undefined) stepIdxs.add(Number(d.dataset.liveStepIdx));
    }
    liveStreamOpen = Boolean($("details.chat-step-line.is-live[open]", root));
  }
  return { toolIds, stepIdxs, liveStreamOpen };
}

function renderActiveTurnStepsHtml(steps, openState = null) {
  if (!steps?.length) return "";
  const parts = [];
  for (let si = 0; si < steps.length; si++) {
    const step = steps[si];
    if (step.kind === "tool") {
      parts.push(
        renderChatToolRows(
          [
            {
              id: step.toolCallId || "",
              name: step.name,
              isError: step.isError,
              status: step.isError ? "error" : "ok",
              output: step.output,
              durationMs: step.durationMs,
            },
          ],
          null,
          { liveLabel: true, openIds: openState?.toolIds }
        )
      );
      continue;
    }
    if (step.thinking) {
      parts.push(`
      <details class="chat-step-line is-live-step" data-live-step-idx="${si}" ${openState?.stepIdxs?.has(si) ? "open" : ""}>
        <summary><span class="csl-label">${esc(formatThinkSummary(step.thinking))}</span><span class="csl-chev" aria-hidden="true">›</span></summary>
        <div class="csl-body"><pre class="csl-think-pre">${esc(step.thinking)}</pre></div>
      </details>`);
    }
    if (step.text && step.text.trim()) {
      parts.push(`<div class="chat-live-step-note">${renderMarkdownSafe(step.text, { codeStore: chatCodeBlocks, copyAttr: "data-chat-code-copy" })}</div>`);
    }
    if (step.toolCalls?.length) {
      parts.push(renderChatToolRows(step.toolCalls, chatState.activeTools, { liveLabel: true, openIds: openState?.toolIds }));
    }
    if (step.errorMessage) {
      parts.push(`<div class="msg-error">${esc(step.errorMessage)}</div>`);
    }
  }
  return parts.join("");
}

function buildLiveStreamHtml(committedSteps = [], openState = null) {
  const s = chatState.activeStream;
  if (!s) {
    if (!chatState.isStreaming) return "";
    const hasRunningTool = committedSteps.some(
      (st) =>
        st.kind === "assistant" &&
        (st.toolCalls || []).some((tc) => ((tc.id ? chatState.activeTools.get(tc.id)?.status : null) || tc.status) === "running")
    );
    if (hasRunningTool) return "";
    return `<div class="chat-live-status"><span class="dot loading"></span><span>正在思考下一步…</span></div>`;
  }
  const thinkingParts = [];
  const textParts = [];
  const toolCalls = [];
  for (const b of [...s.blocks.entries()].sort((a, b) => a[0] - b[0]).map((x) => x[1])) {
    if (b.type === "thinking" && b.thinking) thinkingParts.push(b.thinking);
    else if (b.type === "text" && b.text) textParts.push(b.text);
    else if (b.type === "toolCall") {
      const live = b.id ? chatState.activeTools.get(b.id) : null;
      let parsedArgs = {};
      if (b.toolCall?.arguments) parsedArgs = b.toolCall.arguments;
      else if (b.argText) {
        try {
          parsedArgs = JSON.parse(b.argText);
        } catch {
          parsedArgs = { raw: b.argText };
        }
      }
      toolCalls.push(
        live || {
          id: b.id || "",
          name: b.name || "tool",
          args: parsedArgs,
          status: "running",
          output: "",
        }
      );
    }
  }
  const thinkingStr = thinkingParts.join("\n\n");
  const textStr = textParts.join("");
  const thinkHtml = thinkingStr
    ? `<details class="chat-step-line is-live" ${openState?.liveStreamOpen ? "open" : ""}>
         <summary><span class="csl-label">${esc(formatThinkSummary(thinkingStr))}</span><span class="csl-chev" aria-hidden="true">›</span></summary>
         <div class="csl-body"><pre class="csl-think-pre">${esc(thinkingStr)}</pre></div>
       </details>`
    : "";
  const toolsHtml = toolCalls.length
    ? renderChatToolRows(toolCalls, chatState.activeTools, { liveLabel: true, openIds: openState?.toolIds })
    : "";
  const hasRunning = toolCalls.some((tc) => tc.status === "running");
  const bodyHtml = textStr
    ? `<div class="msg-body">${renderMarkdownSafe(textStr, { codeStore: chatCodeBlocks, copyAttr: "data-chat-code-copy", streaming: true })}<span class="chat-live-cursor"></span></div>`
    : !hasRunning
      ? `<div class="chat-live-status"><span class="dot loading"></span><span>${thinkingStr ? "正在整理回复…" : "正在思考与组织回复…"}</span></div>`
      : "";
  return `${thinkHtml}${toolsHtml}${bodyHtml}`;
}

function renderChatLiveTurn() {
  const el = $("#chatLiveTurn");
  if (!el) {
    if (chatState.isStreaming || chatState.activeStream) renderChatFeed();
    return;
  }
  const near = isChatFeedNearBottom();
  const openState = captureLiveOpenState();
  el.innerHTML = buildLiveStreamHtml(getActiveTurnCommittedSteps(), openState);
  if (near) scrollChatToBottom();
}

function refreshActiveTurnDom() {
  if (!$("#chatActiveTurn")) {
    renderChatFeed();
    return;
  }
  const near = isChatFeedNearBottom();
  const openState = captureLiveOpenState();
  const committed = getActiveTurnCommittedSteps();
  const stepsEl = $("#chatActiveSteps");
  if (stepsEl) stepsEl.innerHTML = renderActiveTurnStepsHtml(committed, openState);
  const liveEl = $("#chatLiveTurn");
  if (liveEl) liveEl.innerHTML = buildLiveStreamHtml(committed, openState);
  if (near) scrollChatToBottom();
}

function scheduleChatStreamRender() {
  if (chatStreamRaf) return;
  chatStreamRaf = requestAnimationFrame(() => {
    chatStreamRaf = 0;
    renderChatLiveTurn();
  });
}

function renderChatFeed() {
  const inner = $("#chatFeedInner");
  if (!inner) return;
  const near = isChatFeedNearBottom();
  chatCodeBlocks = [];
  chatTurnCopies = [];

  if (!chatState.messages.length && !chatState.activeStream && !chatState.isStreaming) {
    const cwdLabel = chatState.cwd ? projectShortName(chatState.cwd) : "默认目录";
    const modelLabel = (chatState.selectedModel || "默认模型").split("/").pop();
    inner.innerHTML = `
    <div class="chat-welcome">
      <div class="cw-mark">π</div>
      <h2 class="cw-title">今天想一起做什么？</h2>
      <p class="cw-sub">工作目录 <code>${esc(cwdLabel)}</code> · 模型 <code>${esc(modelLabel)}</code> · 原生同步至会话记录</p>
      <div class="cw-chips">
        <button type="button" class="cw-chip" data-cw-prompt="帮我快速梳理当前工作目录的结构、核心模块和近期改动。">梳理项目结构</button>
        <button type="button" class="cw-chip" data-cw-preset="readonly" data-cw-prompt="请只读分析下面的文档，先回答核心问题并指出逻辑薄弱点：&#10;">只读审校文档</button>
        <button type="button" class="cw-chip" data-cw-prompt="我有一个提示词/方案需要优化，先不要直接生成长篇，先向我追问 3 个最关键的边界条件。">澄清边界再写</button>
        <button type="button" class="cw-chip" data-cw-slash="1">调出 / 技能模板</button>
      </div>
    </div>
    <div id="chatLiveTurn"></div>`;
    renderChatTurnRail([]);
    return;
  }

  const chatTurns = [];
  const blocks = [];
  let pendingTurn = null;
  const flushPendingTurn = () => {
    if (pendingTurn && pendingTurn.length) {
      blocks.push({ kind: "turn", steps: pendingTurn });
      pendingTurn = null;
    }
  };

  for (let i = 0; i < chatState.messages.length; i++) {
    const m = chatState.messages[i];
    if (m.kind === "assistant" || m.kind === "tool") {
      if (!pendingTurn) pendingTurn = [];
      pendingTurn.push(m);
    } else {
      flushPendingTurn();
      blocks.push({ kind: m.kind, msg: m, idx: i });
    }
  }
  flushPendingTurn();

  const isTurnActive = Boolean(chatState.isStreaming || chatState.activeStream);
  let activeTurnSteps = [];
  if (isTurnActive && blocks.length && blocks[blocks.length - 1].kind === "turn") {
    activeTurnSteps = blocks.pop().steps;
  }

  const userBlocks = blocks.filter((b) => b.kind === "user");
  const forkIds = matchForkEntryIds(userBlocks, chatState.forkMessages);
  const canForkNow = Boolean(chatState.running && !chatState.isStreaming);
  let userOrderIdx = 0;

  const msgHtml = blocks
    .map((blk) => {
      if (blk.kind === "event") {
        return `<div class="msg-event"><span>${esc(blk.msg.label)}</span></div>`;
      }
      if (blk.kind === "user") {
        const m = blk.msg;
        const mi = blk.idx;
        const entryId = forkIds[userOrderIdx++] || "";
        const turnNum = chatTurns.length + 1;
        chatTurns.push({
          num: turnNum,
          userText: cleanSnippetText(m.text || "（空消息）", 480) || "（空消息）",
          replyText: "",
          timestamp: typeof m.timestamp === "number" ? new Date(m.timestamp).toISOString() : m.timestamp || "",
        });
        const imgs = m.images?.length
          ? `<div class="chat-user-imgs">${m.images.map((im) => `<img src="data:${esc(im.mimeType)};base64,${im.data}" alt="附图" />`).join("")}</div>`
          : "";
        return `
        <div class="chat-msg chat-msg-user" id="chat-turn-${turnNum}">
          <div class="chat-user-bubble">${imgs}${esc(m.text || "")}</div>
          <div class="chat-msg-meta">
            ${m.timestamp ? `<span>${esc(fmtTime(typeof m.timestamp === "number" ? new Date(m.timestamp).toISOString() : m.timestamp))}</span>` : ""}
            ${entryId && canForkNow ? `<button type="button" class="ghost" data-chat-fork="${esc(entryId)}" data-chat-fork-msg="${mi}" data-chat-fork-turn="${turnNum}" title="使用 pi 原生 fork 回退到此消息之前并重新编辑">回退</button>` : ""}
            <button type="button" class="ghost" data-chat-copy-msg="${mi}">复制</button>
          </div>
        </div>`;
      }

      // Merge consecutive assistant & standalone tool steps into one settled turn
      const steps = blk.steps;
      const bodyParts = [];
      const proseTexts = [];
      let latestModel = "";
      let latestThinking = "";
      let totalDurationMs = 0;
      let totalTokens = 0;
      let asstCount = 0;

      for (const step of steps) {
        if (step.kind === "assistant") {
          asstCount += 1;
          if (step.model) latestModel = step.model;
          if (step.thinkingLevel) latestThinking = step.thinkingLevel;
          if (step.durationMs) totalDurationMs += step.durationMs;
          if (step.usage?.totalTokens) totalTokens += step.usage.totalTokens;
        }
      }

      let lastToolIdx = -1;
      for (let si = steps.length - 1; si >= 0; si--) {
        const s = steps[si];
        if (s.kind === "tool" || (s.kind === "assistant" && s.toolCalls?.length > 0)) {
          lastToolIdx = si;
          break;
        }
      }
      const hasFinalAfterTools =
        lastToolIdx >= 0 &&
        steps.slice(lastToolIdx + 1).some((s) => s.kind === "assistant" && ((s.text && s.text.trim()) || s.errorMessage));

      const pushWorkStep = (buf, step, omitError = false) => {
        if (step.kind === "tool") {
          buf.push({
            type: "tool",
            tc: {
              name: step.name,
              isError: step.isError,
              status: step.isError ? "error" : "ok",
              output: step.output,
              durationMs: step.durationMs,
            },
          });
          return 0;
        }
        if (step.thinking) buf.push({ type: "think", text: step.thinking });
        if (step.text && step.text.trim()) buf.push({ type: "note", text: step.text });
        if (step.toolCalls?.length) {
          for (const tc of step.toolCalls) buf.push({ type: "tool", tc });
        }
        if (step.errorMessage && !omitError) buf.push({ type: "note", text: step.errorMessage });
        return 1;
      };

      let tailStart = 0;
      if (lastToolIdx >= 0) {
        const workItems = [];
        let workAsstCount = 0;
        for (let si = 0; si <= lastToolIdx; si++) {
          const omitErr = si === lastToolIdx && !hasFinalAfterTools;
          workAsstCount += pushWorkStep(workItems, steps[si], omitErr);
        }
        const h = renderActivityDisclosure(workItems, workAsstCount);
        if (h) bodyParts.push(h);
        if (!hasFinalAfterTools && steps[lastToolIdx]?.errorMessage) {
          const errMsg = steps[lastToolIdx].errorMessage;
          proseTexts.push(errMsg);
          bodyParts.push(`<div class="msg-error">${esc(errMsg)}</div>`);
        }
        tailStart = lastToolIdx + 1;
      }

      let activityBuf = [];
      const flushActivity = () => {
        if (!activityBuf.length) return;
        const h = renderActivityDisclosure(activityBuf);
        if (h) bodyParts.push(h);
        activityBuf = [];
      };

      for (let si = tailStart; si < steps.length; si++) {
        const step = steps[si];
        if (step.kind === "tool") {
          activityBuf.push({
            type: "tool",
            tc: {
              name: step.name,
              isError: step.isError,
              status: step.isError ? "error" : "ok",
              output: step.output,
              durationMs: step.durationMs,
            },
          });
          continue;
        }

        if (step.thinking) activityBuf.push({ type: "think", text: step.thinking });

        if (step.text && step.text.trim()) {
          flushActivity();
          if (chatTurns.length && !chatTurns[chatTurns.length - 1].replyText) {
            chatTurns[chatTurns.length - 1].replyText = cleanSnippetText(step.text, 48);
          }
          proseTexts.push(step.text);
          bodyParts.push(`<div class="msg-body">${renderMarkdownSafe(step.text, { codeStore: chatCodeBlocks, copyAttr: "data-chat-code-copy" })}</div>`);
        }

        if (step.toolCalls?.length) {
          for (const tc of step.toolCalls) activityBuf.push({ type: "tool", tc });
        }

        if (step.errorMessage) {
          flushActivity();
          if (chatTurns.length && !chatTurns[chatTurns.length - 1].replyText) {
            chatTurns[chatTurns.length - 1].replyText = cleanSnippetText(step.errorMessage, 48);
          }
          if (!proseTexts.length) proseTexts.push(step.errorMessage);
          bodyParts.push(`<div class="msg-error">${esc(step.errorMessage)}</div>`);
        }
      }
      flushActivity();

      const fullTurnText = proseTexts.join("\n\n").trim();
      const copyIdx = fullTurnText ? chatTurnCopies.push(fullTurnText) - 1 : -1;
      const metaBits = [
        latestModel ? latestModel.split("/").pop() : "",
        latestThinking || "",
        asstCount > 1 ? `${asstCount} 步` : "",
        totalDurationMs ? `${(totalDurationMs / 1000).toFixed(1)}s` : "",
        totalTokens ? `${fmtNum(totalTokens)} tok` : "",
      ].filter(Boolean);

      return `
      <div class="chat-msg chat-msg-assistant">
        ${bodyParts.join("")}
        ${
          copyIdx >= 0 || metaBits.length
            ? `<div class="chat-msg-footer">
                 ${copyIdx >= 0 ? `<button type="button" class="ghost" data-chat-copy-turn="${copyIdx}">复制回答</button>` : ""}
                 ${metaBits.length ? `<span class="chat-turn-meta" title="${esc(latestModel)}">${esc(metaBits.join(" · "))}</span>` : ""}
               </div>`
            : ""
        }
      </div>`;
    })
    .join("");

  const activeHtml = isTurnActive
    ? `<div class="chat-msg chat-msg-assistant is-live" id="chatActiveTurn">
         <div class="chat-live-timeline" id="chatActiveSteps">${renderActiveTurnStepsHtml(activeTurnSteps)}</div>
         <div id="chatLiveTurn">${buildLiveStreamHtml(activeTurnSteps)}</div>
       </div>`
    : `<div id="chatLiveTurn"></div>`;

  inner.innerHTML = `${msgHtml}${activeHtml}`;
  renderChatTurnRail(chatTurns);
  renderMermaidIn(inner);
  if (near) scrollChatToBottom();
}

let chatTurns = [];

function hideChatTurnPop() {
  const pop = $("#chatTurnPop");
  if (!pop) return;
  pop.classList.remove("visible");
  pop.setAttribute("aria-hidden", "true");
}

function setActiveChatTick(num) {
  $$("#chatTurnRail .turn-tick").forEach((el) => {
    el.classList.toggle("is-active", Number(el.dataset.turnNum) === num);
  });
}

function updateChatActiveTurn() {
  const feed = $("#chatFeed");
  if (!feed || !chatTurns.length) return;
  const useWindow = window.innerWidth <= 980;
  const baseTop = useWindow ? 0 : feed.getBoundingClientRect().top;
  if (!useWindow && feed.scrollTop + feed.clientHeight >= feed.scrollHeight - 24) {
    setActiveChatTick(chatTurns[chatTurns.length - 1].num);
    return;
  }
  let activeNum = chatTurns[0].num;
  for (const t of chatTurns) {
    const el = $(`#chat-turn-${t.num}`);
    if (!el) continue;
    if (el.getBoundingClientRect().top - baseTop <= 84) activeNum = t.num;
    else break;
  }
  setActiveChatTick(activeNum);
}

function renderChatTurnRail(turns) {
  chatTurns = turns;
  const rail = $("#chatTurnRail");
  if (!rail) return;
  hideChatTurnPop();
  if (!turns.length) {
    rail.style.display = "none";
    rail.innerHTML = "";
    return;
  }
  rail.style.display = "";
  rail.innerHTML = turns
    .map((t) => `<button type="button" class="turn-tick" data-turn-num="${t.num}" aria-label="跳转到第 ${t.num} 轮提问"><span class="turn-tick-bar"></span></button>`)
    .join("");
  updateChatActiveTurn();
}

(function initChatTurnRailEvents() {
  const rail = $("#chatTurnRail");
  const pop = $("#chatTurnPop");
  const feed = $("#chatFeed");
  if (!rail || !pop || !feed) return;
  let raf = false;
  const onScroll = () => {
    if (!rail.matches(":hover")) hideChatTurnPop();
    if (raf) return;
    raf = true;
    requestAnimationFrame(() => {
      raf = false;
      updateChatActiveTurn();
    });
  };
  feed.addEventListener("scroll", onScroll, { passive: true });
  window.addEventListener("scroll", onScroll, { passive: true });
  const show = (tick) => {
    const turn = chatTurns.find((t) => t.num === Number(tick.dataset.turnNum));
    if (!turn) return;
    const clock = fmtShortDateTime(turn.timestamp);
    pop.innerHTML = `
      <div class="tp-meta"><span>#${turn.num}</span>${clock ? `<span>${esc(clock)}</span>` : ""}</div>
      <div class="tp-user">${esc(turn.userText)}</div>
      ${turn.replyText ? `<div class="tp-reply">${esc(turn.replyText)}</div>` : ""}`;
    pop.classList.add("visible");
    pop.setAttribute("aria-hidden", "false");
    const r = tick.getBoundingClientRect();
    const w = pop.offsetWidth || 340;
    const h = pop.offsetHeight || 110;
    pop.style.left = `${Math.max(12, r.left - w - 12)}px`;
    pop.style.top = `${Math.min(window.innerHeight - h - 12, Math.max(12, r.top + r.height / 2 - h / 2))}px`;
  };
  rail.addEventListener("mouseover", (e) => {
    const t = e.target.closest(".turn-tick");
    if (t) show(t);
  });
  rail.addEventListener("focusin", (e) => {
    const t = e.target.closest(".turn-tick");
    if (t) show(t);
  });
  rail.addEventListener("mouseleave", hideChatTurnPop);
  rail.addEventListener("focusout", (e) => {
    if (!rail.contains(e.relatedTarget)) hideChatTurnPop();
  });
  rail.addEventListener("click", (e) => {
    const t = e.target.closest(".turn-tick");
    if (!t) return;
    const num = Number(t.dataset.turnNum);
    const el = $(`#chat-turn-${num}`);
    if (!el) return;
    if (window.innerWidth <= 980) {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    } else {
      const delta = el.getBoundingClientRect().top - feed.getBoundingClientRect().top;
      feed.scrollTo({ top: Math.max(0, feed.scrollTop + delta - 12), behavior: "smooth" });
    }
    setActiveChatTick(num);
    hideChatTurnPop();
  });
})();

function syncCommittedToolStatus(toolCallId, patch) {
  if (!toolCallId) return;
  for (let i = chatState.messages.length - 1; i >= 0; i--) {
    const m = chatState.messages[i];
    if (m.kind === "assistant" && m.toolCalls?.some((tc) => tc.id === toolCallId)) {
      const tc = m.toolCalls.find((x) => x.id === toolCallId);
      Object.assign(tc, patch);
      return;
    }
    if (m.kind !== "assistant" && m.kind !== "tool") break;
  }
}

function handleChatRpcEvent(msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "agent_start") {
    lastChatSnapSig = "";
    chatState.isStreaming = true;
    chatState.retryNote = "";
    updateChatStatusUI();
    renderChatFeed();
    return;
  }
  if (msg.type === "message_start" && msg.message) {
    lastChatSnapSig = "";
    if (msg.message.role === "user") {
      const [norm] = normalizeAgentMessages([msg.message]);
      if (norm) chatState.messages.push(norm);
      renderChatFeed();
      scrollChatToBottom();
    } else if (msg.message.role === "assistant") {
      chatState.activeStream = {
        provider: msg.message.provider || "",
        model: msg.message.provider && msg.message.model ? `${msg.message.provider}/${msg.message.model}` : msg.message.model || "",
        blocks: new Map(),
      };
      if (!$("#chatActiveTurn")) renderChatFeed();
      else scheduleChatStreamRender();
    }
    return;
  }
  if (msg.type === "message_update" && msg.assistantMessageEvent) {
    const ev = msg.assistantMessageEvent;
    if (!chatState.activeStream) {
      chatState.activeStream = { provider: "", model: chatState.selectedModel || "", blocks: new Map() };
      if (!$("#chatActiveTurn")) renderChatFeed();
    }
    const idx = Number(ev.contentIndex) || 0;
    const blocks = chatState.activeStream.blocks;
    if (ev.type === "text_start") {
      blocks.set(idx, { type: "text", text: "" });
    } else if (ev.type === "text_delta") {
      const b = blocks.get(idx) || { type: "text", text: "" };
      b.text += ev.delta || "";
      blocks.set(idx, b);
    } else if (ev.type === "text_end") {
      blocks.set(idx, { type: "text", text: ev.content ?? blocks.get(idx)?.text ?? "" });
    } else if (ev.type === "thinking_start") {
      blocks.set(idx, { type: "thinking", thinking: "" });
    } else if (ev.type === "thinking_delta") {
      const b = blocks.get(idx) || { type: "thinking", thinking: "" };
      b.thinking += ev.delta || "";
      blocks.set(idx, b);
    } else if (ev.type === "thinking_end") {
      blocks.set(idx, { type: "thinking", thinking: ev.content ?? blocks.get(idx)?.thinking ?? "" });
    } else if (ev.type === "toolcall_start") {
      blocks.set(idx, { type: "toolCall", id: ev.id || "", name: ev.toolName || "tool", argText: "", toolCall: null });
    } else if (ev.type === "toolcall_delta") {
      const b = blocks.get(idx) || { type: "toolCall", id: "", name: "tool", argText: "", toolCall: null };
      b.argText += ev.delta || "";
      blocks.set(idx, b);
    } else if (ev.type === "toolcall_end") {
      blocks.set(idx, {
        type: "toolCall",
        id: ev.toolCall?.id || blocks.get(idx)?.id || "",
        name: ev.toolCall?.name || blocks.get(idx)?.name || "tool",
        argText: "",
        toolCall: ev.toolCall || null,
      });
    }
    scheduleChatStreamRender();
    return;
  }
  if (msg.type === "tool_execution_start") {
    const patch = {
      id: msg.toolCallId,
      name: msg.toolName || "tool",
      args: msg.args ?? {},
      status: "running",
      output: "",
    };
    chatState.activeTools.set(msg.toolCallId, patch);
    syncCommittedToolStatus(msg.toolCallId, patch);
    refreshActiveTurnDom();
    return;
  }
  if (msg.type === "tool_execution_update") {
    const cur = chatState.activeTools.get(msg.toolCallId) || { id: msg.toolCallId, name: msg.toolName || "tool", args: msg.args ?? {}, status: "running", output: "" };
    cur.output = extractToolResultText(msg.partialResult);
    chatState.activeTools.set(msg.toolCallId, cur);
    syncCommittedToolStatus(msg.toolCallId, cur);
    refreshActiveTurnDom();
    return;
  }
  if (msg.type === "tool_execution_end") {
    const cur = chatState.activeTools.get(msg.toolCallId) || { id: msg.toolCallId, name: msg.toolName || "tool", args: {}, output: "" };
    cur.status = msg.isError ? "error" : "ok";
    cur.isError = !!msg.isError;
    cur.output = extractToolResultText(msg.result);
    cur.durationMs = Number(msg.durationMs) || 0;
    chatState.activeTools.set(msg.toolCallId, cur);
    syncCommittedToolStatus(msg.toolCallId, cur);
    refreshActiveTurnDom();
    return;
  }
  if (msg.type === "message_end" && msg.message) {
    lastChatSnapSig = "";
    if (msg.message.role === "assistant") {
      chatState.activeStream = null;
      const [norm] = normalizeAgentMessages([msg.message]);
      if (norm) {
        for (const tc of norm.toolCalls || []) {
          const live = tc.id ? chatState.activeTools.get(tc.id) : null;
          if (live) Object.assign(tc, live);
        }
        chatState.messages.push(norm);
      }
      if ($("#chatActiveTurn")) refreshActiveTurnDom();
      else renderChatFeed();
    } else if (msg.message.role === "toolResult") {
      const output = extractToolResultText(msg.message);
      const id = msg.message.toolCallId;
      for (let i = chatState.messages.length - 1; i >= 0; i--) {
        const m = chatState.messages[i];
        if (m.kind === "assistant" && m.toolCalls?.some((tc) => tc.id === id)) {
          const tc = m.toolCalls.find((x) => x.id === id);
          tc.status = msg.message.isError ? "error" : "ok";
          tc.isError = !!msg.message.isError;
          tc.output = output;
          tc.durationMs = Number(msg.message.durationMs) || tc.durationMs || 0;
          break;
        }
      }
      if ($("#chatActiveTurn")) refreshActiveTurnDom();
      else renderChatFeed();
    }
    return;
  }
  if (msg.type === "agent_settled") {
    lastChatSnapSig = "";
    chatState.isStreaming = false;
    chatState.activeStream = null;
    chatState.retryNote = "";
    chatState.activeTools.clear();
    updateChatStatusUI();
    renderChatFeed();
    loadSessions({ silent: true });
    refreshChatStatus(true);
    return;
  }
  if (msg.type === "queue_update") {
    chatState.queue = {
      steering: Array.isArray(msg.steering) ? msg.steering : [],
      followUp: Array.isArray(msg.followUp) ? msg.followUp : [],
    };
    renderChatQueueBar();
    return;
  }
  if (msg.type === "thinking_level_changed") {
    chatState.thinkingLevel = msg.level || "";
    syncChatSelectors();
    return;
  }
  if (msg.type === "session_info_changed") {
    chatState.sessionName = typeof msg.name === "string" ? msg.name : "";
    updateChatTopBar();
    loadSessions({ silent: true });
    return;
  }
  if (msg.type === "compaction_start") {
    chatState.isCompacting = true;
    updateChatStatusUI();
    return;
  }
  if (msg.type === "compaction_end") {
    chatState.isCompacting = false;
    updateChatStatusUI();
    if (msg.errorMessage) toast(`压缩失败：${msg.errorMessage}`, true);
    else if (!msg.aborted) {
      toast("上下文压缩完成");
      refreshChatStatus(true);
    }
    return;
  }
  if (msg.type === "auto_retry_start") {
    chatState.retryNote = `重试 ${msg.attempt}/${msg.maxAttempts}…`;
    updateChatStatusUI();
    return;
  }
  if (msg.type === "auto_retry_end") {
    chatState.retryNote = "";
    updateChatStatusUI();
    return;
  }
  if (msg.type === "extension_ui_request") {
    if (["select", "confirm", "input", "editor"].includes(msg.method) && msg.id) {
      chatState.pendingUi = [...chatState.pendingUi.filter((x) => x.id !== msg.id), msg];
      renderChatExtUi();
    } else if (msg.method === "notify" && msg.message) {
      toast(msg.message, msg.notifyType === "error");
    }
  }
}

async function refreshChatStatus(syncMessages = false) {
  try {
    const snap = await api("GET", "/api/chat/status");
    if (!syncMessages && chatState.activeStream) {
      delete snap.messages;
    }
    applyChatSnapshot(snap);
  } catch {}
}

function updateChatTopBar() {
  const titleBtn = $("#chatTitleBtn");
  const cwdBadge = $("#chatCwdBadge");
  if (titleBtn) {
    const meta = chatState.sessionRel
      ? (sessionsData?.sessions || []).find((x) => x.file === chatState.sessionRel)
      : null;
    const raw = chatState.sessionName || meta?.title || (chatState.messages.find((m) => m.kind === "user")?.text || "").slice(0, 48) || "新对话";
    const card = formatCardTitle(raw);
    const display = card.fileTag && card.text !== card.fileTag ? `${card.fileTag} · ${card.text}` : card.text;
    const textEl = $("#chatTitleText") || titleBtn;
    textEl.textContent = display;
    titleBtn.title = `${raw}${raw ? "\n" : ""}点击重命名当前对话标题`;
    titleBtn.disabled = !chatState.sessionRel && !chatState.running;
  }
  if (cwdBadge) {
    const cwd = chatState.cwd || state?.homeDir || "";
    cwdBadge.hidden = !cwd;
    cwdBadge.innerHTML = cwd
      ? `${FOLDER_ICON_SVG}<span class="chat-cwd-badge-text">${esc(projectShortName(cwd))}</span>`
      : "";
    cwdBadge.title = cwd ? `${cwd}\n点击打开文件管理器切换工作目录` : "选择工作目录";
  }
}

function updateChatStatusUI() {
  const pill = $("#chatStatusPill");
  if (pill) {
    if (chatState.retryNote) {
      pill.style.display = "inline-flex";
      pill.className = "chat-status-pill is-warn";
      pill.innerHTML = `<span class="dot loading"></span><span>${esc(chatState.retryNote)}</span>`;
    } else if (chatState.isCompacting) {
      pill.style.display = "inline-flex";
      pill.className = "chat-status-pill is-warn";
      pill.innerHTML = `<span class="dot loading"></span><span>压缩中…</span>`;
    } else if (chatState.isStreaming) {
      pill.style.display = "inline-flex";
      pill.className = "chat-status-pill is-streaming";
      pill.innerHTML = `<span class="dot loading"></span><span>生成中</span>`;
    } else if (chatState.running) {
      pill.style.display = "inline-flex";
      pill.className = "chat-status-pill is-ok";
      pill.innerHTML = `<span class="dot ok"></span><span>就绪</span>`;
    } else {
      pill.style.display = "none";
      pill.textContent = "";
    }
  }
  const abortBtn = $("#chatAbortBtn");
  const modeSel = $("#chatStreamMode");
  const sendBtn = $("#chatSendBtn");
  if (abortBtn) abortBtn.style.display = chatState.isStreaming ? "inline-flex" : "none";
  if (modeSel) modeSel.style.display = chatState.isStreaming ? "inline-block" : "none";
  if (sendBtn) {
    const label = chatState.isStreaming ? "排队发送" : "发送消息 (Enter)";
    sendBtn.title = label;
    sendBtn.setAttribute("aria-label", label);
  }
  updateChatTopBar();
}

function renderChatQueueBar() {
  const bar = $("#chatQueueBar");
  if (!bar) return;
  const items = [
    ...(chatState.queue.steering || []).map((t) => `[插话] ${t}`),
    ...(chatState.queue.followUp || []).map((t) => `[排队] ${t}`),
  ];
  if (!items.length) {
    bar.style.display = "none";
    bar.innerHTML = "";
    return;
  }
  bar.style.display = "flex";
  bar.innerHTML = `<span>待发送队列 (${items.length})：${esc(items[0].slice(0, 60))}</span>`;
}

function renderChatAttachStrip() {
  const strip = $("#chatAttachStrip");
  if (!strip) return;
  if (!chatState.pendingImages.length) {
    strip.style.display = "none";
    strip.innerHTML = "";
    return;
  }
  strip.style.display = "flex";
  strip.innerHTML = chatState.pendingImages
    .map(
      (im, i) => `
    <div class="chat-attach-thumb">
      <img src="data:${esc(im.mimeType)};base64,${im.data}" alt="待发送图片" />
      <button type="button" data-chat-img-del="${i}" aria-label="移除图片">✕</button>
    </div>`
    )
    .join("");
}

function renderChatExtUi() {
  const box = $("#chatExtUi");
  if (!box) return;
  const req = chatState.pendingUi[0];
  if (!req) {
    box.style.display = "none";
    box.innerHTML = "";
    return;
  }
  box.style.display = "flex";
  let ctrlHtml = "";
  if (req.method === "confirm") {
    ctrlHtml = `
      <div class="actions right">
        <button type="button" data-ext-cancel="${esc(req.id)}">拒绝</button>
        <button type="button" class="primary" data-ext-confirm="${esc(req.id)}">确认允许</button>
      </div>`;
  } else if (req.method === "select") {
    ctrlHtml = `
      <div class="actions">
        ${(req.options || [])
          .map((opt, i) => `<button type="button" class="${i === 0 ? "primary" : ""}" data-ext-opt="${esc(req.id)}" data-ext-val="${esc(opt)}">${esc(opt)}</button>`)
          .join("")}
        <button type="button" class="ghost" data-ext-cancel="${esc(req.id)}">取消</button>
      </div>`;
  } else {
    const isEditor = req.method === "editor";
    ctrlHtml = `
      ${isEditor ? `<textarea id="chatExtInput" rows="4">${esc(req.prefill || "")}</textarea>` : `<input id="chatExtInput" placeholder="${esc(req.placeholder || "")}" value="${esc(req.prefill || "")}" />`}
      <div class="actions right">
        <button type="button" data-ext-cancel="${esc(req.id)}">取消</button>
        <button type="button" class="primary" data-ext-submit="${esc(req.id)}">提交</button>
      </div>`;
  }
  box.innerHTML = `
    <div class="chat-ext-ui-title">${esc(req.title || "Pi 扩展请求确认")}</div>
    ${req.message ? `<div class="chat-ext-ui-msg">${esc(req.message)}</div>` : ""}
    ${ctrlHtml}`;
}

function renderChatCwdSelect() {
  const sel = $("#chatCwdSelect");
  const railProj = $("#chatRailProject");
  const pinned = state?.consolePrefs?.pinnedProjects || [];
  const projects = sessionsData?.projects || [];
  if (!chatState.cwd) {
    chatState.cwd = pinned[0] || projects[0]?.cwd || state?.homeDir || "";
  }
  if (sel) {
    const opts = [];
    const seen = new Set();
    const pushOpt = (cwd, label) => {
      if (!cwd) return;
      const k = pathNormKey(cwd);
      if (seen.has(k)) return;
      seen.add(k);
      opts.push({ cwd, label });
    };
    if (chatState.cwd) pushOpt(chatState.cwd, projectShortName(chatState.cwd));
    for (const p of pinned) pushOpt(p, `★ ${projectShortName(p)}`);
    for (const pr of projects) pushOpt(pr.cwd, pr.name);
    if (state?.homeDir) pushOpt(state.homeDir, "~ (主目录)");
    sel.innerHTML =
      opts.map((o) => `<option value="${esc(o.cwd)}">${esc(o.label)}</option>`).join("") +
      `<option value="__custom__">选择其他目录…</option>`;
    sel.value = chatState.cwd;
  }
  if (railProj) {
    const prev = railProj.value;
    railProj.innerHTML =
      `<option value="">全部项目 (${sessionsData?.summary?.totalSessions ?? projects.length})</option>` +
      projects.map((p) => `<option value="${esc(p.key)}">${esc(p.name)} (${p.sessionCount})</option>`).join("");
    if (prev && projects.some((p) => p.key === prev)) railProj.value = prev;
  }
}

function syncChatSelectors() {
  renderChatCwdSelect();
  const mSel = $("#chatModelSelect");
  const tSel = $("#chatThinkingSelect");
  const toolsSel = $("#chatToolsSelect");
  if (!mSel || !tSel) return;

  const s = state?.settings || {};
  const defModel = s.defaultProvider && s.defaultModel ? `${s.defaultProvider}/${s.defaultModel}` : "";
  if (!chatState.selectedModel) chatState.selectedModel = defModel;

  const all = getAllConfiguredModels();
  const curM = chatState.selectedModel;
  const hasCur = !curM || all.some((x) => x.value === curM);
  mSel.innerHTML =
    `<option value="">跟随默认${defModel ? ` (${esc(defModel)})` : ""}</option>` +
    all.map((x) => `<option value="${esc(x.value)}">${esc(x.value)}</option>`).join("") +
    (!hasCur ? `<option value="${esc(curM)}">${esc(curM)}</option>` : "");
  mSel.value = curM || "";

  let modelObj = null;
  const lookup = curM || defModel;
  if (lookup && lookup.includes("/")) {
    const slash = lookup.indexOf("/");
    const p = lookup.slice(0, slash);
    const id = lookup.slice(slash + 1);
    modelObj = (working.models || state?.models?.providers)?.[p]?.models?.find((m) => m.id === id) || null;
  }
  const avail = modelObj ? supportedThinkingLevels(modelObj) : THINKING_LEVELS;
  const curT = chatState.thinkingLevel || String(s.defaultThinkingLevel || "");
  const effectiveT = curT && modelObj && !avail.includes(curT) ? clampThinkingLevel(modelObj, curT) : curT;
  tSel.innerHTML = `<option value="">思考：自动</option>` + avail.map((l) => `<option value="${l}">${l}</option>`).join("");
  tSel.value = effectiveT && avail.includes(effectiveT) ? effectiveT : "";

  if (toolsSel) toolsSel.value = chatState.toolPreset || "default";
  updateChatTopBar();
}

const collapsedRailProjects = new Set();
const expandedRailProjects = new Set();

function renderChatRailItemHtml(item) {
  const active = chatState.sessionRel && item.file === chatState.sessionRel;
  const card = formatCardTitle(item.title);
  const display = card.fileTag && card.text !== card.fileTag ? `${card.fileTag} · ${card.text}` : card.text;
  const modelShort = item.models?.length ? item.models[item.models.length - 1].split("/").pop() : "";
  const tip = [item.title, item.projectName, modelShort, fmtRelTime(item.updatedAt)].filter(Boolean).join(" · ");
  return `
  <div class="chat-rail-item ${active ? "active" : ""}" role="button" tabindex="0" data-chat-open-session="${esc(item.file)}" data-chat-open-cwd="${esc(item.cwd)}" title="${esc(tip)}">
    <span class="cri-title">${esc(display)}</span>
    <span class="cri-actions">
      <button type="button" class="ghost" data-chat-rename="${esc(item.file)}" title="重命名">改名</button>
    </span>
  </div>`;
}

function renderChatRail() {
  const listEl = $("#chatRailList");
  if (!listEl) return;
  let rows = sessionsData?.sessions || [];
  if (chatState.railProject) rows = rows.filter((s) => s.projectKey === chatState.railProject);
  const q = chatState.railQuery.trim().toLowerCase();
  if (q) {
    rows = rows.filter(
      (s) =>
        String(s.title || "").toLowerCase().includes(q) ||
        String(s.projectName || "").toLowerCase().includes(q) ||
        String(s.preview || "").toLowerCase().includes(q)
    );
  }
  if (!rows.length) {
    listEl.innerHTML = `<div class="empty">${sessionsLoaded ? "没有匹配的历史对话" : "加载中…"}</div>`;
    return;
  }

  const showGrouped = !q && !chatState.railProject;
  if (!showGrouped) {
    listEl.innerHTML = rows.slice(0, 60).map(renderChatRailItemHtml).join("");
    return;
  }

  const groups = new Map();
  for (const s of rows.slice(0, 100)) {
    const key = s.projectKey || s.projectName || "other";
    if (!groups.has(key)) groups.set(key, { key, name: s.projectName || "其他目录", items: [] });
    groups.get(key).items.push(s);
  }

  const parts = [];
  for (const g of groups.values()) {
    const collapsed = collapsedRailProjects.has(g.key);
    const expanded = expandedRailProjects.has(g.key);
    const visible = collapsed ? [] : expanded ? g.items : g.items.slice(0, 5);
    const restCount = g.items.length - visible.length;
    parts.push(`
      <div class="cri-group">
        <button type="button" class="cri-folder-head ${collapsed ? "is-collapsed" : ""}" data-cri-folder="${esc(g.key)}" aria-expanded="${!collapsed}">
          <svg viewBox="0 0 16 16" width="13.5" height="13.5" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.8l1.2 1.5h5A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z"/></svg>
          <span class="cri-folder-name">${esc(g.name)}</span>
        </button>
        ${collapsed ? "" : visible.map(renderChatRailItemHtml).join("")}
        ${!collapsed && restCount > 0 && !expanded ? `<button type="button" class="cri-more-btn" data-cri-more="${esc(g.key)}">展开其余 ${restCount} 条</button>` : ""}
      </div>`);
  }
  listEl.innerHTML = parts.join("");
}

async function initChatWorkbench() {
  if (!chatState.inited) {
    chatState.inited = true;
    ensureChatSse();
    syncChatSelectors();
    renderChatFeed();
    refreshChatStatus(true);
  } else {
    syncChatSelectors();
    renderChatRail();
  }
  if (!sessionsLoaded) loadSessions({ silent: true });
}

async function openSessionInChat(file, cwd) {
  lastChatSnapSig = "";
  showTab("chat");
  initChatWorkbench();
  try {
    const snap = await api("POST", "/api/chat/open", {
      sessionFile: file,
      cwd: cwd || undefined,
      toolPreset: $("#chatToolsSelect")?.value || chatState.toolPreset || "default",
    });
    applyChatSnapshot(snap);
    $("#chatInput")?.focus();
  } catch (err) {
    toast(err.message, true);
  }
}

async function startNewChatSession() {
  lastChatSnapSig = "";
  $("#appSidebar")?.classList.remove("mobile-chats-open");
  showTab("chat");
  initChatWorkbench();
  const cwd = $("#chatCwdSelect")?.value;
  chatState.messages = [];
  chatState.activeStream = null;
  chatState.activeTools.clear();
  chatState.forkMessages = [];
  chatState.sessionFile = "";
  chatState.sessionRel = "";
  chatState.sessionName = "";
  if (chatState.running) {
    try {
      const snap = await api("POST", "/api/chat/open", {
        newSession: true,
        cwd: cwd && cwd !== "__custom__" ? cwd : chatState.cwd,
        model: $("#chatModelSelect")?.value || undefined,
        thinking: $("#chatThinkingSelect")?.value || undefined,
        toolPreset: $("#chatToolsSelect")?.value || chatState.toolPreset || "default",
      });
      applyChatSnapshot(snap);
    } catch (err) {
      toast(err.message, true);
    }
  } else {
    updateChatTopBar();
    renderChatRail();
    renderChatFeed();
  }
  $("#chatInput")?.focus();
}

async function rewindToMessage(entryId, fallbackText = "", turnNum = 0) {
  if (!entryId) return;
  if (!chatState.running) return toast("当前没有运行中的对话进程", true);
  if (chatState.isStreaming) return toast("生成中无法回退，请先停止当前生成", true);
  const ok = await uiConfirm(
    `回退到${turnNum ? `第 ${turnNum} 轮提问` : "该消息"}之前？\n\n将使用 pi 原生 fork 创建分支会话（原会话记录完整保留），并把原消息填回输入框供修改重发。`,
    { okText: "回退并编辑" }
  );
  if (!ok) return;
  try {
    const res = await api("POST", "/api/chat/config", { forkEntryId: entryId });
    if (res.fork?.cancelled) {
      toast("回退操作被扩展取消", true);
      return;
    }
    chatState.activeStream = null;
    chatState.activeTools.clear();
    lastChatSnapSig = "";
    applyChatSnapshot(res);
    loadSessions({ silent: true });
    const ta = $("#chatInput");
    if (ta) {
      const restoredText = typeof res.fork?.text === "string" && res.fork.text ? res.fork.text : fallbackText;
      ta.value = restoredText;
      autoSizeChatInput();
      renderChatSlashMenu();
      ta.focus();
      try {
        ta.setSelectionRange(ta.value.length, ta.value.length);
      } catch {}
    }
    toast("已回退到该消息之前，可修改后重新发送（原记录已保留）");
  } catch (err) {
    toast(err.message, true);
  }
}

function openChatForkDialog() {
  const dlg = $("#chatForkDialog");
  const list = $("#chatForkList");
  if (!dlg || !list) return;
  const rows = Array.isArray(chatState.forkMessages) ? chatState.forkMessages : [];
  if (!rows.length) {
    list.innerHTML = `<div class="empty">当前会话暂无可回退的用户提问。</div>`;
  } else {
    list.innerHTML = rows
      .map(
        (item, idx) => `
      <button type="button" class="fork-item" data-fork-pick="${esc(item.entryId)}" data-fork-idx="${idx}">
        <span class="fork-item-num">#${idx + 1}</span>
        <span class="fork-item-text">${esc(cleanSnippetText(item.text || "（空消息）", 240) || "（空消息）")}</span>
        <span class="tag">回退到此之前</span>
      </button>`
      )
      .join("");
  }
  dlg.showModal();
}

const BUILTIN_CHAT_COMMANDS = [
  {
    name: "rewind",
    desc: "使用 pi 原生 fork 回退到历史提问之前并重新编辑",
    tag: "对话",
    acceptsArg: false,
    aliases: ["fork", "tree"],
    keywords: "rewind fork tree 回退 撤回 重发 分支 树",
  },
  {
    name: "rename",
    desc: "重命名当前对话标题（支持 /rename 新标题）",
    tag: "对话",
    acceptsArg: true,
    aliases: ["name"],
    keywords: "rename name 重命名 改名 标题",
  },
  {
    name: "compact",
    desc: "压缩当前会话上下文（支持附加说明）",
    tag: "对话",
    acceptsArg: true,
    aliases: [],
    keywords: "compact 压缩 上下文",
  },
  {
    name: "clone",
    desc: "克隆当前对话到新会话",
    tag: "对话",
    acceptsArg: false,
    aliases: [],
    keywords: "clone 克隆 复制对话",
  },
  {
    name: "terminal",
    desc: "用 pi --session 转到外部终端继续",
    tag: "对话",
    acceptsArg: false,
    aliases: ["term"],
    keywords: "terminal term 终端 外部终端",
  },
  {
    name: "stop",
    desc: "停止后台 pi 进程（保留对话记录）",
    tag: "进程",
    acceptsArg: false,
    danger: true,
    aliases: [],
    keywords: "stop 停止 关闭 进程",
  },
  {
    name: "new",
    desc: "开启新对话",
    tag: "对话",
    acceptsArg: false,
    aliases: [],
    keywords: "new 新建 新对话",
  },
];

function resolveBuiltinSlashName(rawName) {
  const q = String(rawName || "").trim().toLowerCase();
  if (!q) return "";
  for (const c of BUILTIN_CHAT_COMMANDS) {
    if (c.name === q || (Array.isArray(c.aliases) && c.aliases.includes(q))) return c.name;
  }
  return "";
}

function getBuiltinCommandState(name) {
  if (name === "rewind") {
    if (chatState.isStreaming) return { enabled: false, reason: "生成中无法回退" };
    if (!chatState.running || !(chatState.forkMessages || []).length) {
      return { enabled: false, reason: "当前会话暂无可回退的用户消息" };
    }
    return { enabled: true, reason: "" };
  }
  if (name === "rename") {
    return chatState.sessionRel || chatState.running
      ? { enabled: true, reason: "" }
      : { enabled: false, reason: "请先打开或开始一个对话" };
  }
  if (name === "compact") {
    if (chatState.isCompacting) return { enabled: false, reason: "上下文正在压缩中" };
    if (chatState.isStreaming) return { enabled: false, reason: "生成中无法压缩上下文" };
    if (!chatState.running) return { enabled: false, reason: "后台 pi 进程尚未启动" };
    return { enabled: true, reason: "" };
  }
  if (name === "clone") {
    if (chatState.isStreaming) return { enabled: false, reason: "生成中无法克隆" };
    if (!chatState.running || !chatState.sessionFile) return { enabled: false, reason: "请先发送消息建立会话后再克隆" };
    return { enabled: true, reason: "" };
  }
  if (name === "terminal") {
    return chatState.sessionRel
      ? { enabled: true, reason: "" }
      : { enabled: false, reason: "当前会话尚未落盘，请先发一条消息" };
  }
  if (name === "stop") {
    return chatState.running
      ? { enabled: true, reason: "" }
      : { enabled: false, reason: "后台 pi 进程未运行" };
  }
  return { enabled: true, reason: "" };
}

async function runBuiltinSlashCommand(rawName, arg = "") {
  const name = resolveBuiltinSlashName(rawName);
  if (!name) return false;
  const cmdState = getBuiltinCommandState(name);
  if (!cmdState.enabled) {
    toast(cmdState.reason || "当前不可执行该命令", true);
    return true;
  }
  const trimmedArg = String(arg || "").replace(/[\r\n]+/g, " ").trim();
  try {
    if (name === "rewind") {
      openChatForkDialog();
      return true;
    }
    if (name === "rename") {
      if (trimmedArg) {
        if (chatState.sessionRel) {
          await applySessionRename(chatState.sessionRel, trimmedArg);
          if (chatState.running) {
            api("POST", "/api/chat/config", { name: trimmedArg }).then(applyChatSnapshot).catch(() => {});
          }
        } else if (chatState.running) {
          const snap = await api("POST", "/api/chat/config", { name: trimmedArg });
          applyChatSnapshot(snap);
          toast("对话标题已更新");
        }
      } else {
        renameCurrentChatTitle();
      }
      return true;
    }
    if (name === "compact") {
      await api("POST", "/api/chat/config", {
        compact: true,
        ...(trimmedArg ? { customInstructions: trimmedArg } : {}),
      });
      toast("上下文已压缩");
      return true;
    }
    if (name === "clone") {
      await api("POST", "/api/chat/config", { clone: true });
      loadSessions({ silent: true });
      toast("已克隆为新会话");
      return true;
    }
    if (name === "terminal") {
      launchSessionAction("resume", chatState.sessionRel, chatState.cwd, false);
      return true;
    }
    if (name === "stop") {
      await api("POST", "/api/chat/config", { stop: true });
      toast("已停止后台 pi 进程");
      return true;
    }
    if (name === "new") {
      await startNewChatSession();
      return true;
    }
  } catch (err) {
    toast(err.message, true);
  }
  return true;
}

function getSlashCandidates(prefix) {
  const list = [];
  const seen = new Set();
  for (const c of BUILTIN_CHAT_COMMANDS) {
    seen.add(c.name);
    list.push({
      name: c.name,
      desc: c.desc,
      tag: c.tag,
      builtin: true,
      danger: Boolean(c.danger),
      acceptsArg: Boolean(c.acceptsArg),
      disabled: !getBuiltinCommandState(c.name).enabled,
      keywords: c.keywords || "",
    });
  }
  for (const c of chatState.commands || []) {
    if (!c?.name || seen.has(c.name)) continue;
    seen.add(c.name);
    list.push({ name: c.name, desc: c.description || c.source || "", tag: "命令" });
  }
  for (const t of state?.promptTemplates || []) {
    if (!t?.name || seen.has(t.name)) continue;
    seen.add(t.name);
    list.push({ name: t.name, desc: t.description || "Prompt 模板", tag: "模板" });
  }
  for (const s of state?.skills || []) {
    if (!s?.enabled || !s?.name) continue;
    const cmd = `skill:${s.name}`;
    if (seen.has(cmd)) continue;
    seen.add(cmd);
    list.push({ name: cmd, desc: s.description || "Skill", tag: "技能" });
  }
  const q = prefix.toLowerCase();
  return list
    .filter(
      (x) =>
        x.name.toLowerCase().includes(q) ||
        x.desc.toLowerCase().includes(q) ||
        (x.keywords || "").toLowerCase().includes(q)
    )
    .slice(0, 16);
}

function renderChatSlashMenu() {
  const menu = $("#chatSlashMenu");
  const ta = $("#chatInput");
  if (!menu || !ta) return;
  const val = ta.value;
  const m = /^\/([^\s\n]*)$/.exec(val);
  if (!m) {
    chatState.slashItems = [];
    menu.style.display = "none";
    return;
  }
  const items = getSlashCandidates(m[1]);
  chatState.slashItems = items;
  if (!items.length) {
    menu.style.display = "none";
    return;
  }
  if (chatState.slashIdx >= items.length) chatState.slashIdx = 0;
  menu.style.display = "flex";
  menu.innerHTML = items
    .map(
      (it, i) => `
    <button type="button" class="chat-slash-item ${i === chatState.slashIdx ? "active" : ""} ${it.disabled ? "is-disabled" : ""} ${it.danger ? "is-danger" : ""}" data-slash-pick="${esc(it.name)}">
      <span class="chat-slash-cmd">/${esc(it.name)}</span>
      <span class="chat-slash-desc">${esc(it.desc)}</span>
      ${it.tag ? `<span class="chat-slash-tag">${esc(it.tag)}</span>` : ""}
    </button>`
    )
    .join("");
}

function pickSlashCommand(name, { viaTab = false } = {}) {
  const ta = $("#chatInput");
  if (!ta) return;
  const builtin = BUILTIN_CHAT_COMMANDS.find((c) => c.name === name);
  if (builtin) {
    chatState.slashItems = [];
    $("#chatSlashMenu").style.display = "none";
    if (viaTab && builtin.acceptsArg) {
      ta.value = `/${name} `;
      autoSizeChatInput();
      ta.focus();
      return;
    }
    ta.value = "";
    autoSizeChatInput();
    ta.focus();
    runBuiltinSlashCommand(name, "");
    return;
  }
  ta.value = `/${name} `;
  chatState.slashItems = [];
  $("#chatSlashMenu").style.display = "none";
  autoSizeChatInput();
  ta.focus();
}

function autoSizeChatInput() {
  const ta = $("#chatInput");
  if (!ta) return;
  ta.style.height = "auto";
  ta.style.height = Math.min(ta.scrollHeight, 200) + "px";
}

function addChatImageFiles(files) {
  for (const file of files) {
    if (!file.type?.startsWith("image/")) continue;
    if (chatState.pendingImages.length >= 5) {
      toast("单次最多附加 5 张图片", true);
      break;
    }
    if (file.size > 6 * 1024 * 1024) {
      toast(`${file.name || "图片"} 超过 6MB，请先压缩`, true);
      continue;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || "");
      const idx = res.indexOf(",");
      if (idx < 0) return;
      chatState.pendingImages.push({
        type: "image",
        mimeType: file.type || "image/png",
        data: res.slice(idx + 1),
      });
      renderChatAttachStrip();
    };
    reader.readAsDataURL(file);
  }
}

async function sendChatPrompt() {
  const ta = $("#chatInput");
  if (!ta) return;
  const message = ta.value;
  const images = [...chatState.pendingImages];
  if (!message.trim() && !images.length) return;

  if (!images.length) {
    const slashMatch = /^\/([a-zA-Z0-9:_-]+)(?:\s+([\s\S]*))?$/.exec(message.trim());
    if (slashMatch && resolveBuiltinSlashName(slashMatch[1])) {
      ta.value = "";
      autoSizeChatInput();
      chatState.slashItems = [];
      $("#chatSlashMenu").style.display = "none";
      await runBuiltinSlashCommand(slashMatch[1], (slashMatch[2] || "").trim());
      return;
    }
  }

  const cwdVal = $("#chatCwdSelect")?.value;
  const payload = {
    message,
    images,
    mode: chatState.isStreaming ? ($("#chatStreamMode")?.value || "steer") : "prompt",
    cwd: cwdVal && cwdVal !== "__custom__" ? cwdVal : chatState.cwd,
    sessionFile: chatState.sessionRel || undefined,
    model: $("#chatModelSelect")?.value || undefined,
    thinking: $("#chatThinkingSelect")?.value || undefined,
    toolPreset: $("#chatToolsSelect")?.value || "default",
  };

  ta.value = "";
  autoSizeChatInput();
  chatState.pendingImages = [];
  chatState.slashItems = [];
  $("#chatSlashMenu").style.display = "none";
  renderChatAttachStrip();

  try {
    const res = await api("POST", "/api/chat/prompt", payload);
    if (!chatState.running) await refreshChatStatus(false);
    if (res.sessionRel) chatState.sessionRel = res.sessionRel;
    if (res.disposition === "handled") refreshChatStatus(true);
  } catch (err) {
    ta.value = message;
    autoSizeChatInput();
    chatState.pendingImages = images;
    renderChatAttachStrip();
    toast(err.message, true);
  }
}

function setPrefsPopoverOpen(open) {
  const pop = $("#appPrefsPopover");
  const btn = $("#appPrefsBtn");
  const next = open === undefined ? !pop?.classList.contains("open") : !!open;
  if (pop) pop.classList.toggle("open", next);
  if (btn) {
    btn.classList.toggle("is-active", next);
    btn.setAttribute("aria-expanded", String(next));
  }
}

function toggleAppSidebar() {
  if (window.innerWidth <= 980) {
    const sb = $("#appSidebar");
    sb?.classList.toggle("mobile-chats-open");
  } else {
    document.documentElement.classList.toggle("sidebar-collapsed");
  }
}

$("#newChatSidebarBtn")?.addEventListener("click", startNewChatSession);
$("#sidebarToggleBtn")?.addEventListener("click", toggleAppSidebar);
$("#chatSidebarExpandBtn")?.addEventListener("click", toggleAppSidebar);
$("#globalSidebarExpandBtn")?.addEventListener("click", toggleAppSidebar);

$("#appPrefsBtn")?.addEventListener("click", (e) => {
  e.stopPropagation();
  setPrefsPopoverOpen();
});

$("#agentDir")?.addEventListener("click", () => {
  if (state?.agentDir) copyText(state.agentDir, "已复制 Agent 目录路径");
});

$("#sbChatsFilterBtn")?.addEventListener("click", () => {
  const box = $("#sbChatsFilter");
  const btn = $("#sbChatsFilterBtn");
  if (!box) return;
  box.hidden = !box.hidden;
  btn?.classList.toggle("is-active", !box.hidden);
  btn?.setAttribute("aria-expanded", String(!box.hidden));
  if (!box.hidden) {
    setTimeout(() => $("#chatRailSearch")?.focus(), 20);
  } else {
    if ($("#chatRailProject")) $("#chatRailProject").value = "";
    if ($("#chatRailSearch")) $("#chatRailSearch").value = "";
    chatState.railProject = "";
    chatState.railQuery = "";
    renderChatRail();
  }
});

$("#chatRailProject")?.addEventListener("change", (e) => {
  chatState.railProject = e.target.value;
  renderChatRail();
});
const debouncedRenderChatRail = debounce(renderChatRail, 80);
$("#chatRailSearch")?.addEventListener("input", (e) => {
  chatState.railQuery = e.target.value;
  debouncedRenderChatRail();
});

$("#chatRailList")?.addEventListener("click", (e) => {
  const folderBtn = e.target.closest("[data-cri-folder]");
  if (folderBtn) {
    const key = folderBtn.dataset.criFolder;
    if (collapsedRailProjects.has(key)) collapsedRailProjects.delete(key);
    else collapsedRailProjects.add(key);
    renderChatRail();
    return;
  }
  const moreBtn = e.target.closest("[data-cri-more]");
  if (moreBtn) {
    expandedRailProjects.add(moreBtn.dataset.criMore);
    renderChatRail();
    return;
  }
  const renBtn = e.target.closest("[data-chat-rename]");
  if (renBtn) {
    e.stopPropagation();
    const f = renBtn.dataset.chatRename;
    const meta = (sessionsData?.sessions || []).find((x) => x.file === f);
    renameSession(f, meta?.title || "", meta?.sessionName || "");
    return;
  }
  const item = e.target.closest("[data-chat-open-session]");
  if (!item) return;
  $$("#chatRailList .chat-rail-item.active").forEach((el) => el.classList.remove("active"));
  item.classList.add("active");
  $("#appSidebar")?.classList.remove("mobile-chats-open");
  openSessionInChat(item.dataset.chatOpenSession, item.dataset.chatOpenCwd);
});

$("#chatRailList")?.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" && e.key !== " ") return;
  if (e.target.closest("button")) return;
  const item = e.target.closest("[data-chat-open-session]");
  if (!item) return;
  e.preventDefault();
  item.click();
});

$("#chatTitleBtn")?.addEventListener("click", renameCurrentChatTitle);

$("#chatAddImgBtn")?.addEventListener("click", () => $("#chatImageInput")?.click());
$("#chatImageInput")?.addEventListener("change", (e) => {
  if (e.target.files?.length) addChatImageFiles(e.target.files);
  e.target.value = "";
});

$("#chatAttachStrip")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-chat-img-del]");
  if (!btn) return;
  chatState.pendingImages.splice(+btn.dataset.chatImgDel, 1);
  renderChatAttachStrip();
});

$("#chatSlashMenu")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-slash-pick]");
  if (btn) pickSlashCommand(btn.dataset.slashPick);
});

$("#chatExtUi")?.addEventListener("click", async (e) => {
  const confirmBtn = e.target.closest("[data-ext-confirm]");
  const cancelBtn = e.target.closest("[data-ext-cancel]");
  const optBtn = e.target.closest("[data-ext-opt]");
  const submitBtn = e.target.closest("[data-ext-submit]");
  let payload = null;
  if (confirmBtn) payload = { id: confirmBtn.dataset.extConfirm, confirmed: true };
  else if (cancelBtn) payload = { id: cancelBtn.dataset.extCancel, cancelled: true };
  else if (optBtn) payload = { id: optBtn.dataset.extOpt, value: optBtn.dataset.extVal };
  else if (submitBtn) payload = { id: submitBtn.dataset.extSubmit, value: $("#chatExtInput")?.value ?? "" };
  if (!payload) return;
  try {
    await api("POST", "/api/chat/ui-response", payload);
    chatState.pendingUi = chatState.pendingUi.filter((x) => x.id !== payload.id);
    renderChatExtUi();
  } catch (err) {
    toast(err.message, true);
  }
});

$("#chatFeed")?.addEventListener("click", (e) => {
  const codeBtn = e.target.closest("[data-chat-code-copy]");
  if (codeBtn) {
    const code = chatCodeBlocks[+codeBtn.dataset.chatCodeCopy];
    if (code !== undefined) copyText(code, "已复制代码");
    return;
  }
  const copyTurnBtn = e.target.closest("[data-chat-copy-turn]");
  if (copyTurnBtn) {
    const text = chatTurnCopies[+copyTurnBtn.dataset.chatCopyTurn];
    if (text !== undefined) copyText(text, "已复制回答");
    return;
  }
  const forkBtn = e.target.closest("[data-chat-fork]");
  if (forkBtn) {
    const m = chatState.messages[+forkBtn.dataset.chatForkMsg];
    rewindToMessage(forkBtn.dataset.chatFork, m?.text || "", Number(forkBtn.dataset.chatForkTurn) || 0);
    return;
  }
  const copyMsgBtn = e.target.closest("[data-chat-copy-msg]");
  if (copyMsgBtn) {
    const m = chatState.messages[+copyMsgBtn.dataset.chatCopyMsg];
    if (m) copyText(m.text || m.errorMessage || "", "已复制内容");
    return;
  }
  const cwBtn = e.target.closest(".cw-chip, .cw-card");
  if (cwBtn) {
    if (cwBtn.dataset.cwPreset) {
      $("#chatToolsSelect").value = cwBtn.dataset.cwPreset;
      chatState.toolPreset = cwBtn.dataset.cwPreset;
    }
    const ta = $("#chatInput");
    if (cwBtn.dataset.cwSlash) {
      ta.value = "/";
      autoSizeChatInput();
      renderChatSlashMenu();
    } else if (cwBtn.dataset.cwPrompt) {
      ta.value = cwBtn.dataset.cwPrompt;
      autoSizeChatInput();
    }
    ta.focus();
  }
});

$("#chatForkCancel")?.addEventListener("click", () => $("#chatForkDialog")?.close());
$("#chatForkList")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-fork-pick]");
  if (!btn) return;
  const entryId = btn.dataset.forkPick;
  const idx = Number(btn.dataset.forkIdx) || 0;
  const item = (chatState.forkMessages || [])[idx];
  $("#chatForkDialog")?.close();
  rewindToMessage(entryId, item?.text || "", idx + 1);
});

$("#chatInput")?.addEventListener("input", () => {
  autoSizeChatInput();
  renderChatSlashMenu();
});

$("#chatInput")?.addEventListener("keydown", (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (chatState.slashItems.length) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      chatState.slashIdx = (chatState.slashIdx + 1) % chatState.slashItems.length;
      renderChatSlashMenu();
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      chatState.slashIdx = (chatState.slashIdx - 1 + chatState.slashItems.length) % chatState.slashItems.length;
      renderChatSlashMenu();
      return;
    }
    if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
      e.preventDefault();
      const picked = chatState.slashItems[chatState.slashIdx];
      if (picked) pickSlashCommand(picked.name, { viaTab: e.key === "Tab" });
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      chatState.slashItems = [];
      $("#chatSlashMenu").style.display = "none";
      return;
    }
  }
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendChatPrompt();
  }
});

$("#chatInput")?.addEventListener("paste", (e) => {
  const files = [...(e.clipboardData?.files || [])].filter((f) => f.type?.startsWith("image/"));
  if (files.length) {
    e.preventDefault();
    addChatImageFiles(files);
  }
});

const composerBox = $("#chatComposer");
composerBox?.addEventListener("dragover", (e) => {
  e.preventDefault();
  composerBox.classList.add("drag-over");
});
composerBox?.addEventListener("dragleave", () => composerBox.classList.remove("drag-over"));
composerBox?.addEventListener("drop", (e) => {
  e.preventDefault();
  composerBox.classList.remove("drag-over");
  if (e.dataTransfer?.files?.length) addChatImageFiles(e.dataTransfer.files);
});

$("#chatSendBtn")?.addEventListener("click", sendChatPrompt);
$("#chatAbortBtn")?.addEventListener("click", async () => {
  try {
    const r = await api("POST", "/api/chat/abort");
    const restored = [
      ...(r.restored?.steering || []),
      ...(r.restored?.followUp || []),
    ].join("\n");
    if (restored) {
      const ta = $("#chatInput");
      ta.value = ta.value.trim() ? `${ta.value}\n${restored}` : restored;
      autoSizeChatInput();
    }
    toast("已中止当前回答");
  } catch (err) {
    toast(err.message, true);
  }
});

async function switchChatWorkspace(cwd) {
  const clean = String(cwd || "").trim();
  if (!clean) return;
  if (chatState.cwd && pathNormKey(clean) === pathNormKey(chatState.cwd)) {
    renderChatCwdSelect();
    updateChatTopBar();
    return;
  }
  chatState.cwd = clean;
  if (chatState.running) {
    try {
      const snap = await api("POST", "/api/chat/open", {
        cwd: clean,
        newSession: true,
        model: $("#chatModelSelect")?.value || undefined,
        thinking: $("#chatThinkingSelect")?.value || undefined,
        toolPreset: $("#chatToolsSelect")?.value || "default",
      });
      lastChatSnapSig = "";
      applyChatSnapshot(snap);
      toast(`已切换到目录 ${projectShortName(clean)}`);
    } catch (err) {
      toast(err.message, true);
      refreshChatStatus(false);
    }
  } else {
    renderChatCwdSelect();
    updateChatTopBar();
    if (!chatState.messages.length && !chatState.activeStream) {
      renderChatFeed();
    }
    toast(`工作目录已设为 ${projectShortName(clean)}`);
  }
}

$("#chatCwdBadge")?.addEventListener("click", async () => {
  const btn = $("#chatCwdBadge");
  const picked = await pickFolderNative({
    title: "选择项目工作目录",
    initialDir: chatState.cwd || state?.homeDir || "",
    triggerBtn: btn,
  });
  if (!picked) return;
  await switchChatWorkspace(picked);
});

$("#chatCwdSelect")?.addEventListener("change", async (e) => {
  const cwd = e.target.value;
  if (cwd === "__custom__") {
    e.target.value = chatState.cwd;
    const picked = await pickFolderNative({
      title: "选择项目工作目录",
      initialDir: chatState.cwd || state?.homeDir || "",
    });
    if (!picked) return;
    await switchChatWorkspace(picked);
    return;
  }
  await switchChatWorkspace(cwd);
});

$("#chatModelSelect")?.addEventListener("change", async (e) => {
  chatState.selectedModel = e.target.value;
  syncChatSelectors();
  if (chatState.running && e.target.value) {
    try {
      await api("POST", "/api/chat/config", { model: e.target.value });
      toast(`当前对话已切换为 ${e.target.value}`);
    } catch (err) {
      toast(err.message, true);
    }
  }
});

$("#chatThinkingSelect")?.addEventListener("change", async (e) => {
  chatState.thinkingLevel = e.target.value;
  if (chatState.running && e.target.value) {
    try {
      await api("POST", "/api/chat/config", { thinking: e.target.value });
      toast(`思考挡位已设为 ${e.target.value}`);
    } catch (err) {
      toast(err.message, true);
    }
  }
});

$("#chatToolsSelect")?.addEventListener("change", async (e) => {
  chatState.toolPreset = e.target.value;
  if (chatState.running) {
    try {
      const snap = await api("POST", "/api/chat/open", {
        cwd: chatState.cwd,
        sessionFile: chatState.sessionRel || undefined,
        model: chatState.selectedModel || undefined,
        thinking: chatState.thinkingLevel || undefined,
        toolPreset: chatState.toolPreset,
      });
      applyChatSnapshot(snap);
      toast("已重启会话以应用新的工具权限");
    } catch (err) {
      toast(err.message, true);
    }
  }
});

// ---------- boot ----------

applyStyle(document.documentElement.dataset.style || "claude", false);
applyTheme(document.documentElement.dataset.themePref || "dark", false);
applyReaderSize(readerSize, false);
initCustomSelects();

const bootFromHash = location.hash ? location.hash.slice(1) : "";
const bootSaved = bootFromHash && $(`#tab-${bootFromHash}`) ? bootFromHash : document.documentElement.dataset.tab;
const initialTab = bootSaved && $(`#tab-${bootSaved}`) ? bootSaved : "chat";
showTab(initialTab);

load({ force: true })
  .then(() => {
    const curTab = document.documentElement.dataset.tab || initialTab;
    if (tabNeedsRender[curTab]) showTab(curTab);
  })
  .catch((err) => toast(`加载失败：${err.message}`, true));


// ---------- floating composer: keep feed padding in sync with composer height ----------
(function initFloatingComposer() {
  const stage = document.querySelector(".chat-stage");
  const wrap = document.querySelector(".chat-composer-wrap");
  const feed = document.querySelector("#chatFeed");
  if (!stage || !wrap || typeof ResizeObserver === "undefined") return;
  let last = 0;
  const ro = new ResizeObserver(() => {
    const h = Math.ceil(wrap.getBoundingClientRect().height);
    if (!h || h === last) return;
    const stick = feed && feed.scrollHeight - feed.scrollTop - feed.clientHeight < 120;
    last = h;
    stage.style.setProperty("--composer-h", `${h}px`);
    if (stick && feed) feed.scrollTop = feed.scrollHeight;
  });
  ro.observe(wrap);
})();

// ---------- scroll-to-bottom button ----------
(function initChatToBottom() {
  const btn = document.querySelector("#chatToBottom");
  const feed = document.querySelector("#chatFeed");
  if (!btn || !feed) return;
  const mobile = () => window.innerWidth <= 980;
  const distance = () =>
    mobile()
      ? document.documentElement.scrollHeight - window.scrollY - window.innerHeight
      : feed.scrollHeight - feed.scrollTop - feed.clientHeight;
  let raf = false;
  const update = () => {
    raf = false;
    btn.hidden = distance() < 240;
  };
  const schedule = () => {
    if (raf) return;
    raf = true;
    requestAnimationFrame(update);
  };
  feed.addEventListener("scroll", schedule, { passive: true });
  window.addEventListener("scroll", schedule, { passive: true });
  window.addEventListener("resize", schedule);
  new MutationObserver(schedule).observe(document.querySelector("#chatFeedInner"), { childList: true });
  btn.addEventListener("click", () => {
    if (mobile()) window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "smooth" });
    else feed.scrollTo({ top: feed.scrollHeight, behavior: "smooth" });
  });
  schedule();
})();
