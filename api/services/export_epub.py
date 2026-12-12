"""EPUB 3 export (with an EPUB 2 toc.ncx fallback), built with zipfile only.

Reading order: title page, contents, chapters, then for each appendix its
divider page followed by its files. Only referenced workspace images are
packaged; remote images become links, missing ones their alt text.
"""
from __future__ import annotations

import html
import re
import uuid
import zipfile
from dataclasses import dataclass
from datetime import datetime, timezone
from itertools import count
from typing import Dict, Iterator, List, Optional, Tuple

from api.services.export_formats import (
    ExportResult, divider_html, local_asset, mime_for, new_spool, safe_stem,
)
from api.services.export_render import (
    Chapter, Document, Heading, ImageAction, ImageResolver, Target, TocNode, render_document,
    toc_html, toc_tree,
)
from api.services.export_service import DEFAULT_LANGUAGE, AssetSet, ExportPlan
from api.services.export_styles import epub_css

_NAME_SAFE_RE = re.compile(r"[^A-Za-z0-9._-]+")

CONTAINER_XML = (
    '<?xml version="1.0" encoding="utf-8"?>\n'
    '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
    '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>'
    '</rootfiles></container>\n'
)


def epub_image_names(assets: AssetSet) -> Dict[str, str]:
    """Flat, collision-free file names for OEBPS/images/."""
    names: Dict[str, str] = {}
    used: set[str] = set()
    for ref in assets.assets:
        base = _NAME_SAFE_RE.sub("-", ref[len("assets/"):].replace("/", "-")) or "image"
        stem, dot, ext = base.rpartition(".")
        candidate, n = base, 1
        while candidate.lower() in used:
            n += 1
            candidate = f"{stem}-{n}{dot}{ext}" if dot else f"{base}-{n}"
        used.add(candidate.lower())
        names[ref] = candidate
    return names


def _file_for(target: Target) -> str:
    n = int(target.id[1:])
    return f"text/ch{n:03d}.xhtml" if isinstance(target, Chapter) else f"text/appendix{n:02d}.xhtml"


def _href(target: Target, heading: Optional[Heading]) -> str:
    return _file_for(target) + (f"#{heading.id}" if heading else "")


def _xhtml_page(title: str, body: str, lang: str, epub_type: str = "",
                css_href: str = "../style.css") -> str:
    """A well-formed XHTML content document; `epub_type` wraps body in a section."""
    if epub_type:
        body = f'<section epub:type="{epub_type}">{body}</section>'
    lang = html.escape(lang)
    return (
        '<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE html>\n'
        '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" '
        f'lang="{lang}" xml:lang="{lang}"><head><meta charset="utf-8"/>'
        f'<title>{html.escape(title)}</title>'
        f'<link rel="stylesheet" type="text/css" href="{css_href}"/></head>'
        f'<body>{body}</body></html>\n'
    )


def _reading_items(doc: Document, lang: str) -> Iterator[Tuple[Target, str]]:
    """(target, xhtml) in spine order: chapters, then divider + its files."""
    for c in doc.chapters:
        yield c, _xhtml_page(c.title, c.html, lang, "chapter")
    for d in doc.appendices:
        divider = f'<div class="appendix-divider">{divider_html(d.label, d.title)}</div>'
        yield d, _xhtml_page(d.heading, divider, lang, "appendix")
        for c in d.chapters:
            yield c, _xhtml_page(c.title, c.html, lang, "chapter")


# ---------------------------------------------------------------------------
# Navigation documents
# ---------------------------------------------------------------------------

def _nav_xhtml(title: str, nodes: List[TocNode], lang: str) -> str:
    # nav.xhtml sits beside style.css, not inside text/.
    return _xhtml_page(title or "Contents",
                       f'<nav epub:type="toc" id="toc"><h1>Contents</h1>{toc_html(nodes)}</nav>',
                       lang, css_href="style.css")


def _ncx_points(nodes: List[TocNode], order: Iterator[int]) -> str:
    out: List[str] = []
    for node in nodes:
        n = next(order)
        children = _ncx_points(node.children, order)
        out.append(f'<navPoint id="np{n}" playOrder="{n}"><navLabel><text>{html.escape(node.title)}'
                   f'</text></navLabel><content src="{html.escape(node.href)}"/>{children}</navPoint>')
    return "".join(out)


def _depth(nodes: List[TocNode]) -> int:
    return 1 + max((_depth(n.children) for n in nodes if n.children), default=0) if nodes else 0


def _toc_ncx(book_id: str, title: str, nodes: List[TocNode]) -> str:
    return (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><head>'
        f'<meta name="dtb:uid" content="{book_id}"/><meta name="dtb:depth" content="{max(_depth(nodes), 1)}"/>'
        '<meta name="dtb:totalPageCount" content="0"/><meta name="dtb:maxPageNumber" content="0"/></head>'
        f'<docTitle><text>{html.escape(title or "Untitled")}</text></docTitle>'
        f'<navMap>{_ncx_points(nodes, count(1))}</navMap></ncx>\n'
    )


# ---------------------------------------------------------------------------
# Package document
# ---------------------------------------------------------------------------

TITLE_FILE = "text/title.xhtml"


@dataclass
class _Manifest:
    items: List[str]
    spine: List[str]
    cover_id: Optional[str] = None


def _title_page(title: str, cover_image: Optional[str], lang: str) -> str:
    """The page the book opens on: the title, with the cover image beneath it
    when the cover option is on. (The OPF's cover-image only sets the library
    thumbnail; this puts the image in the book itself.)"""
    parts = [f"<h1>{html.escape(title)}</h1>"] if title else []
    if cover_image:
        alt = html.escape(title or "Cover")
        cls = "cover" if title else "cover cover-only"
        parts.append(f'<div class="{cls}"><img src="../images/{html.escape(cover_image)}" alt="{alt}"/></div>')
    return _xhtml_page(title or "Cover", "".join(parts), lang, "titlepage" if title else "cover")


def _manifest(targets: List[Target], images: Dict[str, str], has_title: bool,
              toc: str, cover: bool) -> _Manifest:
    m = _Manifest(items=[
        '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
        '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>',
        '<item id="css" href="style.css" media-type="text/css"/>',
    ], spine=[])
    if has_title or (cover and images):
        m.items.append(f'<item id="titlepage" href="{TITLE_FILE}" media-type="application/xhtml+xml"/>')
        m.spine.append('<itemref idref="titlepage"/>')
    if toc != "off":
        m.spine.append('<itemref idref="nav"/>')
    for t in targets:
        m.items.append(f'<item id="{t.id}" href="{_file_for(t)}" media-type="application/xhtml+xml"/>')
        m.spine.append(f'<itemref idref="{t.id}"/>')
    for i, name in enumerate(images.values(), start=1):
        props = ' properties="cover-image"' if cover and i == 1 else ""
        m.items.append(f'<item id="img{i}" href="images/{html.escape(name)}" media-type="{mime_for(name)}"{props}/>')
        if props:
            m.cover_id = f"img{i}"
    return m


def _content_opf(book_id: str, title: str, manifest: _Manifest, lang: str) -> str:
    modified = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    cover_meta = f'<meta name="cover" content="{manifest.cover_id}"/>' if manifest.cover_id else ""
    # EPUB 2 readers find the page holding the cover through <guide>.
    guide = (f'<guide><reference type="cover" title="Cover" href="{TITLE_FILE}"/></guide>'
             if manifest.cover_id else "")
    lang = html.escape(lang)
    return (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        f'<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="{lang}">'
        '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">'
        f'<dc:identifier id="bookid">{book_id}</dc:identifier>'
        f'<dc:title>{html.escape(title or "Untitled")}</dc:title><dc:language>{lang}</dc:language>'
        f'<meta property="dcterms:modified">{modified}</meta>{cover_meta}</metadata>'
        f'<manifest>{"".join(manifest.items)}</manifest>'
        f'<spine toc="ncx">{"".join(manifest.spine)}</spine>{guide}</package>\n'
    )


# ---------------------------------------------------------------------------
# Assembly
# ---------------------------------------------------------------------------

def _epub_resolver(assets: AssetSet, images: Dict[str, str], warnings: List[str]) -> ImageResolver:
    """An EPUB may only show files it packages: workspace images point into
    images/, web images become links (warned once each), anything else
    (a missing file, an inline data: URI) becomes its alt text."""
    linked: set[str] = set()

    def resolve(src: str) -> ImageAction:
        ref, asset = local_asset(assets, src)
        if asset is not None:
            return ImageAction("src", f"../images/{images[asset.ref]}")
        if ref is None and src.lower().startswith(("http://", "https://")):
            if src not in linked:
                linked.add(src)
                warnings.append(f"Remote image linked, not embedded: {src}")
            return ImageAction("link", src)
        return ImageAction("text")
    return resolve


def _render(plan: ExportPlan, assets: AssetSet, images: Dict[str, str], warnings: List[str]) -> Document:
    return render_document(plan, _epub_resolver(assets, images, warnings), xhtml=True)


@dataclass(frozen=True)
class EpubOptions:
    toc: str = "chapters"          # "off" | "chapters" | "sections"
    cover: bool = False
    paragraphs: str = "spaced"     # "spaced" | "indented" | "reader"
    language: str = DEFAULT_LANGUAGE


def _write_epub(zf: zipfile.ZipFile, title: str, doc: Document, assets: AssetSet,
                images: Dict[str, str], opts: EpubOptions) -> None:
    toc, lang = opts.toc, opts.language
    book_id = f"urn:uuid:{uuid.uuid4()}"
    items = list(_reading_items(doc, lang))
    # Readers need a TOC even when the contents page is left out of the spine.
    nodes = toc_tree(doc, "sections" if toc == "sections" else "chapters", _href)
    # The mimetype entry must come first and be stored uncompressed.
    zf.writestr(zipfile.ZipInfo("mimetype"), "application/epub+zip", compress_type=zipfile.ZIP_STORED)
    zf.writestr("META-INF/container.xml", CONTAINER_XML)
    manifest = _manifest([t for t, _ in items], images, bool(title), toc, opts.cover)
    zf.writestr("OEBPS/content.opf", _content_opf(book_id, title, manifest, lang))
    zf.writestr("OEBPS/nav.xhtml", _nav_xhtml(title, nodes, lang))
    zf.writestr("OEBPS/toc.ncx", _toc_ncx(book_id, title, nodes))
    zf.writestr("OEBPS/style.css", epub_css(opts.paragraphs))
    cover_image = next(iter(images.values())) if manifest.cover_id else None
    if title or cover_image:
        zf.writestr(f"OEBPS/{TITLE_FILE}", _title_page(title, cover_image, lang))
    for target, page in items:
        zf.writestr(f"OEBPS/{_file_for(target)}", page)
    for ref, name in images.items():
        zf.write(assets.assets[ref].path, f"OEBPS/images/{name}", compress_type=zipfile.ZIP_STORED)


def build_epub(plan: ExportPlan, assets: AssetSet, title: str, toc: str,
               cover: bool = False, paragraphs: str = "spaced",
               language: str = DEFAULT_LANGUAGE) -> ExportResult:
    warnings = list(assets.warnings)
    images = epub_image_names(assets)
    doc = _render(plan, assets, images, warnings)
    buf = new_spool()
    try:
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            _write_epub(zf, title, doc, assets, images, EpubOptions(toc, cover, paragraphs, language))
        buf.seek(0)
    except Exception:
        buf.close()
        raise
    return ExportResult(f"{safe_stem(title)}.epub", "application/epub+zip", buf, warnings)
