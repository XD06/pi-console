# Pi Console

A minimal local web panel for [pi](https://pi.dev) configuration.
Zero dependencies, one file of Node, one HTML page.

界面只做四件事：**Skills / MCP / 供应商 / 系统提示词**。
不聊天、不管会话、不碰 Git。

## 运行

```bash
node server.mjs
```

打开 http://127.0.0.1:7788

Windows 可直接双击 `start.cmd`。

## 它改哪些文件

只读写 pi 的 agent 目录，默认 `~/.pi/agent`（可用 `PI_CODING_AGENT_DIR` 覆盖）：

| 面板 | 文件 |
|---|---|
| Skills | `skills/<name>/SKILL.md`，停用时移到 `skills-disabled/`；「添加路径」把外部目录写进 `settings.json` 的 `skills` 列表（pi 直接扫描，不移动文件），目录内单个技能用 `-<目录>` 条目停用 |
| MCP | `mcp.json` |
| 供应商 | `models.json` + `settings.json` 的 `defaultProvider` / `defaultModel`（每个供应商都要有 `apiKey`，见下文） |
| 系统提示词 | `APPEND_SYSTEM.md` / `SYSTEM.md` |

改完在 pi 里执行 `/reload` 生效（`/model` 会自动重读 `models.json`）。

## 设计取舍

- **零依赖**。没有 React、没有构建、没有 pnpm。`server.mjs` + `public/` 三个文件全部可读。
- **只用文件，不接 SDK**。面板挂了不影响 pi；不需要 pi 在跑。
- **停用 skill = 移目录**，不往 `settings.json` 里塞排除规则。可逆、直观。
- **凭证不落前端**。`apiKey` 和 MCP `headers` 在 API 里被替换成掩码，保存时从磁盘合并回原值。浏览器永远拿不到明文。
- **只监听 127.0.0.1**，且所有路径都限制在 agent 目录内。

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
