"""
mini-dsh Python SDK —— 从 Python 调 mini-dsh 的 HTTP 接口

零依赖（仅用标准库 urllib），提供 MiniDshClient 类。

用法：
    from mini_dsh import MiniDshClient

    client = MiniDshClient("http://localhost:3000")
    reply = client.chat("你好")
    print(reply)

    # 带日志
    result = client.chat_with_log("算 1+1")
    print(result["reply"])
    for event in result["events"]:
        print(f"  [{event['id']}] {event['type']}")

    # 列工具
    tools = client.tools()
    for t in tools:
        print(f"  {t['name']}: {t['description']}")
"""

import json
import urllib.request
import urllib.error
from typing import Any


class MiniDshClient:
    """mini-dsh HTTP 客户端。

    Args:
        base_url: mini-dsh HTTP server 地址，如 "http://localhost:3000"
        timeout: 请求超时秒数，默认 30

    Example:
        >>> client = MiniDshClient("http://localhost:3000")
        >>> client.health()
        True
        >>> client.chat("你好")
        '你好！我是 mini-dsh 助手。'
    """

    def __init__(self, base_url: str = "http://localhost:3000", timeout: int = 30):
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout

    def _request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
        """发送 HTTP 请求，返回解析后的 JSON。"""
        url = f"{self.base_url}{path}"
        data = json.dumps(body).encode("utf-8") if body else None
        req = urllib.request.Request(
            url,
            data=data,
            method=method,
            headers={"Content-Type": "application/json"},
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            error_body = e.read().decode("utf-8")
            raise MiniDshError(f"HTTP {e.code}: {error_body}") from e

    def health(self) -> bool:
        """检查 server 是否在线。"""
        try:
            result = self._request("GET", "/health")
            return result.get("ok", False)
        except Exception:
            return False

    def chat(self, message: str) -> str:
        """发送一轮对话，返回助手回复。

        Args:
            message: 用户消息

        Returns:
            助手回复文本

        Example:
            >>> client.chat("1+1=?")
            '2'
        """
        result = self._request("POST", "/chat", {"message": message})
        return result["reply"]

    def chat_with_log(self, message: str) -> dict[str, Any]:
        """发送一轮对话，返回回复 + 完整事件日志。

        Args:
            message: 用户消息

        Returns:
            {"reply": str, "events": list[dict]}

        Example:
            >>> result = client.chat_with_log("算 1+1")
            >>> result["reply"]
            '2'
            >>> len(result["events"])
            6
        """
        return self._request("POST", "/chat/log", {"message": message})

    def tools(self) -> list[dict[str, Any]]:
        """列出已注册的工具。"""
        result = self._request("GET", "/tools")
        return result["tools"]


class MiniDshError(Exception):
    """mini-dsh SDK 错误。"""
    pass