"""Variant groups: images that replaced each other in one spot."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from api.services import image_providers as ip
from api.services.file_storage import FileStorageService
from api.services.image_variants import VariantStore

PNG = (b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06"
       b"\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\rIDATx\x9cc\xf8\x0f\x00\x00\x01\x01"
       b"\x00\x05\x18\xd8N\x00\x00\x00\x00IEND\xaeB`\x82")


def _store_file():
    return Path(tempfile.mkdtemp()) / "variants.json"


class TestVariantStore(unittest.TestCase):
    def test_record_starts_group_with_replaced_image_first(self):
        vs = VariantStore(_store_file())
        view = vs.record("assets/generated/a.png", "assets/generated/b.png",
                         reference_path=None, meta={"prompt": "p2"})
        self.assertEqual([v["path"] for v in view["variants"]],
                         ["assets/generated/a.png", "assets/generated/b.png"])
        self.assertEqual(view["index"], 1)
        self.assertEqual(view["variants"][0]["kind"], "original")
        self.assertEqual(view["variants"][1]["kind"], "reimagine")
        self.assertEqual(view["variants"][1]["prompt"], "p2")

    def test_record_appends_to_existing_group_from_any_member(self):
        vs = VariantStore(_store_file())
        vs.record("assets/generated/a.png", "assets/generated/b.png", reference_path=None, meta={})
        # Replacing the first variant (stepped back to it) still extends the group.
        view = vs.record("assets/generated/a.png", "assets/generated/c.png", reference_path="assets/generated/a.png", meta={})
        self.assertEqual([v["path"] for v in view["variants"]], ["assets/generated/a.png", "assets/generated/b.png", "assets/generated/c.png"])
        self.assertEqual(view["variants"][2]["kind"], "edit")
        self.assertEqual(view["variants"][2]["parent"], "assets/generated/a.png")
        self.assertEqual(vs.group_for("assets/generated/b.png")["index"], 1)
        self.assertEqual(len(json.loads(vs.file_path.read_text())["groups"]), 1)

    def test_first_member_metadata_from_history(self):
        vs = VariantStore(_store_file())
        logs = [{"path": "assets/generated/a.png", "prompt": "a lighthouse", "style": "Cinematic",
                 "timestamp": "2026-01-01T00:00:00"}]
        view = vs.record("assets/generated/a.png", "assets/generated/b.png", reference_path=None, meta={}, logs=logs)
        first = view["variants"][0]
        self.assertEqual((first["kind"], first["prompt"], first["style"]),
                         ("generate", "a lighthouse", "Cinematic"))

    def test_group_for_backfills_edit_chain_from_history(self):
        vs = VariantStore(_store_file())
        logs = [
            {"path": "assets/generated/a.png", "prompt": "p", "timestamp": "1"},
            {"path": "assets/generated/b.png", "prompt": "e1", "reference_path": "assets/generated/a.png", "timestamp": "2"},
            {"path": "assets/generated/c.png", "prompt": "e2", "reference_path": "assets/generated/b.png", "timestamp": "3"},
            {"path": "assets/generated/z.png", "prompt": "unrelated", "timestamp": "4"},
        ]
        view = vs.group_for("assets/generated/c.png", logs)
        self.assertEqual([v["path"] for v in view["variants"]], ["assets/generated/a.png", "assets/generated/b.png", "assets/generated/c.png"])
        self.assertEqual(view["index"], 2)
        # Persisted: found again without history.
        self.assertEqual(vs.group_for("assets/generated/a.png")["index"], 0)
        self.assertIsNone(vs.group_for("assets/generated/z.png", logs))

    def test_no_group(self):
        self.assertIsNone(VariantStore(_store_file()).group_for("x.png"))

    def test_remove_and_dissolve(self):
        vs = VariantStore(_store_file())
        vs.record("assets/generated/a.png", "assets/generated/b.png", reference_path=None, meta={})
        vs.record("assets/generated/b.png", "assets/generated/c.png", reference_path=None, meta={})
        self.assertEqual(vs.remove(["assets/generated/b.png"]), ["assets/generated/b.png"])
        self.assertEqual(vs.members("assets/generated/a.png"), ["assets/generated/a.png", "assets/generated/c.png"])
        vs.remove(["assets/generated/c.png"])
        self.assertIsNone(vs.group_for("assets/generated/a.png"))

    def test_corrupt_file_is_kept_aside(self):
        f = _store_file()
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text("{not json", encoding="utf-8")
        vs = VariantStore(f)
        vs.record("assets/generated/a.png", "assets/generated/b.png", reference_path=None, meta={})
        self.assertTrue(list(f.parent.glob("variants.corrupt-*.json")))
        self.assertEqual(vs.members("assets/generated/a.png"), ["assets/generated/a.png", "assets/generated/b.png"])

    def test_json_of_the_wrong_shape_is_kept_aside(self):
        for bad in ("[]", '{"groups": []}', '{"groups": {"g": {"variants": ["a.png"]}}}',
                    '{"groups": {}, "detached": "a.png"}'):
            f = _store_file()
            f.write_text(bad, encoding="utf-8")
            vs = VariantStore(f)
            vs.record("assets/generated/a.png", "assets/generated/b.png", reference_path=None, meta={})
            kept = list(f.parent.glob("variants.corrupt-*.json"))
            self.assertEqual([k.read_text(encoding="utf-8") for k in kept], [bad])

    def test_read_error_leaves_the_file_in_place(self):
        vs = VariantStore(_store_file())
        vs.record("assets/generated/a.png", "assets/generated/b.png", reference_path=None, meta={})
        with patch("builtins.open", side_effect=PermissionError("locked")):
            with self.assertRaises(PermissionError):
                vs.group_for("assets/generated/a.png")
        self.assertEqual(list(vs.file_path.parent.glob("variants.corrupt-*.json")), [])
        self.assertEqual(len(vs.members("assets/generated/a.png")), 2)

    def test_removed_variant_is_not_rebuilt_from_history(self):
        vs = VariantStore(_store_file())
        a, b, c = (f"assets/generated/{n}.png" for n in "abc")
        logs = [{"path": a, "prompt": "p", "timestamp": "1"},
                {"path": b, "reference_path": a, "timestamp": "2"}]
        self.assertEqual(len(vs.group_for(b, logs)["variants"]), 2)
        self.assertEqual(vs.remove([a]), [a])
        self.assertIsNone(vs.group_for(b, logs))
        self.assertIsNone(vs.group_for(a, logs))
        # Replacing the removed image starts a group of its own.
        view = vs.record(a, c, reference_path=None, meta={}, logs=logs)
        self.assertEqual([v["path"] for v in view["variants"]], [a, c])
        self.assertIsNone(vs.group_for(b, logs))

    # ── missing files ──────────────────────────────────────────────────

    def _abc(self):
        vs = VariantStore(_store_file())
        vs.record("assets/generated/a.png", "assets/generated/b.png", reference_path=None, meta={})
        vs.record("assets/generated/b.png", "assets/generated/c.png", reference_path=None, meta={})
        return vs

    def test_group_for_drops_missing_variants_and_saves(self):
        vs = self._abc()
        gone = {"assets/generated/b.png"}
        view = vs.group_for("assets/generated/a.png", exists=lambda p: p not in gone)
        self.assertEqual([v["path"] for v in view["variants"]],
                         ["assets/generated/a.png", "assets/generated/c.png"])
        # Healed on disk, not just in the response.
        self.assertEqual(vs.members("assets/generated/c.png"),
                         ["assets/generated/a.png", "assets/generated/c.png"])

    def test_group_for_keeps_the_looked_up_path_even_when_missing(self):
        vs = self._abc()
        gone = {"assets/generated/a.png", "assets/generated/b.png"}
        view = vs.group_for("assets/generated/a.png", exists=lambda p: p not in gone)
        # a is what the document shows: it stays so the user can step to c.
        self.assertEqual([v["path"] for v in view["variants"]],
                         ["assets/generated/a.png", "assets/generated/c.png"])
        self.assertEqual(view["index"], 0)

    def test_group_dissolves_when_one_variant_is_left(self):
        vs = self._abc()
        gone = {"assets/generated/a.png", "assets/generated/b.png"}
        self.assertIsNone(vs.group_for("assets/generated/c.png", exists=lambda p: p not in gone))
        self.assertEqual(json.loads(vs.file_path.read_text())["groups"], {})

    def test_nothing_on_disk_leaves_group_alone(self):
        # Every file "missing" is far more likely an unreachable folder.
        vs = self._abc()
        view = vs.group_for("assets/generated/a.png", exists=lambda p: False)
        self.assertEqual(len(view["variants"]), 3)

    def test_without_exists_check_nothing_is_pruned(self):
        vs = self._abc()
        self.assertEqual(len(vs.group_for("assets/generated/a.png")["variants"]), 3)

    def test_record_prunes_missing_before_appending(self):
        vs = self._abc()
        gone = {"assets/generated/b.png"}
        view = vs.record("assets/generated/c.png", "assets/generated/d.png", reference_path=None,
                         meta={}, exists=lambda p: p not in gone)
        self.assertEqual([v["path"] for v in view["variants"]],
                         ["assets/generated/a.png", "assets/generated/c.png", "assets/generated/d.png"])

    def test_record_restarts_group_when_survivors_dissolve_it(self):
        vs = VariantStore(_store_file())
        vs.record("assets/generated/a.png", "assets/generated/b.png", reference_path=None, meta={})
        gone = {"assets/generated/a.png"}
        view = vs.record("assets/generated/b.png", "assets/generated/c.png", reference_path=None,
                         meta={}, exists=lambda p: p not in gone)
        self.assertEqual([v["path"] for v in view["variants"]],
                         ["assets/generated/b.png", "assets/generated/c.png"])

    def test_backfill_skips_files_gone_from_disk(self):
        vs = VariantStore(_store_file())
        logs = [
            {"path": "assets/generated/a.png", "prompt": "p", "timestamp": "1"},
            {"path": "assets/generated/b.png", "reference_path": "assets/generated/a.png", "timestamp": "2"},
            {"path": "assets/generated/c.png", "reference_path": "assets/generated/b.png", "timestamp": "3"},
        ]
        gone = {"assets/generated/b.png"}
        view = vs.group_for("assets/generated/c.png", logs, exists=lambda p: p not in gone)
        self.assertEqual([v["path"] for v in view["variants"]],
                         ["assets/generated/a.png", "assets/generated/c.png"])

    def test_record_rejects_non_image_paths(self):
        vs = VariantStore(_store_file())
        for bad in ("assets/generated/variants.json", "chapters/one.md",
                    "assets/generated/../x.png", "assets/generated/.hidden.png",
                    "https://example.com/a.png"):
            with self.assertRaises(ValueError, msg=bad):
                vs.record(bad, "assets/generated/b.png", reference_path=None, meta={})


class FakeProvider:
    def generate(self, prompt, reference_bytes=None):
        return ip.GeneratedImage(data=PNG, mime_type="image/png")


class TestVariantEndpoints(unittest.TestCase):
    def setUp(self):
        tmp = Path(tempfile.mkdtemp())
        self.svc = FileStorageService(base_dir=str(tmp))
        # Never the user's real settings or linked workspace.
        self.svc.settings_path = tmp / "settings.json"
        self.svc.workspace_dir = tmp / "ws"
        self.svc.outputs_dir = tmp / "ws" / "outputs"
        (tmp / "ws" / "chapters").mkdir(parents=True)
        self.ws = tmp / "ws"
        from api.main import app
        import api.routers.images as images_router
        self.router = images_router
        self.client = TestClient(app)
        self.patches = [
            patch.object(images_router, "storage", self.svc),
            patch.object(images_router, "get_image_provider", return_value=FakeProvider()),
            patch.object(self.svc, "get_settings", return_value={
                "image_endpoints": {"p": {"provider": "openai-compatible", "model": "m"}},
                "active_image_endpoint": "p",
            }),
        ]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()

    def _gen(self, **body):
        r = self.client.post("/api/images/generate", json={"prompt": "x", **body})
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def test_generate_with_replaces_builds_group(self):
        first = self._gen()["path"]
        self.assertIsNone(self.client.get("/api/images/variants", params={"path": first}).json()["group"])
        second = self._gen(replaces=first)  # Re-imagine
        self.assertEqual(second["variants"]["index"], 1)
        third = self._gen(replaces=second["path"], reference_path=second["path"])  # Imagine again
        group = self.client.get("/api/images/variants", params={"path": first}).json()["group"]
        self.assertEqual([v["path"] for v in group["variants"]], [first, second["path"], third["path"]])
        self.assertEqual([v["kind"] for v in group["variants"]], ["generate", "reimagine", "edit"])
        self.assertTrue(all(v["exists"] for v in group["variants"]))
        self.assertEqual(group["variants"][2]["model"], "m")

    def test_plain_generate_has_no_group(self):
        self.assertIsNone(self._gen()["variants"])

    def test_remove_refuses_current(self):
        a = self._gen()["path"]
        b = self._gen(replaces=a)["path"]
        r = self.client.post("/api/images/variants/remove", json={"paths": [b], "current": b})
        self.assertEqual(r.status_code, 400)

    def test_remove_deletes_only_unreferenced_generated_files(self):
        a = self._gen()["path"]
        b = self._gen(replaces=a)["path"]
        c = self._gen(replaces=b)["path"]
        # b is still used by a saved chapter; a is not.
        (self.ws / "chapters" / "one.md").write_text(f"![x]({b})\n", encoding="utf-8")
        r = self.client.post("/api/images/variants/remove",
                             json={"paths": [a, b], "current": c, "delete_files": True})
        self.assertEqual(r.status_code, 200, r.text)
        data = r.json()
        self.assertEqual(sorted(data["removed"]), sorted([a, b]))
        self.assertEqual(data["deleted"], [a])
        self.assertEqual(data["in_use"], [b])
        self.assertFalse((self.ws / a).exists())
        self.assertTrue((self.ws / b).exists())
        self.assertIsNone(data["group"])  # only c left → no group

    def test_open_chapter_counts_by_live_images_not_its_save(self):
        a = self._gen()["path"]
        b = self._gen(replaces=a)["path"]
        c = self._gen(replaces=b)["path"]
        # The saved chapter still shows a (autosave pending); the live doc
        # has already stepped to c. a's file may go; b is live elsewhere.
        (self.ws / "chapters" / "open.md").write_text(f"![x]({a})\n", encoding="utf-8")
        data = self.client.post("/api/images/variants/remove", json={
            "paths": [a, b], "current": c, "delete_files": True,
            "open_file": "chapters/open.md", "open_file_images": [c, b],
        }).json()
        self.assertEqual(data["deleted"], [a])
        self.assertEqual(data["in_use"], [b])
        self.assertFalse((self.ws / a).exists())

    def test_open_chapter_images_count_in_any_relative_form(self):
        a = self._gen()["path"]
        b = self._gen(replaces=a)["path"]
        c = self._gen(replaces=b)["path"]
        data = self.client.post("/api/images/variants/remove", json={
            "paths": [a, b], "current": c, "delete_files": True,
            "open_file": "chapters/open.md", "open_file_images": [f"./{a}", f"/{b}"],
        }).json()
        self.assertEqual(data["deleted"], [])
        self.assertEqual(sorted(data["in_use"]), sorted([a, b]))

    def test_remove_without_delete_keeps_files(self):
        a = self._gen()["path"]
        b = self._gen(replaces=a)["path"]
        c = self._gen(replaces=b)["path"]
        data = self.client.post("/api/images/variants/remove",
                                json={"paths": [a], "current": c}).json()
        self.assertEqual(data["deleted"], [])
        self.assertTrue((self.ws / a).exists())
        self.assertEqual([v["path"] for v in data["group"]["variants"]], [b, c])

    def test_replaces_that_is_not_an_asset_image_records_nothing(self):
        for bad in ("assets/generated/variants.json", "https://example.com/a.png",
                    "assets/generated/missing.png"):
            data = self._gen(replaces=bad)
            self.assertIsNone(data["variants"], bad)
        self.assertFalse((self.ws / "assets" / "generated" / "variants.json").exists())

    def test_unreadable_chapter_keeps_every_file(self):
        a = self._gen()["path"]
        b = self._gen(replaces=a)["path"]
        c = self._gen(replaces=b)["path"]
        (self.ws / "chapters" / "one.md").write_text("no images here", encoding="utf-8")
        with patch.object(self.svc, "read_input_file", side_effect=PermissionError("locked")):
            data = self.client.post("/api/images/variants/remove",
                                    json={"paths": [a], "current": c, "delete_files": True}).json()
        self.assertEqual(data["removed"], [a])
        self.assertEqual(data["deleted"], [])
        self.assertEqual(data["in_use"], [a])
        self.assertTrue((self.ws / a).exists())

    def test_failed_delete_is_reported(self):
        a = self._gen()["path"]
        b = self._gen(replaces=a)["path"]
        c = self._gen(replaces=b)["path"]
        with patch.object(Path, "unlink", side_effect=PermissionError("in use")):
            data = self.client.post("/api/images/variants/remove",
                                    json={"paths": [a], "current": c, "delete_files": True}).json()
        self.assertEqual(data["deleted"], [])
        self.assertEqual(data["failed"], [a])

    def test_lookup_drops_variant_deleted_outside_the_app(self):
        a = self._gen()["path"]
        b = self._gen(replaces=a)["path"]
        c = self._gen(replaces=b)["path"]
        (self.ws / b).unlink()
        group = self.client.get("/api/images/variants", params={"path": c}).json()["group"]
        self.assertEqual([v["path"] for v in group["variants"]], [a, c])
        self.assertTrue(all(v["exists"] for v in group["variants"]))
        stored = json.loads((self.ws / "assets" / "generated" / "variants.json").read_text())
        paths = [v["path"] for g in stored["groups"].values() for v in g["variants"]]
        self.assertNotIn(b, paths)

    def test_lookup_of_missing_shown_image_still_lists_survivors(self):
        a = self._gen()["path"]
        b = self._gen(replaces=a)["path"]
        (self.ws / b).unlink()
        group = self.client.get("/api/images/variants", params={"path": b}).json()["group"]
        self.assertEqual([(v["path"], v["exists"]) for v in group["variants"]], [(a, True), (b, False)])
        self.assertEqual(group["index"], 1)

    def test_generate_replacing_into_group_with_missing_member(self):
        a = self._gen()["path"]
        b = self._gen(replaces=a)["path"]
        (self.ws / a).unlink()
        c = self._gen(replaces=b)
        self.assertEqual([v["path"] for v in c["variants"]["variants"]], [b, c["path"]])

    def test_media_resolve_rejects_hidden_parts(self):
        for bad in ("assets/generated/.x.png", "assets/.cache/x.png", "assets/generated/../x.png"):
            with self.assertRaises(ValueError, msg=bad):
                self.svc.media_resolve(bad)


if __name__ == "__main__":
    unittest.main()
