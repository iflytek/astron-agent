"""Serve the production Agent API, including its Deep Agents runner and provider SDKs."""

import socket
import sys

import uvicorn
from agent.api.router import router_v1
from common.otlp.sid import SidInfo, init_sid
from fastapi import FastAPI

if __name__ == "__main__":
    with socket.fromfd(int(sys.argv[1]), socket.AF_INET, socket.SOCK_STREAM) as sock:
        host, port = sock.getsockname()
    init_sid(SidInfo(sub="agent", location="test", index=0, local_ip=host, local_port=str(port)))
    app = FastAPI()
    app.include_router(router_v1)
    uvicorn.run(app, fd=int(sys.argv[1]), access_log=False)
