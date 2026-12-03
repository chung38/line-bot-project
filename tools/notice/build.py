# 通知書新版面：照使用者給的圖（摘要表＋綠色段落標題＋灰色行李框＋橘色開票框）。
# 頁首（Logo、公司資訊）在 header1.xml，整個不碰；只換 document.xml 的內文。
import re, sys, os, zipfile
sys.path.insert(0, os.path.dirname(__file__))
from content import TEXT, SECTIONS, summary_rows

ZH_FONT, LATIN_FONT, THAI_FONT = "微軟正黑體", "Arial", "Leelawadee UI"
GREEN, GREEN_LINE, MINT = "2E6B57", "9CC5B4", "E3F1EA"
ACCENT = "C55A11"                     # 欄位值（跟圖一樣用橘色標出填進去的部分）
BODY, LOCAL = "222222", "4A4A4A"
GREY_LINE, GREY_FILL = "BFBFBF", "F2F2F2"
ORANGE_LINE, ORANGE_FILL = "C55A11", "FBE5D6"
PAGE_W = 11906 - 567 - 567           # 原本的左右邊界各 1 公分

def esc(s): return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")

def run(text, sz, color=BODY, bold=False):
    if not text: return ""
    b = "<w:b/><w:bCs/>" if bold else ""
    return (f'<w:r><w:rPr><w:rFonts w:ascii="{LATIN_FONT}" w:hAnsi="{LATIN_FONT}" w:eastAsia="{ZH_FONT}" w:cs="{THAI_FONT}"/>'
            f'{b}<w:color w:val="{color}"/><w:sz w:val="{sz}"/><w:szCs w:val="{sz}"/></w:rPr>'
            f'<w:t xml:space="preserve">{esc(text)}</w:t></w:r>')

def runs(text, sz, color=BODY, bold=False, field_color=None):
    """欄位自成一個 run（renderNotice 是整段字串取代，佔位符不能被拆開）"""
    out = []
    for part in re.split(r'(\{\{[^}]+\}\})', text):
        if not part: continue
        is_field = part.startswith("{{")
        out.append(run(part, sz, field_color if (is_field and field_color) else color, bold))
    return "".join(out)

def para(content, before=0, after=0, line=264, align=None, border_bottom=None, keep_next=False, ind=0):
    ppr = '<w:pPr>'
    if keep_next: ppr += '<w:keepNext/>'
    if border_bottom: ppr += f'<w:pBdr><w:bottom w:val="single" w:sz="{border_bottom[0]}" w:space="4" w:color="{border_bottom[1]}"/></w:pBdr>'
    ppr += '<w:snapToGrid w:val="0"/>'
    ppr += f'<w:spacing w:before="{before}" w:after="{after}" w:line="{line}" w:lineRule="auto"/>'
    if ind: ppr += f'<w:ind w:left="{ind}"/>'
    if align: ppr += f'<w:jc w:val="{align}"/>'
    ppr += '</w:pPr>'
    return f'<w:p>{ppr}{content}</w:p>'

def borders(color, sz, inside=None):
    b = "".join(f'<w:{s} w:val="single" w:sz="{sz}" w:space="0" w:color="{color}"/>' for s in ("top", "left", "bottom", "right"))
    if inside:
        b += "".join(f'<w:{s} w:val="single" w:sz="{inside[1]}" w:space="0" w:color="{inside[0]}"/>' for s in ("insideH", "insideV"))
    return f'<w:tblBorders>{b}</w:tblBorders>'

def table(rows_xml, grid, tbl_borders, cell_mar=(50, 110)):
    t, l = cell_mar
    # tblPr 子元素順序照 schema：tblW → tblBorders → tblLayout → tblCellMar（順序錯 Word 會說檔案損壞）
    return (f'<w:tbl><w:tblPr><w:tblW w:w="{sum(grid)}" w:type="dxa"/>{tbl_borders}<w:tblLayout w:type="fixed"/>'
            f'<w:tblCellMar><w:top w:w="{t}" w:type="dxa"/><w:left w:w="{l}" w:type="dxa"/>'
            f'<w:bottom w:w="{t}" w:type="dxa"/><w:right w:w="{l}" w:type="dxa"/></w:tblCellMar></w:tblPr>'
            f'<w:tblGrid>{"".join(f"<w:gridCol w:w=\"{g}\"/>" for g in grid)}</w:tblGrid>{rows_xml}</w:tbl>')

def cell(w, inner, fill=None, valign="center"):
    shd = f'<w:shd w:val="clear" w:color="auto" w:fill="{fill}"/>' if fill else ""
    return f'<w:tc><w:tcPr><w:tcW w:w="{w}" w:type="dxa"/>{shd}<w:vAlign w:val="{valign}"/></w:tcPr>{inner}</w:tc>'

def build_body(key):
    nat, kind = key.split("-")
    T = TEXT[key]
    parts = []

    # 此致
    parts.append(para(run("此致 ", 30, BODY, True) + runs("{{公司名}}", 30, BODY, True),
                      after=160, border_bottom=(12, GREEN)))

    # 摘要表
    c1 = 1700; c2 = PAGE_W - c1
    rows = ""
    for label, value in summary_rows(key):
        rows += ('<w:tr><w:trPr><w:cantSplit/></w:trPr>'
                 + cell(c1, para(run(label, 22, GREEN), line=240), fill=MINT)
                 + cell(c2, para(runs(value, 24, BODY), line=240))
                 + '</w:tr>')
    parts.append(table(rows, [c1, c2], borders(GREEN, 12, (GREEN_LINE, 4))))

    # 段落
    for title, k in SECTIONS[kind]:
        zh, local = T[k]
        parts.append(para(run(title, 26, GREEN, True), before=170, after=50, keep_next=True))
        parts.append(para(runs(zh, 24, BODY, field_color=ACCENT), after=60, line=266))
        parts.append(para(runs(local, 19, LOCAL), after=40, line=252))

    # 行李（＋車行電話）灰框
    zh, local = T["bag"]
    inner = para(run("行李規定：", 22, BODY, True) + runs(zh, 22, BODY), after=40, line=264)
    inner += para(runs(local, 19, LOCAL), after=0, line=252)
    if "contact" in T:
        zc, lc = T["contact"]
        inner += para(runs(zc, 21, BODY), before=80, after=20, line=252)
        inner += para(runs(lc, 19, LOCAL), line=252)
    parts.append(para("", before=0, after=100, line=240))
    parts.append(table('<w:tr><w:trPr><w:cantSplit/></w:trPr>' + cell(PAGE_W, inner, fill=GREY_FILL) + '</w:tr>',
                       [PAGE_W], borders(GREY_LINE, 6), cell_mar=(100, 110)))

    # 最後開票日 橘框
    zh, local = T["deadline"]
    inner = para(runs(zh, 30, ORANGE_LINE, bold=True), after=40, line=264, align="center")
    inner += para(runs(local, 20, LOCAL), line=252, align="center")
    parts.append(para("", after=80, line=240))
    parts.append(table('<w:tr><w:trPr><w:cantSplit/></w:trPr>' + cell(PAGE_W, inner, fill=ORANGE_FILL) + '</w:tr>',
                       [PAGE_W], borders(ORANGE_LINE, 12), cell_mar=(120, 110)))
    # Word 規定表格後面一定要有一個段落；縮到 1pt 高，免得只為了它多一頁
    parts.append('<w:p><w:pPr><w:snapToGrid w:val="0"/><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/>'
                 '<w:rPr><w:sz w:val="2"/><w:szCs w:val="2"/></w:rPr></w:pPr></w:p>')
    return "".join(parts)

def rebuild(src, dst, key):
    z = zipfile.ZipFile(src)
    infos = z.infolist(); files = {i.filename: z.read(i.filename) for i in infos}; z.close()
    d = files["word/document.xml"].decode("utf-8")
    head = d[:d.index("<w:body>") + len("<w:body>")]
    sect = re.search(r'<w:sectPr\b.*?</w:sectPr>', d, re.S).group(0)
    # 原本的格線會把每一行撐到 18pt 的倍數，新版面行距要自己控制
    sect = re.sub(r'<w:docGrid [^>]*/>', '<w:docGrid w:linePitch="360"/>', sect)
    files["word/document.xml"] = (head + build_body(key) + sect + "</w:body></w:document>").encode("utf-8")
    with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as out:
        for i in infos:
            zi = zipfile.ZipInfo(i.filename, date_time=i.date_time)
            zi.compress_type = i.compress_type; zi.external_attr = i.external_attr
            out.writestr(zi, files[i.filename])

if __name__ == "__main__":
    src_dir, dst_dir = sys.argv[1], sys.argv[2]
    os.makedirs(dst_dir, exist_ok=True)
    for key in TEXT:
        rebuild(os.path.join(src_dir, key + ".docx"), os.path.join(dst_dir, key + ".docx"), key)
        print("  ", key)
