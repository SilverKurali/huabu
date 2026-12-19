//! The Rust port of `app/document_formats.py`.
//!
//! A line-by-line port: the format tables, "extension before MIME" precedence, the BOM-first
//! decode order and the "reject rather than guess" fallback keep Python's results and error
//! texts exactly. `decode_text` hands back the `DecodedText` dataclass as the `$object` marker
//! that the bindings rebuild.

#![forbid(unsafe_code)]

use std::sync::OnceLock;

// GB18030 的表，直接从 CPython 自己的 codec 里导出来的（`tools/gen_gb18030.py`）。
static TWO_BYTE_HEX: &str = include_str!("gb18030_two_byte.hex");
static FOUR_BYTE_HEX: &str = include_str!("gb18030_four_byte.hex");

/// 纯文本类格式：扩展名 → 规范 MIME（`TEXT_FORMATS`）。
#[rustfmt::skip]
pub static TEXT_FORMATS: [(&str, &str); 23] = [
    ("txt", "text/plain"),
    ("md", "text/markdown"),
    ("markdown", "text/markdown"),
    ("csv", "text/csv"),
    ("tsv", "text/tab-separated-values"),
    ("json", "application/json"),
    ("jsonl", "application/x-ndjson"),
    ("xml", "application/xml"),
    ("yaml", "application/yaml"),
    ("yml", "application/yaml"),
    ("toml", "application/toml"),
    ("ini", "text/plain"),
    ("cfg", "text/plain"),
    ("conf", "text/plain"),
    ("env", "text/plain"),
    ("properties", "text/plain"),
    ("log", "text/plain"),
    ("rst", "text/x-rst"),
    ("adoc", "text/asciidoc"),
    ("srt", "application/x-subrip"),
    ("vtt", "text/vtt"),
    ("ass", "text/x-ssa"),
    ("ssa", "text/x-ssa"),
];

/// 二进制文档格式：扩展名 → 规范 MIME（`DOCUMENT_FORMATS`）。
#[rustfmt::skip]
pub static DOCUMENT_FORMATS: [(&str, &str); 21] = [
    ("doc", "application/msword"),
    ("docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
    ("docm", "application/vnd.ms-word.document.macroEnabled.12"),
    ("xls", "application/vnd.ms-excel"),
    ("xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
    ("xlsm", "application/vnd.ms-excel.sheet.macroEnabled.12"),
    ("xlsb", "application/vnd.ms-excel.sheet.binary.macroEnabled.12"),
    ("ppt", "application/vnd.ms-powerpoint"),
    ("pps", "application/vnd.ms-powerpoint"),
    ("pot", "application/vnd.ms-powerpoint"),
    ("pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"),
    ("pptm", "application/vnd.ms-powerpoint.presentation.macroEnabled.12"),
    ("ppsx", "application/vnd.openxmlformats-officedocument.presentationml.slideshow"),
    ("ppsm", "application/vnd.ms-powerpoint.slideshow.macroEnabled.12"),
    ("odt", "application/vnd.oasis.opendocument.text"),
    ("ods", "application/vnd.oasis.opendocument.spreadsheet"),
    ("odp", "application/vnd.oasis.opendocument.presentation"),
    ("rtf", "application/rtf"),
    ("epub", "application/epub+zip"),
    ("csv", "text/csv"),
    ("pdf", "application/pdf"),
];

/// 浏览器/系统常报的别名 MIME（`TEXT_MIME_ALIAS`）。
#[rustfmt::skip]
pub static TEXT_MIME_ALIAS: [(&str, &str); 17] = [
    ("text/x-markdown", "text/markdown"),
    ("text/x-yaml", "application/yaml"),
    ("application/x-yaml", "application/yaml"),
    ("text/yaml", "application/yaml"),
    ("application/toml", "application/toml"),
    ("text/x-toml", "application/toml"),
    ("application/x-ndjson", "application/x-ndjson"),
    ("application/jsonlines", "application/x-ndjson"),
    ("application/xml", "application/xml"),
    ("text/xml", "application/xml"),
    ("application/x-subrip", "application/x-subrip"),
    ("text/srt", "application/x-subrip"),
    ("application/x-ssa", "text/x-ssa"),
    ("text/x-ass", "text/x-ssa"),
    ("text/x-rst", "text/x-rst"),
    ("application/x-properties", "text/plain"),
    ("text/x-ini", "text/plain"),
];

/// 无 BOM 时的解码尝试顺序（`_NO_BOM_CODECS`）。
const NO_BOM_CODECS: [&str; 2] = ["utf-8", "gb18030"];

/// BOM 表：**长的放前面**，否则 `\xff\xfe\x00\x00` 会被误判成 UTF-16LE（`_BOMS`）。
const BOMS: [(&[u8], &str); 5] = [
    (b"\xff\xfe\x00\x00", "utf-32-le"),
    (b"\x00\x00\xfe\xff", "utf-32-be"),
    (b"\xef\xbb\xbf", "utf-8-sig"),
    (b"\xff\xfe", "utf-16-le"),
    (b"\xfe\xff", "utf-16-be"),
];

/// 允许出现的控制字符：制表、换行、换页、回车、垂直制表（`_TEXT_CONTROL_BYTES`）。
const TEXT_CONTROL_BYTES: [u8; 5] = [0x09, 0x0a, 0x0c, 0x0d, 0x0b];

/// 控制字符占比超过这个比例就判定为二进制（`BINARY_CONTROL_RATIO`）。
const BINARY_CONTROL_RATIO: f64 = 0.05;

/// MIME 归一：去掉 `;charset=…` 之类的参数、去空白、转小写（`normalize_mime`，原模块 173 行）。
///
/// 空串和 `None` 都归成 `""`：调用方只需要判断"有没有 MIME"，不必再分两种情况。
pub fn normalize_mime(value: Option<String>) -> Result<String, String> {
    let Some(value) = value else {
        return Ok(String::new());
    };
    if value.is_empty() {
        return Ok(String::new());
    }
    let head = match value.find(';') {
        Some(at) => &value[..at],
        None => value.as_str(),
    };
    Ok(py_strip(head).to_lowercase())
}

/// 取文件名扩展名（小写、不带点）；没有扩展名返回空串（`extension_of`，180 行）。
///
/// **必须转小写**：Windows 上 `剧本.TXT` 很常见，大小写不归一这张表就形同虚设。
pub fn extension_of(filename: Option<String>) -> Result<String, String> {
    let name = py_strip(filename.as_deref().unwrap_or(""));
    if !name.contains('.') {
        return Ok(String::new());
    }
    let tail = match name.rfind('.') {
        Some(at) => &name[at + 1..],
        None => "",
    };
    Ok(py_strip(tail).to_lowercase())
}

/// 判定是不是**能读的纯文本**，是则返回规范扩展名（`text_extension`，191 行）。
///
/// 顺序照上游：**扩展名优先，MIME 兜底**。扩展名优先是因为它比浏览器的
/// `content_type` 可靠得多 —— Windows 常把 `.md` 报成 `application/octet-stream`。
pub fn text_extension(
    filename: Option<String>,
    mime: Option<String>,
) -> Result<Option<String>, String> {
    let ext = extension_of(filename)?;
    if has_ext(&TEXT_FORMATS, &ext) {
        return Ok(Some(ext));
    }
    if !ext.is_empty() {
        // 有扩展名但不认识：**显式拒绝**，不再看 MIME。
        return Ok(None);
    }
    // 只有"根本没有扩展名"才看 MIME。
    let normalized = normalize_mime(mime)?;
    let canonical = match TEXT_MIME_ALIAS
        .iter()
        .find(|(alias, _)| *alias == normalized)
    {
        Some((_, target)) => *target,
        None => normalized.as_str(),
    };
    Ok(text_mime_ext(canonical).map(str::to_string))
}

/// 判定是不是**要另存/提取的二进制文档**，是则返回规范扩展名（211 行）。
///
/// `csv` 同时在两张表里，这里按纯文本处理（`DOCUMENT_FORMATS` 里查到的还要排掉
/// `TEXT_FORMATS` 命中项），否则前端会把它当二进制拒掉。
pub fn binary_document_extension(
    filename: Option<String>,
    mime: Option<String>,
) -> Result<Option<String>, String> {
    let ext = extension_of(filename)?;
    if has_ext(&DOCUMENT_FORMATS, &ext) && !has_ext(&TEXT_FORMATS, &ext) {
        return Ok(Some(ext));
    }
    if !ext.is_empty() {
        // 有扩展名就不拿 MIME 反推。
        return Ok(None);
    }
    let normalized = normalize_mime(mime)?;
    if normalized == "text/rtf" {
        // 上游的特例：RTF 的内容是纯 ASCII，但 MIME 常报 text/rtf。
        return Ok(Some("rtf".to_string()));
    }
    Ok(document_mime_ext(&normalized).map(str::to_string))
}

/// 给前端提示用的"支持哪些扩展名"，顿号分隔、按字典序（226 行）。
pub fn supported_text_extensions() -> Result<String, String> {
    let mut extensions: Vec<&str> = TEXT_FORMATS.iter().map(|(ext, _)| *ext).collect();
    extensions.sort_unstable();
    Ok(extensions.join("、"))
}

/// 把上传的字节解成文本（`decode_text`，258 行）。
///
/// 顺序：**BOM 嗅探 → 无 BOM 时先判二进制 → UTF-8 → GB18030 → 明确失败**。不猜：
/// 解不开就报 `DocumentDecodeError`，让用户另存，而不是塞一段乱码进库。
pub fn decode_text(data: Vec<u8>) -> Result<serde_json::Value, String> {
    if data.is_empty() {
        return Err(decode_error(EMPTY_MESSAGE));
    }

    for (bom, codec) in BOMS {
        if !data.starts_with(bom) {
            continue;
        }
        // BOM 本身要先切掉，否则正文第一个字符是 U+FEFF。
        let text = decode_strict(codec, &data[bom.len()..])
            .map_err(|reason| decode_error(&format!("按 BOM 指示的 {codec} 解不开：{reason}")))?;
        // 带 BOM 的文件允许正文里出现 NUL（UTF-16/32 每个字符都带），所以先解再看文本。
        if text.contains('\0') {
            return Err(reject_binary());
        }
        return Ok(decoded(&text, codec));
    }

    if looks_binary(&data) {
        return Err(reject_binary());
    }

    for codec in NO_BOM_CODECS {
        if let Ok(text) = decode_strict(codec, &data) {
            return Ok(decoded(&text, codec));
        }
    }

    Err(decode_error(UNDECODABLE_MESSAGE))
}

/// `TEXT_FORMATS` 的键判断。
fn has_ext(table: &[(&str, &str)], ext: &str) -> bool {
    table.iter().any(|(candidate, _)| *candidate == ext)
}

/// `TEXT_MIME_EXT`: `TEXT_FORMATS` 里该 MIME 第一个出现的扩展名。
fn text_mime_ext(mime: &str) -> Option<&'static str> {
    TEXT_FORMATS
        .iter()
        .find(|(_, candidate)| *candidate == mime)
        .map(|(ext, _)| *ext)
}

/// `DOCUMENT_MIME_EXT`: 同上，但跳过纯文本表里已有的 MIME（`csv` 就属于这种）。
fn document_mime_ext(mime: &str) -> Option<&'static str> {
    if TEXT_FORMATS.iter().any(|(_, candidate)| *candidate == mime) {
        return None;
    }
    DOCUMENT_FORMATS
        .iter()
        .find(|(_, candidate)| *candidate == mime)
        .map(|(ext, _)| *ext)
}

/// `str.isspace()`: Unicode White_Space 再加上 U+001C–U+001F（Python 认、Rust 不认的四个）。
fn is_py_space(c: char) -> bool {
    c.is_whitespace() || matches!(c, '\u{1c}'..='\u{1f}')
}

/// `str.strip()`。
fn py_strip(text: &str) -> &str {
    text.trim_matches(is_py_space)
}

/// `DecodedText` 实例，按绑定约定的 `$object` 标记返回。
fn decoded(text: &str, encoding: &str) -> serde_json::Value {
    serde_json::json!({
        "$object": "DecodedText",
        "attrs": {"text": normalize_newlines(text), "encoding": encoding},
    })
}

/// `_normalize_newlines`: `\r\n` / 单独的 `\r` 都归成 `\n`。
fn normalize_newlines(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n")
}

/// `_looks_binary`: 含 NUL，或控制字符占比过高。
fn looks_binary(data: &[u8]) -> bool {
    if data.contains(&0) {
        return true;
    }
    let control = data
        .iter()
        .filter(|byte| **byte < 0x20 && !TEXT_CONTROL_BYTES.contains(byte))
        .count();
    control as f64 / data.len() as f64 > BINARY_CONTROL_RATIO
}

const EMPTY_MESSAGE: &str = "文件为空";
const BINARY_MESSAGE: &str = "这看起来是二进制文件，不是文本；请上传 txt/md/csv 等纯文本格式";
const UNDECODABLE_MESSAGE: &str =
    "无法识别文件编码（已尝试 UTF-8、GB18030）；请另存为 UTF-8 后重试";

/// `DocumentDecodeError(...)` 的等价物：跨语言只带回「类名: 文案」，`code` 由绑定层按文案复原。
fn decode_error(message: &str) -> String {
    format!("DocumentDecodeError: {message}")
}

/// `_reject_binary`。
fn reject_binary() -> String {
    decode_error(BINARY_MESSAGE)
}

/// 按编码严格解码；`Err` 里是 Python 那条异常的 `reason`，会原样拼进错误文案。
fn decode_strict(codec: &str, data: &[u8]) -> Result<String, String> {
    match codec {
        "utf-8" | "utf-8-sig" => decode_utf8(data),
        "utf-16-le" => decode_utf16(data, false),
        "utf-16-be" => decode_utf16(data, true),
        "utf-32-le" => decode_utf32(data, false),
        "utf-32-be" => decode_utf32(data, true),
        "gb18030" => decode_gb18030(data),
        other => Err(format!("unknown encoding {other}")),
    }
}

fn decode_utf8(data: &[u8]) -> Result<String, String> {
    match std::str::from_utf8(data) {
        Ok(text) => Ok(text.to_string()),
        Err(error) => match error.error_len() {
            None => Err("unexpected end of data".to_string()),
            Some(_) => {
                let byte = data.get(error.valid_up_to()).copied().unwrap_or(0);
                let starts = (0xc2..=0xf4).contains(&byte);
                Err(if starts {
                    "invalid continuation byte"
                } else {
                    "invalid start byte"
                }
                .to_string())
            }
        },
    }
}

fn decode_utf16(data: &[u8], big_endian: bool) -> Result<String, String> {
    let unit_at = |at: usize| {
        let pair = [data[at], data[at + 1]];
        if big_endian {
            u16::from_be_bytes(pair)
        } else {
            u16::from_le_bytes(pair)
        }
    };
    let mut out = String::new();
    let mut at = 0;
    while at < data.len() {
        if at + 2 > data.len() {
            return Err("truncated data".to_string());
        }
        let unit = unit_at(at);
        if (0xd800..=0xdbff).contains(&unit) {
            if at + 4 > data.len() {
                return Err("unexpected end of data".to_string());
            }
            let low = unit_at(at + 2);
            if !(0xdc00..=0xdfff).contains(&low) {
                return Err("illegal UTF-16 surrogate".to_string());
            }
            let code_point =
                0x10000 + ((u32::from(unit) - 0xd800) << 10) + (u32::from(low) - 0xdc00);
            out.push(char::from_u32(code_point).ok_or_else(|| "illegal encoding".to_string())?);
            at += 4;
            continue;
        }
        if (0xdc00..=0xdfff).contains(&unit) {
            return Err("illegal encoding".to_string());
        }
        out.push(char::from_u32(u32::from(unit)).ok_or_else(|| "illegal encoding".to_string())?);
        at += 2;
    }
    Ok(out)
}

fn decode_utf32(data: &[u8], big_endian: bool) -> Result<String, String> {
    let mut out = String::new();
    let mut at = 0;
    while at < data.len() {
        if at + 4 > data.len() {
            return Err("truncated data".to_string());
        }
        let quad = [data[at], data[at + 1], data[at + 2], data[at + 3]];
        let code_point = if big_endian {
            u32::from_be_bytes(quad)
        } else {
            u32::from_le_bytes(quad)
        };
        if code_point > 0x10ffff {
            return Err("code point not in range(0x110000)".to_string());
        }
        if (0xd800..=0xdfff).contains(&code_point) {
            return Err("code point in surrogate code point range(0xd800, 0xe000)".to_string());
        }
        out.push(char::from_u32(code_point).ok_or_else(|| "illegal encoding".to_string())?);
        at += 4;
    }
    Ok(out)
}

fn decode_gb18030(data: &[u8]) -> Result<String, String> {
    let mut out = String::new();
    let mut at = 0;
    while at < data.len() {
        let lead = data[at];
        if lead < 0x80 {
            out.push(char::from(lead));
            at += 1;
            continue;
        }
        let Some(&second) = data.get(at + 1) else {
            return Err("incomplete multibyte sequence".to_string());
        };
        if (0x30..=0x39).contains(&second) {
            // 四字节：GB18030 的线性区。
            let third = *data
                .get(at + 2)
                .ok_or_else(|| "incomplete multibyte sequence".to_string())?;
            let fourth = *data
                .get(at + 3)
                .ok_or_else(|| "incomplete multibyte sequence".to_string())?;
            if !(0x81..=0xfe).contains(&lead)
                || !(0x81..=0xfe).contains(&third)
                || !(0x30..=0x39).contains(&fourth)
            {
                return Err("illegal multibyte sequence".to_string());
            }
            let pointer = (u32::from(lead - 0x81) * 10 + u32::from(second - 0x30)) * 1260
                + u32::from(third - 0x81) * 10
                + u32::from(fourth - 0x30);
            let code_point = four_byte_code_point(pointer)
                .ok_or_else(|| "illegal multibyte sequence".to_string())?;
            out.push(
                char::from_u32(code_point)
                    .ok_or_else(|| "illegal multibyte sequence".to_string())?,
            );
            at += 4;
            continue;
        }
        if !(0x81..=0xfe).contains(&lead) {
            return Err("illegal multibyte sequence".to_string());
        }
        let slot = match second {
            0x40..=0x7e => second - 0x40,
            0x80..=0xfe => second - 0x41,
            _ => return Err("illegal multibyte sequence".to_string()),
        };
        let mapped = two_byte_table()[usize::from(lead - 0x81) * 190 + usize::from(slot)];
        if mapped == 0 {
            return Err("illegal multibyte sequence".to_string());
        }
        out.push(
            char::from_u32(u32::from(mapped))
                .ok_or_else(|| "illegal multibyte sequence".to_string())?,
        );
        at += 2;
    }
    Ok(out)
}

/// `(lead - 0x81) * 190 + slot` 的表，`slot` 是 `0x40..=0x7E` 接 `0x80..=0xFE`；`0` 表示不成字。
fn two_byte_table() -> &'static [u16] {
    static TABLE: OnceLock<Vec<u16>> = OnceLock::new();
    TABLE.get_or_init(|| {
        hex_values(TWO_BYTE_HEX)
            .into_iter()
            .map(|value| value as u16)
            .collect()
    })
}

/// 四字节区间的三段一组：`(起 pointer, 止 pointer, 起点的码位)`，按 pointer 排好序。
fn four_byte_table() -> &'static [u32] {
    static TABLE: OnceLock<Vec<u32>> = OnceLock::new();
    TABLE.get_or_init(|| hex_values(FOUR_BYTE_HEX))
}

/// 把十六进制文本摊平成一串整数，一个数字 8 位。
fn hex_values(text: &str) -> Vec<u32> {
    let mut values = Vec::new();
    let mut value = 0;
    let mut digits = 0;
    for nibble in text.bytes().filter_map(hex_nibble) {
        value = (value << 4) | nibble;
        digits += 1;
        if digits == HEX_DIGITS_PER_VALUE {
            values.push(value);
            value = 0;
            digits = 0;
        }
    }
    values
}

/// 一个十六进制字符的数值；换行、空格之类的分隔符返回 `None`。
fn hex_nibble(byte: u8) -> Option<u32> {
    match byte {
        b'0'..=b'9' => Some(u32::from(byte - b'0')),
        b'a'..=b'f' => Some(u32::from(byte - b'a') + 10),
        b'A'..=b'F' => Some(u32::from(byte - b'A') + 10),
        _ => None,
    }
}

/// The code point of a four-byte GB18030 pointer, if the standard defines one.
fn four_byte_code_point(pointer: u32) -> Option<u32> {
    let table = four_byte_table();
    let mut low = 0;
    let mut high = table.len() / FOUR_BYTE_FIELDS;
    while low < high {
        let middle = low + (high - low) / 2;
        let (first, last, base) = four_byte_range(table, middle);
        if pointer < first {
            high = middle;
        } else if pointer > last {
            low = middle + 1;
        } else {
            return Some(base + (pointer - first));
        }
    }
    None
}

/// One `(first, last, base)` triple out of the flattened four-byte table.
fn four_byte_range(table: &[u32], index: usize) -> (u32, u32, u32) {
    let at = index * FOUR_BYTE_FIELDS;
    (
        table.get(at).copied().unwrap_or(0),
        table.get(at + 1).copied().unwrap_or(0),
        table.get(at + 2).copied().unwrap_or(0),
    )
}

/// 十六进制文本里一个数字占多少位（`u16` / `u32` 都按 8 位存）。
const HEX_DIGITS_PER_VALUE: usize = 8;
/// 四字节表里一组有几个数。
const FOUR_BYTE_FIELDS: usize = 3;

#[cfg(test)]
mod tests {
    //! 手写用例：只钉住录制覆盖不到的边角（UTF-32 的两种 BOM、GB18030 四字节区边界、
    //! Python 与 Rust 的空白定义差异）。行为对照的权威仍是录制回放。
    use super::*;

    fn text_of(data: &[u8]) -> (String, String) {
        let value = decode_text(data.to_vec()).expect("should decode");
        let attrs = &value["attrs"];
        (
            attrs["text"].as_str().unwrap_or_default().to_string(),
            attrs["encoding"].as_str().unwrap_or_default().to_string(),
        )
    }

    #[test]
    fn long_bom_wins_over_short_prefix() {
        // `\xff\xfe` 是 `\xff\xfe\x00\x00` 的前缀：先匹配长的才不会把 UTF-32LE 当 UTF-16LE。
        assert_eq!(
            text_of(b"\xff\xfe\x00\x00A\x00\x00\x00"),
            ("A".into(), "utf-32-le".into())
        );
        assert_eq!(
            text_of(b"\x00\x00\xfe\xff\x00\x00\x00A"),
            ("A".into(), "utf-32-be".into())
        );
        assert_eq!(text_of(b"\xff\xfeA\x00"), ("A".into(), "utf-16-le".into()));
        assert_eq!(text_of(b"\xfe\xff\x00A"), ("A".into(), "utf-16-be".into()));
        // UTF-8 BOM 解出来不含 U+FEFF，也不许因为正文里有 NUL 就报二进制。
        assert_eq!(
            text_of(b"\xef\xbb\xbfhi"),
            ("hi".into(), "utf-8-sig".into())
        );
    }

    #[test]
    fn newlines_are_normalized() {
        assert_eq!(text_of(b"a\r\nb\rc").0, "a\nb\nc");
    }

    #[test]
    fn gb18030_four_byte_zone_edges() {
        assert_eq!(text_of(b"\x81\x30\x81\x30").0, "\u{80}");
        assert_eq!(text_of(b"\x90\x30\x81\x30").0, "\u{10000}");
        assert_eq!(text_of(b"\xe3\x32\x9a\x35").0, "\u{10ffff}");
        // 越过表尾的四字节指针无定义 → 不猜，报解不开。
        assert!(decode_text(b"\xe3\x32\x9a\x36".to_vec()).is_err());
        assert_eq!(text_of(b"\xa1\xa1").0, "\u{3000}");
    }

    #[test]
    fn python_whitespace_is_wider_than_rust() {
        // U+001C–U+001F 是 Python 的 `str.isspace()`，Rust 的 `char::is_whitespace` 不认。
        assert_eq!(py_strip("\u{1c}a\u{1f}"), "a");
        assert_eq!(py_strip("\u{3000}a\u{3000}"), "a");
        assert_eq!(
            extension_of(Some("\u{1c}A.MD\u{1f}".into())).unwrap_or_default(),
            "md"
        );
    }

    #[test]
    fn extension_beats_mime() {
        assert_eq!(
            text_extension(Some("a.zip".into()), Some("text/markdown".into())),
            Ok(None)
        );
        assert_eq!(
            text_extension(None, Some("TEXT/X-MARKDOWN; q=1".into())),
            Ok(Some("md".to_string()))
        );
        // `csv` 两张表都有，按纯文本处理。
        assert_eq!(
            binary_document_extension(Some("a.csv".into()), None),
            Ok(None)
        );
        assert_eq!(
            binary_document_extension(None, Some("text/rtf".into())),
            Ok(Some("rtf".into()))
        );
    }

    #[test]
    fn control_byte_ratio_boundary() {
        // 20 字节里 1 个控制字符 = 0.05，不超过阈值；2 个才判二进制。
        let mut one = vec![b'a'; 20];
        one[7] = 0x01;
        assert!(!looks_binary(&one));
        let mut two = vec![b'a'; 20];
        two[7] = 0x01;
        two[8] = 0x02;
        assert!(looks_binary(&two));
        // 制表、换行、回车这类不算控制字符。
        assert!(!looks_binary(b"a\tb\nc\rd\x0b\x0c"));
    }
}
