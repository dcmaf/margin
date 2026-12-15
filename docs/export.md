# Exporting

Export turns one or more workspace files into a single document you can read, share or print. Open it from:

- the **Export** button (download icon) in the files panel header, or **Ctrl+Shift+E** (**⌘+Shift+E** on macOS). Every chapter starts out ticked, in the order `chapters/CHAPTERS.md` lists them.
- **Export…** in a file's right-click menu in the sidebar. Only that file starts out ticked.

The left-hand list shows your **chapters** (the files in `chapters/` and its subfolders). Tick the ones to include. They appear in order on the right, where the arrows reorder them. **Add all** ticks every chapter, and the **chapter order** button sorts the ticked chapters the way `chapters/CHAPTERS.md` lists them (it never re-ticks chapters you left out; if none are ticked, it ticks them all in that order). The export downloads through your browser. Nothing leaves your machine.

The title starts as the chapter's name when you export one chapter, and as the project's (workspace's) name when you export several. Both follow the file-name rule below, so a workspace folder named `The_Lighthouse_Keeper` suggests "The Lighthouse Keeper". Once you type a title, the dialog keeps it.

### Appendices

Tick **Include other files as appendices** to also list your other folders (characters, styles, notes, and the folder manifests). Files you tick there go after the chapters, one appendix per folder, lettered in the order you first tick them:

- **Appendix A: Characters** — then the character files you ticked
- **Appendix B: Styles** — and so on

Each appendix opens with a generated divider: a page of its own in PDF and EPUB, a heading block in HTML, and a `# Appendix A: Characters` heading in Markdown. The contents list shows each appendix with its files beneath it. In the order list, files move only within their own section (chapters, or one appendix).

Files in `plans/` are listed here too, as **Plans**. They are never ticked for you, because they can give away what happens next.

If you tick no chapters at all, the other files export as the main content with no dividers. That way you can export a character sheet on its own. Turning the option off removes any appendix files from the export.

## Which format?

| Format | Best for | What you get |
|---|---|---|
| **EPUB** | Phones, tablets, e-readers | An e-book with a chapter list. Opens in Apple Books, Google Play Books, Kobo and other e-book apps. Send-to-Kindle accepts it too. |
| **HTML** | Reading in any browser, including on a phone | One self-contained `.html` file with images built in and a collapsible contents menu. Follows the device's light or dark mode. |
| **Print / PDF** | Printing, or sharing a fixed layout | **Print…** opens your browser's print dialog. Print on paper, or choose **Save as PDF** as the destination. Pages get page numbers and page breaks. |
| **Markdown** | Moving your text to another tool | One combined `.md`. If it uses images, you get a `.zip` with the `.md` and an `assets/` folder holding **only the images the text uses**. |

For reading on a phone, choose **EPUB** first, then HTML. A PDF keeps its page size, so on a small screen you end up zooming and scrolling.

## Options

- **Title** — used for the file name, the title page and the book's title in e-book apps.
- **Between files** — start each file on a **new page** (PDF), or separate files with a **horizontal rule** or nothing. Appendix dividers always get their own page in PDF.
- **Contents** — a table of contents listing chapters, or chapters plus their `##` sections. Each file is one chapter, titled by its first `#` heading, then its manifest summary, then its file name. A file name without spaces treats hyphens and underscores as spaces (`the-storm.md` becomes "The storm"); one that already has spaces keeps them as written (`Jean-Luc returns.md`).
- **Keep Margin image syntax** (Markdown) — keeps image sizes and alignment (`![alt|800](…){align=right}`) so the file re-imports into Margin cleanly. Leave it off for other editors, which would otherwise show the `|800` and `{align=…}` as text.
- **Use the first image as the cover** (EPUB) — the first image the exported text uses becomes the book's cover: the thumbnail in your library, and the picture beneath the title on the page the book opens on (with no title, that page shows just the image).
- **Language** (EPUB) — the book's language code, such as `en`, `en-GB`, `fr` or `de`. It starts as your browser's language. Reading apps use it for hyphenation, dictionaries and text-to-speech. An invalid code falls back to English. The HTML export uses it too.
- **Paragraphs** (EPUB) — how paragraphs are separated. Reading apps fill in their own style when a book doesn't state one; ReadEra, for example, indents the first line of every paragraph.
  - **Spaced, no indent** (default) — a gap between paragraphs and no indent, like the editor.
  - **Indented, no gap** — classic print-book style. Every paragraph is indented except the first one after a heading or scene break.
  - **Reading app's default** — the book states neither, so the app's own paragraph settings apply.

### Print / PDF page options

- **Paper** — Browser default, Letter, A4, A5 or 6 × 9 in.
- **Page numbers** — off, bottom center or bottom right, shown as `3` or `3 of 12`.
- **Title page** — a first page with the title and no page number.
- **Title in page header** — the title at the top of every page.

Tips for printing:

- In the print dialog, choose **Save as PDF** as the destination and turn off **Headers and footers**. Otherwise the browser adds its own date, title and page number on top of Margin's.
- Page numbers and the header are drawn by **Chrome and Edge** only. Firefox and Safari still paginate correctly but leave them out; use their own **Headers and footers** option instead.
- The contents page links to each chapter but can't show page numbers. No browser can calculate them when printing.

## Images

Only images stored in the workspace's `assets/` folder are included, and only the ones the exported files use. An image whose file is missing is skipped, with a notice after the export. Images from the web are left as links and never downloaded. EPUB shows them as a link instead of the picture.

Large images make HTML and EPUB slow to open on a phone. The dialog shows the approximate size and warns above about 20 MB.
