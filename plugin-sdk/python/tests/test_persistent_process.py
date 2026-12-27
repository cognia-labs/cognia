"""``define_persistent_process`` and ``ctx.persistentProcesses`` (ADR-0277)."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Dict

import pytest

from cognia import PersistentProcess, define_persistent_process
from cognia.ctx import CALLBACK_HOST_METHODS, PYTHON_HOST_NAMESPACES

_FIXTURES = Path("protocol/persistent-process-fixtures.json")

#: The host checks these when it validates the manifest.
_LEFT_TO_THE_HOST = {
    "a system port",
    "preferred and fixed",
    "a check without a path",
    "an empty pattern",
    "its own PORT",
    "a variable that is no name",
    "an unknown signal",
}


def _fixtures() -> Dict[str, Any]:
    for parent in Path(__file__).resolve().parents:
        if (parent / _FIXTURES).is_file():
            return json.loads((parent / _FIXTURES).read_text(encoding="utf-8"))
    pytest.skip("the shared cases are only in the app's repository")


def _define(entry: Dict[str, Any]) -> PersistentProcess:
    snake = {re.sub(r"([A-Z])", r"_\1", key).lower(): value for key, value in entry.items()}
    return define_persistent_process(**snake)


def test_agrees_with_the_host_about_the_shared_cases():
    fixtures = _fixtures()
    unknown = set(_LEFT_TO_THE_HOST)
    for case in fixtures["declarations"]:
        entry = {**fixtures["base"], **case["change"]}
        unknown.discard(case["name"])
        if case["valid"]:
            wanted = {key: value for key, value in entry.items() if value != []}
            wanted.setdefault("argv", [])
            assert _define(entry).to_dict() == wanted, case["name"]
        elif case["name"] not in _LEFT_TO_THE_HOST:
            with pytest.raises(ValueError):
                _define(entry)
    assert not unknown, "cases that no longer exist"


def test_a_small_entry_stays_small():
    entry = define_persistent_process(
        "watch",
        "Watcher",
        "app",
        {"kind": "plugin-python", "module": "demo.watch"},
        {"kind": "alive", "afterMs": 500},
        stdin="open",
    )
    assert entry.to_dict() == {
        "id": "watch",
        "label": "Watcher",
        "scope": "app",
        "program": {"kind": "plugin-python", "module": "demo.watch"},
        "argv": [],
        "ready": {"kind": "alive", "afterMs": 500},
        "stdin": "open",
    }


def test_python_reaches_the_processes_but_waits_instead_of_listening():
    methods = PYTHON_HOST_NAMESPACES["persistentProcesses"]
    assert {"start", "waitUntilReady", "readOutput", "write", "stop"} <= methods
    assert CALLBACK_HOST_METHODS["persistentProcesses"] == {"onChange"}
