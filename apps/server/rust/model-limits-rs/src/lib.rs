//! Python bindings for `app/model_limits.py`: generated from the signatures in `port.rs` by rust-anything.
//! Regenerate with `rust-anything refresh` after changing them.

#![allow(clippy::too_many_arguments)]

use pyo3::prelude::*;

#[allow(unused_imports)]
use serde_json::Value;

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

fn normalize_model_id_inner(model_id: String) -> Result<String, String> {
    let out = port::normalize_model_id(model_id)?;
    Ok(out)
}

/// `normalize_model_id`.
#[pyfunction]
#[pyo3(name = "normalize_model_id", signature = (model_id))]
fn normalize_model_id(model_id: String) -> PyResult<String> {
    normalize_model_id_inner(model_id).map_err(error)
}

fn find_model_context_limits_inner(model_id: Bound<'_, PyAny>) -> Result<Option<Value>, String> {
    let model_id: Value = crate::pyconv::FromPy::from_py(&model_id)?;
    let out = port::find_model_context_limits(model_id)?;
    Ok(out)
}

/// `find_model_context_limits`.
#[pyfunction]
#[pyo3(name = "find_model_context_limits", signature = (model_id))]
fn find_model_context_limits(py: Python<'_>, model_id: Bound<'_, PyAny>) -> PyResult<Py<PyAny>> {
    find_model_context_limits_inner(model_id)
        .map_err(error)
        .and_then(|v| crate::pyconv::ToPy::to_py(&v, py))
}

fn estimate_token_range_inner(text: String) -> Result<Value, String> {
    let out = port::estimate_token_range(text)?;
    Ok(out)
}

/// `estimate_token_range`.
#[pyfunction]
#[pyo3(name = "estimate_token_range", signature = (text))]
fn estimate_token_range(py: Python<'_>, text: String) -> PyResult<Py<PyAny>> {
    estimate_token_range_inner(text)
        .map_err(error)
        .and_then(|v| crate::pyconv::ToPy::to_py(&v, py))
}

fn prompt_budget_inner(
    model_id: Bound<'_, PyAny>,
    text: Bound<'_, PyAny>,
) -> Result<Option<Value>, String> {
    let model_id: Value = crate::pyconv::FromPy::from_py(&model_id)?;
    let text: Value = crate::pyconv::FromPy::from_py(&text)?;
    let out = port::prompt_budget(model_id, text)?;
    Ok(out)
}

/// `prompt_budget`.
#[pyfunction]
#[pyo3(name = "prompt_budget", signature = (model_id, text))]
fn prompt_budget(
    py: Python<'_>,
    model_id: Bound<'_, PyAny>,
    text: Bound<'_, PyAny>,
) -> PyResult<Py<PyAny>> {
    prompt_budget_inner(model_id, text)
        .map_err(error)
        .and_then(|v| crate::pyconv::ToPy::to_py(&v, py))
}

#[pymodule]
#[pyo3(name = "_native")]
fn native_module(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_function(wrap_pyfunction!(normalize_model_id, m)?)?;
    m.add_function(wrap_pyfunction!(find_model_context_limits, m)?)?;
    m.add_function(wrap_pyfunction!(estimate_token_range, m)?)?;
    m.add_function(wrap_pyfunction!(prompt_budget, m)?)?;
    Ok(())
}
