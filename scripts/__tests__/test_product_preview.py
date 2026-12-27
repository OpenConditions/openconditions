"""Exercise the digest fence entirely offline."""

import hashlib
import runpy
import unittest
from pathlib import Path
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "publish-product-release.py"
Registry = runpy.run_path(str(SCRIPT))["Registry"]


class PreviewTests(unittest.TestCase):
    def test_preview_requires_stable_intended_version(self):
        manifest = b"expected"
        expected = "sha256:" + hashlib.sha256(manifest).hexdigest()
        registry = Registry("unused")
        for preview, version in [
            (None, None),
            (b"other", b"other"),
            (manifest, b"other"),
            (None, b"other"),
        ]:
            with (
                self.subTest(preview=preview, version=version),
                patch.object(
                    registry, "manifest", side_effect=[manifest, preview, version]
                ),
                patch("subprocess.run", side_effect=AssertionError("unexpected copy")),
                self.assertRaisesRegex(ValueError, "version changed before preview"),
            ):
                registry.preview("ingest", "1.0.0", expected)

        with (
            patch.object(registry, "manifest", side_effect=[manifest] * 3),
            patch("subprocess.run", side_effect=AssertionError("unnecessary copy")),
        ):
            registry.preview("ingest", "1.0.0", expected)


if __name__ == "__main__":
    unittest.main()
