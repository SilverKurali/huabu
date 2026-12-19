//! Python bindings for `app/document_formats.py`: generated from the signatures in `port.rs` by rust-anything.
//! Regenerate with `rust-anything refresh` after changing them.

#![allow(clippy::too_many_arguments)]

use pyo3::prelude::*;

pub mod js;
pub mod port;
pub mod pyconv;
pub mod pynum;

#[allow(unused_imports)]
use pynum::Num;

fn error(message: String) -> PyErr {
    use pyo3::exceptions as e;
    /// `Err("Kind: text")` for a `Kind` the match below does not know: a built-in exception's name or
    /// `package.module.Class`, called with the text. None when it names no `Exception` subclass or the
    /// class cannot be made from the text alone (its constructor takes more arguments).
    fn named_error(kind: &str, text: &str) -> Option<PyErr> {
        Python::attach(|py| {
            // Each dotted part must be a Python identifier, by Python's own rules (`str.isidentifier`).
            let identifier = |part: &str| {
                pyo3::types::PyString::new(py, part)
                    .call_method0("isidentifier")
                    .and_then(|ok| ok.extract::<bool>())
                    .unwrap_or(false)
            };
            if !kind.split('.').all(identifier) {
                return None;
            }
            let (module, name) = kind.rsplit_once('.').unwrap_or(("builtins", kind));
            let class = py.import(module).ok()?.getattr(name).ok()?;
            let class = class.cast_into::<pyo3::types::PyType>().ok()?;
            if !class
                .is_subclass_of::<pyo3::exceptions::PyException>()
                .ok()?
            {
                return None;
            }
            let value = class.call1((text,)).ok()?;
            if !value.is_instance(&class).ok()? {
                return None;
            }
            Some(PyErr::from_value(value))
        })
    }
    let (kind, text) = message.split_once(": ").unwrap_or(("", message.as_str()));
    let text = text.to_string();
    match kind {
        "TypeError" => e::PyTypeError::new_err(text),
        "KeyError" => e::PyKeyError::new_err(text),
        "IndexError" => e::PyIndexError::new_err(text),
        "OverflowError" => e::PyOverflowError::new_err(text),
        "ZeroDivisionError" => e::PyZeroDivisionError::new_err(text),
        "AttributeError" => e::PyAttributeError::new_err(text),
        "RuntimeError" => e::PyRuntimeError::new_err(text),
        "NotImplementedError" => e::PyNotImplementedError::new_err(text),
        "LookupError" => e::PyLookupError::new_err(text),
        "ArithmeticError" => e::PyArithmeticError::new_err(text),
        "UnicodeError" => e::PyUnicodeError::new_err(text),
        "ValueError" => e::PyValueError::new_err(text),
        _ => named_error(kind, &text).unwrap_or_else(|| e::PyValueError::new_err(message)),
    }
}

fn normalize_mime_inner(value: Option<String>) -> Result<String, String> {
    let out = port::normalize_mime(value)?;
    Ok(out)
}

/// `normalize_mime`.
#[pyfunction]
#[pyo3(name = "normalize_mime", signature = (value))]
fn normalize_mime(value: Option<String>) -> PyResult<String> {
    normalize_mime_inner(value).map_err(error)
}

fn extension_of_inner(filename: Option<String>) -> Result<String, String> {
    let out = port::extension_of(filename)?;
    Ok(out)
}

/// `extension_of`.
#[pyfunction]
#[pyo3(name = "extension_of", signature = (filename))]
fn extension_of(filename: Option<String>) -> PyResult<String> {
    extension_of_inner(filename).map_err(error)
}

fn text_extension_inner(
    filename: Option<String>,
    mime: Option<String>,
) -> Result<Option<String>, String> {
    let out = port::text_extension(filename, mime)?;
    Ok(out)
}

/// `text_extension`.
#[pyfunction]
#[pyo3(name = "text_extension", signature = (filename, mime))]
fn text_extension(filename: Option<String>, mime: Option<String>) -> PyResult<Option<String>> {
    text_extension_inner(filename, mime).map_err(error)
}

fn binary_document_extension_inner(
    filename: Option<String>,
    mime: Option<String>,
) -> Result<Option<String>, String> {
    let out = port::binary_document_extension(filename, mime)?;
    Ok(out)
}

/// `binary_document_extension`.
#[pyfunction]
#[pyo3(name = "binary_document_extension", signature = (filename, mime))]
fn binary_document_extension(
    filename: Option<String>,
    mime: Option<String>,
) -> PyResult<Option<String>> {
    binary_document_extension_inner(filename, mime).map_err(error)
}

fn supported_text_extensions_inner() -> Result<String, String> {
    let out = port::supported_text_extensions()?;
    Ok(out)
}

/// `supported_text_extensions`.
#[pyfunction]
#[pyo3(name = "supported_text_extensions", signature = ())]
fn supported_text_extensions() -> PyResult<String> {
    supported_text_extensions_inner().map_err(error)
}

fn decode_text_inner(data: Bound<'_, PyAny>) -> Result<serde_json::Value, String> {
    let data: Vec<u8> = crate::pyconv::FromPy::from_py(&data)?;
    let out = port::decode_text(data)?;
    Ok(out)
}

/// `decode_text`.
#[pyfunction]
#[pyo3(name = "decode_text", signature = (data))]
fn decode_text(py: Python<'_>, data: Bound<'_, PyAny>) -> PyResult<Py<PyAny>> {
    decode_text_inner(data)
        .map_err(error)
        .and_then(|v| crate::pyconv::ToPy::to_py(&v, py))
}

#[pymodule]
#[pyo3(name = "_native")]
fn native_module(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_function(wrap_pyfunction!(normalize_mime, m)?)?;
    m.add_function(wrap_pyfunction!(extension_of, m)?)?;
    m.add_function(wrap_pyfunction!(text_extension, m)?)?;
    m.add_function(wrap_pyfunction!(binary_document_extension, m)?)?;
    m.add_function(wrap_pyfunction!(supported_text_extensions, m)?)?;
    m.add_function(wrap_pyfunction!(decode_text, m)?)?;
    Ok(())
}
