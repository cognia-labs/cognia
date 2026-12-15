import tempfile
import unittest
import zipfile
from pathlib import Path

from footprint import archive, compare, layers, payload


class FootprintTest(unittest.TestCase):
    def test_compressed_and_expanded_are_independent(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            package = root / "test.apk"
            with zipfile.ZipFile(package, "w", zipfile.ZIP_DEFLATED) as files:
                files.writestr("assets/a", b"a" * 4096)
                files.writestr("lib/b", b"b" * 512)
            result = archive(package)
            self.assertEqual(result["downloadBytes"], package.stat().st_size)
            self.assertEqual(result["expandedBytes"], 4608)
            self.assertEqual(result["largest"][0], {"path": "assets/a", "bytes": 4096})
            self.assertEqual(payload(root)["expandedBytes"], package.stat().st_size)

    def test_reused_layers_do_not_count_towards_the_update(self):
        previous = layers([{"digest": "a", "size": 10}, {"digest": "b", "size": 20}])
        current = layers([{"digest": "a", "size": 10}, {"digest": "c", "size": 18}])
        self.assertEqual(compare(current, previous), {"downloadBytes": -2, "newLayerBytes": 18})
        self.assertEqual(compare(current, None), {})

    def test_measure_each_distribution_format(self):
        self.assertEqual(
            compare({"installerBytes": 108, "updaterBytes": 90}, {"installerBytes": 123, "updaterBytes": 86}),
            {"installerBytes": -15, "updaterBytes": 4},
        )


if __name__ == "__main__":
    unittest.main()
