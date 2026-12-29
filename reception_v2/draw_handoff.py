"""Render only reviewed per-account counts. Never receives customer messages."""
import json
import sys
from functools import lru_cache
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

INK, DIM, LINE, BLUE, LIGHT = '#14283F', '#52677E', '#DBE4EC', '#0067AE', '#E9F3FB'
CJK = '/System/Library/Fonts/Hiragino Sans GB.ttc'


@lru_cache(None)
def face(size, bold):
    if Path(CJK).is_file():
        return ImageFont.truetype(CJK, size, index=2 if bold else 0)
    return ImageFont.truetype('/usr/share/fonts/opentype/noto/NotoSansCJK-' +
                              ('Bold' if bold else 'Regular') + '.ttc', size, index=2)


def render(data):
    total, period = data['today'], data['period']
    rows = data['rows']
    partial = data['available'] != len(rows)
    notes = [s+' 记录可能不全' for s in data['gaps']]
    notes.extend(s+' 当前读信待核实' for s in data['stale'])
    notes += ['按账号分别去重。已加企微按首次核实时间统计。']
    width, margin = 1200, 54
    row_top = 291
    after = row_top + 101 * len(rows)
    image = Image.new('RGB', (width, after+356+46*len(notes)), 'white')
    draw = ImageDraw.Draw(image)

    def text(x, y, label, size=36, bold=False, color=INK, limit=1092, align='left'):
        label = str(label)
        f = face(size, bold)
        while draw.textlength(label, font=f) > limit and size > 21:
            size -= 1
            f = face(size, bold)
        l, t, r, b = draw.textbbox((0, 0), label, font=f)
        if align == 'center':
            x -= (r-l)/2
        if align == 'right':
            x -= r-l
        if x < 0 or x+r-l > width:
            raise ValueError('label wider than canvas')
        draw.text((round(x-l), round(y-(t+b)/2)), label, font=f, fill=color)

    def line(y):
        draw.line((margin, y, width-margin, y), fill=LINE, width=2)

    stamp = data['date'][5:7]+' 月 '+data['date'][8:]+' 日  00:00 至 '+data['until']+'  北京时间'
    text(margin, 62, '小红书私信  /  今日累计', 35, True, BLUE)
    text(width-margin, 62, stamp, 31, False, DIM, 665, 'right')
    if total['opened']:
        headline = f"{total['opened']} 人开口，{total['confirmed']} 人已确认回复"
        headline += f"，{total['check']} 人待核对" if total['check'] else ''
    else:
        headline = f"今天已记录 {total['visitors']} 人进线，暂未记录开口"
    if partial:
        headline = f"已核对 {data['available']} 个账号，其他账号数据待查"
    text(margin, 147, headline, 55, True)
    line(209)
    text(margin, 251, '账号（人）', 33, False, DIM)
    cols = [('visitors', '进线'), ('opened', '开口'), ('added', '已加企微'), ('check', '待核对')]
    xcoords = [512, 690, 868, 1054]
    for x, (_, label) in zip(xcoords, cols):
        text(x, 251, label, 34, False, DIM, 170, 'center')
    line(row_top)
    maximum = max(1, *(r['day'][k] for r in rows if r['day'] for k, _ in cols))
    for i, row in enumerate(rows):
        y = row_top + 101*i
        text(margin, y+49, row['name'], 37, True, INK, 369)
        if not row['day']:
            text(xcoords[0], y+49, '数据待核实', 33, True, DIM)
        else:
            for x, (key, _) in zip(xcoords, cols):
                value = row['day'][key]
                text(x, y+40, value, 41, True, INK if value else DIM, 158, 'center')
                draw.rectangle((x-61, y+74, x+61, y+81), fill='#EDF1F5')
                if value:
                    draw.rectangle((x-61, y+74, x-61+round(122*value/maximum), y+81), fill=BLUE)
        line(y+101)
    draw.rectangle((margin-16, after, width-margin+16, after+92), fill=LIGHT)
    text(margin, after+45, '已核对合计' if partial else '三号合计', 40, True, BLUE)
    for x, (key, _) in zip(xcoords, cols):
        text(x, after+45, total[key], 46, True, BLUE, 165, 'center')
    text(margin, after+151, f"今天进线的 {total['visitors']} 人中，{total['cohortOpen']} 人开口，{total['cohortLead']} 人留资，{total['cohortAdded']} 人已加企微", 36, True)
    note = f"今天共核实 {total['leads']} 人留资，其中 {total['leads']-total['cohortLead']} 人未计入今日进线。"
    if total['leads'] == total['cohortLead']:
        note = f"待核对指客户最后一句还没有回复凭据。"
    text(margin, after+211, note, 31, False, DIM)
    line(after+258)
    text(margin, after+308, data['from']+' 至 '+data['until'], 36, True, BLUE, 335)
    text(width-margin, after+308, f"进线 {period['visitors']} 人    开口 {period['opened']} 人    已加企微 {period['added']} 人",
         36, True, INK, 742, 'right')
    for i, note in enumerate(notes):
        text(margin, after+369+i*46, note, 29, False, DIM)
    return image


if __name__ == '__main__':
    render(json.load(sys.stdin)).save(sys.stdout.buffer, format='PNG')
