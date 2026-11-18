"""Which documents reference which assets (commit dialog pre-selection)."""
import unittest

from api.services.asset_references import find_asset_references


class TestFindAssetReferences(unittest.TestCase):
    def test_matches_plain_prefixed_and_encoded_paths(self):
        docs = [
            ("a.md", "![x](assets/generated/one.png)"),
            ("b.md", "![x](./assets/generated/two%20words.png)"),
            ("c.md", "no images here"),
        ]
        found = find_asset_references(
            ["assets/generated/one.png", "assets/generated/two words.png", "assets/generated/three.png"], docs)
        self.assertEqual(found, {
            "assets/generated/one.png": ["a.md"],
            "assets/generated/two words.png": ["b.md"],
            "assets/generated/three.png": [],
        })

    def test_lists_every_referencing_document_in_order(self):
        docs = [("z.md", "assets/a.png"), ("a.md", "see assets/a.png")]
        self.assertEqual(find_asset_references(["assets/a.png"], docs), {"assets/a.png": ["z.md", "a.md"]})

    def test_no_assets(self):
        self.assertEqual(find_asset_references([], [("a.md", "assets/a.png")]), {})


if __name__ == "__main__":
    unittest.main()
