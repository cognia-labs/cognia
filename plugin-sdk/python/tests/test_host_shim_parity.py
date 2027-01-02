"""Parity: every name the desktop host's ``cognia`` module offers exists here.

Under the app, a plugin's ``import cognia`` gets the host's shim
(``crates/cognia-plugin-runtime/src/python/host.py``, ``_install_cognia_shim``),
not this package. So the shim's names are the whole run-time surface, and each
must also exist on this package's root with the same role, or a plugin that runs
under the app fails its offline tests (``HostCallError`` was missing until this
test). Skips when the repo host file is not reachable (standalone SDK checkout).
"""

from __future__ import annotations

import ast
import json
import re
from pathlib import Path

import pytest

import cognia

_HOST_REL = Path("crates/cognia-plugin-runtime/src/python/host.py")
_BOT_REL = Path("plugin-sdk/python/src/cognia/bot.py")
#: Replaced by `rendered_host_script` in `crates/cognia-plugin-runtime/src/python/commands.rs`.
_BOT_PLACEHOLDER = '"__COGNIA_BOT_MODULE_SOURCE__"'


def _repo_root() -> Path:
    root = next((parent for parent in Path(__file__).resolve().parents
                 if (parent / _HOST_REL).is_file()), None)
    if root is None:
        pytest.skip("repo host.py not reachable from the SDK directory")
    return root


def _rendered_host(directory: Path) -> Path:
    """The embedded host as the app writes it, so the tests run what ships.

    Mirrors the one code substitution `rendered_host_script` makes: the SDK's
    `cognia.bot` source, as a JSON (hence Python) string literal, in place of
    its placeholder. The version placeholders are plain data and stay.
    """
    root = _repo_root()
    source = (root / _HOST_REL).read_text(encoding="utf-8")
    assert source.count(_BOT_PLACEHOLDER) == 1
    bot = (root / _BOT_REL).read_text(encoding="utf-8")
    host_dir = directory / "_host"
    host_dir.mkdir()
    host = host_dir / "host.py"
    host.write_text(
        source.replace(_BOT_PLACEHOLDER, json.dumps(bot, ensure_ascii=False)), encoding="utf-8"
    )
    return host


def _shim_names() -> list[str]:
    for parent in Path(__file__).resolve().parents:
        host = parent / _HOST_REL
        if host.is_file():
            source = host.read_text(encoding="utf-8")
            body = source[source.index("def _install_cognia_shim") :]
            body = body[: body.index('sys.modules["cognia"]')]
            return re.findall(r"^\s+shim\.(\w+)\s*=", body, flags=re.M)
    pytest.skip("repo host.py not reachable from the SDK directory")


def test_every_host_shim_name_exists_on_the_sdk_root():
    names = _shim_names()
    assert {"tool", "hook", "ctx", "HostCallError"} <= set(names), names
    missing = [name for name in names if not hasattr(cognia, name)]
    assert missing == [], f"the host offers {missing}, which the SDK root lacks"


def test_host_bot_re_exports_match_the_sdk_root():
    # The shim sets `cognia.<name>` from its `cognia.bot` for every name in
    # `_BOT_TOP_LEVEL_NAMES`; the SDK root re-exports the same set from `.bot`.
    import cognia.bot

    tree = ast.parse((_repo_root() / _HOST_REL).read_text(encoding="utf-8"))
    names = next(
        ast.literal_eval(node.value)
        for node in tree.body
        if isinstance(node, ast.Assign)
        and getattr(node.targets[0], "id", None) == "_BOT_TOP_LEVEL_NAMES"
    )
    sdk_root = {
        name for name in cognia.bot.__all__
        if getattr(cognia, name, None) is getattr(cognia.bot, name)
    }
    assert set(names) == sdk_root


def test_host_call_error_is_the_one_ctx_raises_offline(fresh_runtime):
    import asyncio

    with pytest.raises(cognia.HostCallError):
        asyncio.run(cognia.ctx.logger.info("no host attached"))


def test_embedded_host_nested_ipc_emits_the_same_wire_shape(tmp_path):
    import subprocess
    import sys

    host = _rendered_host(tmp_path)
    # Import the actual embedded host in an isolated interpreter: it redirects
    # stdout and owns process-global executors, which must not leak into pytest.
    script = r'''
import asyncio, importlib.util, json, sys
spec = importlib.util.spec_from_file_location("library_host", sys.argv[1])
host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(host)
seen = []
async def record(method, params):
    seen.append([method, params])
    return {"value": 3}
host._host_call = record
ctx = host._HostNamespace("events")
async def check():
    assert await ctx.ipc.call("math", "add", [1, 2]) == {"value": 3}
    await ctx.ipc.describeExposedMethods("math")
asyncio.run(check())
for key in ("__proto__", "constructor", "prototype"):
    try:
        getattr(ctx.ipc, key)
        raise AssertionError(key)
    except AttributeError:
        pass
host._RPC_OUT.write(json.dumps(seen))
host._STDIN_POOL.shutdown(wait=False)
host._WORK_POOL.shutdown(wait=False)
'''
    completed = subprocess.run([sys.executable, "-c", script, str(host)],
                               capture_output=True, text=True, check=True, timeout=10)
    assert json.loads(completed.stdout) == [
        ["events.ipc.call", {"args": ["math", "add", [1, 2]]}],
        ["events.ipc.describeExposedMethods", {"args": ["math"]}],
    ]


@pytest.mark.parametrize("handler_definition, expected", [
    ("", []),
    ("add = 42\n", []),
    ("def add(a, b):\n    raise AssertionError('must not execute during import')\n", ["add"]),
    ("async def add(a, b):\n    raise AssertionError('must not execute during import')\n", ["add"]),
])
def test_embedded_host_reports_only_actual_public_callables(
    tmp_path, handler_definition, expected
):
    import subprocess
    import sys

    host = _rendered_host(tmp_path)
    (tmp_path / "main.py").write_text(
        handler_definition + "\ndef _private():\n    pass\n", encoding="utf-8"
    )
    script = r'''
import asyncio, importlib.util, json, sys
spec = importlib.util.spec_from_file_location("library_host", sys.argv[1])
host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(host)
async def check():
    return await host._handle_import_main({"plugin_path": sys.argv[2], "main_module": "main.py"})
try:
    info = asyncio.run(check())
    host._RPC_OUT.write(json.dumps(info["callable_functions"]))
finally:
    host._STDIN_POOL.shutdown(wait=False)
    host._WORK_POOL.shutdown(wait=False)
'''
    completed = subprocess.run(
        [sys.executable, "-c", script, str(host), str(tmp_path)],
        capture_output=True, text=True, check=True, timeout=10,
    )
    assert json.loads(completed.stdout) == expected


def test_embedded_host_async_startup_completes_before_callable_discovery(tmp_path):
    import subprocess
    import sys

    host = _rendered_host(tmp_path)
    (tmp_path / "main.py").write_text('''
from cognia import ctx
async def on_startup():
    global add
    result = await ctx.events.ipc.call("math", "add", [1, 2])
    assert result == 3
    add = lambda a, b: a + b
''', encoding="utf-8")
    script = r'''
import asyncio, importlib.util, json, sys
spec = importlib.util.spec_from_file_location("library_host", sys.argv[1])
host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(host)
seen = []
async def record(method, params):
    seen.append([method, params])
    return 3
host._host_call = record
async def check():
    info = await host._handle_import_main({"plugin_path": sys.argv[2], "main_module": "main.py"})
    result = await host._handle_call({"function_name": "add", "args": [2, 3]})
    return {"functions": info["callable_functions"], "result": result, "seen": seen}
try:
    host._RPC_OUT.write(json.dumps(asyncio.run(check())))
finally:
    host._STDIN_POOL.shutdown(wait=False)
    host._WORK_POOL.shutdown(wait=False)
'''
    completed = subprocess.run(
        [sys.executable, "-c", script, str(host), str(tmp_path)],
        capture_output=True, text=True, check=True, timeout=10,
    )
    assert json.loads(completed.stdout) == {
        "functions": ["add", "on_startup"],
        "result": 5,
        "seen": [["events.ipc.call", {"args": ["math", "add", [1, 2]]}]],
    }


def test_embedded_host_binary_and_pull_stream(tmp_path):
    import subprocess
    import sys

    script = r"""
import asyncio, importlib.util, json, sys
spec = importlib.util.spec_from_file_location("library_host", sys.argv[1])
host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(host)
seen = []
lines = []
quiet = []
def reply(frame):
    json.dumps(frame)
    method = frame["method"]
    params = frame["params"]
    result = None
    if method == "fs.writeBinary":
        assert params["args"][1] == {"$bytes":"AQL/"}
    elif method == "fs.readBinary":
        result = {"$bytes":"AQL/"}
    elif method == "ctx.supports":
        result = params["args"][0] == "agent.run"
    elif method.startswith("logger."):
        lines.append((method, params))
    elif method == "services.describeExposedMethods":
        assert params == {"args": ["weather"]}
        result = [{"name": "watch", "streaming": True}]
    else:
        action = params["$stream"]["action"]
        seen.append((method, action))
        if method.endswith(".callStream") and action == "open":
            assert params["args"] == ["numbers", "watch", [1], {"timeoutMs": 1000}]
        if method == "agent.runStreamed" and action == "open":
            assert params["args"] == ["Say hi", {"model": "m"}]
        if action == "next":
            result = quiet.pop() if quiet else {"done":False, "value":"one"}
    host._HOST_PENDING[frame["id"]].set_result({"ok":True,"result":result})
host._write_frame = reply
async def run():
    ctx = host._CTX
    await ctx.fs.writeBinary("path", bytes([1,2,255]))
    assert await ctx.fs.readBinary("path") == bytes([1,2,255])
    assert await ctx.services.describeExposedMethods("weather") == [{"name": "watch", "streaming": True}]
    stream = ctx.chat_stream(["hello"])
    assert await stream.__anext__() == "one"
    await stream.aclose()
    assert seen == [("ai.chat", action) for action in ["open", "next", "close"]]
    for method, namespace in [
        ("events.ipc.callStream", ctx.events.ipc),
        ("services.callStream", ctx.services),
        ("libraries.callStream", ctx.libraries),
    ]:
        seen.clear()
        stream = namespace.callStream("numbers", "watch", [1], {"timeoutMs": 1000})
        assert not seen
        assert await stream.__anext__() == "one"
        await stream.aclose()
        assert seen == [(method, action) for action in ["open", "next", "close"]]
    seen.clear()
    quiet.append({"done":False, "waiting":True})
    stream = ctx.run_streamed("Say hi", {"model": "m"})
    assert await stream.__anext__() == "one"
    await stream.aclose()
    assert seen == [("agent.runStreamed", action) for action in ["open", "next", "next", "close"]]
    assert await ctx.supports("agent.run") is True
    assert await ctx.supports("fs.watch") is False
    await ctx.logger.child("import").withContext({"job": 7}).info("row", {"n": 1})
    await ctx.logger.info("plain")
    assert lines == [
        ("logger.info", {"args": ["row", {"n": 1}],
                         "$logger": [["child", "import"], ["withContext", {"job": 7}]]}),
        ("logger.info", {"args": ["plain"]}),
    ]
asyncio.run(run())
host._STDIN_POOL.shutdown(wait=False)
host._WORK_POOL.shutdown(wait=False)
"""
    subprocess.run([sys.executable, "-c", script, str(_rendered_host(tmp_path))],
                   capture_output=True, text=True, check=True, timeout=10)
