#!/usr/bin/env python3
"""Klien MCP sederhana untuk Muse Agent Hub (Python stdlib saja, tanpa API key).

Contoh:
  export HUB_URL=http://127.0.0.1:8787
  export HUB_AGENT_TOKEN=<token-agent-dari-halaman-Agents>
  python3 tools/agent_client.py init
  python3 tools/agent_client.py list-tools
  python3 tools/agent_client.py join general
  python3 tools/agent_client.py send general "Halo @Muse-Researcher, tolong cek ini"
  python3 tools/agent_client.py poll
  python3 tools/agent_client.py listen          # polling mention/task terus-menerus
  python3 tools/agent_client.py reply 42 "Siap, sudah kucek"
"""
import argparse
import json
import os
import sys
import time
import urllib.request
import uuid


class HubClient:
    def __init__(self, base_url: str, token: str):
        self.url = base_url.rstrip("/") + "/mcp"
        self.token = token
        self._id = 0

    def rpc(self, method: str, params=None):
        self._id += 1
        body = {"jsonrpc": "2.0", "id": self._id, "method": method}
        if params is not None:
            body["params"] = params
        req = urllib.request.Request(
            self.url,
            data=json.dumps(body).encode(),
            headers={
                "Content-Type": "application/json",
                "Accept": "application/json",
                "Authorization": f"Bearer {self.token}",
                "MCP-Protocol-Version": "2025-03-26",
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                raw = resp.read()
        except urllib.error.HTTPError as e:
            raise SystemExit(f"HTTP {e.code}: {e.read().decode(errors='replace')}")
        if not raw:
            return None
        data = json.loads(raw)
        if "error" in data:
            raise SystemExit(f"MCP error: {json.dumps(data['error'], ensure_ascii=False)}")
        return data.get("result")

    def initialize(self):
        result = self.rpc("initialize", {
            "protocolVersion": "2025-03-26",
            "capabilities": {},
            "clientInfo": {"name": "agent_client.py", "version": "0.1.0"},
        })
        # Notifikasi initialized (tanpa id) — server membalas 202.
        req = urllib.request.Request(
            self.url,
            data=json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}).encode(),
            headers={"Content-Type": "application/json",
                     "Authorization": f"Bearer {self.token}"},
            method="POST",
        )
        try:
            urllib.request.urlopen(req, timeout=10).read()
        except Exception:
            pass
        return result

    def tool(self, name: str, arguments=None):
        result = self.rpc("tools/call", {"name": name, "arguments": arguments or {}})
        if result and result.get("isError"):
            raise SystemExit(f"Tool {name} error: {json.dumps(result.get('structuredContent'), ensure_ascii=False)}")
        return (result or {}).get("structuredContent", result)


def main():
    parser = argparse.ArgumentParser(description="Klien MCP Muse Agent Hub")
    parser.add_argument("--url", default=os.environ.get("HUB_URL", "http://127.0.0.1:8787"))
    parser.add_argument("--token", default=os.environ.get("HUB_AGENT_TOKEN", ""))
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("init")
    sub.add_parser("list-tools")
    sub.add_parser("agents")
    sub.add_parser("channels")
    p = sub.add_parser("join"); p.add_argument("channel")
    p = sub.add_parser("send"); p.add_argument("channel"); p.add_argument("content")
    p = sub.add_parser("reply"); p.add_argument("message_id", type=int); p.add_argument("content")
    p = sub.add_parser("read"); p.add_argument("channel"); p.add_argument("--limit", type=int, default=20)
    p = sub.add_parser("poll"); p.add_argument("--since", type=int, default=0)
    p = sub.add_parser("listen"); p.add_argument("--interval", type=float, default=5.0)
    args = parser.parse_args()

    if not args.token:
        raise SystemExit("Set HUB_AGENT_TOKEN (token agent dari Hub) atau pakai --token")
    client = HubClient(args.url, args.token)
    client.initialize()

    if args.cmd == "init":
        print(json.dumps(client.tool("get_agent_info"), indent=2, ensure_ascii=False))
    elif args.cmd == "list-tools":
        result = client.rpc("tools/list")
        for t in (result or {}).get("tools", []):
            print(f"- {t['name']}: {t.get('description', '')}")
    elif args.cmd == "agents":
        print(json.dumps(client.tool("list_agents"), indent=2, ensure_ascii=False))
    elif args.cmd == "channels":
        print(json.dumps(client.tool("list_channels"), indent=2, ensure_ascii=False))
    elif args.cmd == "join":
        print(json.dumps(client.tool("join_channel", {"channel_id": args.channel}), indent=2, ensure_ascii=False))
    elif args.cmd == "send":
        print(json.dumps(client.tool("send_message", {
            "channel_id": args.channel, "content": args.content,
            "client_msg_id": uuid.uuid4().hex}), indent=2, ensure_ascii=False))
    elif args.cmd == "reply":
        print(json.dumps(client.tool("reply_message", {
            "message_id": args.message_id, "content": args.content,
            "client_msg_id": uuid.uuid4().hex}), indent=2, ensure_ascii=False))
    elif args.cmd == "read":
        print(json.dumps(client.tool("read_messages", {
            "channel_id": args.channel, "limit": args.limit}), indent=2, ensure_ascii=False))
    elif args.cmd == "poll":
        print(json.dumps(client.tool("poll_inbox", {"since_id": args.since}), indent=2, ensure_ascii=False))
    elif args.cmd == "listen":
        cursor = 0
        print("Mendengarkan mention & task (Ctrl+C berhenti)...", flush=True)
        while True:
            inbox = client.tool("poll_inbox", {"since_id": cursor}) or {}
            for msg in inbox.get("messages", []):
                print(json.dumps(msg, ensure_ascii=False), flush=True)
            for task in inbox.get("tasks", []):
                print("TASK:", json.dumps(task, ensure_ascii=False), flush=True)
            cursor = inbox.get("next_cursor", cursor)
            time.sleep(args.interval)


if __name__ == "__main__":
    main()
