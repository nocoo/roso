# Upstream Attribution Notice

Parts of the geometry projection, palette mapping, and static SVG preview design in
`apps/web/src/shared/whiteboard/` and `apps/web/src/web/components/whiteboard/` are
adapted from the `mico` project (upstream commit `51709bacd4a9c1934084453518f2855bd3f7b56c`).

Trimmed / replaced for Rosō post-meeting plugin MVP:

- Removed Bootstrap 5 CSS/JS, Radix UI, Entra/MSAL, Cloudflare DO/Postgres, live STT/MOSS/MAI,
  multiplayer room/presence sync, freehand brush strokes, image uploads, and arbitrary HTML/iframe cards.
- Replaced arbitrary `HtmlCardSurface` with controlled React `<TopicSummaryCard>` components and
  replaced heuristic `layoutWarnings()` (>40% overlap) with strict zero-overlap geometry validation.

---

MIT License

Copyright (c) 2026 Zheng Li

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
