# Pi Console

A minimal local web panel for [pi](https://pi.dev) configuration.
Zero dependencies, one file of Node, one HTML page.

界面提供六大能力：**网页直聊（对话） / 会话记录 / Skills / MCP / 供应商 / 系统提示词**，同时支持终端**快速启动、续聊/分叉与双栏对比**，并提供 **Claude / Codex** 双视觉风格与 **浅色 / 深色 / 自动** 主题切换（不碰 Git）。

## 运行

```bash
node server.mjs            # 前台运行（可加 --open 自动打开浏览器）
node server.mjs --start    # 后台运行（可配合 --open）
node server.mjs --stop     # 优雅停止后台实例
node server.mjs --restart  # 重启后台实例
node server.mjs --status   # 查看运行状态
```

打开 http://127.0.0.1:7788

Windows 可直接双击 `start.cmd`（后台启动并打开浏览器，`start.cmd --fg` 为前台调试）和 `stop.cmd`（优雅停止后台进程）。

## 它改哪些文件

只读写 pi 的 agent 目录，默认 `~/.pi/agent`（可用 `PI_CODING_AGENT_DIR` 覆盖）：

| 面板 | 文件 |
|---|---|
| 对话（Web Chat） | 底层直接调用 `pi --mode rpc` 子进程并通过 SSE 实时流式推送；对话原生写入 `sessions/*.jsonl`，支持切换工作目录/模型/思考挡位/工具权限、粘贴图片、`/` 模板技能补全、生成中插话（steer）/排队（followUp）/中止，以及转回终端接管 |
| Skills | `skills/<name>/SKILL.md`，停用时移到 `skills-disabled/`；「添加路径」把外部目录写进 `settings.json` 的 `skills` 列表（pi 直接扫描，不移动文件），目录内单个技能用 `-<目录>` 条目停用 |
| MCP | `mcp.json` |
| 供应商 | `models.json` + `settings.json` 的 `defaultProvider` / `defaultModel` / `defaultThinkingLevel` / `enabledModels`（`Ctrl+P` 轮换列表），侧栏支持一键切换默认模型 |
| 系统提示词 | `APPEND_SYSTEM.md` / `SYSTEM.md`、`prompts/*.md`（Prompt 斜杠命令模板），以及 `pi-console.json` 中的角色预设 |
| 会话记录 | 汇总 `sessions/` 下所有项目的 `.jsonl` 记录（统计、筛选、只读阅读、**重命名对话标题**（追加 `session_info` 条目）、多格式复制、单条/批量删除），支持**双栏并排对比**、在网页直接续聊，及终端一键 `pi --session` 续聊 / `--fork` 分叉 / 换模型重跑 |
| 终端快速启动器 | 侧栏「终端启动」弹窗：选择收藏或最近项目（存于 `pi-console.json`）、模型与工具模式、附加 `@文件`、插入模板，一键拉起 Windows Terminal / PowerShell 启动 `pi` |

改完在 pi 里执行 `/reload` 生效（`/model` 会自动重读 `models.json`）。

## 设计取舍

- **零依赖**。没有 React、没有构建、没有 pnpm。`server.mjs` + `public/` 三个文件全部可读。
- **只用文件，不接 SDK**。面板挂了不影响 pi；不需要 pi 在跑。
- **停用 skill = 移目录**，不往 `settings.json` 里塞排除规则。可逆、直观。
- **凭证不落前端**。`models.json` 的 `apiKey` / `headers` 与 `mcp.json` 的 `headers` / `env` 在 API 里均会被替换成掩码，保存或测试时从磁盘合并回原值。浏览器永远拿不到明文。
- **只监听 127.0.0.1**，校验同源与 Host 头，且所有读写路径均限制在 agent 目录与已登记的 skills 目录内。
- **编辑体验**。未保存改动在侧边栏与保存按钮显示标记，离开前提醒，支持 `Ctrl/Cmd + S` 快捷保存；模型测试支持 `openai-completions` / `openai-responses` / `anthropic-messages` / `google-generative-ai` 多协议且可直接测试未保存草稿。

## 系统提示词

面板的「系统提示词」页会从最近一次 pi 会话记录里读出**实际生效的完整提示词**并按段展示。pi 的提示词是分段拼装的：

| 段 | 来源 |
|---|---|
| `preamble` `tools` `rules` `docs` | pi 内置（身份、工具列表、行为规则、文档指引） |
| `skills` | 你启用的 skill 索引（面板 Skills 页管理） |
| `mcp_servers` | MCP 服务器说明（面板 MCP 页管理） |
| `cwd` / `project_context` | 工作目录 / 项目里的 AGENTS.md |
| `addendum` | `APPEND_SYSTEM.md` |

两个可编辑文件的准确行为：

| 文件 | 行为 |
|---|---|
| `APPEND_SYSTEM.md` | 追加在最末尾（`addendum` 段），优先级最高、零损失。**推荐**，替换角色就用它写角色覆盖 |
| `SYSTEM.md` | 替换内置的**基础四段**（身份、工具列表、行为规则、文档指引）；skill 索引、MCP 说明、AGENTS.md、追加指令仍会保留。面板提供「以当前提示词为模板」一键带回四段原文 |

两个文件**清空并保存 = 删除文件**（pi 回到内置默认）；面板里的「还原内置默认」按钮也是同样原理——**删除 SYSTEM.md** 才能让 pi 原生生成四段独立结构（`SYSTEM.md` 存在时，整份文件都会作为 preamble 发送）。另有「清空」「重新载入」等快捷按钮。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `7788` | 监听端口 |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | pi 配置目录 |

## 故障排查

### 面板里加的供应商，pi 里看不到

pi 只列出**有凭据**的供应商的模型。`models.json` 里 `apiKey` 为空的供应商，面板的「测试」照样能通
（面板直连 `baseUrl`，不走 pi 的鉴权），但 pi 的 `/model` 里一个模型都不会有。
免鉴权的本地代理随便填个占位值就行，pi 文档的 Ollama 示例用的就是 `"apiKey": "ollama"`。

面板检测到「有模型但没密钥」会在供应商卡片上给出提示，点「填入占位密钥」写个 `local` 即可，保存后
`pi --list-models` 就能看到它了。

### MCP 服务器 failed：`MCP connection closed`

pi 只把这一句报给你，真正的原因在子进程的 stderr 里，基本都出在 `npx` 装包上：

```
npm error Invalid Version:
```

npx 缓存里留的是旧版本、启动时被原地替换时，npm 11.x 的 arborist 会抛这个错（面板的「测试连接」能看到
原文）。清掉那版缓存再试，`<hash>` 用报错日志里的路径：

```powershell
rm -r "$env:LOCALAPPDATA\npm-cache\_npx\<hash>"
```

更省事的做法是**钉住版本**：`npx` 缓存里的版本和目标版本一致时不会再装，也就不会再走「替换旧版本」
这条路径（顺带快很多）：

```json
{ "mcpServers": { "exa": { "command": "npx", "args": ["-y", "exa-mcp-server@3.5.1"] } } }
```

想跟着上游更新就用 `@latest`，但每次发新版仍可能踩到同一个 npm bug，那时再清一次缓存。

面板的 MCP 编辑框会对没钉版本的 `npx` 命令给出提示。想看 pi 眼里每个服务器的真实状态（工具数、完整错误）：

```powershell
pi mcp list
```

它会把每个服务器真的连一遍，比 TUI 里那行提示信息多得多。
