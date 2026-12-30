// Models: a file of domains, models and fields (parsed JSON), loaded once, then payloads checked against a model.
// A port of dev/lib/models.mjs, the reference every engine copies. rust.mjs appends this file after engine.rs, so it
// shares engine.rs's imports (HashMap, fmt) and items (Kind, lookup, get, longer_than, ERRORS, PARAM_RULES). Load is
// O(file) and iterative: no recursion is driven by the input. Validate recurses, but load bounds a payload's depth
// at MAX_DEPTH levels. serde_json's Map keeps no input order, so every list a caller sees (problems, all) is sorted.

use serde_json::{Map, Value};
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

// MAX_DEPTH (how deep models may nest) and the models keywords are emitted after this file, from dev/lib/models.mjs.

/// One problem: an RFC 6901 `pointer`, a fixed `code`, the `params` its message needs (empty when there are none),
/// and the English `message`.
#[derive(Debug, Clone, PartialEq)]
pub struct Problem {
    pub pointer: String,
    pub code: &'static str,
    pub params: Map<String, Value>,
    pub message: String,
}

/// The problem as a JSON object, `{pointer, code, params, message}`, ready for an RFC 9457 response.
impl From<&Problem> for Value {
    fn from(p: &Problem) -> Value {
        let mut o = Map::with_capacity(4);
        o.insert("pointer".into(), Value::String(p.pointer.clone()));
        o.insert("code".into(), Value::String(p.code.into()));
        o.insert("params".into(), Value::Object(p.params.clone()));
        o.insert("message".into(), Value::String(p.message.clone()));
        Value::Object(o)
    }
}

/// One resolved field of a model, from `Model::fields`. `type_name` is a type's name, `array`, `link`, or an embedded
/// model's full name. `settings` holds those that apply, copied ones included. `items` is an array's entry, and `to`
/// a link's target (a full name).
#[derive(Debug, Clone, PartialEq)]
pub struct Field {
    pub type_name: String,
    pub nullable: bool,
    pub settings: BTreeMap<&'static str, Value>,
    pub items: Option<Box<Field>>,
    pub to: Option<String>,
    pub many: bool,
    pub one: bool,
}

/// The field as a JSON object, `{type_name, nullable, settings, items, to, many, one}`.
impl From<&Field> for Value {
    fn from(f: &Field) -> Value {
        let settings: Map<String, Value> = f
            .settings
            .iter()
            .map(|(&k, v)| (k.to_owned(), v.clone()))
            .collect();
        let mut o = Map::with_capacity(7);
        o.insert("type_name".into(), Value::String(f.type_name.clone()));
        o.insert("nullable".into(), Value::Bool(f.nullable));
        o.insert("settings".into(), Value::Object(settings));
        o.insert("items".into(), f.items.as_deref().map_or(Value::Null, Value::from));
        o.insert("to".into(), f.to.clone().map_or(Value::Null, Value::String));
        o.insert("many".into(), Value::Bool(f.many));
        o.insert("one".into(), Value::Bool(f.one));
        Value::Object(o)
    }
}

fn join_problems(f: &mut fmt::Formatter<'_>, problems: &[Problem]) -> fmt::Result {
    for (i, p) in problems.iter().enumerate() {
        if i > 0 {
            f.write_str("; ")?;
        }
        write!(f, "{}: {}", p.pointer, p.message)?;
    }
    Ok(())
}

/// A refused models file. `problems` lists every problem in it, sorted by location.
#[derive(Debug, Clone)]
pub struct ModelsError {
    pub problems: Vec<Problem>,
}

impl fmt::Display for ModelsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        join_problems(f, &self.problems)
    }
}

impl std::error::Error for ModelsError {}

/// A payload that failed its model. `problems` lists every problem in it, sorted by location.
#[derive(Debug, Clone)]
pub struct ModelError {
    pub problems: Vec<Problem>,
}

impl fmt::Display for ModelError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        join_problems(f, &self.problems)
    }
}

impl std::error::Error for ModelError {}

/// One step of a location: a key or a list index.
#[derive(Debug, Clone)]
enum Seg {
    Key(String),
    Index(usize),
}

fn key(s: &str) -> Seg {
    Seg::Key(s.to_owned())
}

/// A problem with its decoded segments, which its order needs: a key "10" and an index 10 differ.
struct Located {
    segments: Vec<Seg>,
    problem: Problem,
}

/// Params from pairs.
fn params<const N: usize>(pairs: [(&str, Value); N]) -> Map<String, Value> {
    pairs.into_iter().map(|(k, v)| (k.to_owned(), v)).collect()
}

/// The code's template with each "{name}" replaced: a list joined with ", ", a number as number_text writes it.
fn fill(text: &str, code: &str, params: &Map<String, Value>) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(open) = rest.find('{') {
        let Some(len) = rest[open + 1..].find('}') else {
            break;
        };
        out.push_str(&rest[..open]);
        let name = &rest[open + 1..open + 1 + len];
        match params.get(name) {
            Some(Value::String(s)) => out.push_str(s),
            Some(Value::Number(n)) => out.push_str(&number_text(n)),
            Some(Value::Array(list)) => {
                for (i, v) in list.iter().enumerate() {
                    if i > 0 {
                        out.push_str(", ");
                    }
                    out.push_str(v.as_str().expect("a list param holds text"));
                }
            }
            Some(_) => panic!("scalars: param {name:?} of code {code:?} has no text form"),
            None => panic!("scalars: code {code:?} needs param {name:?}"),
        }
        rest = &rest[open + 1 + len + 1..];
    }
    out.push_str(rest);
    out
}

/// A problem at `segments`. The message is the code's ERRORS template, filled in; a code without a template
/// (a reason like `pattern`, whose text is the type's error) takes `message`.
fn locate(
    segments: Vec<Seg>,
    code: &'static str,
    params: Map<String, Value>,
    message: Option<&str>,
) -> Located {
    let message = match ERRORS.iter().find(|&&(c, _)| c == code) {
        Some(&(_, text)) => fill(text, code, &params),
        None => message
            .unwrap_or_else(|| {
                panic!("scalars: code {code:?} has no template, so it needs a message")
            })
            .to_owned(),
    };
    let mut pointer = String::new();
    for s in &segments {
        pointer.push('/');
        match s {
            Seg::Index(i) => pointer.push_str(&i.to_string()),
            Seg::Key(k) => {
                for c in k.chars() {
                    match c {
                        '~' => pointer.push_str("~0"),
                        '/' => pointer.push_str("~1"),
                        c => pointer.push(c),
                    }
                }
            }
        }
    }
    let problem = Problem {
        pointer,
        code,
        params,
        message,
    };
    Located { segments, problem }
}

/// Segment by segment: list indices numerically, keys by code point (Rust compares `str` by UTF-8 bytes, which is
/// code-point order), an index before a key; a parent first; then by code.
fn compare_located(a: &Located, b: &Located) -> Ordering {
    for (x, y) in a.segments.iter().zip(&b.segments) {
        let o = match (x, y) {
            (Seg::Index(i), Seg::Index(j)) => i.cmp(j),
            (Seg::Index(_), Seg::Key(_)) => Ordering::Less,
            (Seg::Key(_), Seg::Index(_)) => Ordering::Greater,
            (Seg::Key(k), Seg::Key(l)) => k.cmp(l),
        };
        if o != Ordering::Equal {
            return o;
        }
    }
    let by_length = a.segments.len().cmp(&b.segments.len());
    by_length.then_with(|| a.problem.code.cmp(b.problem.code))
}

fn sorted(mut list: Vec<Located>) -> Vec<Problem> {
    list.sort_by(compare_located);
    list.into_iter().map(|l| l.problem).collect()
}

/// Whether `s` is a name: a lowercase letter, then lowercase letters, digits and underscores.
fn is_name(s: &str) -> bool {
    let b = s.as_bytes();
    b.first().is_some_and(u8::is_ascii_lowercase)
        && b.iter()
            .all(|&c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
}

/// A written reference, `[domain:]name[.field]`, split into its parts, each a name. Names hold no ":" or ".", so
/// this is the reference's REF pattern without a regex.
fn parse_ref(s: &str) -> Option<(Option<&str>, &str, Option<&str>)> {
    let (domain, rest) = match s.split_once(':') {
        Some((d, r)) => (Some(d), r),
        None => (None, s),
    };
    let (name, field) = match rest.split_once('.') {
        Some((n, f)) => (n, Some(f)),
        None => (rest, None),
    };
    let optional = |part: Option<&str>| match part {
        Some(p) => is_name(p),
        None => true,
    };
    (optional(domain) && is_name(name) && optional(field)).then_some((domain, name, field))
}

/// The Meta inside a typed scalar.
fn meta_of(kind: Kind) -> &'static Meta {
    match kind {
        Kind::Text(t) => t,
        Kind::Int(t) => t,
        Kind::Number(t) => t,
        Kind::Bool(t) => t,
        Kind::Shape(m) => m,
    }
}

/// A JSON number as an i64, when its value is integral and fits: 3.0 counts as 3.
fn model_int(v: &Value) -> Option<i64> {
    // 2^63, the first value past i64::MAX; -2^63 is i64::MIN. Both are exact as f64.
    const LIMIT: f64 = 9_223_372_036_854_775_808.0;
    let Value::Number(n) = v else {
        return None;
    };
    if let Some(i) = n.as_i64() {
        return Some(i);
    }
    if n.is_u64() {
        return None; // past i64::MAX
    }
    let f = n.as_f64()?;
    (f.fract() == 0.0 && (-LIMIT..LIMIT).contains(&f)).then_some(f as i64)
}

/// Runs the typed scalar on a JSON value: the cleaned value, or the reason it failed (`WrongKind` when `v` is not
/// the type's kind).
fn check(kind: Kind, v: &Value) -> Result<Value, Reason> {
    let in_range = |ok: bool| if ok { Ok(()) } else { Err(Reason::OutOfRange) };
    match kind {
        Kind::Text(t) => {
            let s = v.as_str().ok_or(Reason::WrongKind)?;
            Ok(Value::String(t.check(s)?.into_owned()))
        }
        Kind::Int(t) => {
            let n = model_int(v).ok_or(Reason::WrongKind)?;
            in_range(t.is_valid(n)).map(|()| Value::from(n))
        }
        Kind::Number(t) => {
            let f = v.as_f64().ok_or(Reason::WrongKind)?;
            in_range(t.is_valid(f)).map(|()| v.clone())
        }
        Kind::Bool(_) => v.is_boolean().then(|| v.clone()).ok_or(Reason::WrongKind),
        Kind::Shape(m) => match m.primitive {
            "object" => v.is_object(),
            "array" => v.is_array(),
            "any" => true,
            p => panic!("scalars: no models check for primitive {p:?}"),
        }
        .then(|| v.clone())
        .ok_or(Reason::WrongKind),
    }
}

/// The ParamRule of a setting.
fn rule(name: &str) -> &'static ParamRule {
    PARAM_RULES
        .iter()
        .find(|r| r.name == name)
        .unwrap_or_else(|| panic!("scalars: setting {name:?} has no rule"))
}

/// The pairs of limits on one side of a value: a field can't have both.
const SIDES: [(&str, &str); 2] = [("gt", "gte"), ("lt", "lte")];
/// The pairs of settings that count something: the fewest, the most.
const COUNTS: [(&str, &str); 3] = [
    ("min_length", "max_length"),
    ("min_items", "max_items"),
    ("min_keys", "max_keys"),
];
/// A float32 is compared as one: the nearest 32-bit number to 0.1 isn't the nearest 64-bit one.
const SINGLE: &str = "float32";
/// The largest whole number every JSON parser reads alike.
const MAX_SAFE: i64 = (1 << 53) - 1;

/// The other limit on the same side.
fn twin(name: &str) -> Option<&'static str> {
    SIDES.iter().find_map(|&(open, closed)| match name {
        n if n == open => Some(closed),
        n if n == closed => Some(open),
        _ => None,
    })
}

/// A `gt`, `gte`, `lt` or `lte` as kept: a clean value of the type, or None when it isn't one.
fn limit_of(kind: Kind, value: &Value) -> Option<Value> {
    let is_single = matches!(kind, Kind::Number(t) if t.meta.name == SINGLE);
    let written = match (kind, value) {
        // A type that travels as text also takes a whole number, as long as every JSON parser reads it alike.
        (Kind::Text(_), Value::Number(_)) => model_int(value)
            .filter(|n| (-MAX_SAFE..=MAX_SAFE).contains(n))
            .map(|n| Value::String(n.to_string()))?,
        _ => value.clone(),
    };
    let clean = check(kind, &written).ok()?;
    match kind {
        Kind::Text(_) => (clean == written).then_some(clean),
        Kind::Number(_) => {
            let f = clean.as_f64()?;
            let single = f as f32;
            if is_single && (single.is_infinite() || (single == 0.0) != (f == 0.0)) {
                return None;
            }
            // A whole number is kept as one (3.0 is 3), and never as -0; past 2^53 it's the double it is read as.
            let whole = model_int(&clean).filter(|n| (-MAX_SAFE..=MAX_SAFE).contains(n));
            Some(whole.map_or_else(|| Value::from(f), Value::from))
        }
        _ => Some(clean),
    }
}

/// A number as JavaScript writes it, so a message reads the same in every language: 0.1, 1e+21, 1.5e-7.
fn number_text(n: &serde_json::Number) -> String {
    let Some(f) = n.as_f64().filter(|_| n.is_f64()) else {
        return n.to_string();
    };
    if f == 0.0 {
        "0".to_owned()
    } else if (1e-6..1e21).contains(&f.abs()) {
        format!("{f}")
    } else {
        let text = format!("{f:e}"); // 1e21, 1.5e-7
        if text.contains("e-") {
            text
        } else {
            text.replace('e', "e+")
        }
    }
}

/// A number's sign, and its digits before and after its point.
fn split_number(t: &str) -> (bool, &str, &str) {
    let digits = t.strip_prefix('-').unwrap_or(t);
    let (whole, fraction) = digits.split_once('.').unwrap_or((digits, ""));
    (digits.len() < t.len(), whole, fraction)
}

/// Compares two numbers written as `-?[0-9]+(\.[0-9]+)?` digit by digit. O(n), and never through a float.
fn compare_numbers(a: &str, b: &str) -> Ordering {
    // Without the zeros that say nothing; a zero is never negative.
    let parts = |t| {
        let (negative, whole, fraction) = split_number(t);
        let (whole, fraction) = (
            whole.trim_start_matches('0'),
            fraction.trim_end_matches('0'),
        );
        let negative = negative && !(whole.is_empty() && fraction.is_empty());
        (negative, (whole.len(), whole, fraction))
    };
    let ((neg_a, x), (neg_b, y)) = (parts(a), parts(b));
    match (neg_a, neg_b) {
        (false, false) => x.cmp(&y),
        (true, true) => y.cmp(&x),
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
    }
}

/// Whole-number text without leading zeros; a zero has no sign.
fn signed(negative: bool, digits: &str) -> String {
    match digits.trim_start_matches('0') {
        "" => "0".to_owned(),
        digits if negative => format!("-{digits}"),
        digits => digits.to_owned(),
    }
}

/// `digits` with its last character replaced by the digit `last`, then `count` times `fill`.
fn with_tail(digits: &str, last: u8, fill: &str, count: usize) -> String {
    let head = &digits[..digits.len() - 1];
    format!("{head}{}{}", char::from(last), fill.repeat(count))
}

/// `digits` plus one.
fn increment(digits: &str) -> String {
    let head = digits.trim_end_matches('9');
    let nines = digits.len() - head.len();
    match head.as_bytes().last() {
        None => format!("1{}", "0".repeat(nines)),
        Some(&last) => with_tail(head, last + 1, "0", nines),
    }
}

/// How many of the digits of a number with `whole` digits before its point a scale keeps; negative when it rounds to
/// 0 (load bounds the scale to +-1000, so this can't overflow).
fn kept_digits(whole: &str, scale: i64) -> i64 {
    whole.len() as i64 + scale
}

/// R = round(t * 10^s), half away from zero, as whole-number text: what Postgres numeric(p, s) keeps, in units of
/// 10^-s.
fn to_units(t: &str, s: i64) -> String {
    let (negative, whole, fraction) = split_number(t);
    let Ok(k) = usize::try_from(kept_digits(whole, s)) else {
        return "0".to_owned();
    };
    let all = format!("{whole}{fraction}");
    let mut kept = all[..k.min(all.len())].to_owned();
    kept.push_str(&"0".repeat(k.saturating_sub(all.len())));
    if all.as_bytes().get(k).is_some_and(|&d| d >= b'5') {
        kept = increment(&kept);
    }
    signed(negative, &kept)
}

/// Whether t is a multiple of 10^-s: only zeros past the digits to_units keeps.
fn is_multiple(t: &str, s: i64) -> bool {
    let (_, whole, fraction) = split_number(t);
    let k = usize::try_from(kept_digits(whole, s)).unwrap_or(0);
    let mut digits = whole.bytes().chain(fraction.bytes()).skip(k);
    digits.all(|d| d == b'0')
}

/// The whole number next to `t` (from to_units), up or down.
fn next_unit(t: &str, up: bool) -> String {
    if t == "0" {
        return if up { "1" } else { "-1" }.to_owned();
    }
    let (negative, digits, _) = split_number(t);
    if negative != up {
        return signed(negative, &increment(digits));
    }
    let head = digits.trim_end_matches('0');
    let last = head.as_bytes()[head.len() - 1];
    signed(
        negative,
        &with_tail(head, last - 1, "9", digits.len() - head.len()),
    )
}

/// Compares two values of a float type.
fn compare_floats(t: &Number, a: &Value, b: &Value) -> Ordering {
    let float = |v: &Value| v.as_f64().expect("a clean number");
    let (a, b) = (float(a), float(b));
    let order = if t.meta.name == SINGLE {
        (a as f32).partial_cmp(&(b as f32))
    } else {
        a.partial_cmp(&b)
    };
    order.expect("a clean number is never NaN")
}

/// The value of the setting `name`, if the field has it.
fn setting<'a>(settings: &'a [(&'static str, Setting)], name: &str) -> Option<&'a Setting> {
    settings.iter().find(|(n, _)| *n == name).map(|(_, s)| s)
}

/// The limits of a number field that no value can meet, each as the settings that may be to blame, most likely first.
/// A type with steps (whole numbers, or decimals with a precision) has a first and a last value inside its limits, so
/// those two are what must fit the type, and each other.
fn bad_limits(kind: Kind, settings: &[(&'static str, Setting)]) -> Vec<[&'static str; 4]> {
    let limit = |(open, closed): (&'static str, &'static str)| {
        [open, closed]
            .into_iter()
            .find_map(|name| match setting(settings, name) {
                Some(Setting::Limit(at)) => Some((name, at)),
                _ => None,
            })
    };
    let int = |name: &str| match setting(settings, name) {
        Some(&Setting::Int(n)) => Some(n),
        _ => None,
    };
    let (low, high) = (limit(SIDES[0]), limit(SIDES[1]));
    // The pair is wrong when its limits cross, or meet while one of them is open.
    let crossed = |compare: &dyn Fn(&Value, &Value) -> Ordering| match (low, high) {
        (Some((l, a)), Some((h, b)))
            if compare(a, b)
                .then(if l == "gt" || h == "lt" {
                    Ordering::Greater
                } else {
                    Ordering::Equal
                })
                .is_gt() =>
        {
            vec![[h, l, "scale", "precision"]]
        }
        _ => Vec::new(),
    };
    let text = |v: &Value| v.as_str().map_or_else(|| v.to_string(), str::to_owned);
    let precision = int("precision");
    let scale = int("scale").unwrap_or(0);
    // Whole values only; a type that travels as text has a point in its pattern if not.
    let whole = match kind {
        Kind::Number(t) => return crossed(&|a, b| compare_floats(t, a, b)),
        Kind::Int(_) => true,
        Kind::Text(t) => !t.pattern.is_some_and(|p| p.contains("\\.")),
        _ => return Vec::new(),
    };
    if !whole && precision.is_none() {
        return crossed(&|a, b| compare_numbers(&text(a), &text(b)));
    }
    let step = if whole { scale.min(0) } else { scale }; // values are multiples of 10^-step
    let mut wrong = Vec::new();
    // The first or last value inside a limit, in units of 10^-step.
    let mut end = |(name, at): (&'static str, &Value)| {
        let t = text(at);
        let mut units = to_units(&t, step);
        if name == "gt" || name == "lt" {
            units = next_unit(&units, name == "gt");
        }
        // How long it is in units of 10^-scale, as numeric(precision, scale) counts it.
        let digits = match units.trim_start_matches('-') {
            "0" => 0,
            digits => digits.len() as i64 + scale - step,
        };
        let mut bad = !is_multiple(&t, step) || precision.is_some_and(|p| digits > p);
        if whole && !bad {
            let mut value = units.clone();
            if units != "0" {
                value.push_str(&"0".repeat(usize::try_from(-step).unwrap_or(0)));
            }
            bad = match kind {
                Kind::Int(t) => !value.parse().is_ok_and(|n| t.is_valid(n)),
                Kind::Text(t) => !t.is_valid(&value),
                _ => false,
            };
        }
        if bad {
            wrong.push([name, "scale", "precision", ""]);
        }
        units
    };
    let (first, last) = (low.map(&mut end), high.map(&mut end));
    if let (true, Some(first), Some(last)) = (wrong.is_empty(), first, last) {
        if compare_numbers(&first, &last).is_gt() {
            let names = (low.map_or("", |l| l.0), high.map_or("", |h| h.0));
            wrong.push([names.1, names.0, "scale", "precision"]);
        }
    }
    wrong
}

/// A setting's value as load accepted it.
#[derive(Debug, Clone)]
enum Setting {
    Bool(bool),
    Int(i64),
    List(Arc<Values>),
    /// A `gt`, `gte`, `lt` or `lte`: a clean value of the field's type.
    Limit(Value),
}

/// A `values` list, copied from the file, and its set: built once per written list and shared by its copies.
#[derive(Debug)]
struct Values {
    list: Vec<String>,
    set: HashSet<String>,
}

#[derive(Debug)]
enum FieldKind {
    /// A type, with the settings written for it (copies keep them).
    Type {
        kind: Kind,
        meta: &'static Meta,
        settings: Vec<(&'static str, Setting)>,
    },
    /// A model, by its index in the Arena.
    Model(usize),
    /// An array of the field with this index in the Arena, with the settings written for it.
    Array {
        items: usize,
        settings: Vec<(&'static str, Setting)>,
    },
    /// A link to the table with this full name: its value is an id (a list of ids when `many`), checked as the
    /// Arena's `id_type`.
    Link { to: String, many: bool, one: bool },
}

/// One limit of a field, by the name of its setting.
#[derive(Debug)]
struct Limit {
    name: &'static str,
    /// The most or fewest there may be, for a setting that counts.
    count: usize,
    at: Value,
}

impl Limit {
    fn new(name: &'static str, value: &Setting) -> Option<Limit> {
        let counts = name.starts_with("min_") || name.starts_with("max_");
        let (count, at) = match value {
            &Setting::Int(n) if counts => (usize::try_from(n).ok()?, Value::from(n)),
            Setting::Limit(at) => (0, at.clone()),
            &Setting::Bool(b) if name == "blank" => (0, b.into()),
            _ => return None,
        };
        Some(Limit { name, count, at })
    }

    /// Whether the clean value `v` of the field `f` keeps this limit.
    fn holds(&self, f: &Resolved, v: &Value) -> bool {
        let count = self.count;
        let order = match (self.name, v) {
            ("min_length", Value::String(s)) => return longer_than(s, count - 1),
            ("max_length", Value::String(s)) => return !longer_than(s, count),
            ("blank", Value::String(s)) => return !s.trim_matches(WS).is_empty(),
            ("min_items", Value::Array(a)) => return a.len() >= count,
            ("max_items", Value::Array(a)) => return a.len() <= count,
            ("min_keys", Value::Object(o)) => return o.len() >= count,
            ("max_keys", Value::Object(o)) => return o.len() <= count,
            (_, Value::String(s)) => {
                let at = self.at.as_str().expect("a limit of the type's own kind");
                // With a precision Postgres rounds first, so an open limit is held against the rounded value: 0.001 is
                // more than 0, but is kept as 0.00. (A value within `gte` or `lte` can't be rounded out of it: the
                // limit is a multiple too.)
                if f.precision.is_some() && (self.name == "gt" || self.name == "lt") {
                    compare_numbers(&to_units(s, f.scale), &to_units(at, f.scale))
                } else {
                    compare_numbers(s, at)
                }
            }
            _ => match &f.kind {
                FieldKind::Type {
                    kind: Kind::Number(t),
                    ..
                } => compare_floats(t, v, &self.at),
                _ => v.as_i64().cmp(&self.at.as_i64()),
            },
        };
        match self.name {
            "gt" => order.is_gt(),
            "gte" => order.is_ge(),
            "lt" => order.is_lt(),
            _ => order.is_le(),
        }
    }
}

/// `settings` as `Model::fields` shows them.
fn public_settings(settings: &[(&'static str, Setting)]) -> BTreeMap<&'static str, Value> {
    let value = |s: &Setting| match s {
        &Setting::Bool(b) => Value::from(b),
        &Setting::Int(n) => Value::from(n),
        Setting::List(v) => Value::from(v.list.clone()),
        Setting::Limit(at) => at.clone(),
    };
    settings.iter().map(|(n, s)| (*n, value(s))).collect()
}

/// A resolved field.
#[derive(Debug)]
struct Resolved {
    kind: FieldKind,
    nullable: bool,
    // The settings validate reads, unpacked once here.
    limits: Vec<Limit>,
    values: Option<Arc<Values>>,
    precision: Option<i64>,
    scale: i64,
}

impl Resolved {
    fn new(kind: FieldKind, nullable: bool) -> Resolved {
        let mut f = Resolved {
            kind,
            nullable,
            limits: Vec::new(),
            values: None,
            precision: None,
            scale: 0,
        };
        if let FieldKind::Type { settings, .. } | FieldKind::Array { settings, .. } = &f.kind {
            for (name, value) in settings {
                if let Some(limit) = Limit::new(name, value) {
                    f.limits.push(limit);
                    continue;
                }
                match (*name, value) {
                    ("values", Setting::List(v)) => f.values = Some(Arc::clone(v)),
                    ("precision", &Setting::Int(n)) => f.precision = Some(n),
                    ("scale", &Setting::Int(n)) => f.scale = n,
                    _ => {}
                }
            }
        }
        f
    }
}

/// A loaded model's fields: by name, and as a list built once, not per payload.
#[derive(Debug)]
struct Body {
    name: String,
    kind: ModelKind,
    fields: HashMap<String, usize>,
    entries: Vec<(String, usize)>,
}

/// What every Model of one load shares: the resolved fields and the models, each found by index, and the type
/// of an id (a table's own, and a link's value).
#[derive(Debug)]
struct Arena {
    fields: Vec<Resolved>,
    models: Vec<Body>,
    id_type: (Kind, &'static Meta),
}

impl Arena {
    /// The field at `index` as `Model::fields` shows it. Recursion is bounded by load's MAX_DEPTH.
    fn public(&self, index: usize) -> Field {
        let f = &self.fields[index];
        let mut out = Field {
            type_name: String::new(),
            nullable: f.nullable,
            settings: BTreeMap::new(),
            items: None,
            to: None,
            many: false,
            one: false,
        };
        match &f.kind {
            FieldKind::Type { meta, settings, .. } => {
                out.type_name = meta.name.to_owned();
                out.settings = public_settings(settings);
            }
            &FieldKind::Model(m) => out.type_name = self.models[m].name.clone(),
            FieldKind::Array { items, settings } => {
                out.type_name = "array".to_owned();
                out.settings = public_settings(settings);
                out.items = Some(Box::new(self.public(*items)));
            }
            FieldKind::Link { to, many, one } => {
                out.type_name = LINK_KEYWORD.to_owned();
                out.to = Some(to.clone());
                out.many = *many;
                out.one = *one;
            }
        }
        out
    }
}

/// One model of a loaded models file. It is safe to share between threads: nothing changes after load.
#[derive(Clone)]
pub struct Model {
    name: String,
    index: usize,
    arena: Arc<Arena>,
}

impl fmt::Debug for Model {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Model")
            .field("name", &self.name)
            .finish_non_exhaustive()
    }
}

/// A loaded models file: `get("domain:model")`, and `all`, every full name, sorted.
#[derive(Debug)]
pub struct Models {
    all: Vec<String>,
    by_name: HashMap<String, Model>,
}

impl Models {
    /// The model with exactly this full "domain:model" name, or None.
    pub fn get(&self, name: &str) -> Option<&Model> {
        self.by_name.get(name)
    }

    /// Every full name, sorted.
    pub fn all(&self) -> &[String] {
        &self.all
    }
}

/// Loads a models file, parsed JSON (never a path). Returns its Models, or a ModelsError listing every problem in
/// the file, sorted.
pub fn models(data: &Value) -> Result<Models, ModelsError> {
    let Some(root) = data.as_object() else {
        let problems = sorted(vec![locate(vec![], "not_object", Map::new(), None)]);
        return Err(ModelsError { problems });
    };
    let mut l = Loader::default();
    l.names(root);
    for d in 0..l.written {
        l.parse(d);
    }
    l.resolve_all();
    l.depths();
    if !l.problems.is_empty() {
        return Err(ModelsError {
            problems: sorted(l.problems),
        });
    }
    // Every table's implicit id comes first: a uuid v7, missing or null until the record is saved.
    let id_kind = lookup(ID_TYPE).expect("the id type is in the catalogue");
    let id_type = (id_kind, meta_of(id_kind));
    let id = l.fields.len();
    l.fields.push(Resolved::new(
        FieldKind::Type {
            kind: id_kind,
            meta: id_type.1,
            settings: Vec::new(),
        },
        true,
    ));
    let bodies = l
        .nodes
        .iter()
        .map(|n| {
            let own = n.list.iter().map(|&d| {
                (
                    l.defs[d].at[2].to_owned(),
                    l.defs[d].field.expect("a loaded field resolved"),
                )
            });
            let kind = n.kind.expect("a loaded model has a kind");
            let entries: Vec<(String, usize)> = (kind == ModelKind::Table)
                .then(|| (ID_FIELD.to_owned(), id))
                .into_iter()
                .chain(own)
                .collect();
            Body {
                name: n.name.clone(),
                kind,
                fields: entries.iter().cloned().collect(),
                entries,
            }
        })
        .collect();
    let arena = Arc::new(Arena {
        fields: l.fields,
        models: bodies,
        id_type,
    });
    let mut all: Vec<String> = l.nodes.iter().map(|n| n.name.clone()).collect();
    all.sort();
    let by_name = l
        .nodes
        .into_iter()
        .enumerate()
        .map(|(index, n)| {
            let arena = Arc::clone(&arena);
            (
                n.name.clone(),
                Model {
                    name: n.name,
                    index,
                    arena,
                },
            )
        })
        .collect();
    Ok(Models { all, by_name })
}

/// A node's Tarjan state; index 0 is unvisited.
#[derive(Debug, Default, Clone, Copy)]
struct Marks {
    index: usize,
    low: usize,
    on_stack: bool,
    done: bool,
    self_loop: bool,
}

/// What a written reference names, once parsed.
#[derive(Clone, Copy)]
enum Ref {
    None,
    Type(Kind, &'static Meta),
    Model(usize), // a Node
    Field(usize), // a Def
    Link,         // LINK_KEYWORD
}

/// A written field, or an `items` definition (linked to its parent instead of copying the path), during load.
struct Def<'a> {
    at: [&'a str; 3], // domain, model, field; unused for an `items` def
    up: Option<usize>,
    raw: &'a Value,
    domain: &'a str,
    owner: usize, // the Node it's written in
    reference: Ref,
    items: Option<usize>,
    field: Option<usize>,
    leaf: Option<usize>, // the Node this field nests, through any `items`
    arrays: usize,       // how many `items` levels lie on the way to it
    failed: bool,
    marks: Marks,
}

impl<'a> Def<'a> {
    fn new(
        at: [&'a str; 3],
        up: Option<usize>,
        raw: &'a Value,
        domain: &'a str,
        owner: usize,
    ) -> Def<'a> {
        Def {
            at,
            up,
            raw,
            domain,
            owner,
            reference: Ref::None,
            items: None,
            field: None,
            leaf: None,
            arrays: 0,
            failed: false,
            marks: Marks::default(),
        }
    }
}

/// A model during load. Its kind is None once a bad KIND_KEY is reported: that fits everywhere, so using the model
/// reports nothing more.
struct Node<'a> {
    name: String,
    fields: HashMap<&'a str, usize>,
    list: Vec<usize>,
    kind: Option<ModelKind>,
    marks: Marks,
}

/// A node of the resolution graph.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Vertex {
    Def(usize),
    Node(usize),
}

/// One frame of the explicit Tarjan stack: a node and how many of its edges it has followed.
struct Frame {
    node: Vertex,
    step: usize,
}

/// What a field starts from before its own settings: the type, model or field it names.
#[derive(Clone, Copy)]
enum BaseKind {
    Type(Kind, &'static Meta),
    Model(usize),
    Array,
    Link,
}

/// The rule of the setting a file writes as `key` on this type or list: `max` is max_length on text, max_items on a list.
fn named(kind: BaseKind, key: &str) -> Option<&'static ParamRule> {
    let taken = match kind {
        BaseKind::Type(_, meta) => meta.params,
        BaseKind::Array => match lookup("array") {
            Some(Kind::Shape(meta)) => meta.params,
            _ => &[],
        },
        _ => &[],
    };
    PARAM_RULES
        .iter()
        .find(|r| r.written == key && taken.contains(&r.name))
}

/// Whether a field of this kind takes the setting `key`, besides `nullable`. A link's settings are models-only,
/// like `items`.
fn allowed(kind: BaseKind, key: &str) -> bool {
    match kind {
        BaseKind::Type(..) => named(kind, key).is_some(),
        BaseKind::Array => key == "items" || named(kind, key).is_some(),
        BaseKind::Link => matches!(key, "to" | "many" | "one"),
        BaseKind::Model(_) => false,
    }
}

/// One load of a models file: the steps of dev/lib/models.mjs loadModels, in order.
#[derive(Default)]
struct Loader<'a> {
    problems: Vec<Located>,
    nodes: Vec<Node<'a>>,
    by_name: HashMap<String, usize>, // "domain:model" -> Node
    defs: Vec<Def<'a>>,              // the written fields first, then `items` defs as they're found
    written: usize,
    fields: Vec<Resolved>, // every field resolve built, `items` included
}

impl<'a> Loader<'a> {
    fn report(&mut self, segments: Vec<Seg>, code: &'static str, params: Map<String, Value>) {
        self.problems.push(locate(segments, code, params, None));
    }

    /// The def's segments then `extra`, built only for a problem, so a deep `items` chain stays linear.
    fn path(&self, d: usize, extra: &[Seg]) -> Vec<Seg> {
        let (mut d, mut tail) = (d, 0);
        while let Some(up) = self.defs[d].up {
            (d, tail) = (up, tail + 1);
        }
        let mut out: Vec<Seg> = self.defs[d].at.iter().map(|s| key(s)).collect();
        out.extend((0..tail).map(|_| key("items")));
        out.extend_from_slice(extra);
        out
    }

    fn marks(&mut self, v: Vertex) -> &mut Marks {
        match v {
            Vertex::Def(i) => &mut self.defs[i].marks,
            Vertex::Node(i) => &mut self.nodes[i].marks,
        }
    }

    /// Step 1. A badly named entry is reported and its content isn't examined.
    fn names(&mut self, data: &'a Map<String, Value>) {
        for (d, domain) in data {
            if d == "$schema" || d == DB_KEY {
                continue;
            }
            if !is_name(d) {
                self.report(vec![key(d)], "bad_name", Map::new());
                continue;
            }
            let Some(models) = domain.as_object() else {
                self.report(vec![key(d)], "not_object", Map::new());
                continue;
            };
            for (m, fields) in models {
                if !is_name(m) {
                    self.report(vec![key(d), key(m)], "bad_name", Map::new());
                    continue;
                }
                if m == LINK_KEYWORD {
                    self.report(vec![key(d), key(m)], "reserved", Map::new());
                    continue;
                }
                if lookup(m).is_some() {
                    self.report(vec![key(d), key(m)], "type_name", Map::new());
                    continue;
                }
                let Some(fields) = fields.as_object() else {
                    self.report(vec![key(d), key(m)], "not_object", Map::new());
                    continue;
                };
                let mut node = Node {
                    name: format!("{d}:{m}"),
                    fields: HashMap::with_capacity(fields.len()),
                    list: Vec::with_capacity(fields.len()),
                    kind: Some(ModelKind::Table),
                    marks: Marks::default(),
                };
                for (f, raw) in fields {
                    if f == DB_KEY {
                        continue;
                    }
                    if f == KIND_KEY {
                        node.kind = raw.as_str().and_then(ModelKind::from_name);
                        if node.kind.is_none() {
                            let at = vec![key(d), key(m), key(f)];
                            self.report(at, "bad_setting", Map::new());
                        }
                        continue;
                    }
                    if !is_name(f) {
                        self.report(vec![key(d), key(m), key(f)], "bad_name", Map::new());
                        continue;
                    }
                    if f == ID_FIELD {
                        self.report(vec![key(d), key(m), key(f)], "reserved", Map::new());
                        continue;
                    }
                    let def = self.defs.len();
                    self.defs.push(Def::new(
                        [d.as_str(), m.as_str(), f.as_str()],
                        None,
                        raw,
                        d.as_str(),
                        self.nodes.len(),
                    ));
                    node.fields.insert(f.as_str(), def);
                    node.list.push(def);
                }
                self.by_name.insert(node.name.clone(), self.nodes.len());
                self.nodes.push(node);
            }
        }
        self.written = self.defs.len();
    }

    /// Step 2: a reference, read once in the domain where it's written. Sets its Ref, or reports and leaves it None.
    fn parse(&mut self, d: usize) {
        let raw = self.defs[d].raw;
        let written = match raw {
            Value::String(s) => s.as_str(),
            Value::Object(o) => match o.get("type") {
                Some(Value::String(t)) => t.as_str(),
                _ => {
                    let setting = params([("setting", "type".into())]);
                    return self.report(self.path(d, &[]), "missing_setting", setting);
                }
            },
            _ => return self.report(self.path(d, &[]), "bad_setting", Map::new()),
        };
        if written == LINK_KEYWORD {
            self.defs[d].reference = Ref::Link;
            return;
        }
        let Some((domain, name, field)) = parse_ref(written) else {
            return self.report(self.path(d, &[]), "unresolved", Map::new());
        };
        let home = format!("{}:{name}", domain.unwrap_or(self.defs[d].domain));
        let node = self.by_name.get(&home).copied();
        let reference = if let Some(field) = field {
            match node.and_then(|n| self.nodes[n].fields.get(field).copied()) {
                Some(target) => Ref::Field(target),
                None => return self.report(self.path(d, &[]), "unresolved", Map::new()),
            }
        } else if let (None, Some(kind)) = (domain, lookup(name)) {
            Ref::Type(kind, meta_of(kind))
        } else if let Some(n) = node {
            Ref::Model(n)
        } else if let (None, Some(m)) = (domain, get(name)) {
            let canonical = params([("canonical", m.name.into())]);
            return self.report(self.path(d, &[]), "alias", canonical);
        } else {
            return self.report(self.path(d, &[]), "unresolved", Map::new());
        };
        self.defs[d].reference = reference;
    }

    fn takes_items(&self, v: usize) -> bool {
        let d = &self.defs[v];
        if !d.raw.as_object().is_some_and(|o| o.contains_key("items")) {
            return false;
        }
        match d.reference {
            Ref::Type(_, meta) => meta.name == "array",
            Ref::Field(t) => {
                let t = &self.defs[t];
                let array = |f: usize| matches!(self.fields[f].kind, FieldKind::Array { .. });
                t.marks.done && !t.failed && t.field.is_some_and(array)
            }
            _ => false,
        }
    }

    /// The next node the frame's node points to, or None once it has no more.
    fn successor(&mut self, frame: &mut Frame) -> Option<Vertex> {
        match frame.node {
            Vertex::Node(n) => {
                let next = self.nodes[n].list.get(frame.step).copied()?;
                frame.step += 1;
                Some(Vertex::Def(next))
            }
            Vertex::Def(v) => {
                while frame.step < 2 {
                    let step = frame.step;
                    frame.step += 1;
                    if step == 0 {
                        match self.defs[v].reference {
                            Ref::Model(n) => return Some(Vertex::Node(n)),
                            Ref::Field(t) => return Some(Vertex::Def(t)),
                            _ => {}
                        }
                    }
                    if step == 1 && self.takes_items(v) {
                        let Def {
                            raw, domain, owner, ..
                        } = self.defs[v];
                        let items = self.defs.len();
                        self.defs
                            .push(Def::new([""; 3], Some(v), &raw["items"], domain, owner));
                        self.defs[v].items = Some(items);
                        self.parse(items);
                        return Some(Vertex::Def(items));
                    }
                }
                None
            }
        }
    }

    fn enter(
        &mut self,
        v: Vertex,
        counter: &mut usize,
        stack: &mut Vec<Vertex>,
        calls: &mut Vec<Frame>,
    ) {
        *counter += 1;
        let m = self.marks(v);
        (m.index, m.low, m.on_stack) = (*counter, *counter, true);
        stack.push(v);
        calls.push(Frame { node: v, step: 0 });
    }

    /// Step 3, resolution and cycles in one pass: Tarjan's strongly connected components over written fields and
    /// models, with an explicit stack. Edges: a model reference -> that model; a model -> its fields; a field
    /// reference -> the field it copies; an array field -> its `items`. A link is no edge: its value is an id, not
    /// the target's contents. A field's settings, `items` included, are read only once its type resolves, so
    /// `items` is an edge only when the resolved type is an array. Components finish dependencies-first, so each
    /// field resolves exactly once, after what it copies.
    fn resolve_all(&mut self) {
        let mut counter = 0;
        let mut stack: Vec<Vertex> = Vec::new();
        let mut calls: Vec<Frame> = Vec::new();
        for root in 0..self.written {
            if self.defs[root].marks.index != 0 {
                continue;
            }
            self.enter(Vertex::Def(root), &mut counter, &mut stack, &mut calls);
            while let Some(frame) = calls.last_mut() {
                let v = frame.node;
                if let Some(w) = self.successor(frame) {
                    let wm = *self.marks(w);
                    if wm.index == 0 {
                        self.enter(w, &mut counter, &mut stack, &mut calls);
                    } else if wm.on_stack {
                        let vm = self.marks(v);
                        vm.low = vm.low.min(wm.index);
                        vm.self_loop |= w == v;
                    }
                    continue;
                }
                calls.pop();
                let vm = *self.marks(v);
                if let Some(up) = calls.last() {
                    let um = self.marks(up.node);
                    um.low = um.low.min(vm.low);
                }
                if vm.low != vm.index {
                    continue;
                }
                let start = stack
                    .iter()
                    .rposition(|&u| u == v)
                    .expect("v is on the stack");
                let component = stack.split_off(start);
                for &u in &component {
                    let m = self.marks(u);
                    (m.on_stack, m.done) = (false, true);
                }
                if component.len() > 1 || vm.self_loop {
                    // A cycle: every field on it fails; the problem is reported at each reference on it.
                    for &u in &component {
                        if let Vertex::Def(d) = u {
                            self.defs[d].failed = true;
                            if !matches!(self.defs[d].reference, Ref::Type(..)) {
                                self.report(self.path(d, &[]), "cycle", Map::new());
                            }
                        }
                    }
                } else if let Vertex::Def(d) = v {
                    self.resolve(d);
                }
            }
        }
    }

    /// Builds the def's field from its resolved type plus the settings written next to it, or marks it failed.
    fn resolve(&mut self, v: usize) {
        let (reference, raw) = (self.defs[v].reference, self.defs[v].raw);
        // What the field starts from: its kind, settings (for a type), nullable, items, and a link's to, many, one.
        let no_link = (None, false, false);
        let (kind, base_settings, base_nullable, base_items, base_link) = match reference {
            Ref::None => {
                self.defs[v].failed = true;
                return;
            }
            Ref::Field(t) => match self.defs[t].field {
                Some(f) if !self.defs[t].failed => {
                    let f = &self.fields[f];
                    match &f.kind {
                        FieldKind::Type {
                            kind,
                            meta,
                            settings,
                        } => (
                            BaseKind::Type(*kind, meta),
                            Some(settings.clone()),
                            f.nullable,
                            None,
                            no_link,
                        ),
                        &FieldKind::Model(n) => {
                            (BaseKind::Model(n), None, f.nullable, None, no_link)
                        }
                        FieldKind::Array { items, settings } => (
                            BaseKind::Array,
                            Some(settings.clone()),
                            f.nullable,
                            Some(*items),
                            no_link,
                        ),
                        FieldKind::Link { to, many, one } => (
                            BaseKind::Link,
                            None,
                            f.nullable,
                            None,
                            (Some(to.clone()), *many, *one),
                        ),
                    }
                }
                _ => {
                    self.defs[v].failed = true;
                    return;
                }
            },
            Ref::Link => (BaseKind::Link, None, false, None, no_link),
            Ref::Model(n) => (BaseKind::Model(n), None, false, None, no_link),
            Ref::Type(_, meta) if meta.name == "array" => {
                (BaseKind::Array, Some(Vec::new()), false, None, no_link)
            }
            Ref::Type(kind, meta) => (
                BaseKind::Type(kind, meta),
                Some(Vec::new()),
                false,
                None,
                no_link,
            ),
        };
        let link = matches!(kind, BaseKind::Link);
        // A list of links is `many: true`, never an array of links.
        if link && self.defs[v].up.is_some() {
            self.report(self.path(v, &[]), "misplaced", Map::new());
            self.defs[v].failed = true;
            return;
        }
        let type_kind = match kind {
            BaseKind::Type(kind, _) => Some(kind),
            _ => None,
        };
        let empty = Map::new();
        let written = raw.as_object().unwrap_or(&empty);
        let mut settings = base_settings.clone();
        let (mut nullable, mut items) = (base_nullable, base_items);
        let (mut to, mut many, mut one) = base_link;
        let mut failed = false;
        let before = self.problems.len();
        // What this field uses directly: the model it embeds, or the one whose field it copies. What a copy embeds
        // was checked at its source, and a chain of copies out of a virtual model fails where it leaves it.
        let used = match reference {
            Ref::Model(n) => self.nodes[n].kind,
            Ref::Field(t) => self.nodes[self.defs[t].owner].kind,
            _ => None,
        };
        let owner = self.nodes[self.defs[v].owner].kind;
        let stored = matches!(owner, Some(ModelKind::Table | ModelKind::Embedded));
        if stored && used == Some(ModelKind::Virtual) {
            self.report(self.path(v, &[]), "virtual_stored", Map::new());
        } else if matches!(reference, Ref::Model(_)) && used == Some(ModelKind::Table) {
            // Only an embedded model goes inside another (DDD's aggregate rule), or a virtual one inside a virtual one.
            self.report(self.path(v, &[]), "not_embedded", Map::new());
        }
        let top = self.defs[v].up.is_none();
        for k in written.keys() {
            let k = k.as_str();
            if k == "type" || (k == DB_KEY && top) {
                continue;
            }
            if k == "nullable" {
                if let Some(Setting::Bool(b)) = self.check_setting(None, v, k, rule(k)) {
                    nullable = b;
                }
            } else if !allowed(kind, k) {
                self.report(self.path(v, &[key(k)]), "unknown_setting", Map::new());
            } else if k == "items" {
                let own = &self.defs[self.defs[v]
                    .items
                    .expect("an array's written items are visited")];
                if own.failed {
                    failed = true;
                } else {
                    items = own.field;
                }
            } else if k == "to" {
                if let Some(target) = self.link_target(v) {
                    to = Some(target);
                }
            } else if link {
                match written[k].as_bool() {
                    None => self.report(self.path(v, &[key(k)]), "bad_setting", Map::new()),
                    Some(flag) if k == "many" => many = flag,
                    Some(flag) => one = flag,
                }
            } else {
                let rule = named(kind, k).expect("an allowed setting");
                let name = rule.name;
                let Some(value) = self.check_setting(type_kind, v, k, rule) else {
                    continue;
                };
                let list = settings
                    .as_mut()
                    .expect("only a type or a list takes these");
                // A copy that writes `gt` leaves out the `gte` it would have copied, and so on.
                if let Some(twin) = twin(name).filter(|t| !written.contains_key(*t)) {
                    list.retain(|(n, _)| *n != twin);
                }
                match list.iter_mut().find(|(n, _)| *n == name) {
                    Some(slot) => slot.1 = value,
                    None => list.push((name, value)),
                }
            }
        }
        // A written setting counts as present even when its value was refused, so it isn't also reported missing.
        let has = |key: &str| {
            written.contains_key(key)
                || base_settings
                    .as_ref()
                    .is_some_and(|s| s.iter().any(|(n, _)| *n == key))
        };
        if matches!(kind, BaseKind::Array) && items.is_none() && !has("items") {
            let setting = params([("setting", "items".into())]);
            self.report(self.path(v, &[]), "missing_setting", setting);
        }
        if matches!(kind, BaseKind::Type(_, meta) if meta.name == "enum") && !has("values") {
            let setting = params([("setting", "values".into())]);
            self.report(self.path(v, &[]), "missing_setting", setting);
        }
        if allowed(kind, "scale") && has("scale") && !has("precision") {
            let setting = params([("setting", "precision".into())]);
            self.report(self.path(v, &[key("scale")]), "missing_setting", setting);
        }
        if link && to.is_none() && !has("to") {
            let setting = params([("setting", "to".into())]);
            self.report(self.path(v, &[]), "missing_setting", setting);
        }
        // Judged on the result, and reported on whichever of the two is written here (`one` if both are).
        if many && one {
            let (at, other) = if written.contains_key("one") {
                ("one", "many")
            } else {
                ("many", "one")
            };
            let setting = params([("setting", other.into())]);
            self.report(self.path(v, &[key(at)]), "conflicting_setting", setting);
        }
        for (open, closed) in SIDES {
            let both = written.contains_key(open) && written.contains_key(closed);
            if both && allowed(kind, open) {
                let setting = params([("setting", open.into())]);
                self.report(self.path(v, &[key(closed)]), "conflicting_setting", setting);
            }
        }
        // Judged on the result too, and only once each setting is right by itself.
        if !failed && self.problems.len() == before {
            let settings = settings.as_deref().unwrap_or_default();
            for (fewest, most) in COUNTS {
                if let (Some(Setting::Int(a)), Some(Setting::Int(b))) =
                    (setting(settings, fewest), setting(settings, most))
                {
                    if a > b {
                        let at = ["max", "min"]
                            .into_iter()
                            .find(|k| written.contains_key(*k));
                        let at = at.expect("one of the two is written here");
                        self.report(self.path(v, &[key(at)]), "bad_setting", Map::new());
                    }
                }
            }
            // A limit no value can meet: on whichever setting written here makes it so.
            let wrong = type_kind.map_or_else(Vec::new, |kind| bad_limits(kind, settings));
            for names in wrong {
                let at = names.into_iter().find(|k| written.contains_key(*k));
                let at = at.expect("a setting written here makes the limit wrong");
                self.report(self.path(v, &[key(at)]), "bad_setting", Map::new());
            }
        }
        if failed || self.problems.len() > before {
            self.defs[v].failed = true;
            return;
        }
        let field = match kind {
            BaseKind::Type(kind, meta) => FieldKind::Type {
                kind,
                meta,
                settings: settings.expect("a type has settings"),
            },
            BaseKind::Model(n) => FieldKind::Model(n),
            BaseKind::Array => FieldKind::Array {
                items: items.expect("an array has items"),
                settings: settings.expect("an array has settings"),
            },
            BaseKind::Link => FieldKind::Link {
                to: to.expect("a link has a target"),
                many,
                one,
            },
        };
        self.defs[v].field = Some(self.fields.len());
        self.fields.push(Resolved::new(field, nullable));
        // The model this field nests, through any `items` (an edge of the nesting graph), and how many `items`
        // levels lie on the way: each counts toward the depth limit like a model.
        let own_items = self.defs[v].items;
        let from = match (reference, kind) {
            (Ref::Model(_), _) => None,
            (_, BaseKind::Array) if items != base_items => own_items,
            (Ref::Field(t), _) => Some(t),
            _ => None,
        };
        self.defs[v].leaf = match reference {
            Ref::Model(n) => Some(n),
            _ => from.and_then(|f| self.defs[f].leaf),
        };
        self.defs[v].arrays = match from {
            None => 0,
            Some(f) if Some(f) == own_items => 1 + self.defs[f].arrays,
            Some(f) => self.defs[f].arrays,
        };
    }

    /// The full name of the table the def's written `to` names, resolved in the domain where it's written, or
    /// None once reported. A field part is `not_table` whether or not that field exists.
    fn link_target(&mut self, v: usize) -> Option<String> {
        let d = &self.defs[v];
        let code = match d.raw["to"].as_str() {
            None => "bad_setting",
            Some(s) => match parse_ref(s) {
                None => "unresolved",
                Some((domain, name, field)) => {
                    let home = format!("{}:{name}", domain.unwrap_or(d.domain));
                    let target = self.by_name.get(&home).copied();
                    let kind = target.map(|n| self.nodes[n].kind);
                    if field.is_none() && matches!(kind, Some(Some(ModelKind::Table) | None)) {
                        return Some(home);
                    }
                    let is_type = domain.is_none() && lookup(name).is_some();
                    if field.is_some() || target.is_some() || is_type {
                        "not_table"
                    } else {
                        "unresolved"
                    }
                }
            },
        };
        self.report(self.path(v, &[key("to")]), code, Map::new());
        None
    }

    /// Checks the value the def's key `k` holds against the setting's rule: the value to keep (a list is copied, so
    /// the loaded models never alias the caller's data), or None after reporting it.
    fn check_setting(
        &mut self,
        kind: Option<Kind>,
        v: usize,
        k: &str,
        rule: &ParamRule,
    ) -> Option<Setting> {
        let raw = self.defs[v].raw;
        let value = &raw[k];
        let accepted = match rule.kind {
            "value" => kind.and_then(|kind| limit_of(kind, value).map(Setting::Limit)),
            "boolean" => value.as_bool().map(Setting::Bool),
            "false" => (value == &Value::Bool(false)).then_some(Setting::Bool(false)),
            "integer" => model_int(value)
                .filter(|&n| {
                    rule.minimum.unwrap_or(i64::MIN) <= n && n <= rule.maximum.unwrap_or(i64::MAX)
                })
                .map(Setting::Int),
            "array" => {
                let min = rule.min_items.unwrap_or(0);
                if let Some(list) = value.as_array().filter(|l| l.len() >= min) {
                    // Entries must be strings, unique, already clean (the type's check returns each unchanged), and
                    // within max_item_bytes as UTF-8.
                    let kind = kind.expect("a list setting belongs to a type");
                    let mut seen: HashSet<&str> = HashSet::with_capacity(list.len());
                    let mut ok = true;
                    for (i, entry) in list.iter().enumerate() {
                        let clean = entry.as_str().filter(|s| {
                            check(kind, entry).as_ref() == Ok(entry)
                                && rule.max_item_bytes.map_or(true, |most| s.len() <= most)
                                && !seen.contains(s)
                        });
                        match clean {
                            Some(s) => {
                                seen.insert(s);
                            }
                            None => {
                                ok = false;
                                self.report(
                                    self.path(v, &[key(k), Seg::Index(i)]),
                                    "bad_setting",
                                    Map::new(),
                                );
                            }
                        }
                    }
                    let list: Vec<String> = list
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect();
                    let set = list.iter().cloned().collect();
                    return ok.then(|| Setting::List(Arc::new(Values { list, set })));
                }
                None
            }
            other => panic!("scalars: setting {k:?} has unknown kind {other:?}"),
        };
        if accepted.is_none() {
            self.report(self.path(v, &[key(k)]), "bad_setting", Map::new());
        }
        accepted
    }

    /// Step 4, nesting depth: the longest chain of levels, where each model and each `items` is one level (acyclic
    /// now: fields on cycles failed above). Post-order with an explicit stack. A model of plain fields has depth 1;
    /// a field adds its `items` levels plus the depth of the model it nests.
    fn depths(&mut self) {
        let count = self.nodes.len();
        let mut depth: Vec<Option<usize>> = vec![None; count];
        let field_depth = |d: &Def, depth: &[Option<usize>]| {
            d.arrays
                + d.leaf
                    .map_or(0, |l| depth[l].expect("the nested model is done"))
        };
        let mut open = vec![false; count];
        for start in 0..count {
            if depth[start].is_some() {
                continue;
            }
            let mut calls = vec![(start, 0, 1)]; // model, its next field, its depth so far
            open[start] = true;
            while let Some(&(model, i, d)) = calls.last() {
                let top = calls.len() - 1;
                if let Some(&def) = self.nodes[model].list.get(i) {
                    if let Some(leaf) = self.defs[def].leaf.filter(|&l| depth[l].is_none()) {
                        // Visit the nested model first, then come back to this field.
                        let name = &self.nodes[leaf].name;
                        assert!(
                            !open[leaf],
                            "scalars: model cycle through {name:?} survived resolution"
                        );
                        open[leaf] = true;
                        calls.push((leaf, 0, 1));
                        continue;
                    }
                    calls[top].1 += 1;
                    let def = &self.defs[def];
                    if !def.failed {
                        calls[top].2 = d.max(1 + field_depth(def, &depth));
                    }
                    continue;
                }
                open[model] = false;
                depth[model] = Some(d);
                calls.pop();
            }
        }
        // Reported once per too-deep chain: at the outermost too-deep model, on each field that makes it too deep.
        let depth: Vec<usize> = depth
            .into_iter()
            .map(|d| d.expect("every model is done"))
            .collect();
        let mut inner = vec![false; count];
        for m in (0..count).filter(|&m| depth[m] > MAX_DEPTH) {
            for &f in &self.nodes[m].list {
                if let Some(leaf) = self.defs[f].leaf.filter(|&l| depth[l] > MAX_DEPTH) {
                    inner[leaf] = true;
                }
            }
        }
        let mut deep = Vec::new();
        for m in (0..count).filter(|&m| depth[m] > MAX_DEPTH && !inner[m]) {
            for &f in &self.nodes[m].list {
                let def = &self.defs[f];
                if !def.failed && 1 + def.arrays + def.leaf.map_or(0, |l| depth[l]) > MAX_DEPTH {
                    deep.push(f);
                }
            }
        }
        for f in deep {
            let max = params([("max", MAX_DEPTH.into())]);
            self.report(self.path(f, &[]), "too_deep", max);
        }
    }
}

/// A location: a link to its parent, so a deep value costs nothing; the segments are built only for a problem.
struct Loc<'a> {
    up: Option<&'a Loc<'a>>,
    seg: At<'a>,
}

#[derive(Clone, Copy)]
enum At<'a> {
    Key(&'a str),
    Index(usize),
}

/// One validate or is_valid call. `first` stops the walk at the first problem.
struct Walker<'m> {
    arena: &'m Arena,
    problems: Vec<Located>,
    first: bool,
}

impl Model {
    /// The full "domain:model" name.
    pub fn name(&self) -> &str {
        &self.name
    }

    /// What the model is for: a table, embedded or virtual.
    pub fn kind(&self) -> ModelKind {
        self.arena.models[self.index].kind
    }

    /// Every field by name, resolved, in name order. A table's implicit `id` is one of them; an embedded model is
    /// named, not expanded.
    pub fn fields(&self) -> BTreeMap<String, Field> {
        self.arena.models[self.index]
            .entries
            .iter()
            .map(|(name, index)| (name.clone(), self.arena.public(*index)))
            .collect()
    }

    /// Checks a payload. Returns the cleaned payload (declared keys only, normalized values, an int field as an
    /// integer, a missing nullable key as null), or a ModelError listing every problem, sorted.
    pub fn validate(&self, payload: &Value) -> Result<Value, ModelError> {
        self.run(payload, false)
    }

    /// Checks a partial update (RFC 7396 JSON Merge Patch, top level) and returns only the keys sent, cleaned. A
    /// missing key is left alone, null clears the field (refused unless it's nullable), an unknown key is an error,
    /// and a value sent is checked whole, an embedded value included. Problems come back as from `validate`.
    pub fn patch(&self, payload: &Value) -> Result<Value, ModelError> {
        self.run(payload, true)
    }

    fn run(&self, payload: &Value, partial: bool) -> Result<Value, ModelError> {
        let mut w = Walker {
            arena: &self.arena,
            problems: Vec::new(),
            first: false,
        };
        let out = w.root(self.index, payload, partial);
        if w.problems.is_empty() {
            Ok(out)
        } else {
            Err(ModelError {
                problems: sorted(w.problems),
            })
        }
    }

    /// Whether `validate` would succeed. It stops at the first problem.
    pub fn is_valid(&self, payload: &Value) -> bool {
        let mut w = Walker {
            arena: &self.arena,
            problems: Vec::new(),
            first: true,
        };
        w.root(self.index, payload, false);
        w.problems.is_empty()
    }
}

impl<'m> Walker<'m> {
    fn report(
        &mut self,
        at: Option<&Loc<'_>>,
        code: &'static str,
        params: Map<String, Value>,
        message: Option<&str>,
    ) {
        let mut segments = Vec::new();
        let mut l = at;
        while let Some(here) = l {
            segments.push(match here.seg {
                At::Key(k) => key(k),
                At::Index(i) => Seg::Index(i),
            });
            l = here.up;
        }
        segments.reverse();
        self.problems.push(locate(segments, code, params, message));
    }

    fn stopped(&self) -> bool {
        self.first && !self.problems.is_empty()
    }

    fn root(&mut self, model: usize, payload: &Value, partial: bool) -> Value {
        match payload.as_object() {
            Some(obj) => self.model(model, obj, None, partial),
            None => {
                self.report(None, "not_object", Map::new(), None);
                Value::Null
            }
        }
    }

    /// The cleaned object of the model with this index; `partial` (a patch's top level) visits only the keys sent.
    /// Recursion follows the models, at most MAX_DEPTH levels, never the input.
    fn model(
        &mut self,
        model: usize,
        obj: &Map<String, Value>,
        at: Option<&Loc<'_>>,
        partial: bool,
    ) -> Value {
        let arena = self.arena;
        let body = &arena.models[model];
        let mut out = Map::new();
        let mut present = 0;
        for (name, f) in &body.entries {
            let value = obj.get(name);
            if partial && value.is_none() {
                continue;
            }
            present += usize::from(value.is_some());
            let here = Loc {
                up: at,
                seg: At::Key(name),
            };
            let clean = self.walk(&arena.fields[*f], value, Some(&here));
            if self.stopped() {
                return Value::Null;
            }
            out.insert(name.clone(), clean);
        }
        // Every key is a declared field unless the payload has more keys than the declared ones it holds.
        if present < obj.len() {
            for k in obj.keys().filter(|k| !body.fields.contains_key(*k)) {
                let here = Loc {
                    up: at,
                    seg: At::Key(k),
                };
                self.report(Some(&here), "unknown_field", Map::new(), None);
                if self.stopped() {
                    return Value::Null;
                }
            }
        }
        Value::Object(out)
    }

    /// The cleaned `v` (None when the key is missing) at location `at`.
    fn walk(&mut self, field: &'m Resolved, v: Option<&Value>, at: Option<&Loc<'_>>) -> Value {
        let v = match v {
            None | Some(Value::Null) => {
                if !field.nullable {
                    self.report(at, "required", Map::new(), None);
                }
                return Value::Null;
            }
            Some(v) => v,
        };
        match field.kind {
            FieldKind::Type { kind, meta, .. } => {
                let Some(out) = self.scalar(kind, meta, v, at, false) else {
                    return Value::Null;
                };
                self.limits(field, meta.name, &out, at);
                if let Some(s) = out.as_str() {
                    self.text_settings(field, meta.name, s, at);
                }
                out
            }
            // A link without `many` is checked exactly as a field of its id type.
            FieldKind::Link { many: false, .. } => {
                let (kind, meta) = self.arena.id_type;
                self.scalar(kind, meta, v, at, true).unwrap_or(Value::Null)
            }
            FieldKind::Link { many: true, .. } => self.ids(v, at),
            FieldKind::Model(model) => match v.as_object() {
                Some(obj) => self.model(model, obj, at, false),
                None => {
                    self.report(at, "not_object", Map::new(), None);
                    Value::Null
                }
            },
            FieldKind::Array { items, .. } => {
                let Some(list) = v.as_array() else {
                    self.report(at, "not_list", Map::new(), None);
                    return Value::Null;
                };
                self.limits(field, "array", v, at);
                if self.stopped() {
                    return Value::Null;
                }
                let arena = self.arena;
                let items = &arena.fields[items];
                let mut out = Vec::with_capacity(list.len());
                for (i, x) in list.iter().enumerate() {
                    let here = Loc {
                        up: at,
                        seg: At::Index(i),
                    };
                    out.push(self.walk(items, Some(x), Some(&here)));
                    if self.stopped() {
                        return Value::Null;
                    }
                }
                Value::Array(out)
            }
        }
    }

    /// The typed scalar's cleaned `v`, or None after reporting its failure: the reason is the code; a type-level
    /// too_long reads like the field's, with the type's limit as max. A link given something not a string (the
    /// record itself, say) is not_id.
    fn scalar(
        &mut self,
        kind: Kind,
        meta: &'static Meta,
        v: &Value,
        at: Option<&Loc<'_>>,
        link: bool,
    ) -> Option<Value> {
        match check(kind, v) {
            Ok(out) => Some(out),
            Err(Reason::WrongKind) if link => {
                let p = params([("type", meta.name.into())]);
                self.report(at, "not_id", p, None);
                None
            }
            Err(reason) => {
                let mut p = params([("type", meta.name.into())]);
                if let (Reason::TooLong, Kind::Text(t)) = (reason, kind) {
                    p.insert("max".to_owned(), t.max_len.into());
                }
                self.report(at, reason.as_str(), p, Some(meta.error));
                None
            }
        }
    }

    /// A `many` link's list of ids: each entry a leaf, never null, compared after cleaning so no id is listed
    /// twice.
    fn ids(&mut self, v: &Value, at: Option<&Loc<'_>>) -> Value {
        let Some(list) = v.as_array() else {
            self.report(at, "not_list", Map::new(), None);
            return Value::Null;
        };
        let (kind, meta) = self.arena.id_type;
        let mut seen: HashSet<String> = HashSet::with_capacity(list.len());
        let mut out = Vec::with_capacity(list.len());
        for (i, x) in list.iter().enumerate() {
            let here = Loc {
                up: at,
                seg: At::Index(i),
            };
            let clean = if x.is_null() {
                self.report(Some(&here), "required", Map::new(), None);
                Value::Null
            } else {
                let clean = self.scalar(kind, meta, x, Some(&here), true);
                if let Some(id) = clean.as_ref().and_then(Value::as_str) {
                    if !seen.insert(id.to_owned()) {
                        let p = params([("type", meta.name.into())]);
                        self.report(Some(&here), "duplicate", p, None);
                    }
                }
                clean.unwrap_or(Value::Null)
            };
            if self.stopped() {
                return Value::Null;
            }
            out.push(clean);
        }
        Value::Array(out)
    }

    /// The limits checked on a cleaned value or a list, all of them.
    fn limits(&mut self, field: &Resolved, name: &str, v: &Value, at: Option<&Loc<'_>>) {
        for limit in field.limits.iter().filter(|l| !l.holds(field, v)) {
            let mut p = params([("type", name.into())]);
            // `blank` has no limit to name.
            if limit.name != "blank" {
                p.insert("limit".into(), limit.at.clone());
            }
            self.report(at, limit.name, p, None);
        }
    }

    /// The other settings checked on cleaned text: values, then precision.
    fn text_settings(&mut self, field: &Resolved, name: &str, s: &str, at: Option<&Loc<'_>>) {
        if let Some(values) = field.values.as_ref().filter(|v| !v.set.contains(s)) {
            let list = params([
                ("type", name.into()),
                ("values", values.list.clone().into()),
            ]);
            self.report(at, "not_allowed", list, None);
        }
        if let Some(precision) = field
            .precision
            .filter(|&p| !fits_numeric(s, p, field.scale))
        {
            let digits = params([
                ("type", name.into()),
                ("precision", precision.into()),
                ("scale", field.scale.into()),
            ]);
            self.report(at, "too_many_digits", digits, None);
        }
    }
}

/// Rejects exactly what Postgres numeric(p, s) refuses, in one pass over the cleaned text `t`
/// (`-?[0-9]+(\.[0-9]+)?`): R = round(|value| * 10^s), half away from zero, must have at most p digits.
fn fits_numeric(t: &str, p: i64, s: i64) -> bool {
    let b = t.as_bytes();
    let start = usize::from(b.first() == Some(&b'-'));
    let dot = b[start..]
        .iter()
        .position(|&c| c == b'.')
        .map(|i| i + start);
    let int_len = dot.unwrap_or(b.len()) - start;
    let n = b.len() - start - usize::from(dot.is_some()); // digits, the point left out
    let digit = |i: usize| b[start + i + usize::from(dot.is_some() && i >= int_len)] - b'0';
    // Digits of the value R keeps (load bounds s to +-1000, so this can't overflow).
    let Ok(k) = usize::try_from(int_len as i64 + s) else {
        return true; // rounds to 0
    };
    let z = (0..n).find(|&i| digit(i) != 0).unwrap_or(n); // the first nonzero digit
    let kept = k.min(n);
    let width = if z < kept { k - z } else { 0 }; // digits of R before any carry (padding zeros count)
    let carry = k < n && digit(k) >= 5;
    let nines = k <= n && (z..kept).all(|i| digit(i) == 9); // padding zeros aren't 9s
    let width = width + usize::from(carry && nines);
    i64::try_from(width).is_ok_and(|w| w <= p)
}
