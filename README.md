# FolioVault

An archival digital library and streaming PDF reader built with Vanilla HTML, CSS, and ES Modules.

## Features
- **Large-book streaming PDF reader:** Uses HTTP `206 Partial Content` byte-range requests for hosted PDFs and `FileRangeTransport` (`file.slice()`) for local uploads, plus virtualized continuous scrolling, single/two-page spread layouts, zoom, outline TOC, lazy thumbnails, and IndexedDB persistence.
- **Full-text in-book search:** Progressive chunked background indexing across every page with live progress, highlighted snippets, prev/next navigation, and on-canvas word highlights.
- **Multi-tier tap dictionary:** Tap any word directly on a PDF page or search in the Dictionary panel for phonetics, pronunciation audio, synonyms, context quotes, Wikipedia summaries, and saved vocabulary export (CSV).
- **Circle Search lens:** Draw a freehand lasso around any word or passage using ray-casting hit detection for instant definitions, summaries, key points, key words, entity lookups, web search, and saved highlights (Markdown export).
- **Editorial 3D catalog:** Interactive 360° clothbound hardcover previews across Classics, Study Vault, Manga, Creator Channels, and My Library.

## Run Locally
```bash
node server.mjs
```
Then open `http://localhost:4173`.
