"""Format builders: Markdown (+ referenced assets as .zip) and HTML.

HTML is a single self-contained file (images inlined as data: URIs, no
scripts) that reads well on phones and prints to PDF via the browser.
EPUB lives in export_epub.py. Every builder takes an ExportPlan: chapters
first, then appendices, each opened by a generated divider.
"""
from __future__ import annotations

import base64
import html
import re
import tempfile
import zipfile
from dataclasses import dataclass
from typing import IO, Dict, List, Optional, Tuple, Union
from urllib.parse import quote

from api.services.export_render import (
    KEEP, Chapter, Document, Heading, ImageAction, ImageResolver, Target, render_document,
    slugify, toc_html, toc_tree,
)
from api.services.export_service import (
    DEFAULT_LANGUAGE, Asset, AssetSet, ExportPlan, Source, normalize_asset_ref,
)
from api.services.export_styles import SCREEN_CSS, PageOptions, print_css
from api.services.image_markdown import rewrite_images, serialize_portable

MIME = {"png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg",
        "webp": "image/webp", "gif": "image/gif", "svg": "image/svg+xml"}
_SPOOL_LIMIT = 32 * 1024 * 1024


@dataclass
class ExportResult:
    filename: str
    media_type: str
    body: Union[bytes, IO[bytes]]
    warnings: List[str]


def mime_for(name: str) -> str:
    return MIME.get(name.rsplit(".", 1)[-1].lower(), "application/octet-stream")


def safe_stem(title: str) -> str:
    return slugify(title or "") or "export"


def content_disposition(filename: str) -> str:
    """ASCII fallback plus RFC 5987 UTF-8 name; never contains quotes/CRLF."""
    ascii_name = re.sub(r'[^A-Za-z0-9._-]+', "_", filename) or "export"
    return f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(filename)}"


def new_spool() -> IO[bytes]:
    return tempfile.SpooledTemporaryFile(max_size=_SPOOL_LIMIT)


# ---------------------------------------------------------------------------
# Markdown
# ---------------------------------------------------------------------------

def _md_body(source: Source) -> str:
    return source.text.strip("\n")


def combine_markdown(plan: ExportPlan, separator: str, keep_margin_syntax: bool) -> str:
    """Chapters, then each appendix as `# Appendix A: Title` + its files."""
    joiner = "\n\n" if separator == "none" else "\n\n---\n\n"
    parts = [_md_body(s) for s in plan.chapters]
    for group in plan.appendices:
        bodies = [b for b in (_md_body(s) for s in group.sources) if b]
        heading = f"# {group.label}: {group.title}"
        parts.append(f"{heading}\n\n{bodies[0]}" if bodies else heading)
        parts.extend(bodies[1:])
    text = joiner.join(p for p in parts if p) + "\n"
    return text if keep_margin_syntax else rewrite_images(text, serialize_portable)


def build_markdown(plan: ExportPlan, assets: AssetSet, title: str,
                   separator: str, keep_margin_syntax: bool) -> ExportResult:
    text = combine_markdown(plan, separator, keep_margin_syntax)
    stem = safe_stem(title)
    if not assets.assets:
        return ExportResult(f"{stem}.md", "text/markdown; charset=utf-8",
                            text.encode("utf-8"), assets.warnings)
    buf = new_spool()
    try:
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            zf.writestr(f"{stem}.md", text)
            for asset in assets.assets.values():
                zf.write(asset.path, asset.ref)
        buf.seek(0)
    except Exception:
        buf.close()
        raise
    return ExportResult(f"{stem}.zip", "application/zip", buf, assets.warnings)


# ---------------------------------------------------------------------------
# HTML (also the PDF print source)
# ---------------------------------------------------------------------------

def local_asset(assets: AssetSet, src: str) -> Tuple[Optional[str], Optional[Asset]]:
    """(normalized `assets/...` ref or None if not local, the collected asset if any)."""
    ref = normalize_asset_ref(src)
    return ref, (assets.assets.get(ref) if ref else None)


def _html_resolver(assets: AssetSet) -> ImageResolver:
    """Workspace images are inlined as data: URIs; a missing one becomes its
    alt text; web images stay as the reader's browser loads them."""
    cache: Dict[str, str] = {}

    def resolve(src: str) -> ImageAction:
        ref, asset = local_asset(assets, src)
        if ref is None:
            return KEEP
        if asset is None:
            return ImageAction("text")
        if asset.ref not in cache:
            data = base64.b64encode(asset.path.read_bytes()).decode("ascii")
            cache[asset.ref] = f"data:{mime_for(asset.ref)};base64,{data}"
        return ImageAction("src", cache[asset.ref])
    return resolve


def _html_href(target: Target, heading: Optional[Heading]) -> str:
    return f"#{heading.id if heading else target.id}"


def _html_navs(doc: Document, toc: str) -> Dict[str, str]:
    if toc == "off":
        return {"sidebar": "", "inline": "", "print": "", "fab": ""}
    items = toc_html(toc_tree(doc, toc, _html_href))
    return {
        "sidebar": f'<aside class="toc-sidebar"><nav class="toc" aria-label="Contents"><h2>Contents</h2>{items}</nav></aside>',
        "inline": f'<details class="toc"><summary>Contents</summary><nav class="toc" aria-label="Contents">{items}</nav></details>',
        "print": f'<nav class="toc print-toc"><h2>Contents</h2>{items}</nav>',
        "fab": '<a class="toc-fab" href="#top">Contents</a>',
    }


def divider_html(label: str, title: str) -> str:
    return (f'<p class="appendix-label">{html.escape(label)}</p>'
            f'<h1 class="appendix-title">{html.escape(title)}</h1>')


def _html_sections(doc: Document, toc: str) -> str:
    back = '<a class="back-to-toc" href="#top">&uarr; Contents</a>' if toc != "off" else ""

    def chapters(items: List[Chapter]) -> str:
        return "".join(f'<section class="chapter" id="{c.id}">{c.html}{back}</section>' for c in items)

    out = [chapters(doc.chapters)]
    for d in doc.appendices:
        out.append(f'<section class="appendix-divider" id="{d.id}">{divider_html(d.label, d.title)}</section>')
        out.append(chapters(d.chapters))
    return "".join(out)


def render_html_document(plan: ExportPlan, assets: AssetSet, title: str, separator: str,
                         toc: str, page: PageOptions, language: str = DEFAULT_LANGUAGE) -> str:
    doc = render_document(plan, _html_resolver(assets))
    navs = _html_navs(doc, toc)
    head_title = html.escape(title or "Export")
    title_block = f'<header class="title-block"><h1>{html.escape(title)}</h1></header>' if title else ""
    body_class = f"sep-{separator}{' has-toc' if toc != 'off' else ''}"
    return (
        f'<!DOCTYPE html>\n<html lang="{html.escape(language)}"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">'
        f'<meta name="generator" content="Margin"><title>{head_title}</title>'
        f'<style>{SCREEN_CSS}{print_css(page, title)}</style></head>'
        f'<body class="{body_class}"><div class="layout">{navs["sidebar"]}'
        f'<main id="top">{title_block}{navs["inline"]}{navs["print"]}'
        f'{_html_sections(doc, toc)}</main></div>{navs["fab"]}</body></html>\n'
    )


def build_html(plan: ExportPlan, assets: AssetSet, title: str, separator: str,
               toc: str, page: PageOptions, language: str = DEFAULT_LANGUAGE) -> ExportResult:
    doc = render_html_document(plan, assets, title, separator, toc, page, language)
    return ExportResult(f"{safe_stem(title)}.html", "text/html; charset=utf-8",
                        doc.encode("utf-8"), assets.warnings)
