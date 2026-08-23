# 第 13 章：极简 Web UI（Part 2 加分）

> **目标**：给 mini-dsh 一个可视化聊天界面。单 HTML 文件（零依赖，原生 JS + fetch），调第 11 章的 HTTP API。显示聊天消息 + 事件流 + 工具列表。
>
> 产出：`packages/web-ui/index.html`（单文件 Web UI）。

---

## 1. 为什么单 HTML 文件

| 方案 | 优点 | 缺点 |
|---|---|---|
| **单 HTML**（本方案） | 零依赖、双击打开、无构建 | 无框架、无热更新 |
| React + Vite | 组件化、热更新 | 需 npm install、构建步骤 |

教学项目选单 HTML——**零依赖、双击就能用**。用户是 JS/TS 初学者，原生 JS 比 React 更容易理解。想升级 React 时，这个 HTML 就是现成的原型。

---

## 2. 功能

- **聊天界面**：输入框 + 发送按钮 + 消息列表
- **消息类型**：用户（右）、助手（左）、工具调用（绿色虚线）、错误（红色）
- **事件流**：每条助手消息下方显示完整事件序列（turn/step/tool 等）
- **工具面板**：点击"工具"按钮查看已注册工具
- **健康检查**：自动检测 HTTP server 是否在线
- **暗色主题**：护眼

---

## 3. 架构

```
浏览器 index.html
  │
  ├─ fetch POST /chat/log { message } → { reply, events }
  ├─ fetch GET  /tools                → { tools }
  └─ fetch GET  /health               → { ok }
  │
  ↓ HTTP
  │
mini-dsh http-server 插件（第 11 章）
  ├─ AgentLoop.turn(message)
  └─ SessionLog.events
```

Web UI 只调 HTTP API——不直接 import mini-dsh 代码。语言无关、可远程部署。

---

## 4. 用法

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

## 5. 代码结构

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

---

## 6. 从单 HTML 升级到 React

如果想升级：

1. `npm create vite@latest web-ui -- --template react-ts`
2. 把 `fetch` 调用搬到 React 组件的 `useEffect`/`useState`
3. 消息列表用 `.map()` 渲染
4. 事件流用折叠面板组件
5. 工具面板用侧边栏组件

核心 API 调用不变——只是 UI 渲染从原生 DOM 操作换成 React 组件。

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
| Part 1 | 01-10 | 核心架构（插件→effect→事件→log→seam→loop→工具→LLM→profile→整合） |
| Part 2 | 11 | Python SDK 接入 |
| Part 2 | 12 | mini MCP server |
| Part 2 | 13 | 极简 Web UI |

**184 个测试，13 个测试文件，零运行时依赖。**

mini-dsh 的完整旅程到此结束。你从零开始，用 TypeScript 渐进式复刻了 DeepSeek Harness 的核心架构，并加了 Python SDK、MCP server、Web UI 三个加分章节。每一章都是可运行的、有测试的、有文档的。