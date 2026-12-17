"""End-to-end checks for the bundled hatch-pet helper. Run with Python + Pillow."""

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "skills/built-in/hatch-pet/scripts/pet_atlas.py"
COUNTS = (6, 8, 8, 4, 5, 8, 6, 6, 6, 8, 8)


class PetAtlasTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.out = root / "test pet"
        self.frames = root / "frames"
        self.frames.mkdir()
        for row, count in enumerate(COUNTS):
            for col in range(count):
                frame = Image.new("RGBA", (192, 208))
                frame.paste((row, col, 210, 255), (9, 12, 180, 194))
                frame.save(self.frames / f"r{row:02}c{col:02}.png")
        self.pack = [
            "pack",
            self.frames,
            self.out,
            "--id",
            "sky-cat",
            "--name",
            "小猫",
            "--description",
            "A flying kitten",
        ]

    def cli(self, *args, error=None):
        result = subprocess.run(
            [sys.executable, "-B", SCRIPT, *args],
            check=False,
            text=True,
            capture_output=True,
        )
        self.stderr = result.stderr
        if error is None:
            self.assertEqual(result.returncode, 0, result.stderr)
        else:
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(error, result.stderr)
            self.assertNotIn("Traceback", result.stderr)
        return result.stdout

    def test_default_pack_and_offline_preview(self):
        report = self.cli(*self.pack)
        metadata = self.out / "pet.json"
        atlas = self.out / "spritesheet.webp"
        self.assertEqual(set(self.out.iterdir()), {metadata, atlas})
        for path in (metadata, atlas):
            self.assertIn(str(path.resolve()), report)
        self.assertEqual(
            json.loads(metadata.read_text(encoding="utf-8")),
            {
                "id": "sky-cat",
                "displayName": "小猫",
                "description": "A flying kitten",
                "spriteVersionNumber": 2,
                "spritesheetPath": atlas.name,
            },
        )
        with Image.open(atlas) as image:
            self.assertEqual(image.size, (1536, 2288))
            for row, count in enumerate(COUNTS):
                for col in range(8):
                    pixel = image.getpixel((192 * col + 40, 208 * row + 40))
                    if col < count:
                        self.assertEqual(pixel, (row, col, 210, 255))
                    else:
                        self.assertEqual(pixel[3], 0)
        preview = self.out.parent / "check.html"
        self.cli("check", self.out, "--preview", preview)
        self.assertIn("data:image/webp;base64,", preview.read_text(encoding="utf-8"))
        self.cli("check", self.out, "--preview", preview, error="exist")
        self.cli(*self.pack, error="exist")

    def test_offline_preview_escapes_display_name(self):
        name = "<img src=x onerror=alert(1)>"
        self.pack[self.pack.index("小猫")] = name
        self.cli(*self.pack, "--format", "png")
        preview = self.out.parent / "preview.html"
        self.cli("check", self.out, "--preview", preview)
        text = preview.read_text(encoding="utf-8")
        self.assertNotIn(name, text)
        self.assertTrue("&lt;img src=x onerror=alert(1)&gt;" in text)
        self.assertIn("data:image/png;base64,", text)

    def test_incomplete_or_invalid_cells_never_publish_a_pair(self):
        slot = self.frames / "r10c07.png"
        slot.unlink()
        self.cli(*self.pack, error=slot.name)
        self.assertFalse(self.out.exists())
        for size, alpha in [((191, 208), 0), ((192, 208), 0), ((192, 208), 255)]:
            Image.new("RGBA", size, (20, 0, 0, alpha)).save(slot)
            self.cli(*self.pack, error=slot.name)
            self.assertFalse(self.out.exists())
        slot.write_bytes((self.frames / "r09c00.png").read_bytes())
        self.cli(*self.pack, error="gaze")
        self.assertFalse(self.out.exists())

    def test_unchanged_silhouette_prompts_visual_review_without_blocking(self):
        self.cli(*self.pack)
        result = self.cli("check", self.out)
        self.assertIn("OK", result)
        self.assertIn("unchanged silhouette", self.stderr)
        self.assertIn("1, 2, 3, 4, 5, 6, 7, 8", self.stderr)

    def test_static_motion_is_rejected(self):
        for col in range(1, 4):
            (self.frames / f"r03c{col:02}.png").write_bytes(
                (self.frames / "r03c00.png").read_bytes()
            )
        self.cli(*self.pack, error="row 3")
        self.assertFalse(self.out.exists())

    def test_check_enforces_cognia_manifest_and_image_contract(self):
        self.cli(*self.pack, "--format", "png")
        self.cli("check", self.out)
        path = self.out / "pet.json"
        original = json.loads(path.read_text(encoding="utf-8"))
        for key, value in [
            ("id", "bad--slug"),
            ("id", "x" * 65),
            ("displayName", "🐈" * 51),
            ("description", " "),
            ("description", "x" * 501),
            ("spriteVersionNumber", 1),
            ("spritesheetPath", "../spritesheet.png"),
        ]:
            path.write_text(json.dumps({**original, key: value}), encoding="utf-8")
            self.cli("check", self.out, error=key)
        path.write_bytes(b" " * 65537)
        self.cli("check", self.out, error="pet.json")
        path.write_text(json.dumps(original), encoding="utf-8")
        atlas = self.out / "spritesheet.png"
        Image.new("RGBA", (1536, 1872)).save(atlas)
        self.cli("check", self.out, error="spritesheet.png")
        Image.new("RGBA", (1536, 2288)).save(atlas, format="WEBP")
        self.cli("check", self.out, error="spritesheet.png")
        with atlas.open("wb") as handle:
            handle.truncate(25 * 1024 * 1024 + 1)
        self.cli("check", self.out, error="spritesheet.png")


if __name__ == "__main__":
    unittest.main()
