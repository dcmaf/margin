"""Export: source loading, referenced-asset collection, Markdown/HTML/EPUB output.

Storage is built without running FileStorageService.__init__, so these tests
never read or write the real settings file or the user's linked workspace.
"""
import io
import json
import re
import shutil
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch
from xml.etree import ElementTree as ET

from fastapi.testclient import TestClient

from api.services.export_epub import build_epub, epub_image_names
from api.services.export_formats import (
    build_html, build_markdown, combine_markdown, content_disposition, render_html_document,
)
from api.services.export_service import (
    AssetSet, ExportError, Source, appendix_letter, collect_assets, estimate_bytes, folder_title, load_plan,
    load_sources, normalize_asset_ref, title_from_name,
)
from api.services.export_render import chapter_title
from api.services.export_styles import PageOptions, css_string, print_css
from api.services.file_storage import FileStorageService

PNG = bytes.fromhex("89504e470d0a1a0a") + b"\x00" * 64

CH1 = (
    "# The Storm\r\n\r\nRain ![Map|400x300](assets/map.png \"Old map\"){align=right} fell.\r\n\r\n"
    "## Arrival\r\n\r\nShe came. <script>alert(1)</script>\r\n\r\n"
    "```\r\n![Fenced](assets/fenced.png)\r\n```\r\n"
)
CH2 = (
    "Text `![Span](assets/span.png)` and ![Map again](assets/map.png).\n\n"
    "![Missing](assets/missing.png)\n\n![Web](https://example.com/w.png)\n\n"
    "## Arrival\n\nSame heading as chapter one.\n"
)


def make_storage() -> FileStorageService:
    root = Path(tempfile.mkdtemp(prefix="margin-export-test-"))
    svc = FileStorageService.__new__(FileStorageService)
    svc.base_dir = root
    svc.workspace_dir = root
    svc.outputs_dir = root / "outputs"
    svc.settings_path = root / "settings.json"
    for folder in ("chapters", "notes", "assets/generated", "outputs"):
        (root / folder).mkdir(parents=True, exist_ok=True)
    (root / "chapters" / "chapter-1.md").write_bytes(CH1.encode("utf-8"))
    (root / "chapters" / "chapter-2.md").write_text(CH2, encoding="utf-8")
    (root / "chapters" / "CHAPTERS.md").write_text(
        "- chapter-1.md — Chapter 1: The Storm. Rain.\n- chapter-2.md — Chapter 2: Calm. Quiet & <still>.\n",
        encoding="utf-8")
    (root / "notes" / "idea.md").write_text("Just an idea.\n", encoding="utf-8")
    for name in ("map.png", "fenced.png", "span.png", "unused.png", "generated/g1.png"):
        (root / "assets" / name).write_bytes(PNG)
    return svc


class StorageCase(unittest.TestCase):
    def setUp(self):
        self.svc = make_storage()
        self.addCleanup(shutil.rmtree, self.svc.workspace_dir, True)

    def sources(self, paths=("chapters/chapter-1.md", "chapters/chapter-2.md")):
        return load_sources(self.svc, list(paths))

    def plan(self, paths=("chapters/chapter-1.md", "chapters/chapter-2.md"), appendix=()):
        return load_plan(self.svc, list(paths), list(appendix))

    def assets(self, plan):
        return collect_assets(self.svc, plan.all_sources)


class TestLoadSources(StorageCase):
    def test_order_and_lf(self):
        srcs = self.sources(("chapters/chapter-2.md", "chapters/chapter-1.md"))
        self.assertEqual([s.path for s in srcs], ["chapters/chapter-2.md", "chapters/chapter-1.md"])
        self.assertNotIn("\r", srcs[1].text)
        self.assertTrue(srcs[1].description.startswith("Chapter 1: The Storm"))

    def test_rejections(self):
        cases = {
            "duplicate": (["chapters/chapter-1.md", "chapters/chapter-1.md"], ExportError),
            "empty": ([], ExportError),
            "traversal": (["../outside.md"], FileNotFoundError),
            "absolute": ([str(self.svc.workspace_dir / "chapters" / "chapter-1.md")], FileNotFoundError),
            "hidden": ([".margin-shadow/chapters/chapter-1.md"], FileNotFoundError),
            "not markdown": (["assets/map.png"], FileNotFoundError),
        }
        for name, (paths, exc) in cases.items():
            with self.subTest(name), self.assertRaises(exc):
                load_sources(self.svc, paths)

    def test_deleted_file_rejected(self):
        listed = self.svc.list_input_files() + [{"path": "chapters/gone.md", "deleted": True}]
        with patch.object(self.svc, "list_input_files", return_value=listed):
            with self.assertRaises(ExportError):
                load_sources(self.svc, ["chapters/gone.md"])


class TestAssets(StorageCase):
    def test_only_referenced_and_deduped(self):
        assets = collect_assets(self.svc, self.sources())
        self.assertEqual(list(assets.assets), ["assets/map.png"])
        self.assertEqual(assets.warnings, ["Missing image: assets/missing.png"])

    def test_normalize_ref(self):
        self.assertEqual(normalize_asset_ref("./assets/a%20b.png"), "assets/a b.png")
        self.assertEqual(normalize_asset_ref("/assets/a.png"), "assets/a.png")
        for src in ("https://x/y.png", "data:image/png;base64,AA", "images/a.png", ""):
            self.assertIsNone(normalize_asset_ref(src))

    def test_traversal_and_hidden_assets_are_not_read(self):
        (self.svc.workspace_dir / "secret.png").write_bytes(PNG)
        srcs = [s for s in self.sources()[:1]]
        srcs[0] = srcs[0].__class__(srcs[0].path, "![a](assets/../secret.png) ![b](assets/.hidden.png)")
        assets = collect_assets(self.svc, srcs)
        self.assertEqual(assets.assets, {})
        self.assertEqual(len(assets.warnings), 2)

    def test_estimate(self):
        srcs = self.sources()
        assets = collect_assets(self.svc, srcs)
        self.assertGreater(estimate_bytes(srcs, assets, "html"), estimate_bytes(srcs, assets, "epub"))


class TestMarkdown(StorageCase):
    def test_portable_rewrite_keeps_code(self):
        text = combine_markdown(self.plan(), "rule", keep_margin_syntax=False)
        self.assertIn('![Map](assets/map.png "Old map") fell.', text)
        self.assertIn("```\n![Fenced](assets/fenced.png)\n```", text)
        self.assertIn("`![Span](assets/span.png)`", text)
        self.assertIn("\n\n---\n\n", text)
        self.assertNotIn("{align=", text)

    def test_keep_margin_syntax(self):
        text = combine_markdown(self.plan(), "none", keep_margin_syntax=True)
        self.assertIn('![Map|400x300](assets/map.png "Old map"){align=right}', text)
        self.assertNotIn("---", text)

    def test_zip_contains_only_referenced_assets(self):
        plan = self.plan()
        result = build_markdown(plan, self.assets(plan), "My Book", "rule", False)
        self.assertEqual(result.filename, "my-book.zip")
        with zipfile.ZipFile(result.body) as zf:
            self.assertEqual(sorted(zf.namelist()), ["assets/map.png", "my-book.md"])
            self.assertEqual(zf.read("assets/map.png"), PNG)

    def test_plain_md_without_assets(self):
        plan = self.plan(("notes/idea.md",))
        result = build_markdown(plan, self.assets(plan), "", "rule", False)
        self.assertEqual((result.filename, result.body), ("export.md", b"Just an idea.\n"))


class TestHtml(StorageCase):
    def render(self, toc="sections", separator="page_break", page=PageOptions()):
        plan = self.plan()
        return render_html_document(plan, self.assets(plan), "Book & <Title>",
                                    separator, toc, page)

    def test_images_inline_and_styled(self):
        doc = self.render()
        self.assertRegex(doc, r'<img src="data:image/png;base64,[A-Za-z0-9+/=]+" alt="Map" '
                              r'title="Old map" width="400" height="300" class="align-right">')
        self.assertIn('src="https://example.com/w.png"', doc)
        # A missing local image shows its alt text, never a broken-image icon.
        self.assertIn("<p>[Missing]</p>", doc)
        self.assertNotIn("assets/missing.png", doc)
        self.assertNotIn("<script>", doc)
        self.assertIn("&lt;script&gt;", doc)
        self.assertIn("<title>Book &amp; &lt;Title&gt;</title>", doc)

    def test_anchors_unique_and_toc_links_resolve(self):
        doc = self.render()
        ids = re.findall(r' id="([^"]+)"', doc)
        self.assertEqual(len(ids), len(set(ids)))
        self.assertIn("c1-arrival", ids)
        self.assertIn("c2-arrival", ids)
        for href in set(re.findall(r'href="#([^"]+)"', doc)):
            self.assertIn(href, ids)
        self.assertIn(">The Storm</a>", doc)
        self.assertIn(">Chapter 2: Calm</a>", doc)

    def test_mobile_and_toc_off(self):
        doc = self.render(toc="off")
        self.assertIn('name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"', doc)
        self.assertNotIn("<nav", doc)
        self.assertNotIn("toc-fab", doc.split("</style>")[1])

    def test_build_html_result(self):
        plan = self.plan()
        result = build_html(plan, self.assets(plan), "Book", "rule", "chapters", PageOptions())
        self.assertEqual(result.filename, "book.html")
        self.assertIn(b"<body class=\"sep-rule has-toc\">", result.body)

    def test_image_heading_and_empty_heading_labels(self):
        from api.services.export_render import make_md, _apply_anchors
        md = make_md()
        tokens = md.parse("## ![Crest](assets/crest.png)\n\n## \n")
        headings = _apply_anchors(tokens, "c1")
        self.assertEqual(len(headings), 2)
        self.assertEqual(headings[0].text, "Crest")
        self.assertEqual(headings[1].text, "Section 2")

    def test_svg_mime_type(self):
        from api.services.export_formats import mime_for
        self.assertEqual(mime_for("assets/diagram.svg"), "image/svg+xml")
        self.assertEqual(mime_for("assets/photo.PNG"), "image/png")


class TestPrintCss(unittest.TestCase):
    def test_page_numbers_and_size(self):
        css = print_css(PageOptions(size="a5", numbers="right", number_format="page_of"), "T")
        self.assertIn("size:A5;", css)
        self.assertIn('@bottom-right{content:counter(page) " of " counter(pages)', css)
        self.assertIn("@page :first", css)

    def test_off_and_header(self):
        css = print_css(PageOptions(numbers="off", title_page=False, running_header=True), 'He said "</style>')
        self.assertNotIn("@bottom-", css)
        self.assertNotIn("@page :first", css)
        self.assertNotIn("</style>", css)
        self.assertIn("@top-center", css)

    def test_css_string_escapes(self):
        self.assertEqual(css_string('a"b\\c<'), '"a\\22 b\\5c c\\3c "')

    def test_first_page_suppressed_only_when_title_present(self):
        css_with_title = print_css(PageOptions(title_page=True), "My Book")
        self.assertIn("@page :first", css_with_title)
        css_without_title = print_css(PageOptions(title_page=True), "")
        self.assertNotIn("@page :first", css_without_title)


class TestEpub(StorageCase):
    appendix = ()

    def build(self, toc="sections", cover=True, title="Book & Co"):
        plan = self.plan(appendix=self.appendix)
        result = build_epub(plan, self.assets(plan), title, toc, cover)
        return result, zipfile.ZipFile(io.BytesIO(result.body.read()))

    def test_structure(self):
        result, zf = self.build()
        self.assertEqual(result.filename, "book-co.epub")
        first = zf.infolist()[0]
        self.assertEqual((first.filename, first.compress_type), ("mimetype", zipfile.ZIP_STORED))
        self.assertEqual(zf.read("mimetype"), b"application/epub+zip")
        container = ET.fromstring(zf.read("META-INF/container.xml"))
        rootfile = container.find(".//{urn:oasis:names:tc:opendocument:xmlns:container}rootfile")
        self.assertEqual(rootfile.get("full-path"), "OEBPS/content.opf")

    def test_paragraph_gap_survives_reader_margin_overrides(self):
        # Readers like ReadEra reset <p> margins; the gap must come from padding.
        _, zf = self.build()
        css = zf.read("OEBPS/style.css").decode("utf-8")
        self.assertIn("section>p{padding-bottom:.8em;text-indent:0}", css)
        self.assertIn('<section epub:type="chapter"><h1 id="c1-the-storm">The Storm</h1>\n<p>',
                      zf.read("OEBPS/text/ch001.xhtml").decode("utf-8"))

    def test_paragraph_styles(self):
        plan = self.plan()

        def css(style):
            body = build_epub(plan, self.assets(plan), "Book", "chapters", paragraphs=style).body.read()
            return zipfile.ZipFile(io.BytesIO(body)).read("OEBPS/style.css").decode("utf-8")

        indented = css("indented")
        self.assertIn("section>p{padding-bottom:0;text-indent:1.5em}", indented)
        self.assertIn("h2+p", indented)
        # The reading app's default: the book states neither gap nor indent.
        reader = css("reader")
        self.assertNotIn("text-indent", reader)
        self.assertNotIn("section>p", reader)

    def test_manifest_matches_zip_and_spine_order(self):
        _, zf = self.build()
        ns = {"opf": "http://www.idpf.org/2007/opf"}
        opf = ET.fromstring(zf.read("OEBPS/content.opf"))
        hrefs = {i.get("id"): i.get("href") for i in opf.findall(".//opf:item", ns)}
        packaged = {n[len("OEBPS/"):] for n in zf.namelist() if n.startswith("OEBPS/") and n != "OEBPS/content.opf"}
        self.assertEqual(set(hrefs.values()), packaged)
        spine = [i.get("idref") for i in opf.findall(".//opf:itemref", ns)]
        self.assertEqual(spine, ["titlepage", "nav", "c1", "c2"])
        self.assertIn("images/map.png", packaged)
        self.assertNotIn("images/fenced.png", packaged)
        cover = [i for i in opf.findall(".//opf:item", ns) if i.get("properties") == "cover-image"]
        self.assertEqual(len(cover), 1)

    def test_xhtml_well_formed_and_links_resolve(self):
        _, zf = self.build()
        ids_by_file = {}
        for name in zf.namelist():
            if name.endswith((".xhtml", ".ncx", ".opf", ".xml")):
                root = ET.fromstring(zf.read(name))  # raises if not well-formed
                ids_by_file[name] = {e.get("id") for e in root.iter() if e.get("id")}
        nav = zf.read("OEBPS/nav.xhtml").decode("utf-8")
        ncx = zf.read("OEBPS/toc.ncx").decode("utf-8")
        links = re.findall(r'href="(text/[^"]+)"', nav) + re.findall(r'src="(text/[^"]+)"', ncx)
        self.assertTrue(links)
        for link in links:
            path, _, frag = link.partition("#")
            self.assertIn(f"OEBPS/{path}", ids_by_file)
            if frag:
                self.assertIn(frag, ids_by_file[f"OEBPS/{path}"])

    def test_images_and_fallbacks(self):
        result, zf = self.build()
        ch2 = zf.read("OEBPS/text/ch002.xhtml").decode("utf-8")
        self.assertIn('src="../images/map.png"', ch2)
        self.assertNotIn("<img src=\"https://", ch2)
        self.assertIn('href="https://example.com/w.png"', ch2)
        self.assertIn("<p>[Missing]</p>", ch2)
        self.assertTrue(any("Remote image" in w for w in result.warnings))
        ch1 = zf.read("OEBPS/text/ch001.xhtml").decode("utf-8")
        self.assertIn("&lt;script&gt;", ch1)
        self.assertIn('class="align-right" />', ch1)

    def test_cover_image_sits_under_the_title_on_the_first_page(self):
        # cover-image only sets the library thumbnail; the book itself opens
        # on the title page, so the image goes there, beneath the title.
        _, zf = self.build()
        page = zf.read("OEBPS/text/title.xhtml").decode("utf-8")
        ET.fromstring(page)
        self.assertIn('<section epub:type="titlepage"><h1>Book &amp; Co</h1>'
                      '<div class="cover"><img src="../images/map.png" alt="Book &amp; Co"/></div></section>', page)
        opf = zf.read("OEBPS/content.opf").decode("utf-8")
        self.assertIn('<reference type="cover" title="Cover" href="text/title.xhtml"/>', opf)
        self.assertIn(".cover img{", zf.read("OEBPS/style.css").decode("utf-8"))

    def test_cover_without_title_gets_an_image_only_first_page(self):
        _, zf = self.build(title="")
        page = zf.read("OEBPS/text/title.xhtml").decode("utf-8")
        self.assertIn('<section epub:type="cover"><div class="cover cover-only">', page)
        self.assertNotIn("<h1>", page)
        self.assertIn('idref="titlepage"', zf.read("OEBPS/content.opf").decode("utf-8"))

    def test_no_cover_image_without_the_option_or_an_image(self):
        _, zf = self.build(cover=False)
        self.assertNotIn("<img", zf.read("OEBPS/text/title.xhtml").decode("utf-8"))
        self.assertNotIn("<guide>", zf.read("OEBPS/content.opf").decode("utf-8"))
        plan = self.plan()
        no_images = build_epub(plan, AssetSet(), "Book", "chapters", cover=True).body.read()
        zf = zipfile.ZipFile(io.BytesIO(no_images))
        self.assertNotIn("<img", zf.read("OEBPS/text/title.xhtml").decode("utf-8"))
        self.assertNotIn("cover-image", zf.read("OEBPS/content.opf").decode("utf-8"))

    def test_toc_off_keeps_nav_out_of_spine(self):
        _, zf = self.build(toc="off", cover=False, title="")
        opf = zf.read("OEBPS/content.opf").decode("utf-8")
        self.assertNotIn('idref="nav"', opf)
        self.assertNotIn('idref="titlepage"', opf)
        self.assertNotIn("cover-image", opf)
        self.assertIn('properties="nav"', opf)

    def test_image_names_unique(self):
        from api.services.export_service import Asset, AssetSet
        p = Path("x.png")
        names = epub_image_names(AssetSet({"assets/a-b.png": Asset("assets/a-b.png", p),
                                           "assets/a/b.png": Asset("assets/a/b.png", p)}))
        self.assertEqual(sorted(names.values()), ["a-b-2.png", "a-b.png"])


class TestAppendices(StorageCase):
    APPENDIX = ("notes/idea.md", "chapters/CHAPTERS.md")

    def test_grouping_by_folder_in_first_seen_order(self):
        plan = self.plan(appendix=self.APPENDIX)
        self.assertEqual([s.path for s in plan.chapters], ["chapters/chapter-1.md", "chapters/chapter-2.md"])
        self.assertEqual([(g.label, g.title, [s.path for s in g.sources]) for g in plan.appendices],
                         [("Appendix A", "Notes", ["notes/idea.md"]),
                          ("Appendix B", "Chapters", ["chapters/CHAPTERS.md"])])

    def test_appendix_only_is_main_content(self):
        plan = self.plan(paths=(), appendix=("notes/idea.md",))
        self.assertEqual([s.path for s in plan.chapters], ["notes/idea.md"])
        self.assertEqual(plan.appendices, [])

    def test_duplicate_across_parts_rejected(self):
        with self.assertRaises(ExportError):
            self.plan(appendix=("chapters/chapter-1.md",))

    def test_letters(self):
        self.assertEqual([appendix_letter(i) for i in (0, 1, 25, 26, 27)], ["A", "B", "Z", "AA", "AB"])

    def test_markdown_divider_heading(self):
        text = combine_markdown(self.plan(appendix=("notes/idea.md",)), "rule", False)
        self.assertTrue(text.endswith("\n\n---\n\n# Appendix A: Notes\n\nJust an idea.\n"), text[-80:])

    def test_html_divider_and_nested_toc(self):
        plan = self.plan(appendix=self.APPENDIX)
        doc = render_html_document(plan, self.assets(plan), "Book", "page_break", "chapters", PageOptions())
        self.assertIn('<section class="appendix-divider" id="a1"><p class="appendix-label">Appendix A</p>'
                      '<h1 class="appendix-title">Notes</h1></section><section class="chapter" id="c3">', doc)
        self.assertIn('<a href="#a1">Appendix A: Notes</a><ol><li><a href="#c3">', doc)
        self.assertIn('<a href="#a2">Appendix B: Chapters</a>', doc)
        ids = re.findall(r' id="([^"]+)"', doc)
        self.assertEqual(len(ids), len(set(ids)))
        for href in set(re.findall(r'href="#([^"]+)"', doc)):
            self.assertIn(href, ids)

    def test_epub_divider_pages_in_spine(self):
        plan = self.plan(appendix=("notes/idea.md",))
        result = build_epub(plan, self.assets(plan), "Book", "chapters")
        zf = zipfile.ZipFile(io.BytesIO(result.body.read()))
        ns = {"opf": "http://www.idpf.org/2007/opf"}
        opf = ET.fromstring(zf.read("OEBPS/content.opf"))
        self.assertEqual([i.get("idref") for i in opf.findall(".//opf:itemref", ns)],
                         ["titlepage", "nav", "c1", "c2", "a1", "c3"])
        divider = zf.read("OEBPS/text/appendix01.xhtml").decode("utf-8")
        ET.fromstring(divider)
        self.assertIn('epub:type="appendix"', divider)
        self.assertIn(">Notes</h1>", divider)
        ncx = zf.read("OEBPS/toc.ncx").decode("utf-8")
        self.assertIn('<meta name="dtb:depth" content="2"/>', ncx)
        self.assertRegex(ncx, r'Appendix A: Notes</text></navLabel><content src="text/appendix01.xhtml"/>'
                              r'<navPoint id="np\d+" playOrder="\d+"><navLabel><text>Idea</text>')


VARIANTS = (
    "# Odd forms\n\n"
    "Single ![Single](assets/map.png 'Quoted') and paren ![Paren](assets/span.png (Cap)).\n\n"
    "Angle ![Angle](<assets/my pic.png>) and ref ![Ref][r].\n\n"
    "Escaped \\![Not](assets/unused.png) stays text.\n\n"
    "Inline data ![Dot](data:image/png;base64,AAAA).\n\n"
    "[r]: assets/generated/g1.png\n"
)


class TestReviewRegressions(StorageCase):
    """Regression tests for the export code-review findings."""

    def setUp(self):
        super().setUp()
        root = self.svc.workspace_dir
        (root / "assets" / "my pic.png").write_bytes(PNG)
        (root / "chapters" / "variants.md").write_text(VARIANTS, encoding="utf-8")
        (root / "chapters" / "parts.md").write_text(
            "# Parts\n\n## Part\n\na\n\n## Part\n\nb\n\n## Part 2\n\nc\n", encoding="utf-8")

    def test_heading_anchors_never_collide(self):
        plan = self.plan(("chapters/parts.md",))
        doc = render_html_document(plan, self.assets(plan), "", "rule", "sections", PageOptions())
        ids = re.findall(r'<h2 id="([^"]+)"', doc)
        self.assertEqual(len(ids), 3)
        self.assertEqual(len(set(ids)), 3, ids)

    def test_every_markdown_image_form_is_collected(self):
        plan = self.plan(("chapters/variants.md",))
        assets = self.assets(plan)
        self.assertEqual(sorted(assets.assets),
                         ["assets/generated/g1.png", "assets/map.png", "assets/my pic.png", "assets/span.png"])
        self.assertEqual(assets.warnings, [])

    def test_html_embeds_every_form_and_keeps_escaped_text(self):
        plan = self.plan(("chapters/variants.md",))
        doc = render_html_document(plan, self.assets(plan), "", "rule", "off", PageOptions())
        self.assertEqual(doc.count('src="data:image/png;base64,iVBOR'), 4)
        self.assertNotIn('src="assets/', doc)
        # `\![…](…)` is a literal "!" plus a link, not an image (CommonMark).
        self.assertIn('Escaped !<a href="assets/unused.png">Not</a> stays text', doc)

    def test_epub_packages_every_form(self):
        plan = self.plan(("chapters/variants.md",))
        result = build_epub(plan, self.assets(plan), "Book", "chapters")
        zf = zipfile.ZipFile(io.BytesIO(result.body.read()))
        chapter = zf.read("OEBPS/text/ch001.xhtml").decode("utf-8")
        srcs = re.findall(r'<img src="([^"]+)"', chapter)
        self.assertEqual(len(srcs), 4)
        for src in srcs:
            self.assertIn(f"OEBPS/{src.replace('../', '')}", zf.namelist())
        # An inline data: image can't be packaged: it becomes its alt text.
        self.assertIn("[Dot]", chapter)

    def test_title_section_keeps_its_name(self):
        from api.services.export_formats import safe_stem
        self.assertEqual(safe_stem("Section"), "section")
        self.assertEqual(safe_stem(""), "export")
        self.assertEqual(safe_stem("!!!"), "export")

    def test_language_is_used_and_validated(self):
        from api.services.export_service import clean_language
        self.assertEqual(clean_language("de-DE"), "de-DE")
        self.assertEqual(clean_language('en" onload="x'), "en")
        self.assertEqual(clean_language(""), "en")
        plan = self.plan(("chapters/parts.md",))
        result = build_epub(plan, self.assets(plan), "Buch", "chapters", language="de")
        zf = zipfile.ZipFile(io.BytesIO(result.body.read()))
        self.assertIn("<dc:language>de</dc:language>", zf.read("OEBPS/content.opf").decode("utf-8"))
        self.assertIn('xml:lang="de"', zf.read("OEBPS/text/ch001.xhtml").decode("utf-8"))
        doc = render_html_document(plan, self.assets(plan), "", "rule", "off", PageOptions(), "fr")
        self.assertIn('<html lang="fr">', doc)

    def test_quote_and_list_paragraphs_keep_spacing(self):
        from api.services.export_styles import epub_css
        self.assertIn("blockquote>p+p,li>p+p{padding-top:.8em}", epub_css("spaced"))
        self.assertIn("blockquote>p+p,li>p+p{text-indent:1.5em}", epub_css("indented"))


class TestEndpoints(StorageCase):
    def setUp(self):
        super().setUp()
        from api.main import app
        import api.routers.export as export_router
        self.client = TestClient(app)
        patcher = patch.object(export_router, "storage", self.svc)
        patcher.start()
        self.addCleanup(patcher.stop)

    def post(self, path, **body):
        body.setdefault("files", ["chapters/chapter-1.md", "chapters/chapter-2.md"])
        return self.client.post(f"/api/export/{path}", json=body)

    def test_markdown_zip_download(self):
        res = self.post("file", format="markdown", title="Ünïcode Book")
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.headers["content-type"], "application/zip")
        self.assertIn("filename*=UTF-8''%C3%BCn%C3%AFcode-book.zip", res.headers["content-disposition"])
        self.assertEqual(json.loads(res.headers["x-export-warnings"]), ["Missing image: assets/missing.png"])
        with zipfile.ZipFile(io.BytesIO(res.content)) as zf:
            self.assertIn("assets/map.png", zf.namelist())

    def test_html_epub_print_estimate(self):
        self.assertIn(b"data:image/png;base64", self.post("file", format="html").content)
        self.assertEqual(self.post("file", format="epub").content[30:58], b"mimetypeapplication/epub+zip")
        printed = self.post("print", format="pdf", title="T").json()
        self.assertIn("@page", printed["html"])
        self.assertEqual(printed["title"], "T")
        self.assertGreater(self.post("estimate", format="html").json()["bytes"], 0)

    def test_appendix_request(self):
        res = self.post("file", format="html", appendix=["notes/idea.md"])
        self.assertEqual(res.status_code, 200)
        self.assertIn(b'class="appendix-divider"', res.content)
        only = self.post("file", format="markdown", files=[], appendix=["notes/idea.md"])
        self.assertEqual(only.content, b"Just an idea.\n")

    def test_paragraph_style_validated(self):
        res = self.post("file", format="epub", paragraphs="fancy")
        self.assertEqual(res.status_code, 422)

    def test_estimate_returns_500_on_os_error(self):
        import api.routers.export as export_router
        with patch.object(export_router, "estimate_bytes", side_effect=OSError("stat failed")):
            res = self.post("estimate", format="html")
        self.assertEqual(res.status_code, 500)
        self.assertEqual(res.json()["detail"], "Could not estimate export size")

    def test_errors(self):
        self.assertEqual(self.post("file", files=["../x.md"]).status_code, 404)
        self.assertEqual(self.post("file", files=[]).status_code, 400)
        self.assertEqual(self.post("file", format="pdf").status_code, 400)
        self.assertEqual(self.post("file", title="A" * 201).status_code, 422)
        res = self.post("file", files=["chapters/chapter-1.md", "chapters/chapter-1.md"])
        self.assertEqual(res.status_code, 400)
        self.assertNotIn(str(self.svc.workspace_dir), res.text)

    def test_warnings_header_stays_small(self):
        urls = [f"https://example.com/{i}.png?sig={'é' * 2000}" for i in range(60)]
        (self.svc.workspace_dir / "chapters" / "web.md").write_text(
            "\n\n".join(f"![w]({u})" for u in urls), encoding="utf-8")
        res = self.post("file", format="epub", files=["chapters/web.md"])
        self.assertEqual(res.status_code, 200)
        self.assertLess(len(res.headers["x-export-warnings"]), 4200)
        self.assertRegex(json.loads(res.headers["x-export-warnings"])[-1], r"^\d+ more warnings$")

    def test_title_with_control_characters_keeps_epub_well_formed(self):
        res = self.post("file", format="epub", title="A\x01 Bo\ufffeok")
        with zipfile.ZipFile(io.BytesIO(res.content)) as zf:
            opf = ET.fromstring(zf.read("OEBPS/content.opf"))
        title = opf.find(".//{http://purl.org/dc/elements/1.1/}title")
        self.assertEqual(title.text, "A Book")

    def test_content_disposition_is_header_safe(self):
        header = content_disposition('evil"\r\nX-Injected: 1.md')
        self.assertNotIn("\r", header)
        self.assertNotIn("\n", header)
        self.assertEqual(header.count('"'), 2)


class TestTitleFromName(unittest.TestCase):
    def test_separators_become_spaces_only_without_whitespace(self):
        cases = {
            "the-storm": "The storm",
            "act_one": "Act one",
            "the__long--way_home": "The long way home",
            "Jean-Luc returns": "Jean-Luc returns",
            "my_notes and-more": "My_notes and-more",
            "McGregor_arrives": "McGregor arrives",
            "  padded-name  ": "Padded name",
            "---": "",
            "": "",
        }
        for name, expected in cases.items():
            with self.subTest(name=name):
                self.assertEqual(title_from_name(name), expected)

    def test_chapter_and_folder_titles_use_the_rule(self):
        self.assertEqual(chapter_title(Source("chapters/Jean-Luc returns.md", ""), []), "Jean-Luc returns")
        self.assertEqual(chapter_title(Source("chapters/the-storm.md", ""), []), "The storm")
        self.assertEqual(chapter_title(Source("chapters/___.md", ""), []), "Untitled")
        self.assertEqual(folder_title("world_building"), "World building")
        self.assertEqual(folder_title("Side-quests and more/"), "Side-quests and more")
        self.assertEqual(folder_title(""), "Other files")

    def test_chapter_title_from_manifest_summary(self):
        cases = [
            # (filename, summary, expected title)
            ("0115-Are_You_Sure.md", "Are You Sure? Over the weekend, Ada sits with it. Elara replies.",
             "Are You Sure?"),
            ("0007-Harbour_Lights.md", "Harbour Light. During storm week, Ada keeps watch.",
             "Harbour Light"),
            ("0200-Run.md", "Run! She runs. Then she stops.", "Run!"),
            # The filename settles a title that has its own sentence break.
            ("0300-Why_Now_Tonight.md", "Why? Now? Tonight? Elara laughs at the question.", "Why? Now? Tonight?"),
            ("0301-Mr_Smith_Arrives.md", "Mr. Smith Arrives. A stranger comes to town.", "Mr. Smith Arrives"),
            # No sentence break anywhere: the whole (short) summary.
            ("0400-Quiet.md", "Quiet", "Quiet"),
            ("0401-Last.md", "Last words?", "Last words?"),
        ]
        for name, summary, expected in cases:
            with self.subTest(name=name):
                source = Source(f"chapters/{name}", "", summary)
                self.assertEqual(chapter_title(source, []), expected)

    def test_chapter_title_never_runs_into_the_summary(self):
        summary = "Are You Sure? " + "Ada thinks it over at length " * 10
        title = chapter_title(Source("chapters/0115-Something_Else.md", "", summary), [])
        self.assertEqual(title, "Are You Sure?")


if __name__ == "__main__":
    unittest.main()
