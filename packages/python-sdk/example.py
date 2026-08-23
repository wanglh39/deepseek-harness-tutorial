"""
mini-dsh Python SDK 示例

前置条件：
  1. 启动 mini-dsh HTTP server：
     # 在 mini-dsh 目录下
     npx tsx -e "
       import { createMiniDsh, createHttpServerPlugin } from './src/index';
       const dsh = await createMiniDsh({ apiKey: process.env.DEEPSEEK_API_KEY });
       await dsh.host.mount(createHttpServerPlugin({ port: 3000 }));
       console.log('Server running on http://localhost:3000');
     "
  2. 运行本示例：
     python example.py
"""

from mini_dsh import MiniDshClient


def main():
    client = MiniDshClient("http://localhost:3000")

    # 检查 server
    if not client.health():
        print("Server not running. Start it first.")
        return
    print("Server online!\n")

    # 列工具
    print("=== 工具列表 ===")
    for tool in client.tools():
        print(f"  {tool['name']}: {tool['description']}")
    print()

    # 基本对话
    print("=== 基本对话 ===")
    reply = client.chat("你好！")
    print(f"助手: {reply}\n")

    # 带日志的对话
    print("=== 带日志的对话 ===")
    result = client.chat_with_log("帮我算 1+2*3")
    print(f"回复: {result['reply']}")
    print(f"事件流 ({len(result['events'])} 个事件):")
    for event in result["events"]:
        print(f"  [{event['id']}] {event['type']} {json.dumps(event['data'], ensure_ascii=False)}")
    print()

    # 多轮对话
    print("=== 多轮对话 ===")
    for msg in ["我叫 Alice", "我叫什么？GPT？", "1+1=?"]:
        reply = client.chat(msg)
        print(f"你: {msg}")
        print(f"助手: {reply}\n")


if __name__ == "__main__":
    import json
    main()