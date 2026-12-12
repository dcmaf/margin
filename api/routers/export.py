"""Export endpoints: Markdown(.zip) / HTML / EPUB downloads and PDF print HTML."""
from __future__ import annotations

import json
import logging
from typing import Iterator, List, Literal

from fastapi import APIRouter, HTTPException
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel, Field

from api.services.export_epub import build_epub
from api.services.export_formats import (
    ExportResult, build_html, build_markdown, content_disposition, render_html_document,
)
from api.services.export_service import (
    MAX_FILES, MAX_TITLE, ExportError, clean_language, clean_title, collect_assets, estimate_bytes,
    load_plan,
)
from api.services.export_styles import PageOptions
from api.services.file_storage import storage

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/export", tags=["export"])

_CHUNK = 1024 * 1024
# Proxies and browsers drop responses whose headers grow past 8-16 KB.
_MAX_WARNINGS_HEADER = 4000


class PageOptionsModel(BaseModel):
    size: Literal["auto", "letter", "a4", "a5", "6x9"] = "auto"
    numbers: Literal["off", "center", "right"] = "center"
    number_format: Literal["page", "page_of"] = "page"
    title_page: bool = True
    running_header: bool = False


class ExportRequest(BaseModel):
    # Chapters, in reading order.
    files: List[str] = Field(default_factory=list, max_length=MAX_FILES)
    # Other files; grouped by folder into appendices after the chapters.
    appendix: List[str] = Field(default_factory=list, max_length=MAX_FILES)
    format: Literal["markdown", "html", "epub", "pdf"] = "markdown"
    title: str = Field(default="", max_length=MAX_TITLE)
    keep_margin_syntax: bool = False
    separator: Literal["page_break", "rule", "none"] = "page_break"
    toc: Literal["off", "chapters", "sections"] = "chapters"
    cover: bool = False
    # EPUB paragraph style: gaps without indent, book-style indent, or the app's own.
    paragraphs: Literal["spaced", "indented", "reader"] = "spaced"
    # Book language (BCP 47, e.g. "en-US"); invalid tags fall back to English.
    language: str = Field(default="en", max_length=35)
    page: PageOptionsModel = PageOptionsModel()


def _http_error(e: Exception) -> HTTPException:
    msg = str(e)
    if isinstance(e, FileNotFoundError):
        return HTTPException(status_code=404, detail=msg)
    if "Access denied" in msg:
        return HTTPException(status_code=403, detail="Access denied")
    return HTTPException(status_code=400, detail=msg)


def _prepare(req: ExportRequest):
    try:
        plan = load_plan(storage, req.files, req.appendix)
        return plan, collect_assets(storage, plan.all_sources)
    except (ExportError, FileNotFoundError, ValueError) as e:
        raise _http_error(e)
    except OSError as e:
        logger.exception("Export could not read workspace files: %s", e)
        raise HTTPException(status_code=500, detail="Could not read workspace files")


def _page(req: ExportRequest) -> PageOptions:
    return PageOptions(**req.page.model_dump())


def _build(req: ExportRequest) -> ExportResult:
    plan, assets = _prepare(req)
    title = clean_title(req.title)
    if req.format == "markdown":
        return build_markdown(plan, assets, title, req.separator, req.keep_margin_syntax)
    if req.format == "epub":
        return build_epub(plan, assets, title, req.toc, req.cover, req.paragraphs,
                          clean_language(req.language))
    return build_html(plan, assets, title, req.separator, req.toc, _page(req),
                      clean_language(req.language))


def _warnings_header(warnings: List[str]) -> str:
    """The warnings as JSON, cut to a size any proxy accepts. ASCII-only
    (json.dumps default), so the header stays latin-1 safe."""
    kept: List[str] = []
    for i, warning in enumerate(warnings):
        short = warning if len(warning) <= 200 else f"{warning[:200]}…"
        if len(json.dumps([*kept, short])) > _MAX_WARNINGS_HEADER:
            kept.append(f"{len(warnings) - i} more warnings")
            break
        kept.append(short)
    return json.dumps(kept)


def _iter_file(f) -> Iterator[bytes]:
    try:
        while chunk := f.read(_CHUNK):
            yield chunk
    finally:
        f.close()


@router.post("/file")
def export_file(req: ExportRequest):
    """Download the export as .md / .zip / .html / .epub."""
    if req.format == "pdf":
        raise HTTPException(status_code=400, detail="PDF exports use /api/export/print")
    try:
        result = _build(req)
    except HTTPException:
        raise
    except OSError as e:
        logger.exception("Export failed: %s", e)
        raise HTTPException(status_code=500, detail="Export failed")
    headers = {
        "Content-Disposition": content_disposition(result.filename),
        "X-Export-Warnings": _warnings_header(result.warnings),
    }
    if isinstance(result.body, bytes):
        return Response(result.body, media_type=result.media_type, headers=headers)
    return StreamingResponse(_iter_file(result.body), media_type=result.media_type, headers=headers)


@router.post("/print")
def export_print(req: ExportRequest):
    """Self-contained print HTML for the browser's Save-as-PDF dialog."""
    plan, assets = _prepare(req)
    title = clean_title(req.title)
    try:
        doc = render_html_document(plan, assets, title, req.separator, req.toc, _page(req),
                                   clean_language(req.language))
    except OSError as e:
        logger.exception("Print export failed: %s", e)
        raise HTTPException(status_code=500, detail="Export failed")
    return {"html": doc, "title": title, "warnings": assets.warnings}


@router.post("/estimate")
def export_estimate(req: ExportRequest):
    """Approximate output size so the dialog can warn about heavy files."""
    plan, assets = _prepare(req)
    try:
        size = estimate_bytes(plan.all_sources, assets, req.format)
    except OSError as e:
        logger.exception("Export estimate failed: %s", e)
        raise HTTPException(status_code=500, detail="Could not estimate export size")
    return {"bytes": size, "warnings": assets.warnings}
