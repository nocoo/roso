#!/usr/bin/env python3
"""Zero-dependency OOXML .pptx generator speaking Roso stdio JSON-RPC 2.0."""

import html
import json
import os
import re
import sys
import zipfile

NEXT_ID = 1


def rpc_call(method, params):
    global NEXT_ID
    req_id = f"py-{NEXT_ID}"
    NEXT_ID += 1
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params}) + "\n")
    sys.stdout.flush()
    while True:
        line = sys.stdin.readline()
        if not line:
            raise RuntimeError("Host closed stdio stream")
        msg = json.loads(line)
        if msg.get("id") == req_id:
            if "error" in msg:
                raise RuntimeError(str(msg["error"]))
            return msg.get("result")


def build_minimal_pptx(out_path, slides):
    content_types = [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
        '<Default Extension="xml" ContentType="application/xml"/>',
        '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>',
    ]
    sld_id_list = []
    pres_rels = [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    ]

    for idx, _ in enumerate(slides, start=1):
        content_types.append(
            f'<Override PartName="/ppt/slides/slide{idx}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>'
        )
        sld_id_list.append(f'<p:sldId id="{255 + idx}" r:id="rId{idx}"/>')
        pres_rels.append(
            f'<Relationship Id="rId{idx}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide{idx}.xml"/>'
        )

    content_types.append("</Types>")
    pres_rels.append("</Relationships>")

    root_rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>'
        "</Relationships>"
    )

    presentation_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
        'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
        f'<p:sldIdLst>{"".join(sld_id_list)}</p:sldIdLst>'
        '<p:sldSz cx="12192000" cy="6858000"/>'
        '<p:notesSz cx="6858000" cy="9144000"/>'
        "</p:presentation>"
    )

    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", "".join(content_types))
        zf.writestr("_rels/.rels", root_rels)
        zf.writestr("ppt/presentation.xml", presentation_xml)
        zf.writestr("ppt/_rels/presentation.xml.rels", "".join(pres_rels))

        for idx, slide in enumerate(slides, start=1):
            title = html.escape(str(slide.get("title", f"Slide {idx}")))
            bullet_paragraphs = []
            for bullet in slide.get("bullets", []):
                btxt = html.escape(str(bullet))
                bullet_paragraphs.append(
                    '<a:p>'
                    '<a:pPr marL="285750" indent="-228600">'
                    '<a:lnSpc><a:spcPct val="130000"/></a:lnSpc>'
                    '<a:spcAft><a:spcPts val="1200"/></a:spcAft>'
                    '</a:pPr>'
                    f'<a:r><a:rPr lang="zh-CN" sz="1800"/><a:t>• {btxt}</a:t></a:r>'
                    '</a:p>'
                )
            if not bullet_paragraphs:
                bullet_paragraphs.append('<a:p><a:r><a:rPr lang="zh-CN" sz="1800"/><a:t/></a:r></a:p>')
            slide_xml = (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
                'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
                'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
                "<p:cSld><p:spTree>"
                "<p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>"
                "<p:grpSpPr/>"
                "<p:sp>"
                "<p:nvSpPr><p:cNvPr id=\"2\" name=\"Title\"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>"
                "<p:spPr><a:xfrm><a:off x=\"685800\" y=\"457200\"/><a:ext cx=\"10820400\" cy=\"914400\"/></a:xfrm></p:spPr>"
                f'<p:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN" sz="2800" b="1"/><a:t>{title}</a:t></a:r></a:p></p:txBody>'
                "</p:sp>"
                "<p:sp>"
                "<p:nvSpPr><p:cNvPr id=\"3\" name=\"Content\"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>"
                "<p:spPr><a:xfrm><a:off x=\"685800\" y=\"1524000\"/><a:ext cx=\"10820400\" cy=\"4724400\"/></a:xfrm></p:spPr>"
                f'<p:txBody><a:bodyPr/><a:lstStyle/>{"".join(bullet_paragraphs)}</p:txBody>'
                "</p:sp>"
                "<p:sp>"
                "<p:nvSpPr><p:cNvPr id=\"4\" name=\"PageNumber\"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>"
                "<p:spPr><a:xfrm><a:off x=\"9906000\" y=\"6324600\"/><a:ext cx=\"1600200\" cy=\"304800\"/></a:xfrm></p:spPr>"
                f'<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr algn="r"/><a:r><a:rPr lang="en-US" sz="1200"/><a:t>{idx} / {len(slides)}</a:t></a:r></a:p></p:txBody>'
                "</p:sp>"
                "</p:spTree></p:cSld>"
                "</p:sld>"
            )
            zf.writestr(f"ppt/slides/slide{idx}.xml", slide_xml)


def fallback_slides(snapshots, deck_title):
    slides = []
    for snap in snapshots:
        meta = snap.get("meta", {})
        ws = (snap.get("workspace") or {}).get("document") or {}
        exec_sum = ws.get("executiveSummary") or {}
        decisions = exec_sum.get("decisions") or meta.get("decisions") or []
        overview = exec_sum.get("overview") or meta.get("overview") or "结构化会议结论整理"
        bullets = [overview[:90]] + [str(d)[:90] for d in decisions[:3]]
        slides.append(
            {
                "title": meta.get("title", deck_title),
                "bullets": bullets or ["已完成会议要点归档"],
                "notes": f"来源会议：{meta.get('title', '')}",
            }
        )
        for node in (ws.get("timelineNodes") or [])[:3]:
            node_bullets = []
            for blk in node.get("blocks") or []:
                if blk.get("type") == "markdown":
                    node_bullets.append(str(blk.get("content", ""))[:90])
                elif blk.get("type") == "list":
                    for it in (blk.get("items") or [])[:3]:
                        node_bullets.append(str(it.get("text", ""))[:90])
            if node_bullets:
                slides.append(
                    {
                        "title": f"{node.get('time', '')} · {node.get('title', '议题')}".strip(" ·"),
                        "bullets": node_bullets[:4],
                        "notes": "基于时间线节点自动提炼。",
                    }
                )
    if not slides:
        slides.append(
            {
                "title": deck_title,
                "bullets": ["暂无结构化要点，请先录制或生成纪要"],
                "notes": "默认封面页。",
            }
        )
    return slides


def handle_execute(params):
    meeting_ids = params.get("meetingIds") or []
    inputs = params.get("inputs") or {}
    artifact_dir = params["artifactDir"]
    artifact_rel_prefix = params["artifactRelPrefix"]

    rpc_call("roso.reportProgress", {"step": 1, "message": "roso.getMeetingSnapshots · 按权限裁剪快照"})
    snapshots = rpc_call("roso.getMeetingSnapshots", {"meetingIds": meeting_ids}) or []

    deck_title = str(inputs.get("deckTitle") or (snapshots[0]["meta"]["title"] if snapshots else "会议汇报"))
    max_slides = int(inputs.get("maxSlides") or 8)
    audience = str(inputs.get("audience") or "团队同步")

    rpc_call("roso.reportProgress", {"step": 2, "message": "调用 Roso 生成大纲"})
    digest_lines = []
    for snap in snapshots:
        meta = snap.get("meta", {})
        notes_md = (snap.get("notes") or {}).get("markdown", "")
        ws_md = (snap.get("workspace") or {}).get("markdown", "")
        digest_lines.append(f"## {meta.get('title', '')}\n{ws_md[:2500]}\n{notes_md[:1500]}")

    slides = None
    try:
        llm_raw = rpc_call(
            "roso.invokeLlm",
            {
                "systemPrompt": 'Return strict JSON only: {"slides":[{"title":"...","bullets":["..."],"notes":"..."}]}',
                "userPrompt": f"受众：{audience}，标题：{deck_title}，最多 {max_slides} 页。\n\n" + "\n\n".join(digest_lines),
            },
        )
        raw_text = str(llm_raw or "").strip()
        fenced = re.search(r"\{.*\}", raw_text, re.S)
        parsed = json.loads(fenced.group(0) if fenced else raw_text)
        if isinstance(parsed.get("slides"), list) and len(parsed["slides"]) > 0:
            slides = parsed["slides"][:max_slides]
    except Exception:
        slides = None

    if not slides:
        slides = fallback_slides(snapshots, deck_title)[:max_slides]

    rpc_call("roso.reportProgress", {"step": 3, "message": f"生成 OOXML 演示文稿 ({len(slides)} 页)"})
    slug = re.sub(r"[^a-zA-Z0-9\u4e00-\u9fff_-]+", "-", deck_title).strip("-")[:32] or "presentation"
    file_name = f"{slug}.pptx"
    os.makedirs(artifact_dir, exist_ok=True)
    out_file = os.path.join(artifact_dir, file_name)
    build_minimal_pptx(out_file, slides)
    size_bytes = os.path.getsize(out_file)

    rpc_call("roso.reportProgress", {"step": 4, "message": "写入 artifactDir 与 result.json"})
    return {
        "results": [
            {"kind": "slides", "title": deck_title, "slides": slides},
            {
                "kind": "file",
                "title": file_name,
                "fileName": file_name,
                "mimeType": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
                "sizeBytes": size_bytes,
                "artifactRelPath": f"{artifact_rel_prefix}/{file_name}",
            },
        ]
    }


def main():
    while True:
        line = sys.stdin.readline()
        if not line:
            break
        req = json.loads(line)
        if req.get("method") == "plugin.execute":
            req_id = req.get("id")
            try:
                res = handle_execute(req.get("params") or {})
                sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": req_id, "result": res}) + "\n")
            except Exception as exc:
                sys.stdout.write(
                    json.dumps({"jsonrpc": "2.0", "id": req_id, "error": {"code": -32000, "message": str(exc)}})
                    + "\n"
                )
            sys.stdout.flush()
            break


if __name__ == "__main__":
    main()
