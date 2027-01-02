"""``cognia.ctx`` — the plugin -> host RPC surface (ADR-0145).

The point of these tests is that the surface is *the contract*, not a copy of
it: a namespace exists here exactly when its catalog entry lists ``python``.
"""

from __future__ import annotations

import asyncio

import pytest

import cognia
from cognia._generated_contract import API_NAMESPACE_CONTRACTS
from cognia.ctx import CALLBACK_HOST_METHODS, PYTHON_HOST_NAMESPACES, Ctx, pack_params
from cognia.runtime import HostCallError, Runtime, reset_active_runtime


@pytest.fixture(autouse=True)
def fresh_runtime():
    yield reset_active_runtime()
    reset_active_runtime()


def _record_calls(runtime: Runtime, result=None):
    seen = []

    def handler(method, params):
        seen.append((method, params))
        return result

    runtime.set_host_call_handler(handler)
    return seen


# -- the surface is the contract -------------------------------------------


def test_namespaces_are_exactly_the_contracts_python_entries():
    expected = {
        namespace["id"]
        for namespace in API_NAMESPACE_CONTRACTS
        if "python" in (namespace.get("runtimes") or ())
    }
    assert set(PYTHON_HOST_NAMESPACES) == expected
    # Guards the direction that matters: someone dropping "python" from the
    # catalog silently removes a capability plugins already depend on.
    assert expected >= {
        "a2ui",
        "agent",
        "ai",
        "chat",
        "contextPanels",
        "fs",
        "git",
        "logger",
        "secrets",
        "storage",
        "ui",
        "workspace",
    }


def test_methods_are_exactly_the_contracts_methods():
    for namespace in API_NAMESPACE_CONTRACTS:
        if "python" not in (namespace.get("runtimes") or ()):
            continue
        expected = {
            method["name"] for method in namespace["methods"]
            if "python" in method.get("runtimes", namespace["runtimes"])
        }
        assert PYTHON_HOST_NAMESPACES[namespace["id"]] == expected
        # `dir()` lists what attribute access resolves at THIS level, so a
        # grouped method contributes its group head (`sessions`) rather than
        # the dotted name — the same shape as the TypeScript object.
        # A method that needs a callback is refused, so it is not listed.
        assert set(dir(getattr(cognia.ctx, namespace["id"]))) == {
            name.split(".", 1)[0] for name in expected - CALLBACK_HOST_METHODS[namespace["id"]]
        }


def test_grouped_methods_are_reachable_the_way_typescript_spells_them(fresh_runtime):
    # `ctx.agent.sessions.create(...)`, not `ctx.call("agent.sessions.create")`.
    seen = _record_calls(fresh_runtime, result={"id": "s1"})
    assert asyncio.run(cognia.ctx.agent.sessions.create(title="Wiki Q&A")) == {"id": "s1"}
    assert seen == [("agent.sessions.create", {"title": "Wiki Q&A"})]

    group = cognia.ctx.agent.sessions
    assert "create" in dir(group)
    assert "agent.sessions" in repr(group)

    with pytest.raises(AttributeError) as unknown:
        cognia.ctx.agent.sessions.nope
    assert "ctx.agent.sessions has no member 'nope'" in str(unknown.value)


def test_callback_methods_are_named_but_refused():
    # A namespace is open to python as a whole; a method that hands the host a
    # function is not, in either direction. Refusing by name beats a confusing
    # host-side failure after a round trip.
    assert CALLBACK_HOST_METHODS["chat"] == {"use", "registerLinkMatcher"}
    # `a2ui.registerComponent` and `a2ui.registerTemplate` return void (host-owned)
    # and take JS/React callbacks, so the catalog withholds them from python runtimes.
    assert "registerComponent" not in PYTHON_HOST_NAMESPACES["a2ui"]
    assert "registerTemplate" not in PYTHON_HOST_NAMESPACES["a2ui"]
    assert "register" in CALLBACK_HOST_METHODS["contextPanels"]

    for method in CALLBACK_HOST_METHODS["chat"]:
        with pytest.raises(AttributeError) as excinfo:
            getattr(cognia.ctx.chat, method)
        assert "registers a host-side callback" in str(excinfo.value)
        assert "plugin.json" in str(excinfo.value)


def test_callback_methods_are_derived_from_the_contract_not_a_local_list():
    for namespace in API_NAMESPACE_CONTRACTS:
        if "python" not in (namespace.get("runtimes") or ()):
            continue
        expected = {
            method["name"]
            for method in namespace["methods"]
            if "python" in method.get("runtimes", namespace["runtimes"])
            and (
                method.get("takesCallback", False)
                or (method.get("resourceEffect") or {}).get("kind") == "returned-disposer"
            )
        }
        assert CALLBACK_HOST_METHODS[namespace["id"]] == expected


def test_a_host_owned_registration_that_takes_a_callback_is_refused(fresh_runtime):
    # These return nothing (or a handle), so only the marking tells them apart
    # from the data registrations next to them.
    refused = {
        "agent": ["context.registerProvider", "guardrails.register", "registerExternalAgentAdapter"],
        "decisions": ["registerProvider"],
        "workspace": ["registerBackend"],
    }
    for namespace, methods in refused.items():
        for path in methods:
            assert path in CALLBACK_HOST_METHODS[namespace]
            target = getattr(cognia.ctx, namespace)
            *groups, leaf = path.split(".")
            for group in groups:
                target = getattr(target, group)
            with pytest.raises(AttributeError, match="registers a host-side callback"):
                getattr(target, leaf)

    seen = _record_calls(fresh_runtime)
    asyncio.run(cognia.ctx.agent.registerMcpServerPreset({"id": "p"}))
    asyncio.run(cognia.ctx.agent.context.unregisterProvider("p"))
    assert [method for method, _ in seen] == [
        "agent.registerMcpServerPreset",
        "agent.context.unregisterProvider",
    ]


def test_the_declarative_panel_surface_is_callable_from_python(fresh_runtime):
    # The half of `contextPanels` / `a2ui` that carries only data is what makes
    # a `kind: "a2ui"` panel work from a Python plugin. If either of these
    # regressed to "namespace withheld", that panel class would be dormant.
    seen = _record_calls(fresh_runtime, result=None)
    asyncio.run(cognia.ctx.a2ui.createSurface(surfaceId="wiki", surfaceType="panel"))
    asyncio.run(cognia.ctx.a2ui.updateComponents(surfaceId="wiki", components=[]))
    asyncio.run(cognia.ctx.contextPanels.reveal(panelId="reader"))
    asyncio.run(cognia.ctx.chat.addContextSelection(title="Overview", snapshot="..."))
    assert [method for method, _ in seen] == [
        "a2ui.createSurface",
        "a2ui.updateComponents",
        "contextPanels.reveal",
        "chat.addContextSelection",
    ]


def test_unknown_namespace_and_method_fail_fast_with_alternatives():
    with pytest.raises(AttributeError) as unknown_namespace:
        cognia.ctx.nope
    assert "no namespace 'nope'" in str(unknown_namespace.value)
    assert "storage" in str(unknown_namespace.value)

    with pytest.raises(AttributeError) as unknown_method:
        cognia.ctx.storage.nope
    assert "has no member 'nope'" in str(unknown_method.value)
    assert "getOrDefault" in str(unknown_method.value)


def test_namespaces_the_contract_withholds_are_not_reachable():
    # `db` exists on the TS context but has no python-routable surface — `ai`
    # used to sit beside it until the catalog opened it, which is why this
    # still names a namespace at all: the SDK must honour the withheld list
    # rather than exposing namespaces optimistically.
    for withheld in ("db",):
        assert withheld not in PYTHON_HOST_NAMESPACES
        with pytest.raises(AttributeError):
            getattr(cognia.ctx, withheld)


# -- call shapes ------------------------------------------------------------


def test_pack_params_mirrors_the_host_packing():
    assert pack_params((), {"prompt": "hi"}) == {"prompt": "hi"}
    assert pack_params(("a", 2), {}) == {"args": ["a", 2]}
    assert pack_params(({"prompt": "hi"},), {}) == {"prompt": "hi"}
    assert pack_params((), {}) == {}
    assert pack_params(("a",), {"b": 1}) == {"args": ["a"], "b": 1}


def test_ui_open_view_container_reaches_the_host_positionally(fresh_runtime):
    # `ctx.ui.openViewContainer` is the only opener for a `location: "panel"`
    # view container. The host method takes the id as its first argument, so
    # the positional call must arrive as a lone `args` array.
    seen = _record_calls(fresh_runtime, result=None)
    asyncio.run(cognia.ctx.ui.openViewContainer("report"))
    assert seen == [("ui.openViewContainer", {"args": ["report"]})]


def test_ai_embed_reaches_the_host_now_the_namespace_is_open(fresh_runtime):
    # The catalog edit opened ctx.ai wholesale; `embed` is the method that
    # motivated it, and the one with a plain JSON-shaped return.
    seen = _record_calls(fresh_runtime, result=[[0.1, 0.2]])
    assert asyncio.run(
        cognia.ctx.ai.embed(["hello"], {"model": "m1"})
    ) == [[0.1, 0.2]]
    assert seen == [("ai.embed", {"args": [["hello"], {"model": "m1"}]})]


def test_ai_registerProvider_is_named_but_refused_as_a_callback(fresh_runtime):
    # Opening the namespace does not open a method whose return is a disposer:
    # the SDK knows the name and says why the call cannot cross the wire.
    assert "registerProvider" in CALLBACK_HOST_METHODS["ai"]
    with pytest.raises(AttributeError) as excinfo:
        cognia.ctx.ai.registerProvider
    assert "host-side callback" in str(excinfo.value)


def test_keyword_and_positional_calls_reach_the_handler(fresh_runtime):
    seen = _record_calls(fresh_runtime, result={"text": "ok"})

    assert asyncio.run(cognia.ctx.agent.run(prompt="hi")) == {"text": "ok"}
    assert asyncio.run(cognia.ctx.logger.info("line")) == {"text": "ok"}

    assert seen == [
        ("agent.run", {"prompt": "hi"}),
        ("logger.info", {"args": ["line"]}),
    ]


@pytest.mark.parametrize("permission_mode", ["acceptEdits", "bypassPermissions"])
def test_bot_external_agent_mode_crosses_the_existing_serialized_context(fresh_runtime, permission_mode):
    options = {
        "runId": "bot-run",
        "workspace": {"id": "owned-workspace", "runId": "bot-run"},
        "model": "swe-2-max",
        "permissionMode": permission_mode,
        "invocationId": "implementation-1",
    }
    seen = _record_calls(fresh_runtime, result={"status": "completed", "sessionId": "session"})
    result = asyncio.run(cognia.ctx.agent.runExternalAgent("devin", "Run local checks", options))
    assert result["status"] == "completed"
    assert seen == [
        ("agent.runExternalAgent", {"args": ["devin", "Run local checks", options]})
    ]


def test_async_handlers_are_awaited(fresh_runtime):
    async def handler(method, params):
        await asyncio.sleep(0)
        return f"{method}:{params.get('key')}"

    fresh_runtime.set_host_call_handler(handler)
    assert asyncio.run(cognia.ctx.storage.get(key="k")) == "storage.get:k"


def test_run_sync_drives_the_coroutine_off_the_loop(fresh_runtime):
    _record_calls(fresh_runtime, result="done")
    assert cognia.ctx.run_sync(cognia.ctx.ui.showToast(message="hi")) == "done"


def test_run_sync_refuses_inside_a_running_loop(fresh_runtime):
    _record_calls(fresh_runtime, result="done")

    async def main():
        pending = cognia.ctx.ui.showToast(message="hi")
        try:
            with pytest.raises(RuntimeError) as excinfo:
                cognia.ctx.run_sync(pending)
            assert "cannot be called from a running event loop" in str(excinfo.value)
        finally:
            # run_sync raised before awaiting it; closing keeps the suite free
            # of "never awaited" warnings that would mask a real leak later.
            pending.close()

    asyncio.run(main())


def test_call_escape_hatch_bypasses_validation(fresh_runtime):
    seen = _record_calls(fresh_runtime, result=None)
    asyncio.run(cognia.ctx.call("ai.generateText", {"prompt": "hi"}))
    assert seen == [("ai.generateText", {"prompt": "hi"})]


# -- no host attached -------------------------------------------------------


def test_without_a_host_the_call_raises_rather_than_returning_none(fresh_runtime):
    # A silent None from ctx.storage.get reads as a cache miss; that bug
    # survives a test suite. Refusing loudly does not.
    with pytest.raises(HostCallError) as excinfo:
        asyncio.run(cognia.ctx.storage.get(key="k"))
    assert "no host attached" in str(excinfo.value)
    assert "set_host_call_handler" in str(excinfo.value)


def test_context_ctx_is_pinned_to_its_own_runtime():
    own = Runtime()
    seen = _record_calls(own, result="from-own")
    context = cognia.create_context(runtime=own)

    # The active runtime has no handler at all; if `Context.ctx` resolved the
    # active runtime instead of its own, this would raise.
    assert asyncio.run(context.ctx.logger.info("x")) == "from-own"
    assert seen == [("logger.info", {"args": ["x"]})]


def test_module_level_ctx_follows_the_active_runtime():
    first = reset_active_runtime()
    _record_calls(first, result="first")
    assert asyncio.run(cognia.ctx.logger.info("x")) == "first"

    second = reset_active_runtime()
    _record_calls(second, result="second")
    assert asyncio.run(cognia.ctx.logger.info("x")) == "second"


def test_ctx_repr_and_dir_are_useful():
    assert "7 namespaces" in repr(cognia.ctx) or "namespaces" in repr(cognia.ctx)
    assert "storage" in dir(cognia.ctx)
    assert isinstance(Ctx(), Ctx)


def test_team_namespace_is_open_to_python():
    """``ctx.team`` was frontend/hybrid only, so a Python plugin could START a
    Squad through ``ctx.agent.runTeam`` and could not READ one, which inverts
    the safety story ``lib/plugin/api/team-api.ts`` tells about itself."""
    assert "team" in PYTHON_HOST_NAMESPACES


def test_team_carries_reads_writes_and_run_control():
    methods = PYTHON_HOST_NAMESPACES["team"]
    for name in ("listTeams", "listTasks", "moveTask", "instantiateTemplate"):
        assert name in methods, name
    # Run control shipped with this namespace rather than staying only on
    # ``ctx.agent``, so a plugin holding ``ctx.team`` can act on what it reads.
    for name in ("start", "pause", "resume", "stop"):
        assert name in methods, name


def test_user_scheduler_namespace_is_open_to_python():
    """``ctx.userScheduler`` is request/response end to end and its writes are
    policy-gated and attributed on the host, so it is opened to python.
    ``ctx.scheduler`` is not: its task handlers are functions registered in
    the JS runtime, which a python process cannot provide."""
    methods = PYTHON_HOST_NAMESPACES["userScheduler"]
    for name in (
        "getPolicy",
        "listTasks",
        "getTask",
        "createTask",
        "updateTask",
        "pauseTask",
        "resumeTask",
        "deleteTask",
        "runTaskNow",
        "listExecutions",
        "getExecution",
        "cancelExecution",
        "getUpcoming",
    ):
        assert name in methods, name
    assert "scheduler" not in PYTHON_HOST_NAMESPACES


def test_bot_publication_references_survive_serialized_host_response(fresh_runtime):
    import json
    from cognia.bot import BotPublicationReference

    reference = BotPublicationReference(
        sourceRunId="run-owned", repository="owner/repo", branch="bot/issue-25",
        headSha="a" * 40, snapshotId="snapshot-owned",
        sourcePayload={"kind": "issue", "number": 25, "mode": "implement"},
    )
    response = json.loads(json.dumps({"id": "installation", "publications": [reference]}))
    seen = _record_calls(fresh_runtime, result=response)
    result = asyncio.run(cognia.ctx.bots.getInstallation(runId="monitor-run"))
    assert result["publications"] == [reference]
    assert seen == [("bots.getInstallation", {"runId": "monitor-run"})]


def test_external_agents_namespace_is_open_to_python():
    """ADR-0216: ``ctx.externalAgents`` reads and manages external-agent
    configurations through the host's guarded, secret-free API."""
    methods = PYTHON_HOST_NAMESPACES["externalAgents"]
    for name in (
        "list",
        "get",
        "getReadiness",
        "listPresets",
        "listRuntimes",
        "getSettings",
        "listDelegationRules",
        "create",
        "createFromPreset",
        "update",
        "duplicate",
        "remove",
        "setEnabled",
        "connect",
        "disconnect",
        "addDelegationRule",
        "updateDelegationRule",
        "removeDelegationRule",
        "reorderDelegationRules",
        "updateSettings",
    ):
        assert name in methods, name


def test_external_agents_on_change_is_named_but_refused_as_a_callback():
    """A change listener cannot cross stdio; Python declares the
    ``onExternalAgentConfigChange`` hook instead."""
    assert "onChange" in CALLBACK_HOST_METHODS["externalAgents"]
    with pytest.raises(AttributeError, match="host-side callback"):
        cognia.ctx.externalAgents.onChange
    assert cognia.PluginHook.ON_EXTERNAL_AGENT_CONFIG_CHANGE.value == "onExternalAgentConfigChange"


def test_external_agents_call_shapes_reach_the_host(fresh_runtime):
    seen = _record_calls(fresh_runtime, result={"id": "cfg-2"})

    asyncio.run(cognia.ctx.externalAgents.list())
    asyncio.run(cognia.ctx.externalAgents.get("cfg-1"))
    asyncio.run(
        cognia.ctx.externalAgents.createFromPreset("claude-code", {"name": "Work Claude"})
    )
    asyncio.run(
        cognia.ctx.externalAgents.update("cfg-1", {"defaultPermissionMode": "plan"})
    )
    asyncio.run(cognia.ctx.externalAgents.duplicate("cfg-1", {"stateIsolation": "isolated"}))
    asyncio.run(cognia.ctx.externalAgents.create({"name": "X", "protocol": "acp"}))
    asyncio.run(cognia.ctx.externalAgents.setEnabled("cfg-1", False))

    assert seen == [
        ("externalAgents.list", {}),
        ("externalAgents.get", {"args": ["cfg-1"]}),
        (
            "externalAgents.createFromPreset",
            {"args": ["claude-code", {"name": "Work Claude"}]},
        ),
        ("externalAgents.update", {"args": ["cfg-1", {"defaultPermissionMode": "plan"}]}),
        ("externalAgents.duplicate", {"args": ["cfg-1", {"stateIsolation": "isolated"}]}),
        # A lone mapping is the params object itself; the host unpacks it as
        # the single `input` argument.
        ("externalAgents.create", {"name": "X", "protocol": "acp"}),
        ("externalAgents.setEnabled", {"args": ["cfg-1", False]}),
    ]


def test_ipc_nested_calls_and_discovery_use_the_python_method_subset(fresh_runtime):
    assert PYTHON_HOST_NAMESPACES["events"] == {
        "ipc.call", "ipc.callStream", "ipc.getExposedMethods", "ipc.describeExposedMethods", "bus.emit",
    }
    seen = _record_calls(fresh_runtime, result={"value": 3})
    assert asyncio.run(cognia.ctx.events.ipc.call("math", "add", [1, 2])) == {"value": 3}
    asyncio.run(cognia.ctx.events.ipc.getExposedMethods("math"))
    asyncio.run(cognia.ctx.events.ipc.describeExposedMethods("math"))
    assert seen == [
        ("events.ipc.call", {"args": ["math", "add", [1, 2]]}),
        ("events.ipc.getExposedMethods", {"args": ["math"]}),
        ("events.ipc.describeExposedMethods", {"args": ["math"]}),
    ]
    with pytest.raises(AttributeError):
        cognia.ctx.events.ipc.expose
    with pytest.raises(AttributeError):
        cognia.ctx.events.ipc.exposeStream
    assert PYTHON_HOST_NAMESPACES["libraries"] == {"call", "tryCall", "callStream"}
    asyncio.run(cognia.ctx.events.bus.emit("updated", {"version": 1}))
    asyncio.run(cognia.ctx.libraries.tryCall("math", "add", [1, 2]))
    assert seen[-2:] == [
        ("events.bus.emit", {"args": ["updated", {"version": 1}]}),
        ("libraries.tryCall", {"args": ["math", "add", [1, 2]]}),
    ]
    with pytest.raises(AttributeError):
        cognia.ctx.events.bus.on
    with pytest.raises(AttributeError):
        cognia.ctx.libraries.register


def test_service_discovery_is_a_regular_host_call(fresh_runtime):
    methods = [{"name": "watch", "streaming": True}]
    seen = _record_calls(fresh_runtime, result=methods)
    assert asyncio.run(cognia.ctx.services.describeExposedMethods("weather")) == methods
    assert seen == [("services.describeExposedMethods", {"args": ["weather"]})]


def test_chat_stream_pulls_and_closes(fresh_runtime):
    actions = []
    stream_ids = set()

    def handler(method, params):
        assert method == "ai.chat"
        stream_ids.add(params["$stream"]["id"])
        action = params["$stream"]["action"]
        actions.append(action)
        if action == "open":
            assert params["args"] == [["hello"], {"model": "chosen"}]
        if action == "next":
            return {"value": "first", "done": False}

    fresh_runtime.set_host_call_handler(handler)

    async def run():
        stream = cognia.ctx.chat_stream(["hello"], {"model": "chosen"})
        assert actions == []
        assert await stream.__anext__() == "first"
        assert actions == ["open", "next"]
        await stream.aclose()

    asyncio.run(run())
    assert actions == ["open", "next", "close"]
    assert len(stream_ids) == 1


def test_run_streamed_yields_events_and_passes_over_a_quiet_host(fresh_runtime):
    actions = []
    replies = iter([
        {"done": False, "value": {"type": "run-start", "agentId": "r1"}},
        {"done": False, "waiting": True},
        {"done": False, "value": {"type": "text-delta", "delta": "Hi"}},
    ])

    def handler(method, params):
        assert method == "agent.runStreamed"
        action = params["$stream"]["action"]
        actions.append(action)
        if action == "open":
            assert params["args"] == ["Say hi", {"model": "m"}]
        if action == "next":
            return next(replies)

    fresh_runtime.set_host_call_handler(handler)

    async def run():
        stream = cognia.ctx.run_streamed("Say hi", {"model": "m"})
        assert (await stream.__anext__())["agentId"] == "r1"
        assert (await stream.__anext__())["delta"] == "Hi"
        await stream.aclose()

    asyncio.run(run())
    assert actions == ["open", "next", "next", "next", "close"]


def test_sessions_are_driven_by_id(fresh_runtime):
    seen = _record_calls(fresh_runtime, result={"text": "ok"})

    async def run():
        sessions = cognia.ctx.agent.sessions
        await sessions.send("s1", "hello", {"model": "m"})
        await sessions.history("s1")
        await sessions.end("s1")

    asyncio.run(run())
    assert seen == [
        ("agent.sessions.send", {"args": ["s1", "hello", {"model": "m"}]}),
        ("agent.sessions.history", {"args": ["s1"]}),
        ("agent.sessions.end", {"args": ["s1"]}),
    ]


def test_derived_loggers_send_their_steps_with_each_line(fresh_runtime):
    seen = _record_calls(fresh_runtime)

    async def run():
        log = cognia.ctx.logger.child("import").withContext({"job": 7})
        await log.info("row", {"n": 1})
        await cognia.ctx.logger.withContext({"job": 8}).warn("slow")

    asyncio.run(run())
    assert seen == [
        ("logger.info", {
            "args": ["row", {"n": 1}],
            "$logger": [["child", "import"], ["withContext", {"job": 7}]],
        }),
        ("logger.warn", {"args": ["slow"], "$logger": [["withContext", {"job": 8}]]}),
    ]
    with pytest.raises(AttributeError):
        cognia.ctx.logger.child("import").nope


def test_supports_answers_before_the_call(fresh_runtime):
    def supports(method):
        return asyncio.run(cognia.ctx.supports(method))

    assert supports("agent.sessions.send")
    assert supports("prompts.unregister")
    for refused in ("agent.registerTool", "fs.watch", "window.create", "agent.nope", "agent", ""):
        assert not supports(refused), refused


@pytest.mark.parametrize("path", ["events.ipc", "services", "libraries"])
def test_rpc_stream_is_lazy_preserves_chunks_and_releases(fresh_runtime, path):
    namespace = cognia.ctx
    for segment in path.split("."):
        namespace = getattr(namespace, segment)
    actions = []
    chunks = iter([{"done": False, "value": {"content": 42}}, {"done": True}])

    def handler(method, params):
        assert method == f"{path}.callStream"
        action = params["$stream"]["action"]
        actions.append(action)
        if action == "open":
            assert params["args"] == ["numbers", "watch", [1], {"timeoutMs": 1000}]
        if action == "next":
            return next(chunks)

    fresh_runtime.set_host_call_handler(handler)

    async def run():
        stream = namespace.callStream("numbers", "watch", [1], {"timeoutMs": 1000})
        assert actions == []
        assert [chunk async for chunk in stream] == [{"content": 42}]

    asyncio.run(run())
    assert actions == ["open", "next", "next"]


@pytest.mark.parametrize("failure", ["open", "next"])
def test_pull_stream_preserves_initial_error(fresh_runtime, failure):
    actions = []

    def host(method, params):
        action = params["$stream"]["action"]
        actions.append(action)
        if action in {failure, "close"}:
            raise RuntimeError(action)

    fresh_runtime.set_host_call_handler(host)

    async def consume():
        await cognia.ctx.chat_stream(["hello"]).__anext__()

    with pytest.raises(RuntimeError, match=failure):
        asyncio.run(consume())
    assert actions == (["open"] if failure == "open" else ["open", "next", "close"])
