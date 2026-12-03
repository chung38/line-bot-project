# 通知書範本產生器

`templates/notice/*.docx` 的內文是用這裡的程式產生的，**改文字請改 `content.py`，不要直接在 Word 裡改**，
不然下次重新產生會被蓋掉。

- `content.py`：八份的中文與外文，每一段都是（中文, 外文）一組，逐句對應。欄位寫成 `{{名稱}}`。
- `build.py`：版面（摘要表、段落標題、行李框、開票框）。頁首（Logo）在 `header1.xml`，不會被動到。

重新產生：

```
python3 tools/notice/build.py templates/notice templates/notice
```
