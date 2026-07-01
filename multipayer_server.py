#!/usr/bin/env python3
"""
Multipayer relay server — a tiny WebSocket relay for 2-player browser games.

What it does:
  * Serves static files from a directory over HTTP (so players just open a URL)
  * Accepts up to 2 WebSocket connections on the same port
  * Assigns each client a slot by connection order: 0 = host, 1 = guest
  * Sends {type:"slot", slot:N}, then {type:"ready"} once both are connected
  * Relays every JSON message from one client to the other verbatim
  * Notifies the remaining client with {type:"peer_left"} on disconnect

It contains NO game logic — all state authority lives in the host's browser.
The server is dumb on purpose: ~80 lines, stdlib + the `websockets` package.

Requirements:
  pip install websockets   (>= 13 recommended; tested on 16.0)

Usage:
  python multipayer_server.py [PORT] [--static DIR] [--host HOST]
  python multipayer_server.py 8080 --static ./public

Defaults: host 0.0.0.0, port 8080, static dir = the server file's directory.

Share with a friend:  http://YOUR_PUBLIC_IP:PORT
You also need:
  - a public (white) IPv4, OR a tunnel (serveo / localhost.run / Radmin VPN)
  - a Windows firewall rule allowing inbound TCP on PORT
  - port forwarding on your router (PORT → your local IP) if behind NAT

MIT License — (c) Nikita Kosachev
"""
import argparse
import asyncio
import json
import os
import sys
from functools import partial

from websockets.asyncio.server import serve
from websockets.http11 import Response
from websockets.datastructures import Headers

clients = []  # ordered list of connected WebSockets (slot = index)

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js":   "application/javascript; charset=utf-8",
    ".css":  "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".png":  "image/png",
    ".jpg":  "image/jpeg",
    ".svg":  "image/svg+xml",
    ".ico":  "image/x-icon",
    ".woff2": "font/woff2",
}


def build_static_handler(static_dir):
    def serve_file(path):
        clean = path.split("?")[0]
        if clean in ("/", ""):
            clean = "/index.html"
        # prevent path traversal
        rel = os.path.normpath(clean.lstrip("/"))
        full = os.path.join(static_dir, rel)
        if os.path.commonpath([static_dir, os.path.abspath(full)]) != os.path.abspath(static_dir):
            return Response(403, "Forbidden", Headers([("Content-Type", "text/plain")]), b"forbidden")
        if not os.path.isfile(full):
            return None  # let WS handshake proceed for non-file paths
        with open(full, "rb") as f:
            body = f.read()
        ext = os.path.splitext(full)[1].lower()
        ctype = MIME.get(ext, "application/octet-stream")
        headers = Headers([("Content-Type", ctype), ("Content-Length", str(len(body)))])
        return Response(200, "OK", headers, body)
    return serve_file


def build_process_request(serve_file):
    def process_request(connection, request):
        # WebSocket upgrade requests must fall through to the WS handshake.
        upgrade = request.headers.get("Upgrade", "").lower()
        if upgrade == "websocket":
            return None
        return serve_file(request.path)
    return process_request


async def handler(ws):
    if len(clients) >= 2:
        await ws.send(json.dumps({"type": "error", "msg": "Сервер занят: уже 2 игрока."}))
        await ws.close()
        return
    slot = len(clients)
    clients.append(ws)
    print(f"[+] client connected as slot {slot}  (total {len(clients)})", flush=True)
    try:
        await ws.send(json.dumps({"type": "slot", "slot": slot}))
        if len(clients) == 2:
            print("[+] both players ready", flush=True)
            for c in clients:
                await c.send(json.dumps({"type": "ready"}))

        async for raw in ws:
            # Relay every message to the other client verbatim.
            for c in clients:
                if c is not ws:
                    try:
                        await c.send(raw)
                    except Exception:
                        pass
    except Exception as e:
        print(f"[!] slot {slot} error: {e}", flush=True)
    finally:
        if ws in clients:
            clients.remove(ws)
        print(f"[-] slot {slot} disconnected (remaining {len(clients)})", flush=True)
        for c in clients:
            try:
                await c.send(json.dumps({"type": "peer_left"}))
            except Exception:
                pass


async def main(args):
    static_dir = os.path.abspath(args.static)
    serve_file = build_static_handler(static_dir)
    process_request = build_process_request(serve_file)
    print(f"Multipayer relay on http://{args.host}:{args.port}  (static: {static_dir})")
    print("WebSocket endpoint:           ws://<host>:" + str(args.port))
    print("Press Ctrl+C to stop.\n")
    async with serve(handler, args.host, args.port, process_request=process_request):
        await asyncio.Future()  # run forever


def parse_args(argv):
    p = argparse.ArgumentParser(description="Multipayer 2-player relay server")
    p.add_argument("port", nargs="?", type=int, default=int(os.environ.get("PORT", "8080")))
    p.add_argument("--host", default="0.0.0.0")
    p.add_argument("--static", default=os.path.dirname(os.path.abspath(__file__)))
    return p.parse_args(argv)


if __name__ == "__main__":
    args = parse_args(sys.argv[1:])
    try:
        asyncio.run(main(args))
    except KeyboardInterrupt:
        print("\nstopped.")
