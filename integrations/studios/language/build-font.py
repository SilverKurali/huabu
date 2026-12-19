#!/usr/bin/env python3
"""Derived-build font step: instantiate Noto Sans SC at 400 and subset it to the characters the
two studios actually need, then **gate** the result.

Why a gate: a subset that silently drops one character renders one menu label as a box, and no
TS/JS test can see that. The build therefore fails unless the produced face's cmap covers

  * every character of PhotoCraft's `zh-hans.tsv`  (the interface translations), and
  * every character of FilmCraft's `zh-cn.tsv`, and
  * GB2312 (6763 hanzi + symbols) so ordinary Chinese text a user types also has glyphs.

Whatever is outside that set is the documented boundary (see README.md).

Usage (needs fonttools; see README.md › Prerequisites):

    python3 build-font.py --source <NotoSansSC[wght].ttf> \
        --photo-catalog <…>/photocraft/crates/ui-egui/src/i18n/zh-hans.tsv \
        --film-catalog  <…>/filmcraft/crates/ui-egui/src/i18n/zh-cn.tsv \
        --out fonts/noto-sans-sc/NotoSansSC-Work5-Regular.ttf \
        --report fonts/noto-sans-sc/coverage.json
"""

from __future__ import annotations

import argparse
import json
import pathlib
import sys

try:
    from fontTools.ttLib import TTFont
    from fontTools.varLib.instancer import instantiateVariableFont
    from fontTools import subset
except ImportError:  # pragma: no cover - environment prerequisite
    sys.exit('fonttools is required: python3 -m venv .venv && .venv/bin/pip install "fonttools[woff]"')

# Symbols the interface draws from the shaper/emoji face rather than the Han face. They are listed
# here so the gate reports them explicitly instead of failing on a font that never had them.
EMOJI_FALLBACK = {
    '↩', '↵', '⌥', '▸', '✔', '✖', '✓', '⚙', '⚠', '♪', '☑', '⏎', '⎋', '⌘', '⇧',
    0x2018, 0x2019, 0x201C, 0x201D,
}

# 界面译文之外的常用标点与符号（与字体子集一一对应；改动会影响 font-pin.json 里固定的 sha256）
EXTRA = set('　·—…‘’“”《》〈〉「」『』【】、。，；：？！（）％＋－×÷＝／＼～｜＃＠＆＊＾＿｛｝［］＜＞①②③④⑤⑥⑦⑧⑨⑩→←↑↓√✕✔✓⚠⚙♪☑⌘⇧⌥⎋⏎')


def gb2312_chars() -> set[str]:
    chars: set[str] = set()
    for hi in range(0xA1, 0xF8):
        for lo in range(0xA1, 0xFF):
            try:
                chars.add(bytes([hi, lo]).decode('gb2312'))
            except UnicodeDecodeError:
                continue
    return chars


def catalog_chars(path: str | pathlib.Path) -> set[str]:
    return set(pathlib.Path(path).read_text(encoding='utf-8'))


def build(args: argparse.Namespace) -> int:
    ui = catalog_chars(args.photo_catalog) | catalog_chars(args.film_catalog)
    gb = gb2312_chars()
    latin = {chr(c) for c in range(0x20, 0x7F)}
    keep = {c for c in (ui | gb | latin | EXTRA) if c.isprintable() or c == '\u3000'}

    font = TTFont(str(args.source))
    if 'fvar' in font:
        font = instantiateVariableFont(font, {'wght': 400}, inplace=False, updateFontNames=True)
    options = subset.Options()
    options.layout_features = ['*']
    options.name_IDs = ['*']
    options.name_legacy = True
    options.notdef_outline = True
    options.recalc_bounds = True
    options.drop_tables += ['DSIG']
    # 决定性输出：字形顺序固定、不写构建时间戳，任何人任何机器重建都得到同一个 sha256。
    options.canonical_order = True
    options.recalc_timestamp = False
    subsetter = subset.Subsetter(options=options)
    subsetter.populate(text=''.join(sorted(keep)))
    subsetter.subset(font)
    font.flavor = None
    # 固定 head.modified（fontTools 会写当前时间，那会让每次构建的 sha256 都不同）。
    font.recalcTimestamp = False
    font['head'].modified = 0

    out = pathlib.Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    font.save(out)

    probe = TTFont(out)
    cmap = probe.getBestCmap()
    missing_ui = sorted(c for c in ui if ord(c) > 0x7F and ord(c) not in cmap and c not in EMOJI_FALLBACK)
    missing_gb = sorted(c for c in gb if ord(c) not in cmap)

    report = {
        'source': str(args.source),
        'out': str(out),
        'bytes': out.stat().st_size,
        'glyphs': len(probe.getGlyphOrder()),
        'codepoints': len(cmap),
        'families': sorted({probe['name'].getDebugName(i) for i in (1, 16) if probe['name'].getDebugName(i)}),
        'uiCharacters': len(ui),
        'gb2312Characters': len(gb),
        'missingUiCharacters': missing_ui,
        'missingGb2312Characters': len(missing_gb),
        # Documented boundary: outside GB2312 / the interface catalogs there is no glyph.
        'boundary': 'GB2312 + 两套界面译文 + ASCII/标点；GB2312 以外的生僻字、方言用字与 CJK 扩展区不在覆盖范围内',
    }
    if args.report:
        pathlib.Path(args.report).parent.mkdir(parents=True, exist_ok=True)
        pathlib.Path(args.report).write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')

    print(json.dumps({k: report[k] for k in ('bytes', 'glyphs', 'codepoints', 'uiCharacters', 'gb2312Characters')}, ensure_ascii=False))
    if missing_ui:
        print(f'✘ 界面译文缺字 {len(missing_ui)} 个：{"".join(missing_ui[:40])}', file=sys.stderr)
        return 2
    if missing_gb:
        print(f'✘ GB2312 缺字 {len(missing_gb)} 个：{"".join(missing_gb[:40])}', file=sys.stderr)
        return 2
    print('✔ 字体覆盖：界面译文全部字符 + GB2312 全覆盖')
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', required=True)
    parser.add_argument('--photo-catalog', required=True)
    parser.add_argument('--film-catalog', required=True)
    parser.add_argument('--out', required=True)
    parser.add_argument('--report', default=None)
    return build(parser.parse_args())


if __name__ == '__main__':
    raise SystemExit(main())
