"""The wiki's language, and the panel's chrome, follow the app.

Decision 26 of the design pass: the wiki is written in the app's language
unless the user picks one. Both halves of that are easy to ship broken in a way
nothing notices — a hardcoded ``"en"`` default reads as "working" to an English
reviewer, and an untranslated panel label reads as "working" until someone
switches the app to Chinese.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

import main
from repowiki import host as host_module
from repowiki.host import HostBridge, forget_registered_prompts, prompt_label_keys, set_host
from repowiki.llm.prompts import EDITABLE_PROMPTS
from repowiki.panel import DEFAULT_LABELS

LOCALES = json.loads(
    (Path(main.__file__).parent / "plugin.json").read_text(encoding="utf-8")
)["i18n"]["locales"]


class FakeI18n:
    """Stands in for ``ctx.i18n`` and records every call that reaches the host."""

    def __init__(self, locale="en", raises=None):
        self._locale = locale
        self._raises = raises
        self.calls: list[str] = []

    async def getCurrentLocale(self):  # noqa: N802 — mirrors the host method
        self.calls.append("getCurrentLocale")
        if self._raises:
            raise self._raises
        return self._locale

    async def t(self, key):
        self.calls.append(f"t:{key}")
        return key


class FakeCtx:
    def __init__(self, i18n):
        self.i18n = i18n


class FakeCognia:
    def __init__(self, i18n):
        self.ctx = FakeCtx(i18n)


class FakePromptHost(HostBridge):
    """Stands in for ``ctx.prompts.register``; nothing here reaches a host."""

    def __init__(self, raises=None):
        self.raises = raises
        self.registrations: list[list[dict]] = []

    async def prompts_register(self, declarations):
        if self.raises:
            raise self.raises
        self.registrations.append(declarations)
        return {"promptIds": [f"plugin:cognia-repowiki/{entry['id']}" for entry in declarations]}


@pytest.fixture(autouse=True)
def reset_module_state(monkeypatch):
    monkeypatch.setattr(main, "_LOCALE", "", raising=False)
    monkeypatch.setattr(main, "_LABELS", dict(DEFAULT_LABELS), raising=False)
    monkeypatch.setattr(main, "_PROMPTS_LOCALE", None, raising=False)
    set_host(FakePromptHost())
    yield
    forget_registered_prompts()
    set_host(None)


def _bundle(monkeypatch, **locales):
    monkeypatch.setattr(main, "_bundled_strings", lambda: locales)


def _install(i18n, monkeypatch):
    monkeypatch.setattr(main, "cognia", FakeCognia(i18n))
    return i18n


async def test_the_wiki_follows_the_app_language_when_the_user_picked_none(monkeypatch):
    _install(FakeI18n(locale="zh-CN"), monkeypatch)
    monkeypatch.setattr(main, "get_config", lambda: {})

    await main._resolve_locale_and_labels()
    assert main._config().language == "zh"


async def test_an_explicit_setting_beats_the_app_language(monkeypatch):
    _install(FakeI18n(locale="zh-CN"), monkeypatch)
    monkeypatch.setattr(main, "get_config", lambda: {"language": "ja"})

    await main._resolve_locale_and_labels()
    assert main._config().language == "ja"


async def test_an_unmapped_locale_falls_back_to_english_rather_than_a_locale_code(monkeypatch):
    # `_lang_instruction` looks the value up in a table; a miss silently means
    # English, so passing "de-DE" through would look like it worked.
    _install(FakeI18n(locale="de-DE"), monkeypatch)
    monkeypatch.setattr(main, "get_config", lambda: {})

    await main._resolve_locale_and_labels()
    assert main._config().language == "en"


async def test_panel_labels_come_back_translated(monkeypatch):
    _install(FakeI18n(locale="zh-CN"), monkeypatch)
    await main._resolve_locale_and_labels()

    assert main._LABELS == {key: LOCALES["zh-CN"][key] for key in DEFAULT_LABELS}
    assert main._LABELS["panel.rescan"] != DEFAULT_LABELS["panel.rescan"]


async def test_startup_asks_the_host_for_the_locale_and_nothing_per_string(monkeypatch):
    # Each `ctx.i18n.t` is a round trip to the host; one per string was 28 of
    # the 31 calls a start made.
    fake = FakePromptHost()
    set_host(fake)
    i18n = _install(FakeI18n(locale="zh-CN"), monkeypatch)
    await main._resolve_locale_and_labels()
    await main._register_prompts()

    assert i18n.calls == ["getCurrentLocale"]
    assert len(fake.registrations) == 1


async def test_an_unresolved_key_stays_english_instead_of_painting_the_key(monkeypatch):
    # The current locale, then the bundle's English, then the built-in English.
    # Painting "panel.rescan" into a button is the failure this guards.
    _bundle(
        monkeypatch,
        **{"en": {"panel.snapshot": "Saved copy"}, "zh-CN": {"panel.empty": "空"}},
    )
    _install(FakeI18n(locale="zh-CN"), monkeypatch)
    await main._resolve_locale_and_labels()

    assert main._LABELS == {
        **DEFAULT_LABELS,
        "panel.snapshot": "Saved copy",
        "panel.empty": "空",
    }


async def test_a_manifest_without_a_bundle_leaves_an_english_panel(monkeypatch, tmp_path):
    main._bundled_strings.cache_clear()
    monkeypatch.setattr(main, "__file__", str(tmp_path / "main.py"))
    _install(FakeI18n(locale="zh-CN"), monkeypatch)
    try:
        await main._resolve_locale_and_labels()
        assert main._LABELS == DEFAULT_LABELS
    finally:
        main._bundled_strings.cache_clear()


async def test_a_host_with_no_i18n_leaves_an_english_panel_rather_than_failing(monkeypatch):
    # Headless, or an older host. The panel it had before this existed.
    _install(FakeI18n(raises=RuntimeError("no such namespace")), monkeypatch)
    monkeypatch.setattr(main, "get_config", lambda: {})

    await main._resolve_locale_and_labels()
    assert main._LABELS == DEFAULT_LABELS
    assert main._config().language == "en"


async def test_the_panel_re_asks_the_locale_because_it_cannot_subscribe(monkeypatch):
    # `i18n.onLocaleChange` hands the host a callback, which is the one thing
    # that cannot cross the stdio boundary (ADR-0145). Re-asking when the panel
    # opens is the poll that stands in for the subscription — without it, a
    # user who switches the app to Chinese keeps an English panel until the
    # plugin is reloaded.
    i18n = _install(FakeI18n(locale="en"), monkeypatch)
    monkeypatch.setattr(main, "get_config", lambda: {})
    monkeypatch.setattr(main, "_SCANS", {}, raising=False)

    async def _noop(_surface_id, *, create=False):
        return {}

    monkeypatch.setattr(main, "_push_panel", _noop)

    await main.repowiki_build_panel("cognia-repowiki:session:s1")
    assert main._LABELS == DEFAULT_LABELS

    i18n._locale = "zh-CN"
    await main.repowiki_build_panel("cognia-repowiki:session:s1")
    assert main._LABELS["panel.rescan"] == LOCALES["zh-CN"]["panel.rescan"]

    # And back: nothing of the previous language is left behind.
    i18n._locale = "en"
    await main.repowiki_build_panel("cognia-repowiki:session:s1")
    assert main._LABELS == DEFAULT_LABELS
    assert i18n.calls == ["getCurrentLocale"] * 3


# -- Prompt Center slots -----------------------------------------------------


async def test_prompt_slots_are_titled_in_the_app_language(monkeypatch):
    fake = FakePromptHost()
    set_host(fake)
    _bundle(monkeypatch, **{"zh-CN": {"prompt.chat.title": "向百科提问"}})
    _install(FakeI18n(locale="zh-CN"), monkeypatch)
    await main._resolve_locale_and_labels()
    await main._register_prompts()

    assert len(fake.registrations) == 1
    titles = {entry["id"]: entry["title"] for entry in fake.registrations[0]}
    assert titles["chat"] == "向百科提问"
    # An untranslated key keeps the English title, never the raw key.
    assert titles["overview"] == EDITABLE_PROMPTS["overview"].title
    assert main._PROMPTS_LOCALE == "zh-CN"


async def test_every_prompt_slot_has_a_title_and_description_in_both_languages():
    for locale in ("en", "zh-CN"):
        assert set(prompt_label_keys()) <= set(LOCALES[locale])


async def test_prompt_slots_are_registered_again_only_when_the_language_changes(monkeypatch):
    fake = FakePromptHost()
    set_host(fake)
    i18n = _install(FakeI18n(locale="en"), monkeypatch)

    await main._resolve_locale_and_labels()
    await main._register_prompts()
    await main._register_prompts()
    assert len(fake.registrations) == 1

    i18n._locale = "zh-CN"
    await main._resolve_locale_and_labels()
    await main._register_prompts()
    assert len(fake.registrations) == 2


async def test_a_failed_registration_is_retried_at_the_next_chance(monkeypatch):
    fake = FakePromptHost(raises=RuntimeError("no prompts namespace"))
    set_host(fake)
    _install(FakeI18n(locale="en"), monkeypatch)

    await main._resolve_locale_and_labels()
    await main._register_prompts()
    assert main._PROMPTS_LOCALE is None

    fake.raises = None
    await main._register_prompts()
    assert len(fake.registrations) == 1
    assert main._PROMPTS_LOCALE == "en"


async def test_shutdown_forgets_the_slots(monkeypatch):
    fake = FakePromptHost()
    set_host(fake)
    _install(FakeI18n(locale="en"), monkeypatch)
    monkeypatch.setattr(main, "_SCANS", {}, raising=False)
    await main._resolve_locale_and_labels()
    await main._register_prompts()

    await main.on_shutdown()

    assert main._PROMPTS_LOCALE is None
    assert host_module._REGISTERED_PROMPTS == set()
