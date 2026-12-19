//! The Rust port of `app/clip_plan_srt.py`.
//!
//! Ported by hand from the Python source; every case in `cases.jsonl` (recorded from the
//! original, including the calls its own pytest suite made) must match, see
//! `rust-anything diff`.

#![forbid(unsafe_code)]

use serde_json::{Value, json};
use std::collections::HashSet;

/// `MAX_SRT_CUES` in the original: at most this many blocks.
const MAX_SRT_CUES: usize = 2000;

/// The characters `str.strip()` removes with no argument: `str.isspace()` is Unicode
/// White_Space plus the four ASCII file separators `U+001C`..`U+001F`, which Rust's
/// `char::is_whitespace` leaves out.
fn is_space(c: char) -> bool {
    c.is_whitespace() || matches!(c, '\u{1c}'..='\u{1f}')
}

/// Python's `s.strip()`.
fn strip(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// Python's `_milliseconds` (`app/clip_plan_srt.py:39`): the `_TIME` regex is
/// `([0-9]{2,3}):([0-5][0-9]):([0-5][0-9]),([0-9]{3})` matched with `fullmatch`, so the whole
/// value must be ASCII digits with those digit ranges and that punctuation.
fn milliseconds(value: &str) -> Result<i64, String> {
    match exact_milliseconds(value) {
        Some(ms) => Ok(ms),
        None => Err(format!(
            "SrtParseError: 字幕时间“{value}”不合法，应使用 HH:MM:SS,mmm"
        )),
    }
}

/// The `_TIME` match itself: `None` where `fullmatch` finds no match.
fn exact_milliseconds(value: &str) -> Option<i64> {
    let bytes = value.as_bytes();
    // `[0-9]{2,3}` is greedy but `fullmatch` forces the whole string: the length tells which.
    let hours_len = match bytes.len() {
        12 => 2,
        13 => 3,
        _ => return None,
    };
    // One ASCII digit no greater than `max` (`[0-5]` is that with 5, `[0-9]` with 9).
    let digit = |i: usize, max: u8| -> Option<i64> {
        match bytes.get(i) {
            Some(b @ b'0'..=b'9') if b - b'0' <= max => Some(i64::from(b - b'0')),
            _ => None,
        }
    };
    if bytes.get(hours_len) != Some(&b':')
        || bytes.get(hours_len + 3) != Some(&b':')
        || bytes.get(hours_len + 6) != Some(&b',')
    {
        return None;
    }
    let mut hours = 0;
    for i in 0..hours_len {
        hours = hours * 10 + digit(i, 9)?;
    }
    let (m1, m2) = (hours_len + 1, hours_len + 2);
    let (s1, s2) = (hours_len + 4, hours_len + 5);
    let (f1, f2, f3) = (hours_len + 7, hours_len + 8, hours_len + 9);
    let minutes = digit(m1, 5)? * 10 + digit(m2, 9)?;
    let seconds = digit(s1, 5)? * 10 + digit(s2, 9)?;
    let millis = digit(f1, 9)? * 100 + digit(f2, 9)? * 10 + digit(f3, 9)?;
    Some(((hours * 60 + minutes) * 60 + seconds) * 1000 + millis)
}

/// Python's `int > float`: exact, not `(i as f64) > f`. `floor` is exact and a saturated
/// `as i128` cast keeps enormous or infinite bounds on the right side.
fn int_gt_float(i: i64, f: f64) -> bool {
    if f.is_nan() {
        return false;
    }
    i128::from(i) > (f.floor() as i128)
}

/// The `text` argument as the original sees it. It is annotated `str`, so anything else fails at
/// the first call into `str` (`text.lstrip`) exactly as Python does: an `AttributeError` naming the
/// type, except for a bytes-like object, which has `lstrip` but refuses a `str` argument.
fn text_argument(value: &Value) -> Result<String, String> {
    if let Value::String(text) = value {
        return Ok(text.clone());
    }
    if value.is_null() {
        return Err("AttributeError: 'NoneType' object has no attribute 'lstrip'".to_string());
    }
    if let Value::Object(fields) = value
        && fields.len() == 1
        && fields.contains_key("$bytes")
    {
        return Err("TypeError: a bytes-like object is required, not 'str'".to_string());
    }
    let name = match value {
        Value::Bool(_) => "bool",
        Value::Number(n) if n.is_f64() => "float",
        Value::Number(_) => "int",
        Value::Array(_) => "list",
        Value::Object(fields) if fields.len() == 1 && fields.contains_key("$tuple") => "tuple",
        Value::Object(fields) if fields.len() == 1 && fields.contains_key("$set") => "set",
        _ => "dict",
    };
    Err(format!(
        "AttributeError: '{name}' object has no attribute 'lstrip'"
    ))
}

/// Port of `parse_srt` (`app/clip_plan_srt.py:48`).
pub fn parse_srt(text: Value, duration: f64) -> Result<Vec<Value>, String> {
    let text = text_argument(&text)?;
    let normalized = text
        .trim_start_matches('\u{feff}')
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    if strip(&normalized).is_empty() {
        return Err("SrtParseError: 字幕内容为空".to_string());
    }

    let blocks = split_blocks(strip(&normalized));
    if blocks.len() > MAX_SRT_CUES {
        return Err(format!(
            "SrtParseError: 字幕最多 {MAX_SRT_CUES} 条（收到 {} 条）",
            blocks.len()
        ));
    }

    let mut cues: Vec<Value> = Vec::new();
    let mut seen_ids: HashSet<&str> = HashSet::new();
    let mut previous_end: i64 = -1;
    for block in &blocks {
        let lines: Vec<&str> = block.split('\n').collect();
        if lines.len() < 2 || strip(lines[0]).is_empty() {
            return Err("SrtParseError: 字幕块必须包含 cueId 和时间轴".to_string());
        }

        let cue_id = strip(lines[0]);
        if !seen_ids.insert(cue_id) {
            return Err(format!("SrtParseError: 字幕 cueId“{cue_id}”重复"));
        }

        let timing = strip(lines[1]);
        if timing.matches("-->").count() != 1 {
            return Err(format!(
                "SrtParseError: 字幕 cueId“{cue_id}”的时间轴必须使用 -->"
            ));
        }
        let (start_text, end_text) = match timing.split_once("-->") {
            Some(parts) => parts,
            None => {
                return Err(format!(
                    "SrtParseError: 字幕 cueId“{cue_id}”的时间轴必须使用 -->"
                ));
            }
        };
        let start_ms = milliseconds(strip(start_text))?;
        let end_ms = milliseconds(strip(end_text))?;
        if end_ms <= start_ms {
            return Err(format!(
                "SrtParseError: 字幕 cueId“{cue_id}”的结束时间必须晚于开始时间"
            ));
        }
        if int_gt_float(end_ms, duration * 1000.0) {
            return Err(format!("SrtParseError: 字幕 cueId“{cue_id}”超出视频时长"));
        }
        if start_ms < previous_end {
            return Err(format!(
                "SrtParseError: 字幕 cueId“{cue_id}”与前一条字幕重叠或乱序"
            ));
        }
        previous_end = end_ms;
        cues.push(json!({
            "$object": "SrtCue",
            "attrs": {
                "cue_id": cue_id,
                "start_ms": start_ms,
                "end_ms": end_ms,
                "text": strip(&lines[2..].join("\n")),
            }
        }));
    }

    Ok(cues)
}

/// `re.split(r"\n[\t ]*\n+", s)`. Each match is leftmost and greedy, and the tail of
/// `[\t ]*` has to be a newline: only the longest run of tabs/spaces before the first
/// following non-tab/space character can start the `\n+` run, so no backtracking is needed.
fn split_blocks(s: &str) -> Vec<&str> {
    let bytes = s.as_bytes();
    let mut blocks = Vec::new();
    let mut start = 0;
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\n' {
            let mut j = i + 1;
            while j < bytes.len() && (bytes[j] == b'\t' || bytes[j] == b' ') {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'\n' {
                blocks.push(&s[start..i]);
                while j < bytes.len() && bytes[j] == b'\n' {
                    j += 1;
                }
                start = j;
                i = j;
                continue;
            }
        }
        i += 1;
    }
    blocks.push(&s[start..]);
    blocks
}
