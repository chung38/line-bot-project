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

def para(content, before=0, after=0, line=340, align=None, border_bottom=None, keep_next=False, ind=0):
    """
    行高一律用「固定」（exact）。
    用倍數的話，行高會跟著字型的行高放大：微軟正黑體在 Word 裡本來就高，
    同一份檔案在 Word 是兩頁、在手機和這邊是一頁。固定行高跟字型無關，各處排起來一樣。
    """
    ppr = '<w:pPr>'
    if keep_next: ppr += '<w:keepNext/>'
    if border_bottom: ppr += f'<w:pBdr><w:bottom w:val="single" w:sz="{border_bottom[0]}" w:space="4" w:color="{border_bottom[1]}"/></w:pBdr>'
    ppr += '<w:snapToGrid w:val="0"/>'
    ppr += f'<w:spacing w:before="{before}" w:after="{after}" w:line="{line}" w:lineRule="exact"/>'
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

BOX_SPACE_PT = 6                  # 框線到文字的距離（pt）
BOX_IND = BOX_SPACE_PT * 20       # 左右縮排＝這段距離，框線剛好落在版心邊緣，跟「此致」那條線對齊

def br(sz):
    """換行也要帶字級：沒帶的換行用預設 12pt，小字那一行會被撐高"""
    return (f'<w:r><w:rPr><w:rFonts w:ascii="{LATIN_FONT}" w:hAnsi="{LATIN_FONT}" w:eastAsia="{ZH_FONT}" w:cs="{THAI_FONT}"/>'
            f'<w:sz w:val="{sz}"/><w:szCs w:val="{sz}"/></w:rPr><w:br/></w:r>')

def box(lines, color, sz, fill, before=0, line=320, align=None):
    """
    一個框＝一個段落：框線、底色都掛在段落上，行與行用換行分開。

    為什麼不用表格：手機的檢視器會忽略表格設定的寬度，把每個表格縮到剛好包住內容，
    綠框、灰框、橘框就寬窄不一。段落在任何檢視器都佔滿整行，左右邊才對得齊。
    整個框只用一個段落 —— 拆成好幾段的話，有些檢視器會每一段各畫一個框。
    lines：[(xml, 這一行的字級), …]
    """
    bdr = "".join(f'<w:{side} w:val="single" w:sz="{sz}" w:space="{BOX_SPACE_PT}" w:color="{color}"/>'
                  for side in ("top", "left", "bottom", "right"))
    ppr = (f'<w:pPr><w:keepLines/><w:pBdr>{bdr}</w:pBdr><w:shd w:val="clear" w:color="auto" w:fill="{fill}"/>'
           f'<w:snapToGrid w:val="0"/><w:spacing w:before="{before}" w:after="0" w:line="{line}" w:lineRule="exact"/>'
           f'<w:ind w:left="{BOX_IND}" w:right="{BOX_IND}"/>' + (f'<w:jc w:val="{align}"/>' if align else "") + '</w:pPr>')
    body = ""
    for i, (xml, size) in enumerate(lines):
        body += xml + (br(size) if i < len(lines) - 1 else "")
    return f'<w:p>{ppr}{body}</w:p>'

def build_body(key):
    nat, kind = key.split("-")
    T = TEXT[key]
    parts = []

    # 此致
    parts.append(para(run("此致 ", 30, BODY, True) + runs("{{公司名}}", 30, BODY, True),
                      line=440, after=120, border_bottom=(12, GREEN)))

    # 摘要（綠框）：標籤用全形空白補到四個字寬，各列的值就會對齊（中文每個字一樣寬，不靠定位點）
    rows = []
    for label, value in summary_rows(key):
        rows.append((run(label.ljust(4, "　") + "　", 22, GREEN, True) + runs(value, 24, BODY), 24))
    parts.append(box(rows, GREEN, 12, MINT, line=400))

    # 段落
    for title, k in SECTIONS[kind]:
        zh, local = T[k]
        parts.append(para(run(title, 26, GREEN, True), before=150, after=40, line=360, keep_next=True))
        parts.append(para(runs(zh, 24, BODY, field_color=ACCENT), after=40, line=350))
        # 泰文的聲調符號疊在母音上面，固定行高太小會被切掉頂端
        parts.append(para(runs(local, 19, LOCAL), after=30, line=290 if nat == "th" else 270))

    # 行李（＋車行電話）灰框
    zh, local = T["bag"]
    lines = [(run("行李規定：", 22, BODY, True) + runs(zh, 22, BODY), 22), (runs(local, 19, LOCAL), 19)]
    if "contact" in T:
        zc, lc = T["contact"]
        lines += [(runs(zc, 21, BODY), 21), (runs(lc, 19, LOCAL), 19)]
    parts.append(box(lines, GREY_LINE, 6, GREY_FILL, before=180, line=310))

    # 最後開票日 橘框
    zh, local = T["deadline"]
    parts.append(box([(runs(zh, 30, ORANGE_LINE, bold=True), 30), (runs(local, 20, LOCAL), 20)],
                     ORANGE_LINE, 12, ORANGE_FILL, before=160, line=420, align="center"))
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
