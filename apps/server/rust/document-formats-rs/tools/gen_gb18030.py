"""Generate the GB18030 tables under `src/` from CPython's own `gb18030` codec.

The port cannot ship a decoder crate for GB18030 (no network, no vendored deps), and
hand-copying the standard's tables is exactly the kind of transcription that rots. So the
tables are read out of the interpreter that recorded the cases: whatever Python decodes is
what the Rust port decodes.

Run:  .venv/bin/python rust/document-formats-rs/tools/gen_gb18030.py
"""

TWO_BYTE_LEADS = range(0x81, 0xFF)
TRAILS = [t for t in range(0x40, 0xFF) if t != 0x7F]  # 0x40..0x7E, 0x80..0xFE


def two_byte_table():
    out = []
    for lead in TWO_BYTE_LEADS:
        for trail in TRAILS:
            try:
                text = bytes((lead, trail)).decode("gb18030")
            except UnicodeDecodeError:
                out.append(0)
                continue
            assert len(text) == 1, (lead, trail, text)
            cp = ord(text)
            assert cp <= 0xFFFF, (lead, trail, hex(cp))
            out.append(cp)
    return out


def four_byte_ranges():
    """(start, end, codepoint at start) runs where cp = codepoint + (pointer - start)."""
    ranges = []
    run = None
    for b1 in range(0x81, 0xFF):
        for b2 in range(0x30, 0x3A):
            for b3 in range(0x81, 0xFF):
                for b4 in range(0x30, 0x3A):
                    pointer = ((b1 - 0x81) * 10 + (b2 - 0x30)) * 1260 + (b3 - 0x81) * 10 + (b4 - 0x30)
                    try:
                        text = bytes((b1, b2, b3, b4)).decode("gb18030")
                    except UnicodeDecodeError:
                        run = None
                        continue
                    assert len(text) == 1, (b1, b2, b3, b4, text)
                    cp = ord(text)
                    if run is not None and run[1] + 1 == pointer and run[2] + (pointer - run[0]) == cp:
                        run[1] = pointer
                    else:
                        run = [pointer, pointer, cp]
                        ranges.append(run)
    return [tuple(r) for r in ranges]


def emit(two_path, four_path, two, four):
    """Write the tables as hex text.

    They are data, not code: 2.4 万项摊成 Rust 源码会把 crate 撑成十几倍于原来的 Python，
    而且一行一项的数组 diff 起来全是噪音。十六进制文本能被 `grep` / 肉眼看，展开只在
    第一次解码时发生一次。
    """
    two_lines = ["".join("%08x" % cp for cp in two[i:i + 10]) for i in range(0, len(two), 10)]
    open(two_path, "w", encoding="utf-8").write("\n".join(two_lines) + "\n")
    four_values = [value for run in four for value in run]
    four_lines = ["".join("%08x" % v for v in four_values[i:i + 10]) for i in range(0, len(four_values), 10)]
    open(four_path, "w", encoding="utf-8").write("\n".join(four_lines) + "\n")


def main():
    two = two_byte_table()
    four = four_byte_ranges()
    emit(
        "rust/document-formats-rs/src/gb18030_two_byte.hex",
        "rust/document-formats-rs/src/gb18030_four_byte.hex",
        two,
        four,
    )
    print("two-byte entries:", len(two), "four-byte ranges:", len(four))


if __name__ == "__main__":
    main()
