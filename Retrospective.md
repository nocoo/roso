# Retrospective

Accident narratives for this repo.

事故经过与根因只记在本文件；一次性事故到此为止。会复发的项目约束可往已有 `AGENTS.md` 追加一行；跨项目经验归全局规则，可确定性验证的预防措施落到测试或 hook。

## YYYY-MM-DD: {title}

- **What:**
- **Why:**
- **Follow-up:** {AGENTS.md rule / hook or test / none}

## 2026-12-08: Design prototype background looked muddy

- **What:** The light theme of `docs/design` read as grey and dirty across two rounds of feedback, despite near-identical colours to Mico.
- **Why:** The aurora was painted on a `<canvas>` with radial gradients fading to `transparent` (transparent black, interpolated unpremultiplied, which greys the edges), marked as a glisse backdrop so glisse redrew panel faces from those pixels, and glisse's default sidebar tint is grey `rgb(227 226 225)`.
- **Follow-up:** none; the backdrop is now Mico's CSS aurora (premultiplied gradients), panels are a single glass layer with refraction off inside, and the sidebar tint is set explicitly.
