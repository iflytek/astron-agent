"""An ephemeral MySQL 8 instance, never a developer's configured server."""

import os
import secrets
import shutil
import socket
import subprocess
import tempfile
import time
from contextlib import contextmanager


@contextmanager
def running_server(args, client, password=""):
    server = subprocess.Popen(args)
    try:
        deadline = time.monotonic() + 30
        while server.poll() is None:
            probe = subprocess.run(
                client,
                input=b"SELECT 1;",
                capture_output=True,
                timeout=3,
                env={"PATH": os.environ["PATH"], "MYSQL_PWD": password},
            )
            if probe.returncode == 0:
                break
            if time.monotonic() >= deadline:
                raise TimeoutError("MySQL startup timed out")
            time.sleep(0.1)
        else:
            raise RuntimeError(f"MySQL exited during startup: {server.returncode}")
        yield
    finally:
        server.terminate()
        try:
            server.wait(timeout=15)
        except subprocess.TimeoutExpired:
            server.kill()
            server.wait()


@contextmanager
def mysql_server():
    if not shutil.which("mysql") or not shutil.which("mysqld"):
        raise RuntimeError("The database suite requires MySQL 8 client and server on PATH")
    with tempfile.TemporaryDirectory(prefix="astron-mysql-") as tmp:
        sock = f"{tmp}/db.sock"
        args = [
            "mysqld",
            "--no-defaults",
            f"--datadir={tmp}/data",
            f"--socket={sock}",
            f"--pid-file={tmp}/mysql.pid",
            f"--tmpdir={tmp}",
            "--mysqlx=OFF",
            "--skip-log-bin",
            "--secure-file-priv=NULL",
            "--innodb-buffer-pool-size=32M",
            "--log-error-verbosity=1",
        ]
        if os.geteuid() == 0:
            args.append("--user=root")
        subprocess.run([*args, "--initialize-insecure"], check=True, timeout=60)
        client = ["mysql", "--no-defaults", "--protocol=SOCKET", f"--socket={sock}", "-uroot"]
        password = secrets.token_hex(24)
        # Bootstrap on a private Unix socket before enabling TCP. Never accept an
        # unauthenticated TCP connection, even on the runner's loopback interface.
        with running_server([*args, "--skip-networking"], client):
            subprocess.run(
                client,
                input=(
                    "CREATE DATABASE integration_test;"
                    f"CREATE USER 'integration'@'127.0.0.1' IDENTIFIED BY '{password}';"
                    "GRANT ALL ON integration_test.* TO 'integration'@'127.0.0.1';"
                    "ALTER USER 'root'@'localhost' ACCOUNT LOCK;"
                ),
                text=True,
                check=True,
            )
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = str(listener.getsockname()[1])
        client = [
            "mysql",
            "--no-defaults",
            "--protocol=TCP",
            "-h127.0.0.1",
            f"-P{port}",
            "-uintegration",
            "integration_test",
        ]
        with running_server(
            [*args, "--bind-address=127.0.0.1", f"--port={port}", "--skip-name-resolve"],
            client,
            password,
        ):
            yield {
                "MYSQL_USER": "integration",
                "MYSQL_PASSWORD": password,
                "MYSQL_HOST": "127.0.0.1",
                "MYSQL_PORT": port,
                "MYSQL_DATABASE": "integration_test",
            }
