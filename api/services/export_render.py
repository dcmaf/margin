"""Markdown → HTML chapters for the HTML, PDF and EPUB exports.

Uses markdown-it-py configured like the editor's tiptap-markdown parser
(CommonMark, raw HTML disabled — any HTML in a manuscript is escaped).
Post-parse token passes add Margin's image extras and heading anchors:

* `![alt|800x600](src){align=right}` → <img width height class="align-right">
* every heading gets an id unique across the whole export (`c3-the-storm`).
"""
from __future__ import annotations

import html
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, List, Optional, Set, Union

from markdown_it import MarkdownIt
from markdown_it.token import Token

from api.services.export_service import ExportPlan, Source, title_from_name
from api.services.image_markdown import split_alt_dims

_ALIGN_PREFIX_RE = re.compile(r"^\{align=(left|center|right)\}")
_SLUG_STRIP_RE = re.compile(r"[^\w\s-]", re.UNICODE)
_SLUG_SPACE_RE = re.compile(r"[\s_-]+")

@dataclass(frozen=True)
class ImageAction:
    """What to draw for one image reference.

    kind: "src"  — an <img> with `src` replaced (embedded/packaged asset)
          "keep" — an <img> with its original src (e.g. a web image in HTML)
          "text" — the alt text as `[alt]` (missing file; no broken icon)
          "link" — a link to `src` labelled with the alt text (EPUB web image)
    """
    kind: str
    src: str = ""


# Decides, from markdown-it's (percent-encoded) image src, what to draw.
ImageResolver = Callable[[str], ImageAction]
KEEP = ImageAction("keep")


@dataclass(frozen=True)
class Heading:
    level: int
    id: str
    text: str


@dataclass
class Chapter:
    id: str
    title: str
    html: str
    headings: List[Heading] = field(default_factory=list)


def make_md(xhtml: bool = False) -> MarkdownIt:
    return MarkdownIt("commonmark", {"html": False, "xhtmlOut": xhtml})


def slugify(text: str) -> str:
    """URL/file-safe slug; "" when nothing usable remains (callers pick a fallback)."""
    slug = _SLUG_STRIP_RE.sub("", text.lower()).strip()
    return _SLUG_SPACE_RE.sub("-", slug)[:60].strip("-")


def _inline_text(token: Token) -> str:
    parts: List[str] = []
    for c in (token.children or []):
        if c.type in ("text", "code_inline"):
            parts.append(c.content)
        elif c.type == "image":
            alt, _, _ = split_alt_dims(_inline_text(c) if c.children else (c.content or ""))
            if alt:
                parts.append(alt)
    return "".join(parts)


# ---------------------------------------------------------------------------
# Token passes
# ---------------------------------------------------------------------------

def _take_align(children: List[Token], index: int) -> Optional[str]:
    """Strip a `{align=x}` text token right after an image; return x."""
    if index + 1 >= len(children) or children[index + 1].type != "text":
        return None
    nxt = children[index + 1]
    m = _ALIGN_PREFIX_RE.match(nxt.content)
    if not m:
        return None
    nxt.content = nxt.content[m.end():]
    return m.group(1)


def _text_token(content: str) -> Token:
    tok = Token("text", "", 0)
    tok.content = content
    return tok


def _link_tokens(href: str, label: str) -> List[Token]:
    opening = Token("link_open", "a", 1)
    opening.attrSet("href", href)
    return [opening, _text_token(label), Token("link_close", "a", -1)]


def _render_image(img: Token, align: Optional[str], resolve: ImageResolver) -> List[Token]:
    """The tokens to draw in place of one image (see ImageAction)."""
    alt, width, height = split_alt_dims(_inline_text(img))
    action = resolve(str(img.attrGet("src") or ""))
    if action.kind == "text":
        return [_text_token(f"[{alt or 'image'}]")]
    if action.kind == "link":
        return _link_tokens(action.src, alt or "image")
    img.children = [_text_token(alt)]
    img.content = alt
    if width:
        img.attrSet("width", str(width))
    if height:
        img.attrSet("height", str(height))
    if align:
        img.attrSet("class", f"align-{align}")
    if action.kind == "src":
        img.attrSet("src", action.src)
    return [img]


def _apply_images(tokens: List[Token], resolve: ImageResolver) -> None:
    for tok in tokens:
        children = tok.children
        if not children:
            continue
        out: List[Token] = []
        for i, child in enumerate(children):
            if child.type != "image":
                out.append(child)
                continue
            # _take_align trims the next token before it is appended.
            out.extend(_render_image(child, _take_align(children, i), resolve))
        tok.children = out


def _unique(base: str, used: Set[str]) -> str:
    """`base`, or `base-2`, `base-3`… — never an id already in `used`, even
    when a real heading's slug already ends in `-2` ("Part", "Part", "Part 2")."""
    anchor, n = base, 1
    while anchor in used:
        n += 1
        anchor = f"{base}-{n}"
    used.add(anchor)
    return anchor


def _apply_anchors(tokens: List[Token], prefix: str) -> List[Heading]:
    headings: List[Heading] = []
    used: Set[str] = set()
    for i, tok in enumerate(tokens):
        if tok.type != "heading_open" or i + 1 >= len(tokens):
            continue
        text = _inline_text(tokens[i + 1]).strip()
        level = int(tok.tag[1])
        if not text:
            text = f"Section {len(headings) + 1}"
        anchor = _unique(f"{prefix}-{slugify(text) or 'section'}", used)
        tok.attrSet("id", anchor)
        headings.append(Heading(level, anchor, text))
    return headings


# ---------------------------------------------------------------------------
# Chapters and contents
# ---------------------------------------------------------------------------

MAX_SUMMARY_TITLE = 80
# A sentence end: . ? ! (or a run of them), maybe inside closing quotes, then a space.
_SENTENCE_END_RE = re.compile(r"[.?!]+[\"'”’)]*(?=\s|$)")


def _words(text: str) -> List[str]:
    return re.findall(r"[a-z0-9]+", text.lower())


def _name_words(path: str) -> List[str]:
    """The filename's words without a leading chapter number ("0115-Are_You_Sure")."""
    words = _words(Path(path).stem)
    while words and words[0].isdigit():
        words.pop(0)
    return words


def summary_title(description: str, path: str) -> str:
    """The title a manifest summary opens with ("Are You Sure? Over the weekend…").

    The title ends at a sentence end (. ? !). The one whose words match the
    filename wins, so "Mr. Smith Arrives" or "Why? Now?" stay whole; otherwise
    the first. A closing period is dropped; ? and ! are part of the title.
    """
    text = " ".join((description or "").split())
    ends = [m.end() for m in _SENTENCE_END_RE.finditer(text)]
    if not ends:
        return text[:MAX_SUMMARY_TITLE]
    target = _name_words(path)
    end = next((e for e in ends if target and _words(text[:e]) == target), ends[0])
    return text[:end].rstrip(".").strip()[:MAX_SUMMARY_TITLE]


def chapter_title(source: Source, headings: List[Heading]) -> str:
    """First H1, else the manifest summary's lead phrase, else the filename."""
    h1 = next((h.text for h in headings if h.level == 1 and h.text), None)
    if h1:
        return h1
    lead = summary_title(source.description, source.path)
    if lead:
        return lead
    return title_from_name(Path(source.path).stem) or "Untitled"


def render_chapter(md: MarkdownIt, source: Source, index: int, resolve: ImageResolver) -> Chapter:
    chapter_id = f"c{index}"
    tokens = md.parse(source.text, {})
    _apply_images(tokens, resolve)
    headings = _apply_anchors(tokens, chapter_id)
    body = md.renderer.render(tokens, md.options, {})
    return Chapter(chapter_id, chapter_title(source, headings), body, headings)


# ---------------------------------------------------------------------------
# Whole document: chapters, then appendices behind divider pages
# ---------------------------------------------------------------------------

@dataclass
class Divider:
    """The generated separator page that opens one appendix."""
    id: str
    label: str
    title: str
    chapters: List[Chapter]

    @property
    def heading(self) -> str:
        return f"{self.label}: {self.title}"


@dataclass
class Document:
    chapters: List[Chapter]
    appendices: List[Divider] = field(default_factory=list)

    def all_chapters(self) -> List[Chapter]:
        return self.chapters + [c for d in self.appendices for c in d.chapters]


def render_document(plan: ExportPlan, resolve: ImageResolver, xhtml: bool = False) -> Document:
    """Render every file once; chapter ids stay unique across appendices."""
    md = make_md(xhtml)
    counter = iter(range(1, len(plan.all_sources) + 1))
    chapters = [render_chapter(md, s, next(counter), resolve) for s in plan.chapters]
    dividers = [
        Divider(f"a{i}", group.label, group.title,
                [render_chapter(md, s, next(counter), resolve) for s in group.sources])
        for i, group in enumerate(plan.appendices, start=1)
    ]
    return Document(chapters, dividers)


Target = Union[Chapter, Divider]
Href = Callable[[Target, Optional[Heading]], str]


@dataclass
class TocNode:
    title: str
    href: str
    children: List["TocNode"] = field(default_factory=list)


def toc_tree(doc: Document, depth: str, href: Href) -> List[TocNode]:
    """Chapters (with `##` sections when depth == "sections"), then each
    appendix divider with its files nested beneath it."""
    def chapter_node(c: Chapter) -> TocNode:
        subs = [TocNode(h.text, href(c, h)) for h in c.headings if h.level == 2] if depth == "sections" else []
        return TocNode(c.title, href(c, None), subs)

    nodes = [chapter_node(c) for c in doc.chapters]
    nodes += [TocNode(d.heading, href(d, None), [chapter_node(c) for c in d.chapters])
              for d in doc.appendices]
    return nodes


def toc_html(nodes: List[TocNode]) -> str:
    """Nested <ol> of links (escaped)."""
    items = "".join(
        f'<li><a href="{html.escape(n.href)}">{html.escape(n.title)}</a>'
        f'{toc_html(n.children) if n.children else ""}</li>'
        for n in nodes)
    return f"<ol>{items}</ol>"
