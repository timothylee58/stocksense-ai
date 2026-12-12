"""Run selected safety tests offline, without reading environment/model files."""
import os
from pathlib import Path
import socket
import sys
import tempfile

BACKEND = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND))
sys.dont_write_bytecode = True
os.environ.update({
    "MOOMOO_ENABLED": "false", "MOOMOO_TRADE_ENABLED": "false",
    "TRADE": "false", "CLICKHOUSE_ENABLED": "false", "CLICKHOUSE": "false",
    "DEMO_MODE": "false", "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1",
})


def offline(event, args):
    if event == "socket.__new__" and args[1] in {socket.AF_INET, socket.AF_INET6}:
        raise RuntimeError("network sockets disabled for safety tests")
    if event in {"socket.connect", "socket.getaddrinfo", "socket.bind"}:
        if event == "socket.getaddrinfo" or isinstance(args[1], tuple):
            raise RuntimeError("network disabled for safety tests")
    if event == "open" and isinstance(args[0], (str, bytes)):
        path = Path(os.fsdecode(args[0]))
        if path.name.startswith(".env") or path.suffix in {".pt", ".pth", ".joblib"} or (
            "models" in path.parts and path.suffix not in {".py", ".pyc"}
        ):
            raise RuntimeError("environment/model reads disabled for safety tests")


if __name__ == "__main__":
    sys.addaudithook(offline)
    import pytest

    with tempfile.TemporaryDirectory(prefix="paper-safety-") as work:
        os.chdir(work)
        files = [str(BACKEND / "tests" / name) for name in sys.argv[1:]]
        raise SystemExit(pytest.main(["-q", "-p", "no:cacheprovider", "--rootdir", work, *files]))
