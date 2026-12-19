//! The Rust port of `app/model_limits.py`.
//!
//! Ported by hand from the Python source; every case in `cases.jsonl` (recorded from the
//! original, including the 111 calls its own pytest suite made) must match, see
//! `rust-anything diff`.

#![forbid(unsafe_code)]

use serde_json::{Value, json};
use unicode_general_category::{GeneralCategory, get_general_category};
use unicode_normalization::UnicodeNormalization;

/// CJK: at least / at most tokens per character.
const CJK_TOKENS_PER_CHAR_LOW: f64 = 0.7;
const CJK_TOKENS_PER_CHAR_HIGH: f64 = 1.5;

/// Latin/ASCII: at least / at most characters per token.
const LATIN_CHARS_PER_TOKEN_LOW: f64 = 7.0;
const LATIN_CHARS_PER_TOKEN_HIGH: f64 = 3.0;

/// `(model_id, context_window, max_tokens)`, in table order: the exact-ID pass walks it in order.
const CONTEXT_LIMITS: &[(&str, i64, i64)] = &[
    ("deepseek-flash", 1048576, 393216),
    ("deepseek-v4-flash", 1048576, 393216),
    ("kimi-k3", 1048576, 1048576),
    ("kimi-k2.6", 262144, 262144),
    ("agnes-3.0-flash", 524288, 65536),
    ("agnes-2.5-flash", 524288, 65536),
    ("agnes-2.5-pro", 1048576, 65536),
];

/// Explicit aliases: normalized name -> `model_id` in the table. Empty, as in the original.
const ALIASES: &[(&str, &str)] = &[];

/// Port of `normalize_model_id` (`app/model_limits.py:94`).
///
/// NFKC -> strip -> lower -> every non-alphanumeric becomes `-` -> insert `-` at an
/// alpha/digit boundary -> collapse and trim the `-` runs.
pub fn normalize_model_id(model_id: String) -> Result<String, String> {
    let normalized: String = model_id.nfkc().collect();
    let text = normalized.trim().to_lowercase();
    let mut merged: Vec<char> = Vec::with_capacity(text.len());
    for ch in text.chars() {
        let ch = if py_isalnum(ch) { ch } else { '-' };
        if ch != '-'
            && let Some(prev) = merged.last().copied()
            && ((py_isalpha(prev) && py_isdigit(ch)) || (py_isdigit(prev) && py_isalpha(ch)))
        {
            merged.push('-');
        }
        merged.push(ch);
    }
    let joined: String = merged.into_iter().collect();
    Ok(joined
        .split('-')
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-"))
}

/// Port of `find_model_context_limits` (`app/model_limits.py:142`).
pub fn find_model_context_limits(model_id: Value) -> Result<Option<Value>, String> {
    let Some(raw) = model_id.as_str().map(str::trim) else {
        return Ok(None);
    };
    let raw = raw.to_string();
    let raw = raw.as_str();
    if raw.is_empty() {
        return Ok(None);
    }
    // 1. the administrator's exact ID wins
    for (id, window, max_tokens) in CONTEXT_LIMITS {
        if *id == raw {
            return Ok(Some(limits(*window, *max_tokens)));
        }
    }
    let name = normalize_model_id(raw.to_string())?;
    // 2. normalized name, as is and with a trailing date stripped
    for candidate in [name.clone(), strip_date_suffix(&name)] {
        if let Some((_, window, max_tokens)) = lookup(&candidate) {
            return Ok(Some(limits(*window, *max_tokens)));
        }
    }
    // 3. explicit aliases (none today, the mechanism stays)
    for (alias_name, target) in ALIASES {
        if (*alias_name == name || *alias_name == strip_date_suffix(&name))
            && let Some((_, window, max_tokens)) = lookup(target)
        {
            return Ok(Some(limits(*window, *max_tokens)));
        }
    }
    Ok(None)
}

/// Port of `estimate_token_range` (`app/model_limits.py:188`).
pub fn estimate_token_range(text: String) -> Result<Value, String> {
    if text.is_empty() {
        return Ok(json!({"$tuple": [0, 0]}));
    }
    let mut cjk: i64 = 0;
    for ch in text.chars() {
        if is_cjk(ch) {
            cjk += 1;
        }
    }
    let other = text.chars().count() as f64 - cjk as f64;
    let cjk = cjk as f64;
    let low = cjk * CJK_TOKENS_PER_CHAR_LOW + other / LATIN_CHARS_PER_TOKEN_LOW;
    let high = cjk * CJK_TOKENS_PER_CHAR_HIGH + other / LATIN_CHARS_PER_TOKEN_HIGH;
    Ok(json!({"$tuple": [low.ceil() as i64, high.ceil() as i64]}))
}

/// Port of `prompt_budget` (`app/model_limits.py:214`).
pub fn prompt_budget(model_id: Value, text: Value) -> Result<Option<Value>, String> {
    let Some(found) = find_model_context_limits(model_id)? else {
        return Ok(None);
    };
    let text = match text {
        Value::String(text) => text,
        other if py_not(&other) => String::new(),
        _ => return Err("TypeError: text must be a string".to_string()),
    };
    let window = found
        .get("context_window")
        .and_then(Value::as_i64)
        .ok_or_else(|| "RuntimeError: recorded limits lost context_window".to_string())?;
    let range = estimate_token_range(text)?;
    let bounds = range
        .get("$tuple")
        .and_then(Value::as_array)
        .ok_or_else(|| "RuntimeError: recorded range is not a tuple".to_string())?;
    let low = bounds.first().and_then(Value::as_i64).unwrap_or_default();
    let high = bounds.get(1).and_then(Value::as_i64).unwrap_or_default();
    Ok(Some(json!({
        "$object": "ContextBudget",
        "attrs": {"context_window": window, "low": low, "high": high},
    })))
}

/// Python truthiness of a JSON value: `if not text: return (0, 0)`.
fn py_not(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::Bool(flag) => !flag,
        Value::Number(number) => number.as_f64().is_none_or(|float| float == 0.0),
        Value::String(text) => text.is_empty(),
        Value::Array(items) => items.is_empty(),
        Value::Object(entries) => entries.is_empty(),
    }
}

fn limits(context_window: i64, max_tokens: i64) -> Value {
    json!({"context_window": context_window, "max_tokens": max_tokens})
}

/// The row whose normalized ID equals `name`.
fn lookup(name: &str) -> Option<&'static (&'static str, i64, i64)> {
    CONTEXT_LIMITS.iter().find(|(id, _, _)| {
        normalize_model_id((*id).to_string())
            .map(|normalized| normalized == name)
            .unwrap_or(false)
    })
}

/// Strip only a trailing date: `-20260501` or `-260501`; any other suffix stays.
fn strip_date_suffix(name: &str) -> String {
    let Some((head, tail)) = name.rsplit_once('-') else {
        return name.to_string();
    };
    if head.is_empty() || !tail.chars().all(py_isdigit) {
        return name.to_string();
    }
    let digits = tail.chars().count();
    if digits == 8 && tail.starts_with("20") {
        return head.to_string();
    }
    if digits == 6 {
        return head.to_string();
    }
    name.to_string()
}

/// Han / kana / hangul / CJK punctuation: about one token per character.
fn is_cjk(ch: char) -> bool {
    let code = ch as u32;
    (0x3000..=0x303F).contains(&code)      // CJK punctuation
        || (0x3040..=0x30FF).contains(&code) // hiragana / katakana
        || (0x3400..=0x4DBF).contains(&code) // CJK extension A
        || (0x4E00..=0x9FFF).contains(&code) // CJK unified ideographs
        || (0xAC00..=0xD7AF).contains(&code) // hangul syllables
        || (0xF900..=0xFAFF).contains(&code) // CJK compatibility ideographs
        || (0xFF00..=0xFFEF).contains(&code) // fullwidth / halfwidth forms
}

/// `str.isalpha()`: exactly the Unicode `L*` categories. Rust's `is_alphabetic` also counts
/// combining marks with `Other_Alphabetic` (the Devanagari vowel sign `\u{93f}`), Python does not.
fn py_isalpha(ch: char) -> bool {
    matches!(
        get_general_category(ch),
        GeneralCategory::UppercaseLetter
            | GeneralCategory::LowercaseLetter
            | GeneralCategory::TitlecaseLetter
            | GeneralCategory::ModifierLetter
            | GeneralCategory::OtherLetter
    )
}

/// `str.isdigit()`: the decimal digits (`Nd`).
fn py_isdigit(ch: char) -> bool {
    get_general_category(ch) == GeneralCategory::DecimalNumber
}

/// `str.isalnum()`: `isalpha() or isdecimal() or isdigit() or isnumeric()`, i.e. `L*` or `N*`.
fn py_isalnum(ch: char) -> bool {
    matches!(
        get_general_category(ch),
        GeneralCategory::UppercaseLetter
            | GeneralCategory::LowercaseLetter
            | GeneralCategory::TitlecaseLetter
            | GeneralCategory::ModifierLetter
            | GeneralCategory::OtherLetter
            | GeneralCategory::DecimalNumber
            | GeneralCategory::LetterNumber
            | GeneralCategory::OtherNumber
    )
}
