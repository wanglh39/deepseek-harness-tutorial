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

### 1.2 为什么单 HTML 文件

| 方案 | 优点 | 缺点 |
|---|---|---|
| **单 HTML**（本方案） | 零依赖、双击打开、无构建 | 无框架、无热更新 |
| React + Vite | 组件化、热更新 | 需 npm install、构建步骤 |

教学项目选单 HTML——**零依赖、双击就能用**。用户是 JS/TS 初学者，原生 JS 比 React 更容易理解。想升级 React 时，这个 HTML 就是现成的原型。

### 1.3 心智模型

```
浏览器 index.html（前端）
  │
  ├─ fetch POST /chat/log { message } → { reply, events }
  ├─ fetch GET  /tools                → { tools }
  └─ fetch GET  /health               → { ok }
  │
  ↓ HTTP
  │
mini-dsh http-server 插件（第 11 章）（后端）
  ├─ AgentLoop.turn(message)
  └─ SessionLog.events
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

---

## 3. 用法

### 1. 启动 mini-dsh HTTP server

```sh
npx tsx -e "
  const { createMiniDsh, createHttpServerPlugin } = await import('./packages/mini-dsh/src/index.ts');
  const dsh = await createMiniDsh({ apiKey: process.env.DEEPSEEK_API_KEY });
  await dsh.host.mount(createHttpServerPlugin({ port: 3000, host: '0.0.0.0' }));
  console.log('HTTP server on http://localhost:3000');
"
```

### 2. 打开 Web UI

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

### 3. 聊天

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

### 关键代码片段

**发消息**：

```js
async function send() {
  const msg = input.value.trim()
  if (!msg) return
  addMessage('user', msg)
  input.value = ''

  const res = await fetch(`${BASE_URL}/chat/log`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: msg }),
  })
  const data = await res.json()
  addMessage('assistant', data.reply, data.events)
}
```

**XSS 防护**：

```js
function escapeHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
```

用 `escapeHtml` 处理所有插入 DOM 的文本——防止模型返回的 HTML 被执行。

---

## 5. 从单 HTML 升级到 React

如果想升级：

1. `npm create vite@latest web-ui -- --template react-ts`
2. 把 `fetch` 调用搬到 React 组件的 `useEffect`/`useState`
3. 消息列表用 `.map()` 渲染
4. 事件流用折叠面板组件
5. 工具面板用侧边栏组件

核心 API 调用不变——只是 UI 渲染从原生 DOM 操作换成 React 组件。

---

## 6. 常见陷阱与 FAQ

### Q1: Web UI 能跨域调 HTTP API 吗？

能。第 11 章的 HTTP server 加了 CORS 头（`Access-Control-Allow-Origin: *`），所以浏览器从任何 origin 都能调。

### Q2: 如果 HTTP server 没启动会怎样？

Web UI 启动时调 `/health` 检查。如果连不上，显示"服务器离线"提示，发送按钮禁用。

### Q3: 事件流显示的是什么？

`/chat/log` 返回的 `events` 数组——就是 SessionLog 的完整事件流（turn/start、user/message、step/start、assistant/message、tool/call、tool/result...）。Web UI 用 `formatEvents()` 格式化成可读文本，让你看到 agent 内部的完整工作过程。

### Q4: 为什么用 `escapeHtml` 而不是 `innerHTML`？

安全。模型返回的内容可能含 HTML 标签（如 `<script>`），直接 `innerHTML` 会执行它——XSS 攻击。`escapeHtml` 把 `<` `>` `&` 转义成实体，安全显示。

---

## 7. 本章学到的 dsh 理念

| 理念 | 本章实现 | dsh 对应 |
|---|---|---|
| 语言无关 | HTML/JS 调 HTTP API | dsh Web UI 调后端 API |
| 零依赖 | 单 HTML 文件 | 教学项目原则 |
| 事件流可视化 | 显示 turn/step/tool 事件 | dsh 的 transcript UI |
| 分离前后端 | Web UI 不知道 mini-dsh 内部 | 前后端解耦 |

---

## 8. 全部 13 章完成

| 部分 | 章 | 主题 |
|---|---|---|
| Part 0 | 00 | TypeScript 速通 |
| Part 1 | 01-10 | 核心架构（插件→effect→事件→log→seam→loop→工具→LLM→profile→整合） |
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
- **Turn/Step 对话流**——一轮对话 = 多个 step，log 驱动
- **Profile/Bundle**——分层配置，任何配置行可被覆盖

这些理念不只适用于 dsh——它们是**构建可扩展系统的通用模式**。理解了它们，你去看任何插件化框架（VS Code、Cordis、Turborepo...）都会觉得似曾相识。
