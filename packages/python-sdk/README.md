# mini-dsh Python SDK

从 Python 调 mini-dsh 的 HTTP 接口。零依赖（仅用标准库 `urllib`）。

## 安装

```sh
pip install -e .  # 本地安装
# 或直接把 mini_dsh/ 目录加入 PYTHONPATH
```

## 用法

```python
from mini_dsh import MiniDshClient

client = MiniDshClient("http://localhost:3000")

# 基本对话
reply = client.chat("你好")
print(reply)

# 带事件日志
result = client.chat_with_log("算 1+1")
print(result["reply"])
for event in result["events"]:
    print(f"  [{event['id']}] {event['type']}")

# 列工具
for tool in client.tools():
    print(f"  {tool['name']}: {tool['description']}")

# 健康检查
if client.health():
    print("Server online!")
```

## 前置：启动 mini-dsh HTTP server

```sh
# 在项目根目录
npx tsx packages/mini-dsh/src/cli.ts
# CLI 启动后，mini-dsh 默认不启动 HTTP server
# 需要用代码启动：
```

```ts
import { createMiniDsh, createHttpServerPlugin } from '@tutorial/mini-dsh'

const dsh = await createMiniDsh({ apiKey: process.env.DEEPSEEK_API_KEY })
await dsh.host.mount(createHttpServerPlugin({ port: 3000 }))
console.log('HTTP server on http://localhost:3000')
```

## API

| 方法 | 说明 |
|---|---|
| `MiniDshClient(base_url, timeout)` | 构造客户端 |
| `client.health()` → `bool` | 健康检查 |
| `client.chat(message)` → `str` | 一轮对话 |
| `client.chat_with_log(message)` → `dict` | 对话 + 事件日志 |
| `client.tools()` → `list[dict]` | 列已注册工具 |

## 运行示例

```sh
# 1. 启动 mini-dsh HTTP server（另一个终端）
# 2. 运行示例
python example.py
```