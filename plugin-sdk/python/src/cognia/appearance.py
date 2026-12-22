"""Typed manifest mirrors for the appearance capability family (ADR-0026/0030).

Python author-facing helpers mirroring the TypeScript ``define-*`` helpers for
declarative appearance contributions:

* ``theme``             → ``PluginThemeContribution``     (manifest ``themes``)
* ``theme-pack``        → ``PluginThemePackContribution`` (manifest ``themePacks``)
* ``font-contribution`` → ``PluginFontContribution``      (manifest ``fonts``)
* ``wallpaper``         → ``PluginWallpaperContribution`` (manifest ``wallpapers``)
* ``composer-decoration`` → ``PluginComposerDecorationContribution``
  (manifest ``composerDecorations``)
* ``ambient-effect``    → ``PluginAmbientEffectContribution`` (manifest ``ambientEffects``)

Each helper builds a validated dataclass whose ``to_dict()`` emits the camelCase
shape the host reads from the manifest. Structured sub-objects (a theme pack's
``applies`` block, a font's ``files``, a wallpaper ``source`` union) are carried
as plain dicts/lists.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, List, Mapping, Optional

# font-display strategies (PluginFontContribution.display).
_FONT_DISPLAY = frozenset({"swap", "block", "fallback", "optional", "auto"})
# wallpaper source kinds (PluginWallpaperContribution.source.kind).
_WALLPAPER_SOURCE_KINDS = frozenset({"image", "gradient", "color"})


def _require(value: str, label: str) -> None:
    if not value or not value.strip():
        raise ValueError(f"{label} must be a non-empty string")


# -- theme ------------------------------------------------------------------


@dataclass(frozen=True)
class Theme:
    """A theme contribution (mirrors the ``PluginThemeContribution`` union).

    Exactly one payload is carried: ``colors`` (a full manifest color map),
    ``vscode_json_path`` (import a VSCode theme JSON), or ``css_variables``
    (scoped CSS custom-property overrides).
    """

    id: str
    name: str
    is_dark: Optional[bool] = None
    colors: Optional[Dict[str, Any]] = None
    vscode_json_path: Optional[str] = None
    css_variables: Optional[Dict[str, str]] = None

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"id": self.id, "name": self.name}
        if self.vscode_json_path is not None:
            # The vscode variant has no isDark field.
            out["vscodeJsonPath"] = self.vscode_json_path
            return out
        if self.is_dark is not None:
            out["isDark"] = self.is_dark
        if self.colors is not None:
            out["colors"] = dict(self.colors)
        elif self.css_variables is not None:
            out["cssVariables"] = dict(self.css_variables)
        return out


def define_theme(
    id: str,
    name: str,
    *,
    is_dark: Optional[bool] = None,
    colors: Optional[Mapping[str, Any]] = None,
    vscode_json_path: Optional[str] = None,
    css_variables: Optional[Mapping[str, str]] = None,
) -> Theme:
    """Construct a validated ``Theme``. Provide exactly one of ``colors`` /
    ``vscode_json_path`` / ``css_variables``."""
    _require(id, "theme id")
    _require(name, "theme name")
    payloads = [
        p is not None for p in (colors, vscode_json_path, css_variables)
    ]
    if sum(payloads) != 1:
        raise ValueError(
            "theme must provide exactly one of colors / vscode_json_path / "
            "css_variables"
        )
    return Theme(
        id=id,
        name=name,
        is_dark=is_dark,
        colors=dict(colors) if colors is not None else None,
        vscode_json_path=vscode_json_path,
        css_variables=dict(css_variables) if css_variables is not None else None,
    )


# -- theme-pack -------------------------------------------------------------


@dataclass(frozen=True)
class ThemePack:
    """A theme-pack contribution (mirrors ``PluginThemePackContribution``)."""

    id: str
    name: str
    applies: Dict[str, Any]
    description: Optional[str] = None
    preview: Optional[Dict[str, Any]] = None

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {
            "id": self.id,
            "name": self.name,
            "applies": dict(self.applies),
        }
        if self.description is not None:
            out["description"] = self.description
        if self.preview is not None:
            out["preview"] = dict(self.preview)
        return out


def define_theme_pack(
    id: str,
    name: str,
    applies: Mapping[str, Any],
    *,
    description: Optional[str] = None,
    preview: Optional[Mapping[str, Any]] = None,
) -> ThemePack:
    """Construct a validated ``ThemePack``. ``applies`` references sibling
    contributions (themeId / fontFamily / wallpaperId / density / …)."""
    _require(id, "theme pack id")
    _require(name, "theme pack name")
    if applies is None:
        raise ValueError("theme pack must provide an 'applies' block")
    return ThemePack(
        id=id,
        name=name,
        applies=dict(applies),
        description=description,
        preview=dict(preview) if preview is not None else None,
    )


# -- font-contribution ------------------------------------------------------


@dataclass(frozen=True)
class FontContribution:
    """A font contribution (mirrors ``PluginFontContribution``). Keyed by
    ``family``."""

    family: str
    files: List[Dict[str, Any]]
    display: Optional[str] = None
    unicode_range: Optional[str] = None

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {
            "family": self.family,
            "files": [dict(f) for f in self.files],
        }
        if self.display is not None:
            out["display"] = self.display
        if self.unicode_range is not None:
            out["unicodeRange"] = self.unicode_range
        return out


def define_font_contribution(
    family: str,
    files: List[Mapping[str, Any]],
    *,
    display: Optional[str] = None,
    unicode_range: Optional[str] = None,
) -> FontContribution:
    """Construct a validated ``FontContribution``. ``display`` (if set) must be
    one of ``swap`` / ``block`` / ``fallback`` / ``optional`` / ``auto``."""
    _require(family, "font family")
    if not files:
        raise ValueError("font contribution must declare at least one file")
    if display is not None and display not in _FONT_DISPLAY:
        raise ValueError(
            f"unknown font display {display!r}; expected one of "
            f"{sorted(_FONT_DISPLAY)}"
        )
    return FontContribution(
        family=family,
        files=[dict(f) for f in files],
        display=display,
        unicode_range=unicode_range,
    )


# -- wallpaper --------------------------------------------------------------


@dataclass(frozen=True)
class Wallpaper:
    """A wallpaper contribution (mirrors ``PluginWallpaperContribution``)."""

    id: str
    name: str
    source: Dict[str, Any]

    def to_dict(self) -> Dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "source": dict(self.source),
        }


def define_wallpaper(
    id: str,
    name: str,
    source: Mapping[str, Any],
) -> Wallpaper:
    """Construct a validated ``Wallpaper``. ``source.kind`` must be one of
    ``image`` / ``gradient`` / ``color``."""
    _require(id, "wallpaper id")
    _require(name, "wallpaper name")
    if not source or "kind" not in source:
        raise ValueError("wallpaper source must be a mapping with a 'kind' field")
    kind = source["kind"]
    if kind not in _WALLPAPER_SOURCE_KINDS:
        raise ValueError(
            f"unknown wallpaper source kind {kind!r}; expected one of "
            f"{sorted(_WALLPAPER_SOURCE_KINDS)}"
        )
    return Wallpaper(id=id, name=name, source=dict(source))


# -- composer-decoration & ambient-effect -----------------------------------

_LOCAL_PARTICLE_PRESETS = frozenset({"snow", "petals", "rain", "sparks"})
_AMBIENT_PRESETS = frozenset({"snowfall", "petals", "stardust", "rain"})
_AMBIENT_SHAPES = frozenset({"flake", "dot", "petal", "star", "spark"})


@dataclass(frozen=True)
class ComposerDecoration:
    """Declarative composer decoration contribution (mirrors ``PluginComposerDecorationContribution``)."""

    id: str
    name: str
    corners: Optional[Dict[str, Any]] = None
    top_rim_cap: Optional[Dict[str, Any]] = None
    local_particles: Optional[Dict[str, Any]] = None
    focus_glow_color: Optional[Dict[str, str]] = None

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"id": self.id, "name": self.name}
        if self.corners is not None:
            out["corners"] = dict(self.corners)
        if self.top_rim_cap is not None:
            out["topRimCap"] = dict(self.top_rim_cap)
        if self.local_particles is not None:
            out["localParticles"] = dict(self.local_particles)
        if self.focus_glow_color is not None:
            out["focusGlowColor"] = dict(self.focus_glow_color)
        return out


def define_composer_decoration(
    id: str,
    name: str,
    *,
    corners: Optional[Mapping[str, Any]] = None,
    top_rim_cap: Optional[Mapping[str, Any]] = None,
    local_particles: Optional[Mapping[str, Any]] = None,
    focus_glow_color: Optional[Mapping[str, str]] = None,
) -> ComposerDecoration:
    """Construct a validated ``ComposerDecoration`` contribution."""
    _require(id, "composer decoration id")
    _require(name, "composer decoration name")
    if local_particles is not None:
        preset = local_particles.get("preset")
        if preset not in _LOCAL_PARTICLE_PRESETS:
            raise ValueError(
                f"unknown local particle preset {preset!r}; expected one of "
                f"{sorted(_LOCAL_PARTICLE_PRESETS)}"
            )
    return ComposerDecoration(
        id=id,
        name=name,
        corners=dict(corners) if corners is not None else None,
        top_rim_cap=dict(top_rim_cap) if top_rim_cap is not None else None,
        local_particles=dict(local_particles) if local_particles is not None else None,
        focus_glow_color=dict(focus_glow_color) if focus_glow_color is not None else None,
    )


@dataclass(frozen=True)
class AmbientEffect:
    """Declarative full-viewport ambient effect contribution (mirrors ``PluginAmbientEffectContribution``)."""

    id: str
    name: str
    preset: str
    shape: Optional[str] = None
    color: Optional[Dict[str, str]] = None
    intensity: Optional[float] = None
    center_column_calm: Optional[float] = None

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"id": self.id, "name": self.name, "preset": self.preset}
        if self.shape is not None:
            out["shape"] = self.shape
        if self.color is not None:
            out["color"] = dict(self.color)
        if self.intensity is not None:
            out["intensity"] = self.intensity
        if self.center_column_calm is not None:
            out["centerColumnCalm"] = self.center_column_calm
        return out


def define_ambient_effect(
    id: str,
    name: str,
    preset: str,
    *,
    shape: Optional[str] = None,
    color: Optional[Mapping[str, str]] = None,
    intensity: Optional[float] = None,
    center_column_calm: Optional[float] = None,
) -> AmbientEffect:
    """Construct a validated ``AmbientEffect`` contribution."""
    _require(id, "ambient effect id")
    _require(name, "ambient effect name")
    if preset not in _AMBIENT_PRESETS:
        raise ValueError(
            f"unknown ambient effect preset {preset!r}; expected one of "
            f"{sorted(_AMBIENT_PRESETS)}"
        )
    if shape is not None and shape not in _AMBIENT_SHAPES:
        raise ValueError(
            f"unknown ambient effect shape {shape!r}; expected one of "
            f"{sorted(_AMBIENT_SHAPES)}"
        )
    return AmbientEffect(
        id=id,
        name=name,
        preset=preset,
        shape=shape,
        color=dict(color) if color is not None else None,
        intensity=intensity,
        center_column_calm=center_column_calm,
    )
