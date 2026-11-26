"""REST adapter for fakeredis with the real lupa Lua engine.

No invitation business rules live here. EVAL receives and executes the exact
production Lua script with fakeredis's Redis command implementation.
"""

import json
import pathlib
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

dependency_directory = pathlib.Path(__file__).resolve().parents[2] / "private/invitations/test-deps/redis-lua"
if dependency_directory.is_dir():
    sys.path.insert(0, str(dependency_directory))

try:
    import fakeredis
    import lupa
    import redis
except ImportError:
    print("Install tests/invitations/redis-requirements.txt into private/invitations/test-deps/redis-lua", file=sys.stderr)
    sys.exit(2)

if "--check" in sys.argv:
    client = fakeredis.FakeRedis(decode_responses=True)
    assert client.eval("return cjson.encode({ok=true})", 0) == '{"ok":true}'
    print(json.dumps({"available": True, "fakeredis": fakeredis.__version__, "lupa": lupa.__version__}))
    sys.exit(0)


class FixtureServer(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 128


def main():
    client = fakeredis.FakeRedis(decode_responses=True)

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
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length < 1 or length > 1024 * 1024:
                    raise ValueError("invalid length")
                request = json.loads(self.rfile.read(length).decode("utf-8"))
                if not isinstance(request, list) or not request or not all(isinstance(value, (str, int, float)) for value in request):
                    raise ValueError("Redis command array required")
            except (ValueError, UnicodeError, json.JSONDecodeError):
                self.respond(400, {"error": "INVALID_BODY"})
                return
            try:
                result = client.execute_command(*request)
                # redis-py turns integer replies such as PEXPIRE/PERSIST into
                # booleans. The Redis REST wire contract returns integers.
                if isinstance(result, bool):
                    result = int(result)
                self.respond(200, {"result": result})
            except redis.RedisError:
                self.respond(200, {"error": "REDIS_COMMAND_ERROR"})

    server = FixtureServer(("127.0.0.1", 0), Handler)

    def watch_input():
        for line in sys.stdin:
            if line.strip() == "shutdown":
                break
        server.shutdown()

    threading.Thread(target=watch_input, daemon=True).start()
    print(json.dumps({"port": server.server_port, "fakeredis": fakeredis.__version__, "lupa": lupa.__version__}), flush=True)
    try:
        server.serve_forever(poll_interval=0.05)
    finally:
        server.server_close()
        client.close()


if __name__ == "__main__":
    main()
