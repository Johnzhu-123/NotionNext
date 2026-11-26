"""Execute production D1 SQL against a real temporary SQLite database.

The public REST contract is one {sql, params} object per request. Business rules
come exclusively from the repository's SQL and triggers, not this fixture.
"""

import argparse
import json
import pathlib
import shutil
import sqlite3
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class FixtureServer(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 128


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--schema", required=True)
    arguments = parser.parse_args()
    temporary_parent = pathlib.Path(tempfile.gettempdir()).resolve()
    directory = pathlib.Path(tempfile.mkdtemp(prefix="notionnext-invitations-fixture-")).resolve()
    database = directory / "invitations.sqlite3"
    initial = sqlite3.connect(database)
    initial.execute("PRAGMA journal_mode = WAL")
    initial.executescript(pathlib.Path(arguments.schema).read_text(encoding="utf-8"))
    initial.close()

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *_):
            pass

        def respond(self, status, value):
            payload = json.dumps(value, separators=(",", ":")).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            try:
                self.wfile.write(payload)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def do_POST(self):
            if self.path != "/query":
                self.respond(404, {"success": False, "errors": [{"code": "NOT_FOUND"}]})
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length < 1 or length > 1024 * 1024:
                    raise ValueError("invalid request length")
                request = json.loads(self.rfile.read(length).decode("utf-8"))
                if not isinstance(request, dict) or not isinstance(request.get("sql"), str):
                    raise ValueError("one statement object required")
                params = request.get("params", [])
                if not isinstance(params, list):
                    raise ValueError("params must be an array")
            except (ValueError, UnicodeError, json.JSONDecodeError):
                self.respond(400, {"success": False, "errors": [{"code": "INVALID_BODY"}]})
                return

            connection = sqlite3.connect(database, timeout=15, isolation_level=None)
            connection.row_factory = sqlite3.Row
            connection.execute("PRAGMA foreign_keys = ON")
            try:
                # SQLite execute() rejects multiple statements. The production
                # redemption trigger must commit together with this statement.
                connection.execute("BEGIN IMMEDIATE")
                cursor = connection.execute(request["sql"], params)
                rows = [dict(row) for row in cursor.fetchall()] if cursor.description else []
                connection.execute("COMMIT")
                result = {"success": True, "results": rows, "meta": {"changes": connection.total_changes}}
                self.respond(200, {"success": True, "errors": [], "result": [result]})
            except sqlite3.Error:
                if connection.in_transaction:
                    connection.execute("ROLLBACK")
                self.respond(200, {"success": False, "errors": [{"code": "SQL_ERROR"}], "result": []})
            finally:
                connection.close()

    server = FixtureServer(("127.0.0.1", 0), Handler)

    def watch_input():
        for line in sys.stdin:
            if line.strip() == "shutdown":
                break
        server.shutdown()

    threading.Thread(target=watch_input, daemon=True).start()
    print(json.dumps({"port": server.server_port, "directory": str(directory)}), flush=True)
    try:
        server.serve_forever(poll_interval=0.05)
    finally:
        server.server_close()
        # Verify the resolved recursive cleanup target belongs to this fixture.
        resolved = directory.resolve()
        if resolved.parent != temporary_parent or not resolved.name.startswith("notionnext-invitations-fixture-"):
            raise RuntimeError("unsafe fixture cleanup target")
        shutil.rmtree(resolved)


if __name__ == "__main__":
    main()
