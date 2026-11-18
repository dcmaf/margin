import json
import unittest

from api.services.image_group_summary import parse_variant_groups, summarize_image_group_changes


def groups_json(groups):
    return json.dumps({"version": 1, "groups": groups})


def v(path, kind="generate", prompt=None):
    out = {"path": f"assets/generated/{path}", "kind": kind}
    if prompt:
        out["prompt"] = prompt
    return out


class TestParseVariantGroups(unittest.TestCase):
    def test_missing_or_empty_text_is_no_groups(self):
        self.assertEqual(parse_variant_groups(None), {})
        self.assertEqual(parse_variant_groups("  "), {})

    def test_invalid_json_or_shape_is_none(self):
        self.assertIsNone(parse_variant_groups("{not json"))
        self.assertIsNone(parse_variant_groups('{"groups": []}'))

    def test_drops_malformed_variants(self):
        text = groups_json({"g1": {"variants": [v("a.png"), {"kind": "edit"}, "junk"]}, "g2": "bad"})
        self.assertEqual(parse_variant_groups(text), {"g1": [v("a.png")]})


class TestSummarizeImageGroupChanges(unittest.TestCase):
    def test_new_group_lists_variants_with_kind_and_prompt(self):
        after = groups_json({"g1": {"variants": [v("a.png", prompt="harbor at dawn"), v("b.png", "edit")]}})
        self.assertEqual(
            summarize_image_group_changes(None, after),
            ['New image group for a.png (2 variants): a.png (generate, prompt: "harbor at dawn"); b.png (edit)'],
        )

    def test_added_and_removed_variants_in_existing_group(self):
        before = groups_json({"g1": {"variants": [v("a.png"), v("b.png", "edit")]}})
        after = groups_json({"g1": {"variants": [v("a.png"), v("c.png", "reimagine", "stormy\nsky")]}})
        self.assertEqual(
            summarize_image_group_changes(before, after),
            ['Image group for a.png: added c.png (reimagine, prompt: "stormy sky") — removed b.png (now 2 variants)'],
        )

    def test_unchanged_groups_produce_no_lines(self):
        same = groups_json({"g1": {"variants": [v("a.png"), v("b.png")]}})
        self.assertEqual(summarize_image_group_changes(same, same), [])

    def test_dissolved_group(self):
        before = groups_json({"g1": {"variants": [v("a.png"), v("b.png")]}})
        self.assertEqual(
            summarize_image_group_changes(before, groups_json({})),
            ["Image group for a.png dissolved (2 variants ungrouped)"],
        )

    def test_deleted_and_unparseable_files(self):
        self.assertEqual(
            summarize_image_group_changes("{}", None),
            ["All image variant groups removed (image-group file deleted)"],
        )
        self.assertEqual(
            summarize_image_group_changes(None, "{oops"),
            ["Image variant groups changed (file could not be parsed)"],
        )

    def test_long_prompts_are_shortened(self):
        after = groups_json({"g1": {"variants": [v("a.png", prompt="x" * 300)]}})
        line = summarize_image_group_changes(None, after)[0]
        self.assertIn("…", line)
        self.assertLess(len(line), 200)

    def test_line_count_is_capped(self):
        after = groups_json({f"g{i}": {"variants": [v(f"{i}.png")]} for i in range(30)})
        lines = summarize_image_group_changes(None, after, max_lines=5)
        self.assertEqual(len(lines), 6)
        self.assertEqual(lines[-1], "… and 25 more image group changes")


if __name__ == "__main__":
    unittest.main()
