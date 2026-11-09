"""Stylesheets embedded in exported HTML (screen + print) and EPUB.

Exports are standalone documents, not app chrome, so they use their own
neutral reading palette (light + dark via prefers-color-scheme) rather than
the editor's ten theme variants.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Dict

PAGE_SIZES: Dict[str, str] = {
    "auto": "",
    "letter": "letter",
    "a4": "A4",
    "a5": "A5",
    "6x9": "6in 9in",
}
_SMALL_PAGES = {"a5", "6x9"}


@dataclass(frozen=True)
class PageOptions:
    size: str = "auto"            # key of PAGE_SIZES
    numbers: str = "center"       # "off" | "center" | "right"
    number_format: str = "page"   # "page" → 3, "page_of" → 3 of 12
    title_page: bool = True
    running_header: bool = False


def css_string(text: str) -> str:
    """A CSS string literal that is also safe inside an HTML <style>."""
    out = []
    for ch in text:
        if ch in '\\"<>' or ord(ch) < 0x20:
            out.append(f"\\{ord(ch):x} ")
        else:
            out.append(ch)
    return '"' + "".join(out) + '"'


SCREEN_CSS = """
:root{--bg:#fdfcfa;--text:#2b2824;--muted:#6f6a63;--rule:#e4dfd6;--link:#7a4e2d;--code-bg:#f3efe8;
--measure:35em;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--bg:#1c1b19;--text:#e6e1d8;--muted:#a49d92;--rule:#3a3732;
--link:#d9a679;--code-bg:#2a2825}}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%;scroll-behavior:smooth}
body{margin:0;background:var(--bg);color:var(--text);
font:1.125rem/1.65 Georgia,"Iowan Old Style","Palatino Linotype",Palatino,serif;
padding:1.5rem max(1rem,env(safe-area-inset-right)) 4rem max(1rem,env(safe-area-inset-left))}
.layout{max-width:var(--measure);margin:0 auto}
h1,h2,h3,h4{line-height:1.25;margin:2em 0 .6em;font-weight:600}
h1{font-size:1.75rem}h2{font-size:1.35rem}h3{font-size:1.15rem}
p{margin:0 0 1em}
a{color:var(--link)}
:target{scroll-margin-top:1rem}
p,li,h1,h2,h3,h4,blockquote{overflow-wrap:anywhere}
blockquote{margin:1em 0;padding-left:1em;border-left:3px solid var(--rule);color:var(--muted)}
pre{background:var(--code-bg);padding:.75em 1em;overflow-x:auto;border-radius:6px;font-size:.85em}
code{background:var(--code-bg);padding:.1em .3em;border-radius:4px;font-size:.9em}
pre code{background:none;padding:0}
hr{border:0;border-top:1px solid var(--rule);margin:2.5em auto;width:40%}
img{max-width:100%;height:auto}
img.align-center{display:block;margin:1em auto}
img.align-left,img.align-right{display:block;margin:1em auto}
@media (min-width:40em){
img.align-left{float:left;margin:.3em 1.25em .75em 0;max-width:50%}
img.align-right{float:right;margin:.3em 0 .75em 1.25em;max-width:50%}}
.title-block{text-align:center;margin:2rem 0 3rem}
.title-block h1{font-size:2.1rem;margin:0}
section.chapter{display:flow-root}
.sep-rule section.chapter+section.chapter,.sep-page_break section.chapter+section.chapter{
border-top:1px solid var(--rule);margin-top:3rem;padding-top:1rem}
.appendix-divider{text-align:center;margin:4rem 0 2rem;padding:2.5rem 0;
border-top:1px solid var(--rule);border-bottom:1px solid var(--rule)}
.appendix-label{margin:0;font-size:.85rem;letter-spacing:.12em;text-transform:uppercase;color:var(--muted)}
.appendix-title{margin:.3em 0 0}
.back-to-toc{display:inline-block;margin:1.5rem 0 0;font-size:.85rem;color:var(--muted);
text-decoration:none;min-height:44px;line-height:44px}
details.toc{border:1px solid var(--rule);border-radius:8px;padding:.25rem 1rem;margin:0 0 2rem}
details.toc summary{cursor:pointer;min-height:44px;line-height:44px;font-weight:600;list-style-position:inside}
nav.toc ol{padding-left:1.25em;margin:.25em 0}
nav.toc li{margin:.15em 0}
nav.toc a{display:block;padding:.35em 0;text-decoration:none}
nav.toc ol ol a{font-size:.92em;color:var(--muted)}
.toc-sidebar,.print-toc{display:none}
.toc-fab{position:fixed;right:max(1rem,env(safe-area-inset-right));bottom:max(1rem,env(safe-area-inset-bottom));
background:var(--bg);border:1px solid var(--rule);border-radius:999px;padding:0 1rem;min-height:44px;
line-height:44px;font-size:.85rem;text-decoration:none;color:var(--text);box-shadow:0 2px 8px rgba(0,0,0,.12)}
@media (min-width:64em){
body{padding-left:2rem;padding-right:2rem}
.has-toc .layout{max-width:calc(var(--measure) + 17rem);display:grid;grid-template-columns:15rem minmax(0,var(--measure));gap:2rem}
.has-toc .toc-sidebar{display:block;position:sticky;top:1rem;align-self:start;max-height:calc(100vh - 2rem);
overflow-y:auto;font-size:.9rem}
.has-toc details.toc,.toc-fab{display:none}}
"""

_PRINT_BASE = """
@media print{
:root{--bg:#fff;--text:#000;--muted:#444;--link:#000}
body{padding:0;font-size:11.5pt;line-height:1.5}
.layout{max-width:none;display:block}
.toc-sidebar,.toc-fab,.back-to-toc,details.toc{display:none!important}
nav.print-toc{display:block;break-after:page}
nav.print-toc h2{text-align:center;margin-top:0}
.sep-rule section.chapter+section.chapter,.sep-page_break section.chapter+section.chapter{border-top:0;margin-top:0;padding-top:0}
.sep-page_break section.chapter+section.chapter{break-before:page}
.appendix-divider{break-before:page;break-after:page;min-height:80vh;display:flex;flex-direction:column;
justify-content:center;border:0;margin:0;padding:0}
h1,h2,h3,h4{break-after:avoid}
img,figure,pre,blockquote{break-inside:avoid}
img{max-height:85vh;object-fit:contain}
p{orphans:2;widows:2}
a{text-decoration:none}
pre{white-space:pre-wrap}
}
"""


def _page_rules(opts: PageOptions, title: str) -> str:
    size = PAGE_SIZES.get(opts.size, "")
    margin = "0.7in 0.65in" if opts.size in _SMALL_PAGES else "0.9in 0.85in"
    rules = [f"size:{size};" if size else "", f"margin:{margin};"]
    counter = 'counter(page) " of " counter(pages)' if opts.number_format == "page_of" else "counter(page)"
    if opts.numbers in ("center", "right"):
        rules.append(f"@bottom-{opts.numbers}{{content:{counter};font-size:9pt;color:#555}}")
    if opts.running_header and title:
        rules.append(f"@top-center{{content:{css_string(title)};font-size:9pt;color:#555}}")
    first = ""
    if opts.title_page and bool(title):
        first = ("@page :first{@bottom-center{content:none}@bottom-right{content:none}"
                 "@top-center{content:none}}")
    return f"@page{{{''.join(rules)}}}{first}"


def print_css(opts: PageOptions, title: str) -> str:
    title_page = (".title-block{min-height:80vh;display:flex;flex-direction:column;justify-content:center;"
                  "break-after:page;margin:0}") if opts.title_page else ""
    return _PRINT_BASE + f"@media print{{{title_page}}}" + _page_rules(opts, title)


_EPUB_BASE = """
body{margin:0 5%;line-height:1.5}
.appendix-divider{margin-top:30%;text-align:center}
.appendix-label{margin:0;font-size:.85em;letter-spacing:.12em;text-transform:uppercase}
h1.appendix-title{margin-top:.3em}
h1,h2,h3,h4{line-height:1.25;page-break-after:avoid;break-after:avoid}
h1{margin:1.5em 0 1em;text-align:center}
img{max-width:100%;height:auto}
img.align-center,img.align-left,img.align-right{display:block;margin:1em auto}
blockquote{margin:1em 1.5em;font-style:italic}
pre{white-space:pre-wrap;font-size:.85em}
hr{border:0;border-top:1px solid currentColor;opacity:.3;margin:2em 25%}
nav ol{list-style:none;padding-left:1em}
.cover{margin:1em 0 0;padding:0;text-align:center}
.cover img{max-width:100%;max-height:70vh;height:auto}
.cover-only{margin:0}.cover-only img{max-height:95vh}
"""

# EPUB paragraph styles. Gaps use padding, not margin: reading apps such as
# ReadEra replace paragraph margins with their own formatting but leave
# padding alone. Stating the indent explicitly (0, or 1.5em) stops apps
# adding their own book-style indent; "reader" states neither.
PARAGRAPH_STYLES = ("spaced", "indented", "reader")
_PARAGRAPH_CSS = {
    "spaced": ("p{margin:0;text-indent:0}\nsection>p{padding-bottom:.8em;text-indent:0}\n"
               # Paragraphs inside quotes and list items keep their separation too.
               "blockquote>p+p,li>p+p{padding-top:.8em}\n"),
    # Classic print style: no gap, indent all but the first paragraph after
    # the start, a heading, a scene break or another block.
    "indented": ("p{margin:0}\nsection>p{padding-bottom:0;text-indent:1.5em}\n"
                 "section>p:first-child,h1+p,h2+p,h3+p,h4+p,h5+p,h6+p,hr+p,blockquote+p,"
                 "pre+p,ul+p,ol+p{text-indent:0}\n"
                 "blockquote>p+p,li>p+p{text-indent:1.5em}\n"),
    "reader": "",
}


def epub_css(paragraphs: str = "spaced") -> str:
    return _EPUB_BASE + _PARAGRAPH_CSS.get(paragraphs, _PARAGRAPH_CSS["spaced"])
