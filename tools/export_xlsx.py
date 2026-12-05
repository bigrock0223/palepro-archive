# 記録用の Excel を書き出す（サイトには使わない。見る・保管するためだけのもの）
# サイトに今出ている内容（public/data/archives.js ＝ 土台＋確認モードの修正＋自動判定の結果）から作る。
# 使い方:
#   node scripts/build.mjs
#   python tools/export_xlsx.py public/data/archives.js ../palepro-backup/パレプロ記録_2026-12-05.xlsx
# 出力先はリポジトリの外にする（Excel はバイナリなので Git に入れない）
import json, sys, datetime
from openpyxl import Workbook
from openpyxl.styles import Font, Alignment, PatternFill
from openpyxl.formatting.rule import CellIsRule
from openpyxl.utils import get_column_letter

arch, out = sys.argv[1], sys.argv[2]
txt = open(arch, encoding='utf8').read()
d = json.loads(txt[txt.index('{'):txt.rstrip().rstrip(';').rindex('}') + 1])

JST = datetime.timezone(datetime.timedelta(hours=9))
TYPE = {'live': '配信', 'video': '動画', 'short': 'ショート'}
SURNAME = ('暁月', '七海', '常磐', '藤宮', '江波', '鬼多見', '香鳴', '夏渚', '遠坂', '神菜', '雨ヶ崎')
def short(name):
    for p in SURNAME:
        if name.startswith(p): return name[len(p):]
    return name

ch = {c['key']: c['name'] for c in d['channels']}
people = [c for c in d['channels'] if c['key'] != 'official'] + d.get('graduates', [])
costumes = next((g['genres'] for g in d.get('groups', []) if g['name'] == '衣装'), [])
genres = [g for g in d['genres'] if g != 'その他']
FILL = {'genre': 'E3DCF7', 'costume': 'DCEFF7', 'cast': 'FFF0C2', 'unit': 'DDF2E3'}

# 列: 固定 → ジャンル → 衣装 → 出演 → ユニット → 動画ID・URL
cols = [('配信日時', 17), ('チャンネル', 14), ('種類', 8), ('長さ', 8), ('タイトル', 54)]
marks = [(g, 'genre') for g in genres] + [(g, 'costume') for g in costumes] \
      + [(c['key'], 'cast') for c in people] + [(u, 'unit') for u in d.get('units', [])]
pname = {c['key']: short(c['name']) for c in people}
def label(g, k):
    return {'genre': g, 'costume': '衣装:' + g, 'cast': '出演:' + pname.get(g, g), 'unit': 'ユニット:' + g}[k]
head = [h for h, _ in cols] + [label(g, k) for g, k in marks] + ['動画ID', 'URL']

wb = Workbook()
ws = wb.active
ws.title = '記録'
font = Font(name='Meiryo UI', size=8)
ws.append(head)
for v in d['videos']:
    t = datetime.datetime.fromisoformat(v['s'].replace('Z', '+00:00')).astimezone(JST)
    dur = v['d']; h, m, s = dur // 3600, dur % 3600 // 60, dur % 60
    gs = set(v['m']) | set(v['g'])
    row = [t.strftime('%Y/%m/%d %H:%M'), ch.get(v['c'], v['c']), TYPE.get(v['ty'], v['ty']),
           f'{h}:{m:02}:{s:02}' if h else f'{m}:{s:02}', v['t']]
    for g, k in marks:
        on = (g in gs) if k in ('genre', 'costume') else (g in v['p']) if k == 'cast' else (g in v['u'])
        row.append('○' if on else None)
    url = f'https://www.youtube.com/watch?v={v["id"]}'
    row += [v['id'], url]
    ws.append(row)
    ws.cell(ws.max_row, len(row)).hyperlink = url

# 書式: フォント・見出し・列幅・ウィンドウ枠の固定・フィルター・○の色
n = ws.max_row
for r in ws.iter_rows():
    for c in r: c.font = font
for c in ws[1]:
    c.font = Font(name='Meiryo UI', size=8, bold=True)
    c.fill = PatternFill('solid', fgColor='F3F0FA')
    c.alignment = Alignment(vertical='bottom', wrap_text=False)
first = len(cols) + 1
for i, (h, w) in enumerate(cols, 1): ws.column_dimensions[get_column_letter(i)].width = w
for i, (g, k) in enumerate(marks, first):
    L = get_column_letter(i)
    ws.column_dimensions[L].width = 3.1
    ws.cell(1, i).alignment = Alignment(text_rotation=255, horizontal='center')
    for r in range(2, n + 1): ws.cell(r, i).alignment = Alignment(horizontal='center')
    ws.conditional_formatting.add(f'{L}2:{L}{n}', CellIsRule(operator='equal', formula=['"○"'], fill=PatternFill('solid', fgColor=FILL[k])))
last = first + len(marks)
ws.column_dimensions[get_column_letter(last)].width = 13
ws.column_dimensions[get_column_letter(last + 1)].width = 13
ws.freeze_panes = f'{get_column_letter(first)}2'
ws.auto_filter.ref = f'A1:{get_column_letter(last + 1)}{n}'
wb.save(out)
print(f'書き出し {n - 1} 件 / ジャンル {len(genres)} / 衣装 {len(costumes)} / 出演 {len(people)} / ユニット {len(d.get("units", []))} 列 → {out}')
