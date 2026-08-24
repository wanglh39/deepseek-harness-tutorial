# 第 13 章：极简 Web UI（Part 2 加分）

> **目标**：给 mini-dsh 一个可视化聊天界面。单 HTML 文件（零依赖，原生 JS + fetch），调第 11 章的 HTTP API。显示聊天消息 + 事件流 + 工具列表。
>
> 产出：`packages/web-ui/index.html`（单文件 Web UI）。

---

## 1. 设计动机：为什么需要 Web UI

### 1.1 CLI 的局限

第 10 章的 CLI 能跑对话，但：
- 没有可视化——事件流是一堆文本，难以阅读
- 没有消息气泡——对话历史不直观
- 没有工具面板——不知道有哪些工具可用

Web UI 给 mini-dsh 一个"面子"——让用户有可视化界面。

### 1.2 心智模型：展示橱窗

把 Web UI 想象成 mini-dsh 的"展示橱窗"：

```
CLI（第 10 章）：
  纯文本，像在后厨看厨师做菜（事件流是原始日志）

Web UI（第 13 章）：
  可视化，像在前厅看菜单 + 菜品展示
  ├─ 消息气泡 ← 对话历史一目了然
  ├─ 事件流   ← 折叠显示 agent 内部过程
  └─ 工具面板 ← 一键查看可用工具
```

### 1.3 为什么单 HTML 文件

| 方案 | 优点 | 缺点 |
|---|---|---|
| **单 HTML**（本方案） | 零依赖、双击打开、无构建 | 无框架、无热更新 |
| React + Vite | 组件化、热更新 | 需 npm install、构建步骤 |

教学项目选单 HTML——**零依赖、双击就能用**。用户是 JS/TS 初学者，原生 JS 比 React 更容易理解。想升级 React 时，这个 HTML 就是现成的原型。

### 1.4 前后端解耦

```
浏览器 index.html（前端）          mini-dsh（后端）
  │                                  │
  ├─ fetch POST /chat/log            ├─ AgentLoop.turn(message)
  │  { message } → { reply, events } │  └─ SessionLog.events
  │                                  │
  ├─ fetch GET /tools                ├─ ToolRegistry.specs()
  │  → { tools }                     │
  │                                  │
  └─ fetch GET /health               └─ { ok: true }
     → { ok }                           │
                                         │
                    ← HTTP（第 11 章）→
```

Web UI 只调 HTTP API——不直接 import mini-dsh 代码。**前后端通过 HTTP 解耦**，可独立部署。

---

## 2. 功能

- **聊天界面**：输入框 + 发送按钮 + 消息列表
- **消息类型**：用户（右）、助手（左）、工具调用（绿色虚线）、错误（红色）
- **事件流**：每条助手消息下方显示完整事件序列（turn/step/tool 等）
- **工具面板**：点击"工具"按钮查看已注册工具
- **健康检查**：自动检测 HTTP server 是否在线
- **暗色主题**：护眼

**图示：Web UI 布局**

```
┌─────────────────────────────────────────────┐
│  mini-dsh                    [已连接] [工具] │  ← header
├─────────────────────────────────────────────┤
│                                             │
│              ┌──────────────┐               │
│              │ 你: 算 1+1    │  ← 用户消息   │  ← #chat
│              └──────────────┘   (右对齐)    │
│  ┌──────────────────────────────┐           │
│  │ 助手: 1+1=2                   │  ← 助手   │
│  │ ──────────────────────────── │           │
│  │ [0] turn/start               │  ← 事件流 │
│  │ [1] user/message             │   (折叠)  │
│  │ [2] step/start               │           │
│  │ [3] tool/call calc           │           │
│  │ [4] tool/result 2            │           │
│  │ [5] assistant/message 1+1=2  │           │
│  │ [6] turn/end                 │           │
│  └──────────────────────────────┘           │
│                                             │
├─────────────────────────────────────────────┤
│  [输入消息...                        ] [发送] │  ← #input-area
└─────────────────────────────────────────────┘
```

---

## 3. 用法

### 3.1 启动 mini-dsh HTTP server

```sh
npx tsx -e "
  const { createMiniDsh, createHttpServerPlugin } = await import('./packages/mini-dsh/src/index.ts');
  const dsh = await createMiniDsh({ apiKey: process.env.DEEPSEEK_API_KEY });
  await dsh.host.mount(createHttpServerPlugin({ port: 3000, host: '0.0.0.0' }));
  console.log('HTTP server on http://localhost:3000');
"
```

### 3.2 打开 Web UI

```sh
# 直接在浏览器打开
start packages/web-ui/index.html  # Windows
open packages/web-ui/index.html    # macOS
```

或用任意 HTTP server 托管：

```sh
npx http-server packages/web-ui -p 8080
# 浏览器打开 http://localhost:8080
```

### 3.3 聊天

输入消息 → 发送 → 看回复 + 事件流。点"工具"看已注册工具。

---

## 4. 代码结构

单 HTML 文件包含：

| 部分 | 说明 |
|---|---|
| `<style>` | 暗色主题 CSS（flex 布局、消息气泡、工具面板） |
| `<div id="chat">` | 消息列表容器 |
| `<div id="input-area">` | 输入框 + 发送按钮 |
| `fetch('/chat/log')` | 发消息、收回复 + 事件 |
| `fetch('/tools')` | 拉工具列表 |
| `formatEvents()` | 格式化事件流显示 |
| `escapeHtml()` | XSS 防护 |

### 4.1 关键代码逐行讲解

**API 地址自动检测**：

```js
const API = window.location.origin.includes('file') ? 'http://localhost:3000' : ''
```

- 如果是 `file://` 协议（双击打开 HTML），API 指向 `localhost:3000`
- 如果是 `http://` 协议（用 http-server 托管），API 用同源（空字符串）

**健康检查**：

```js
async function checkHealth() {
  try {
    const resp = await fetch(`${API}/health`)
    const data = await resp.json()
    if (data.ok) {
      statusEl.textContent = '已连接'
      statusEl.classList.add('ok')    // 绿色
    }
  } catch {
    statusEl.textContent = '未连接（启动 mini-dsh HTTP server）'
  }
}
checkHealth()  // 页面加载时自动检查
```

- 调 `/health` 端点——第 11 章的 HTTP API
- 连上显示绿色"已连接"，连不上显示提示

**发消息**：

```js
async function send() {
  const message = input.value.trim()
  if (!message) return           // 空消息不发
  input.value = ''               // 清空输入框
  sendBtn.disabled = true        // 禁用发送按钮（防重复）

  addMsg('user', escapeHtml(message))   // 显示用户消息

  try {
    const resp = await fetch(`${API}/chat/log`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message }),
    })
    const data = await resp.json()

    if (data.error) {
      addMsg('error', escapeHtml(data.error))
      return
    }

    // 显示助手回复 + 事件流
    const eventSummary = formatEvents(data.events || [])
    addMsg('assistant', escapeHtml(data.reply), eventSummary)
  } catch (err) {
    addMsg('error', `请求失败: ${err.message}`)
  } finally {
    sendBtn.disabled = false   // 恢复发送按钮
    input.focus()              // 焦点回输入框
  }
}
```

- `escapeHtml(message)`——XSS 防护，转义 HTML 特殊字符
- `sendBtn.disabled = true`——发送时禁用按钮，防止用户连点
- `finally`——无论成功失败都恢复按钮状态

**XSS 防护**：

```js
function escapeHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
```

用 `escapeHtml` 处理所有插入 DOM 的文本——防止模型返回的 HTML 被执行。

```
模型返回: "<script>alert('xss')</script>"
不转义:   → 执行 script！XSS 攻击！
转义后:   "&lt;script&gt;alert('xss')&lt;/script&gt;"  → 安全显示文本
```

**格式化事件流**：

```js
function formatEvents(events) {
  if (!events.length) return ''
  const lines = events.map(e => `<span>[${e.id}]</span> ${e.type}`).join('<br>')
  return `<div class="event">${lines}</div>`
}
```

- 每个事件显示 `[id] type`——如 `[0] turn/start`、`[3] tool/call`
- 用 `<br>` �4换行，放在助手消息下方

**工具面板**：

```js
let toolsVisible = false
async function toggleTools() {
  toolsVisible = !toolsVisible
  const panel = document.getElementById('tools-panel')
  panel.style.display = toolsVisible ? 'block' : 'none'
  if (toolsVisible) {
    try {
      const resp = await fetch(`${API}/tools`)
      const data = await resp.json()
      const list = document.getElementById('$tools-list')
      list.innerHTML = data.tools.map(t =>
        `<div class="tool-item">${t.name}<br><span class="desc">${t.description}</span></div>`
      ).join('')
    } catch {
      document.getElementById('tools-list').innerHTML = '<span class="desc">无法获取工具列表</span>'
    }
  }
}
```

- 点击"工具"按钮切换面板显示/隐藏
- `fetch('/tools')` 拉工具列表——第 11 章的 HTTP API
- `data.tools.map(...)`——把工具数组渲染成 HTML

---

## 5. CSS 设计要点

```css
/* 暗色主题 */
body { background: #1a1a2e; color: #e0e0e0; }

/* 消息气泡 */
.msg { max-width: 80%; padding: 10px 14px; border-radius: 12px; }
.msg.user { align-self: flex-end; background: #0f3460; }        /* 右对齐蓝 */
.msg.assistant { align-self: flex-start; background: #16213e; }  /* 左对齐深蓝 */
.msg.tool { border: 1px dashed #4ecca3; color: #4ecca3; }       /* 绿色虚线 */
.msg.error { background: #3d0000; color: #ff6b6b; }             /* 红色错误 */

/* flex 布局 */
#chat { flex: 1; overflow-y: auto; display: flex; flex-direction: column; gap: 12px; }
```

- `align-self: flex-end/flex-start`——用户消息右对齐，助手左对齐（像微信）
- `flex: 1; overflow-y: auto`——聊天区域占满剩余空间，超出滚动
- `max-width: 80%`——消息最长 80%，避免占满整行

---

## 6. 从单 HTML 升级到 React

如果想升级：

1. `npm create vite@latest web-ui -- --template react-ts`
2. 把 `fetch` 调用搬到 React 组件的 `useEffect`/`useState`
3. 消息列表用 `.map()` 渲染
4. 事件流用折叠面板组件
5. 工具面板用侧边栏组件

核心 API 调用不变——只是 UI 渲染从原生 DOM 操作换成 React 组件。

```jsx
// React 版本的 send 函数（核心逻辑一样）
async function send() {
  const resp = await fetch(`${API}/chat/log`, { ... })
  const data = await resp.json()
  setMessages(prev => [...prev, { role: 'assistant', text: data.reply, events: data.events }])
}
```

---

## 7. 常见陷阱与 FAQ

### Q1: Web UI 能跨域调 HTTP API 吗？

能。第 11 章的 HTTP server 加了 CORS 头（`Access-Control-Allow-Origin: *`），所以浏览器从任何 origin 都能调。

### Q2: 如果 HTTP server 没启动会怎样？

Web UI 启动时调 `/health` 检查。如果连不上，显示"未连接"提示，发送按钮禁用。

### Q3: 事件流显示的是什么？

`/chat/log` 返回的 `events` 数组——就是 SessionLog 的完整事件流（turn/start、user/message、step/start、assistant/message、tool/call、tool/result...）。Web UI 用 `formatEvents()` 格式化成可读文本，让你看到 agent 内部的完整工作过程。

```
[0] turn/start      ← 一轮对话开始
[1] user/message    ← 用户消息记录到 log
[2] step/start      ← 第一个 step 开始
[3] tool/call       ← 模型决定调 calc 工具
[4] tool/result     ← calc 返回 2
[5] assistant/message ← 模型生成最终回复
[6] turn/end        ← 一轮对话结束
```

### Q4: 为什么用 `escapeHtml` 而不是 `innerHTML`？

安全。模型返回的内容可能含 HTML 标签（如 `<script>`），直接 `innerHTML` 会执行它——XSS 攻击。`escapeHtml` 把 `<` `>` `&` 转义成实体，安全显示。

### Q5: 为什么不用 `textContent` 代替 `innerHTML + escapeHtml`？

`textContent` 更安全（自动转义），但不能插入结构化 HTML（如事件流的 `<span>` 和 `<br>`）。所以需要 HTML 结构的地方用 `innerHTML + escapeHtml`，纯文本的地方可以用 `textContent`。

### Q6: 单 HTML 文件怎么调试？

浏览器 F12 打开开发者工具：
- **Console**——看 JS 错误
- **Network**——看 fetch 请求/响应
- **Elements**——检查 DOM 结构

---

## 8. 本章学到的 dsh 理念

| 理念 | 本章实现 | dsh 对应 |
|---|---|---|
| 语言无关 | HTML/JS 调 HTTP API | dsh Web UI 调后端 API |
| 零依赖 | 单 HTML 文件 | 教学项目原则 |
| 事件流可视化 | 显示 turn/step/tool 事件 | dsh 的 transcript UI |
| 分离前后端 | Web UI 不知道 mini-dsh 内部 | 前后端解耦 |
| 安全默认 | escapeHtml 防 XSS | 生产级安全默认值 |

---

## 9. 全部 13 章完成

| 部分 | 章 | 主题 |
|---|---|---|
| Part 0 | 00 | TypeScript 速通 |
> | Part 1 | 01-10 | 核心架构（插件→effect→事件→log→seam→loop→工具→LLM→profile→整合） |
| Part 2 | 11 | Python SDK 接入 |
| Part 2 | 12 | mini MCP server |
| Part 2 | 13 | 极简 Web UI |

**184 个测试，13 个测试文件，零运行时依赖。**

mini-dsh 的完整旅程到此结束。你从零开始，用 TypeScript 渐进式复刻了 DeepSeek Harness 的核心架构，并加了 Python SDK、MCP server、Web UI 三个加分章节。每一章都是可运行的、有测试的、有文档的。

**回顾你学到的 dsh 核心设计理念**：
- **万物皆插件**——没有特权核心，连 agent loop 都是插件
- **可逆 effect**——注册即 effect，卸载自动回滚，install 失败也回滚
- **类型化事件**——serial 广播 + waterfall 洋葱模型，事件是扩展点
- **Session Log 是真相源**——append-only 事件流，"Model-visible means logged"
- **Capability Seam**——三角色，换 provider 改变整个产品
- **Turn/Step 对话流**——一轮对话 =/ 多个 step，log 驱动
- **Profile/Bundle**——分层配置，任何配置行可被覆盖

这些理念不只适用于 dsh——它们是**构建可扩展系统的通用模式**。理解了它们，你去看任何插件化框架（VS Code、Cordis、Turborepo...）都会觉得似曾相识。
