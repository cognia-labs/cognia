"""Typed manifest mirror for ``persistentProcesses`` (ADR-0277).

A persistent process is a long-lived local program that the host runs for a
plugin: a dev server, a model server, a database, a file watcher, or a program
that answers commands. ``define_persistent_process`` builds one manifest entry
and refuses what the host would refuse for its shape; the host checks the rest,
such as the port numbers, when it validates the manifest. ``to_dict()`` emits
the camelCase manifest form.

At run time a Python plugin uses ``cognia.ctx.persistentProcesses``. A callback
cannot cross the plugin's stdio, so instead of ``onChange`` it waits::

    process = await cognia.ctx.persistentProcesses.start("api")
    process = await cognia.ctx.persistentProcesses.waitUntilReady(
        process["instanceId"]
    )
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Dict, List, Mapping, Optional, Sequence, Set

#: What the host allows in one plugin, and in one entry.
MAX_PERSISTENT_PROCESSES = 16
MAX_PERSISTENT_PROCESS_PORTS = 4

_NAME = re.compile(r"[A-Za-z0-9._-]{1,64}")
_PROGRAM_KINDS = ("requires", "plugin-dir", "workspace", "plugin-python")
_READY_KINDS = ("http", "listen", "output", "alive")


def _one_of(value: Any, allowed: Sequence[str], label: str) -> None:
    if value not in allowed:
        raise ValueError(f"{label} must be one of {', '.join(allowed)}, not {value!r}")


@dataclass(frozen=True)
class PersistentProcess:
    """One ``persistentProcesses`` entry (mirrors ``PluginPersistentProcessDef``)."""

    id: str
    label: str
    scope: str
    program: Dict[str, Any]
    ready: Dict[str, Any]
    argv: List[Dict[str, Any]] = field(default_factory=list)
    label_key: Optional[str] = None
    parameters: Optional[Dict[str, Any]] = None
    key_param: Optional[str] = None
    ports: List[Dict[str, Any]] = field(default_factory=list)
    exposure: Optional[str] = None
    env: Dict[str, Any] = field(default_factory=dict)
    pass_env: List[str] = field(default_factory=list)
    start_timeout_ms: Optional[int] = None
    stop: Optional[Dict[str, Any]] = None
    preview: Optional[Dict[str, Any]] = None
    stdin: Optional[str] = None

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {
            "id": self.id,
            "label": self.label,
            "scope": self.scope,
            "program": dict(self.program),
            "argv": [dict(token) for token in self.argv],
            "ready": dict(self.ready),
        }
        optional = {
            "labelKey": self.label_key,
            "parameters": self.parameters,
            "keyParam": self.key_param,
            "ports": [dict(port) for port in self.ports] or None,
            "exposure": self.exposure,
            "env": dict(self.env) or None,
            "passEnv": list(self.pass_env) or None,
            "startTimeoutMs": self.start_timeout_ms,
            "stop": self.stop,
            "preview": self.preview,
            "stdin": self.stdin,
        }
        out.update({key: value for key, value in optional.items() if value is not None})
        return out


def define_persistent_process(
    id: str,
    label: str,
    scope: str,
    program: Mapping[str, Any],
    ready: Mapping[str, Any],
    *,
    argv: Sequence[Mapping[str, Any]] = (),
    label_key: Optional[str] = None,
    parameters: Optional[Mapping[str, Any]] = None,
    key_param: Optional[str] = None,
    ports: Sequence[Mapping[str, Any]] = (),
    exposure: Optional[str] = None,
    env: Optional[Mapping[str, Any]] = None,
    pass_env: Sequence[str] = (),
    start_timeout_ms: Optional[int] = None,
    stop: Optional[Mapping[str, Any]] = None,
    preview: Optional[Mapping[str, Any]] = None,
    stdin: Optional[str] = None,
) -> PersistentProcess:
    """Construct a validated ``PersistentProcess``.

    ``stdin="open"`` lets the plugin talk to the process with
    ``ctx.persistentProcesses.write``. Such a process ends when the app restarts.
    """
    if not isinstance(id, str) or not _NAME.fullmatch(id):
        raise ValueError("the id needs 1 to 64 letters, digits, '-', '_' or '.'")
    if not isinstance(label, str) or not label.strip():
        raise ValueError("label must be a non-empty string")
    _one_of(scope, ("workspace", "app"), "scope")
    _one_of(program.get("kind"), _PROGRAM_KINDS, "the kind of the program")
    if program["kind"] == "workspace" and scope == "app":
        raise ValueError("a program of the workspace needs the scope 'workspace'")
    _one_of(ready.get("kind"), _READY_KINDS, "the kind of the ready check")
    if exposure is not None:
        _one_of(exposure, ("loopback", "network"), "exposure")
    if stdin is not None:
        _one_of(stdin, ("closed", "open"), "stdin")

    if len(ports) > MAX_PERSISTENT_PROCESS_PORTS:
        raise ValueError(f"at most {MAX_PERSISTENT_PROCESS_PORTS} ports are allowed")
    names: Set[Any] = {port.get("name") for port in ports}
    if len(names) < len(ports) or not all(
        isinstance(name, str) and _NAME.fullmatch(name) for name in names
    ):
        raise ValueError("every port needs a name of its own")
    declared = (parameters or {}).get("properties", {})
    for token in argv:
        kinds = [kind for kind in ("literal", "param", "port") if kind in token]
        if len(kinds) != 1:
            raise ValueError("an argument is a literal, a param or a port")
        if kinds[0] == "param" and token["param"] not in declared:
            raise ValueError(f"the parameter {token['param']!r} is not declared")
        if kinds[0] == "port" and token["port"] not in names:
            raise ValueError(f"the port {token['port']!r} is not declared")
    if key_param is not None and key_param not in declared:
        raise ValueError("key_param must name a declared parameter")
    used = [ready.get("port")] if ready["kind"] in ("http", "listen") else []
    used += [preview.get("port")] if preview is not None else []
    used += [value.get("port") for value in (env or {}).values() if isinstance(value, Mapping)]
    for name in used:
        if name not in names:
            raise ValueError(f"the port {name!r} is not declared")

    return PersistentProcess(
        id=id,
        label=label,
        scope=scope,
        program=dict(program),
        ready=dict(ready),
        argv=[dict(token) for token in argv],
        label_key=label_key,
        parameters=dict(parameters) if parameters is not None else None,
        key_param=key_param,
        ports=[dict(port) for port in ports],
        exposure=exposure,
        env=dict(env or {}),
        pass_env=list(pass_env),
        start_timeout_ms=start_timeout_ms,
        stop=dict(stop) if stop is not None else None,
        preview=dict(preview) if preview is not None else None,
        stdin=stdin,
    )
