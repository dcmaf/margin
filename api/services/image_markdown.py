"""Margin image Markdown helpers — a Python port of ui/src/lib/imageMarkdown.ts.

Margin stores image size and alignment in plain Markdown:

    ![alt|800](assets/a.png)            width 800
    ![alt|800x600](assets/a.png "cap")  width 800, height 600
    ![alt](assets/a.png){align=right}   right-aligned

`iter_images` / `rewrite_images` find these references in a whole document
while skipping fenced/indented code blocks and inline code spans, so literal
examples inside code are never treated as images. They only recognise the
form Margin itself writes (used to rewrite Margin syntax to plain Markdown).
`image_srcs` asks markdown-it instead, so it sees every image a renderer
would (single-quoted titles, `<…>` destinations, reference images). Keep the
parsing rules in step with the TypeScript original (tests mirror
imageMarkdown.test.ts).
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Callable, Iterator, List, Optional, Set, Tuple
from urllib.parse import quote

from markdown_it import MarkdownIt

ALIGNS = ("left", "center", "right")

# One character (or one bracketed run) per repeat: a nested `+` here would
# take exponential time on an image whose closing parenthesis is missing.
_BARE_DEST = r'(?:[^\s()]|\([^\s()]*\))+'
_DEST_PAT = rf'(<[^<>\r\n]+>|{_BARE_DEST})'
_BARE_DEST_RE = re.compile(_BARE_DEST)
_IMAGE_MD_RE = re.compile(rf'^!\[([^\]]*)\]\({_DEST_PAT}(?:\s+"((?:[^"\\]|\\.)*)")?\)$')
_DIMS_SUFFIX_RE = re.compile(r"^(.*)\|(?:(\d+)x(\d+)|(\d+)|x(\d+))$", re.S)
_ALIGN_SUFFIX_RE = re.compile(r"\{align=(left|center|right)\}$")
# Same grammar as _IMAGE_MD_RE, unanchored, with the optional align suffix.
# `\![…](…)` is an escaped literal, not an image.
_IMAGE_INLINE_RE = re.compile(
    rf'(?<!\\)!\[([^\]]*)\]\({_DEST_PAT}(?:\s+"((?:[^"\\]|\\.)*)")?\)(?:\{{align=(left|center|right)\}})?')
_BACKTICKS_RE = re.compile(r"`+")


@dataclass(frozen=True)
class ParsedImage:
    alt: str
    src: str
    title: Optional[str]
    width: Optional[int]
    height: Optional[int]
    align: Optional[str]


@dataclass(frozen=True)
class ImageMatch:
    """One image reference found in a document (offsets into that text)."""
    start: int
    end: int
    image: ParsedImage


def split_alt_dims(alt: str) -> Tuple[str, Optional[int], Optional[int]]:
    """Split an Obsidian-style `alt|WxH` suffix into clean alt + dimensions."""
    m = _DIMS_SUFFIX_RE.match(alt)
    if not m:
        return alt, None, None
    width = int(m.group(2) or m.group(4)) if (m.group(2) or m.group(4)) else None
    height = int(m.group(3) or m.group(5)) if (m.group(3) or m.group(5)) else None
    # Zero sizes are invalid: fall back to a plain image, never a 0px render.
    if (width is not None and width <= 0) or (height is not None and height <= 0):
        return m.group(1), None, None
    return m.group(1), width, height


def _unescape_title(title: Optional[str]) -> Optional[str]:
    return title.replace('\\"', '"') if title else None


def _clean_src(src: str) -> str:
    return src[1:-1] if src.startswith("<") and src.endswith(">") else src


def parse_image_markdown(text: str) -> Optional[ParsedImage]:
    trimmed = (text or "").strip()
    align_m = _ALIGN_SUFFIX_RE.search(trimmed)
    align = align_m.group(1) if align_m else None
    core = trimmed[: align_m.start()].rstrip() if align_m else trimmed
    m = _IMAGE_MD_RE.match(core)
    if not m:
        return None
    alt, width, height = split_alt_dims(m.group(1))
    src = _clean_src(m.group(2))
    return ParsedImage(alt, src, _unescape_title(m.group(3)), width, height, align)


def _serialize_dest(src: str) -> str:
    """`src` as a link destination: bare when possible, else in `<…>`
    (spaces, unbalanced parentheses), else percent-encoded."""
    if not src or (_BARE_DEST_RE.fullmatch(src) and not src.startswith("<")):
        return src
    if not re.search(r"[<>\r\n]", src):
        return f"<{src}>"
    return re.sub(r"[\s()<>]", lambda m: quote(m.group(), safe=""), src)


def serialize_image_markdown(alt: str, src: str, title: Optional[str] = None,
                             width: Optional[int] = None, height: Optional[int] = None,
                             align: Optional[str] = None) -> str:
    t = ' "{}"'.format(title.replace('"', '\\"')) if title else ""
    if width is not None and height is not None:
        dims = f"|{width}x{height}"
    elif width is not None:
        dims = f"|{width}"
    elif height is not None:
        dims = f"|x{height}"
    else:
        dims = ""
    a = f"{{align={align}}}" if align else ""
    return f"![{alt}{dims}]({_serialize_dest(src)}{t}){a}"


def serialize_portable(image: ParsedImage) -> str:
    """Standard CommonMark image: no `|WxH` and no `{align=…}`."""
    return serialize_image_markdown(image.alt, image.src, image.title)


# ---------------------------------------------------------------------------
# Whole-document scanning
# ---------------------------------------------------------------------------

_PARSER = MarkdownIt("commonmark", {"html": False})


def _prose_lines(text: str) -> Set[int]:
    """Line indices that hold inline (non-code-block) content."""
    lines: Set[int] = set()
    for tok in _PARSER.parse(text):
        if tok.type == "inline" and tok.map:
            lines.update(range(tok.map[0], tok.map[1]))
    return lines


def _code_spans(line: str) -> List[Tuple[int, int]]:
    """[start, end) ranges of CommonMark inline code spans in one line."""
    spans: List[Tuple[int, int]] = []
    runs = list(_BACKTICKS_RE.finditer(line))
    i = 0
    while i < len(runs):
        opener = runs[i]
        closer = next((j for j in range(i + 1, len(runs))
                       if len(runs[j].group()) == len(opener.group())), None)
        if closer is None:
            i += 1
            continue
        spans.append((opener.start(), runs[closer].end()))
        i = closer + 1
    return spans


def _line_images(line: str) -> Iterator[Tuple[int, int, ParsedImage]]:
    spans = _code_spans(line)
    for m in _IMAGE_INLINE_RE.finditer(line):
        if any(s <= m.start() < e for s, e in spans):
            continue
        alt, width, height = split_alt_dims(m.group(1))
        src = _clean_src(m.group(2))
        image = ParsedImage(alt, src, _unescape_title(m.group(3)),
                            width, height, m.group(4))
        yield m.start(), m.end(), image


def iter_images(text: str) -> Iterator[ImageMatch]:
    """Every image reference in `text`, outside code blocks and code spans."""
    prose = _prose_lines(text)
    offset = 0
    for index, line in enumerate(text.split("\n")):
        if index in prose:
            for start, end, image in _line_images(line):
                yield ImageMatch(offset + start, offset + end, image)
        offset += len(line) + 1


def image_srcs(text: str) -> List[str]:
    """The src of every image markdown-it renders in `text`, in order.

    markdown-it percent-encodes the destination (`a b.png` → `a%20b.png`);
    callers normalise with `unquote`."""
    srcs: List[str] = []
    for tok in _PARSER.parse(text):
        for child in tok.children or []:
            if child.type == "image":
                srcs.append(str(child.attrGet("src") or ""))
    return srcs


def rewrite_images(text: str, fn: Callable[[ParsedImage], str]) -> str:
    """Replace each image reference with `fn(image)`; code stays untouched."""
    out: List[str] = []
    cursor = 0
    for match in iter_images(text):
        out.append(text[cursor:match.start])
        out.append(fn(match.image))
        cursor = match.end
    out.append(text[cursor:])
    return "".join(out)
