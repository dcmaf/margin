"""Which workspace documents reference which assets.

The commit dialog pre-selects only image assets a document actually uses,
so a generated image that was tried and discarded doesn't slip into a
commit. A reference is the asset's workspace-relative path appearing in a
document's text: Markdown image links (`![alt](assets/generated/a.png)`),
optionally with a `./` prefix or URL-encoded characters.
"""
from __future__ import annotations

from typing import Dict, Iterable, List, Tuple
from urllib.parse import quote


def _spellings(asset_path: str) -> Tuple[str, ...]:
    """Forms a path can take in Markdown: as is, and URL-encoded."""
    encoded = quote(asset_path, safe="/")
    return (asset_path,) if encoded == asset_path else (asset_path, encoded)


def find_asset_references(
    asset_paths: Iterable[str], documents: Iterable[Tuple[str, str]]
) -> Dict[str, List[str]]:
    """asset path -> documents (paths, in the order given) whose text mentions it.

    `documents` yields (document path, text). Every asset gets an entry,
    empty when nothing references it.
    """
    spellings = {p: _spellings(p) for p in asset_paths}
    found: Dict[str, List[str]] = {p: [] for p in spellings}
    for doc_path, text in documents:
        for asset, forms in spellings.items():
            if any(form in text for form in forms):
                found[asset].append(doc_path)
    return found
