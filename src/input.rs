//! Turns words on a command line into a tool's input, and shows how to use it.
use crate::{program::text, util::{Res, parse}};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashMap};

/// "search" for "agent.search" when no other plugin has a search.
pub fn short_names(names: &[String], join: &str) -> HashMap<String, String> {
    let last = |n: &str| n.split_once('.').map_or(n, |s| s.1).to_string();
    names.iter().map(|n| (n.clone(), if names.iter().filter(|m| last(m) == last(n)).count() == 1 { last(n) } else { n.replacen('.', join, 1) })).collect()
}
pub fn names_of(tools: &[Value]) -> Vec<String> { tools.iter().map(|t| text(&t["name"])).collect() }

/// A tool by its whole or short name.
pub fn find_tool<'a>(tools: &'a [Value], name: &str) -> Option<&'a Value> {
    let names = short_names(&names_of(tools), ".");
    tools.iter().find(|t| t["name"] == name).or_else(|| tools.iter().find(|t| names[&text(&t["name"])] == name))
}

fn fields(t: &Value) -> Vec<(&String, &Value)> { t["input"]["properties"].as_object().into_iter().flatten().collect() }
fn needed(t: &Value, name: &str) -> bool { t["input"]["required"].as_array().is_some_and(|r| r.iter().any(|x| x == name)) }
fn kind(s: &Value) -> &str {
    let t = &s["type"];
    t.as_array().and_then(|a| a.iter().filter_map(Value::as_str).find(|x| *x != "null")).or(t.as_str()).unwrap_or(if s["enum"].is_array() { "string" } else { "any" })
}
/// The field that takes everything after `--`.
fn rest_of(t: &Value) -> Option<String> { fields(t).into_iter().rfind(|(_, s)| kind(s) == "array").map(|(n, _)| n.clone()) }

pub fn usage(t: &Value, name: &str) -> String {
    let rest = rest_of(t);
    let mut out = vec![name.to_string()];
    for (n, s) in fields(t) {
        if Some(n) == rest.as_ref() { continue }
        let flag = match kind(s) {
            "boolean" => format!("--{n}"),
            "object" => format!("--{n} KEY=VALUE"),
            _ if needed(t, n) => n.to_uppercase(),
            _ => format!("--{n} {}", n.to_uppercase()),
        };
        out.push(if needed(t, n) { flag } else { format!("[{flag}]") });
    }
    out.extend(rest.map(|r| format!("-- {}...", r.to_uppercase())));
    out.join(" ")
}

fn convert(name: &str, s: &Value, raw: &str) -> Res<Value> {
    match kind(s) {
        "string" => match s["enum"].as_array() {
            Some(of) if !of.iter().any(|x| x == raw) => Err(format!("{name} must be one of {}", of.iter().map(text).collect::<Vec<_>>().join(", "))),
            _ => Ok(raw.into()),
        },
        k @ ("integer" | "number") => {
            let whole = k == "integer";
            let wrong = || format!("{name} must be a{} number, not \"{raw}\"", if whole { " whole" } else { "" });
            if let Ok(n) = raw.trim().parse::<i64>() { return Ok(n.into()) }
            let n: f64 = raw.trim().parse().map_err(|_| wrong())?;
            if !n.is_finite() || (whole && n.fract() != 0.0) { return Err(wrong()) }
            Ok(if n.fract() == 0.0 && n.abs() < 9e15 { (n as i64).into() } else { n.into() })
        }
        "boolean" => raw.parse::<bool>().map(Value::from).map_err(|_| format!("{name} must be true or false")),
        k => parse(raw).or_else(|_| if k == "any" { Ok(raw.into()) } else { Err(format!("{name} must be JSON ({k})")) }),
    }
}

/// `--name` or `--name=value`.
fn option(w: &str) -> Option<(&str, Option<&str>)> {
    let w = w.strip_prefix("--")?;
    let (name, value) = w.split_once('=').map_or((w, None), |(n, v)| (n, Some(v)));
    (!name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')).then_some((name, value))
}
fn camel(name: &str) -> String {
    let mut out = String::new();
    let mut up = false;
    for c in name.chars() {
        if c == '-' { up = true; continue }
        if up && !c.is_ascii_lowercase() { out.push('-') }
        out.push(if up { c.to_ascii_uppercase() } else { c });
        up = false;
    }
    out
}

/// One word that is a JSON object is the whole input. Otherwise words fill the needed fields in order, then the others.
pub fn input_from(t: &Value, words: &[String]) -> Res<Value> {
    if let [one] = words && one.starts_with('{') && let Ok(v) = parse(one) { return Ok(v) }      // or it is code that starts with a brace
    let all = fields(t);
    let find = |n: &str| all.iter().find(|f| f.0 == n).map(|f| f.1);
    let how = || usage(t, &text(&t["name"]));
    let mut out = Map::new();
    let rest = rest_of(t);
    let cut = if rest.is_some() { words.iter().position(|w| w == "--") } else { None };
    let mut plain = vec![];
    let mut list = words[..cut.unwrap_or(words.len())].iter();
    while let Some(w) = list.next() {
        let Some((flag, value)) = option(w) else { plain.push(w); continue };
        let name = if find(flag).is_some() { flag.to_string() } else { camel(flag) };
        let s = find(&name).ok_or_else(|| format!("there is no --{flag}; use: {}", how()))?;
        if kind(s) == "boolean" && value.is_none() { out.insert(name, true.into()); continue }
        let raw = value.or_else(|| list.next().map(String::as_str)).ok_or_else(|| format!("--{name} needs a value"))?;
        match raw.split_once('=') {
            Some((k, v)) if kind(s) == "object" && !k.is_empty() && !raw.starts_with('{') => {
                if let Some(o) = out.entry(name).or_insert_with(|| json!({})).as_object_mut() { o.insert(k.into(), convert(k, s["properties"].get(k).unwrap_or(&s["additionalProperties"]), v)?); }
            }
            _ => { let v = convert(&name, s, raw)?; out.insert(name, v); }
        }
    }
    let mut order: Vec<_> = all.iter().filter(|(n, _)| !out.contains_key(*n) && Some(*n) != rest.as_ref()).collect();
    order.sort_by_key(|(n, _)| !needed(t, n));
    let mut order = order.into_iter();
    // One word of a list, as what the list holds. Text stays text when it can be more than one thing.
    let item = |r: &str, w: &String| { let s = find(r).map_or(&Value::Null, |s| &s["items"]); if kind(s) == "any" { Ok(w.as_str().into()) } else { convert(r, s, w) } };
    for w in plain {
        if let Some((n, s)) = order.next() { out.insert(n.to_string(), convert(n, s, w)?); continue }
        match &rest {
            Some(r) if cut.is_none() => if let Some(a) = out.entry(r.clone()).or_insert_with(|| json!([])).as_array_mut() { a.push(item(r, w)?) },
            _ => return Err(format!("\"{w}\" is one word too many (put quotes around text with spaces); use: {}", how())),
        }
    }
    if let (Some(r), Some(cut)) = (rest, cut) { let all = words[cut + 1..].iter().map(|w| item(&r, w)).collect::<Res<Vec<_>>>()?; out.insert(r, all.into()); }
    let missing: Vec<String> = t["input"]["required"].as_array().into_iter().flatten().map(text).filter(|n| !out.contains_key(n)).collect();
    if !missing.is_empty() { return Err(format!("{} {} missing; use: {}", missing.join(", "), if missing.len() > 1 { "are" } else { "is" }, how())) }
    Ok(out.into())
}

// ---- whether an input is what a tool asks for

/// The input as the tool gets it, or what is wrong with it. An empty value for something that may be left out counts as left out.
pub fn fits(tool: &Value, input: &Value) -> Res<Value> {
    let mut input = if input.is_null() { json!({}) } else { input.clone() };
    let mut wrong = vec![];
    look(&tool["input"], &mut input, "", &mut wrong);
    if wrong.is_empty() { return Ok(input) }
    let name = text(&tool["name"]);
    Err(format!("{name} was not called: {}. It takes: {}", wrong.join("; "), usage(tool, &name)))
}

/// Structured details for JSON-RPC `-32602 Invalid Params` errors.
pub fn schema_error_data(tool: &Value, input: &Value) -> Value {
    let obj = input.as_object();
    let props = tool["input"]["properties"].as_object();
    let missing: Vec<String> = tool["input"]["required"].as_array().into_iter().flatten().filter_map(Value::as_str)
        .filter(|k| obj.is_none_or(|o| !o.contains_key(*k))).map(String::from).collect();
    let unknown: Vec<String> = obj.into_iter().flatten().map(|(k, _)| k)
        .filter(|k| props.is_some_and(|p| !p.contains_key(*k))).cloned().collect();
    json!({
        "tool": text(&tool["name"]),
        "missingFields": missing,
        "unknownFields": unknown,
        "expectedSchema": tool["input"],
    })
}

fn shown(v: &Value) -> String {
    let all = v.to_string();
    all.char_indices().nth(60).map_or(all.clone(), |(i, _)| format!("{}...", &all[..i]))
}
fn is(v: &Value, kind: &str) -> bool {
    match kind {
        "string" => v.is_string(),
        "number" => v.is_number(),
        "integer" => v.as_f64().is_some_and(|n| n.fract() == 0.0),
        "boolean" => v.is_boolean(),
        "array" => v.is_array(),
        "object" => v.is_object(),
        "null" => v.is_null(),
        _ => true,
    }
}
fn a(kind: &str) -> &str {
    match kind { "string" => "a string", "number" => "a number", "integer" => "a whole number", "boolean" => "true or false", "array" => "a list", "object" => "an object", "null" => "null", k => k }
}
/// What a tool gave, as its `output` says it is, or what is wrong with it.
pub fn as_said(schema: &Value, v: &Value) -> Result<Value, String> {
    let (mut v, mut wrong) = (v.clone(), vec![]);
    look(schema, &mut v, "", &mut wrong);
    if wrong.is_empty() { Ok(v) } else { Err(wrong.join("; ").replace("the input must", "it must")) }
}
/// Looks only at what it knows of JSON Schema, so a schema that says more never refuses an input that is right.
fn look(schema: &Value, v: &mut Value, at: &str, wrong: &mut Vec<String>) {
    let name = if at.is_empty() { "the input" } else { at };
    let kinds: Vec<&str> = schema["type"].as_array().map_or_else(|| schema["type"].as_str().into_iter().collect(), |a| a.iter().filter_map(Value::as_str).collect());
    if !kinds.is_empty() && !kinds.iter().any(|k| is(v, k)) {
        return wrong.push(format!("{name} must be {}, not {}", kinds.iter().map(|k| a(k)).collect::<Vec<_>>().join(" or "), shown(v)))
    }
    if let Some(of) = schema["enum"].as_array() && !of.iter().any(|x| x == v || (x.is_number() && x.as_f64() == v.as_f64())) {
        return wrong.push(format!("{name} must be one of {}, not {}", of.iter().map(shown).collect::<Vec<_>>().join(", "), shown(v)))
    }
    for any in ["anyOf", "oneOf"] {
        let Some(of) = schema[any].as_array().filter(|o| !o.is_empty()) else { continue };
        let mut first = None;
        let fine = of.iter().find_map(|s| {
            let (mut v, mut w) = (v.clone(), vec![]);
            look(s, &mut v, at, &mut w);
            if w.is_empty() { Some(v) } else { first.get_or_insert(w); None }
        });
        match fine {
            Some(f) => *v = f,
            None => return wrong.push(format!("{name} must be one of the {} kinds it can be, not {} ({})", of.len(), shown(v), first.unwrap_or_default().join("; "))),
        }
    }
    if let Some(all) = v.as_array_mut() && schema["items"].is_object() {
        for (i, x) in all.iter_mut().enumerate() { look(&schema["items"], x, &format!("{name}[{i}]"), wrong) }
    }
    let Some(o) = v.as_object_mut() else { return };
    let path = |k: &str| if at.is_empty() { k.to_string() } else { format!("{at}.{k}") };
    let needed: Vec<&str> = schema["required"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
    for k in &needed { if !o.contains_key(*k) { wrong.push(format!("{} is missing", path(k))) } }
    let known = schema["properties"].as_object();
    o.retain(|k, x| {
        let Some(s) = known.and_then(|p| p.get(k)) else {
            if schema["patternProperties"].is_null() {
                if schema["additionalProperties"].is_object() { look(&schema["additionalProperties"], x, &path(k), wrong) }
                else if schema["additionalProperties"] == Value::Bool(false) { wrong.push(format!("{} is not allowed", path(k))) }
            }
            return true
        };
        let mut w = vec![];
        look(s, x, &path(k), &mut w);
        if !w.is_empty() && x.is_null() && !needed.contains(&k.as_str()) { return false }
        wrong.append(&mut w);
        true
    });
}

/// What a `.env` file says, or the number of the first line that is wrong. As others read it: `export` and comments may be there,
/// a value in quotes can go over several lines, and in double quotes \\n is a new line.
pub fn dotenv(text: &str) -> Result<BTreeMap<String, String>, usize> {
    let mut all = BTreeMap::new();
    let mut rest = text.strip_prefix('\u{feff}').unwrap_or(text);
    while !rest.is_empty() {
        let line = text[..text.len() - rest.len()].matches('\n').count() + 1;
        let (first, after) = rest.split_once('\n').unwrap_or((rest, ""));
        let l = first.trim();
        if l.is_empty() || l.starts_with('#') { rest = after; continue }
        let (name, value) = l.split_once('=').ok_or(line)?;
        let name = name.strip_prefix("export ").unwrap_or(name).trim();
        if name.is_empty() || name.starts_with(|c: char| c.is_ascii_digit()) || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') { return Err(line) }
        let value = value.trim();
        let Some(quote) = value.chars().next().filter(|c| "\"'`".contains(*c)) else {
            // A # begins a comment only after a space: a colour or a password can hold one.
            let raw = l.split_once('=').map_or("", |v| v.1);
            let end = raw.char_indices().find(|(i, c)| *c == '#' && raw[..*i].ends_with([' ', '\t'])).map_or(raw.len(), |c| c.0);
            all.insert(name.into(), raw[..end].trim().into());
            rest = after;
            continue
        };
        let open = first.find('=').and_then(|e| first[e..].find(quote).map(|q| e + q + 1)).ok_or(line)?;
        let (mut out, mut chars, mut end) = (String::new(), rest[open..].char_indices(), None);
        while let Some((i, c)) = chars.next() {
            if c == quote { end = Some(open + i + 1); break }
            if c != '\\' || quote != '"' { out.push(c); continue }
            match chars.next().map(|c| c.1) { Some('n') => out.push('\n'), Some('r') => out.push('\r'), Some('t') => out.push('\t'), Some(c @ ('"' | '\\')) => out.push(c), Some(c) => { out.push('\\'); out.push(c) } None => () }
        }
        let (tail, after) = { let r = &rest[end.ok_or(line)?..]; r.split_once('\n').unwrap_or((r, "")) };
        if !tail.trim().is_empty() && !tail.trim().starts_with('#') { return Err(line) }
        all.insert(name.into(), out);
        rest = after;
    }
    Ok(all)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_additional_properties_refuses_unknown_keys() {
        let schema = json!({ "type": "object", "properties": { "a": { "type": "string" } }, "additionalProperties": false });
        assert_eq!(as_said(&schema, &json!({ "a": "x" })), Ok(json!({ "a": "x" })));
        let why = as_said(&schema, &json!({ "a": "x", "b": 1 })).unwrap_err();
        assert!(why.contains("b is not allowed"), "{why}");
        let tool = json!({ "name": "t", "input": { "type": "object", "properties": { "inner": schema } } });
        let why = fits(&tool, &json!({ "inner": { "a": "x", "c": true } })).unwrap_err();
        assert!(why.contains("inner.c is not allowed"), "{why}");
    }

    #[test]
    fn additional_properties_schema_checks_extra_keys() {
        let schema = json!({ "type": "object", "properties": { "a": { "type": "string" } }, "additionalProperties": { "type": "number" } });
        assert_eq!(as_said(&schema, &json!({ "a": "x", "b": 2 })), Ok(json!({ "a": "x", "b": 2 })));
        let why = as_said(&schema, &json!({ "a": "x", "b": "two" })).unwrap_err();
        assert!(why.contains("b must be a number"), "{why}");
    }
}
