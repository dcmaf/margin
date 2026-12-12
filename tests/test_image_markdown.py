"""Python port of the image Markdown helpers — mirrors imageMarkdown.test.ts."""
import unittest

from api.services.image_markdown import (
    ParsedImage, image_srcs, iter_images, parse_image_markdown, rewrite_images,
    serialize_image_markdown, serialize_portable, split_alt_dims,
)


class TestParse(unittest.TestCase):
    def test_plain_images(self):
        self.assertEqual(parse_image_markdown('![A cat](assets/cat.png "A cute cat")'),
                         ParsedImage("A cat", "assets/cat.png", "A cute cat", None, None, None))
        self.assertEqual(parse_image_markdown("![cover](assets/cover.png)"),
                         ParsedImage("cover", "assets/cover.png", None, None, None, None))

    def test_dimensions(self):
        p = parse_image_markdown("![a|800](s.png)")
        self.assertEqual((p.alt, p.width, p.height), ("a", 800, None))
        p = parse_image_markdown('![map|800x600](assets/map.png "cap")')
        self.assertEqual((p.alt, p.src, p.title, p.width, p.height),
                         ("map", "assets/map.png", "cap", 800, 600))
        p = parse_image_markdown("![a|x600](s.png)")
        self.assertEqual((p.width, p.height), (None, 600))

    def test_literal_pipes(self):
        self.assertEqual(split_alt_dims("a|b"), ("a|b", None, None))
        self.assertEqual(split_alt_dims("a|"), ("a|", None, None))
        self.assertEqual(split_alt_dims("a|b|800"), ("a|b", 800, None))

    def test_zero_and_negative(self):
        self.assertEqual(split_alt_dims("a|0"), ("a", None, None))
        self.assertEqual(split_alt_dims("a|0x600"), ("a", None, None))
        self.assertEqual(split_alt_dims("a|-5"), ("a|-5", None, None))

    def test_align(self):
        self.assertEqual(parse_image_markdown("![a](s.png){align=right}").align, "right")
        p = parse_image_markdown('![a|400](s.png "t"){align=center}')
        self.assertEqual((p.width, p.title, p.align), (400, "t", "center"))

    def test_parentheses_and_bracketed_destinations(self):
        p = parse_image_markdown('![chart](assets/diagram(1).png "my chart"){align=right}')
        self.assertEqual((p.alt, p.src, p.title, p.align), ("chart", "assets/diagram(1).png", "my chart", "right"))
        p2 = parse_image_markdown('![alt](<assets/diagram (1).png>)')
        self.assertEqual((p2.alt, p2.src), ("alt", "assets/diagram (1).png"))

    def test_unclosed_destination_is_rejected_quickly(self):
        # Exponential before: 40 characters took hours.
        text = "![x](assets/generated/" + "a" * 5000
        self.assertIsNone(parse_image_markdown(text))
        self.assertEqual(list(iter_images(text)), [])

    def test_destinations_that_need_brackets_round_trip(self):
        for src in ("assets/my photo.png", "assets/a(b.png", "assets/a(b(c)).png"):
            md = serialize_image_markdown("x", src, "t")
            self.assertEqual(md, f'![x](<{src}> "t")')
            self.assertEqual(parse_image_markdown(md).src, src)
            self.assertEqual(len(image_srcs(md)), 1)
        self.assertEqual(serialize_image_markdown("x", "assets/a <b>.png"), "![x](assets/a%20%3Cb%3E.png)")
        self.assertEqual(rewrite_images("![x|80](<assets/my photo.png>)", serialize_portable),
                         "![x](<assets/my photo.png>)")

    def test_malformed(self):
        for text in ["not markdown", "", "![a](s.png){align=diagonal}", "![a](s.png) trailing"]:
            with self.subTest(text=text):
                self.assertIsNone(parse_image_markdown(text))


class TestSerialize(unittest.TestCase):
    def test_serialize(self):
        self.assertEqual(serialize_image_markdown("A cat", "assets/cat.png", "A cute cat"),
                         '![A cat](assets/cat.png "A cute cat")')
        self.assertEqual(serialize_image_markdown("m", "a.png", "c", 800, 600), '![m|800x600](a.png "c")')
        self.assertEqual(serialize_image_markdown("a", "s.png", None, None, 600), "![a|x600](s.png)")
        self.assertEqual(serialize_image_markdown("a", "s.png", "t", 400, None, "left"),
                         '![a|400](s.png "t"){align=left}')

    def test_round_trip(self):
        for md in ['![plain](s.png "t")', '![m|800x600](a.png "c")', "![a|x600](s.png)",
                   "![x|y](s.png)", '![a|400](s.png "t"){align=center}', '![q](s.png "say \\"hi\\"")']:
            with self.subTest(md=md):
                p = parse_image_markdown(md)
                self.assertEqual(serialize_image_markdown(p.alt, p.src, p.title, p.width, p.height, p.align), md)

    def test_portable(self):
        p = parse_image_markdown('![a|400x300](assets/s.png "t"){align=right}')
        self.assertEqual(serialize_portable(p), '![a](assets/s.png "t")')


class TestScan(unittest.TestCase):
    def test_finds_images_in_prose(self):
        text = "Intro ![a|200](assets/a.png) mid.\n\n![b](assets/b.png){align=left}\n"
        found = [m.image for m in iter_images(text)]
        self.assertEqual([(i.src, i.width, i.align) for i in found],
                         [("assets/a.png", 200, None), ("assets/b.png", None, "left")])

    def test_skips_code(self):
        text = ("```\n![fenced](assets/f.png)\n```\n\n"
                "    ![indented](assets/i.png)\n\n"
                "Use `![span](assets/s.png)` syntax. ![real](assets/r.png)\n")
        self.assertEqual([m.image.src for m in iter_images(text)], ["assets/r.png"])

    def test_rewrite_preserves_everything_else(self):
        text = "# T\n\n```\n![x|9](assets/x.png)\n```\n\nSee ![a|200](assets/a.png){align=right} here.\n"
        out = rewrite_images(text, serialize_portable)
        self.assertEqual(out, "# T\n\n```\n![x|9](assets/x.png)\n```\n\nSee ![a](assets/a.png) here.\n")

    def test_parentheses_in_scan_and_rewrite(self):
        text = "See ![a|200](assets/diagram(1).png){align=right} here."
        found = [m.image for m in iter_images(text)]
        self.assertEqual([(i.src, i.width, i.align) for i in found],
                         [("assets/diagram(1).png", 200, "right")])
        rewritten = rewrite_images(text, serialize_portable)
        self.assertEqual(rewritten, "See ![a](assets/diagram(1).png) here.")

    def test_offsets_with_multiple_lines(self):
        text = "line one\n![a](assets/a.png)\nline three ![b](assets/b.png)"
        for m in iter_images(text):
            self.assertTrue(text[m.start:m.end].startswith("!["))

    def test_escaped_image_is_not_an_image(self):
        self.assertEqual([m.image.src for m in iter_images("\\![no](a.png) ![yes](b.png)")], ["b.png"])


class TestImageSrcs(unittest.TestCase):
    def test_follows_markdown_it(self):
        text = ("![a](assets/a.png 'single') ![b](<assets/b c.png>) ![d][ref] `![e](x.png)`\n"
                "\\![f](g.png)\n\n```\n![h](h.png)\n```\n\n[ref]: assets/d.png\n")
        self.assertEqual(image_srcs(text), ["assets/a.png", "assets/b%20c.png", "assets/d.png"])


if __name__ == "__main__":
    unittest.main()
