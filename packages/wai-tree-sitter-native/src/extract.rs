use regex::Regex;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::sync::OnceLock;
use tree_sitter::Node;

use crate::specs::{LanguageSpec, ExportedRule, ImportRule, ResolveName};

const MAX_SYMBOLS: usize = 5_000;
const MAX_EDGES_PER_FILE: usize = 10_000;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Span {
    pub start_line: u32,
    pub start_column: u32,
    pub end_line: u32,
    pub end_column: u32,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSymbol {
    pub key: String,
    pub kind: &'static str,
    pub name: String,
    pub qualified_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub container: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_symbol_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exported: Option<bool>,
    pub span: Span,
    pub identity_quality: &'static str,
    pub origin: &'static str,
    pub analysis_level: &'static str,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct EdgeFrom {
    pub file: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symbol_key: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct EdgeTo {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symbol_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub r#ref: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Evidence {
    pub file: String,
    pub line: u32,
    pub column: u32,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProviderEdge {
    pub relation: &'static str,
    pub from: EdgeFrom,
    pub to: EdgeTo,
    pub resolution: &'static str,
    pub origin: &'static str,
    pub analysis_level: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<serde_json::Value>,
    pub evidence: Evidence,
}

#[derive(Serialize)]
pub struct Diagnostic {
    pub severity: &'static str,
    pub message: &'static str,
}

#[derive(Serialize)]
pub struct GrammarInfo {
    pub id: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileResult {
    pub file: String,
    pub content_hash: String,
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub analysis_level: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<&'static str>,
    pub symbols: Vec<ProviderSymbol>,
    pub edges: Vec<ProviderEdge>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diagnostics: Option<Vec<Diagnostic>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grammar: Option<GrammarInfo>,
}

pub fn skipped_result(file: &str, content_hash: &str, reason: &str) -> FileResult {
    FileResult {
        file: file.to_string(),
        content_hash: content_hash.to_string(),
        status: "skipped",
        reason: Some(reason.to_string()),
        analysis_level: None,
        origin: None,
        symbols: Vec::new(),
        edges: Vec::new(),
        diagnostics: None,
        truncated: None,
        grammar: None,
    }
}

pub fn error_result(file: &str, content_hash: &str, reason: &str) -> FileResult {
    FileResult {
        file: file.to_string(),
        content_hash: content_hash.to_string(),
        status: "error",
        reason: Some(reason.to_string()),
        analysis_level: None,
        origin: None,
        symbols: Vec::new(),
        edges: Vec::new(),
        diagnostics: None,
        truncated: None,
        grammar: None,
    }
}

fn text<'a>(node: Node<'_>, source: &'a str) -> &'a str {
    source.get(node.byte_range()).unwrap_or("")
}

fn slice_utf16(value: &str, max: usize) -> String {
    let mut units = 0usize;
    let mut out = String::new();
    for ch in value.chars() {
        let next = ch.len_utf16();
        if units + next > max {
            break;
        }
        out.push(ch);
        units += next;
    }
    out
}

struct LineIndex {
    starts: Vec<usize>,
}

impl LineIndex {
    fn new(source: &str) -> Self {
        let mut starts = vec![0usize];
        for (i, b) in source.bytes().enumerate() {
            if b == 10 {
                starts.push(i + 1);
            }
        }
        Self { starts }
    }

    fn line_col(&self, source: &str, offset: usize) -> (u32, u32) {
        let off = offset.min(source.len());
        let line_index = match self.starts.binary_search(&off) {
            Ok(index) => index,
            Err(index) => index.saturating_sub(1),
        };
        let line_start = self.starts.get(line_index).copied().unwrap_or(0);
        let column = source
            .get(line_start..off)
            .map(|s| s.encode_utf16().count())
            .unwrap_or(off.saturating_sub(line_start)) as u32;
        (line_index as u32 + 1, column)
    }
}

fn span_of(node: Node<'_>, source: &str, lines: &LineIndex) -> Span {
    let (start_line, start_column) = lines.line_col(source, node.start_byte());
    let (end_line, end_column) = lines.line_col(source, node.end_byte());
    Span { start_line, start_column, end_line, end_column }
}

fn sha256_hex_prefix32(input: &str) -> String {
    let digest = Sha256::digest(input.as_bytes());
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex[..32].to_string()
}

fn stable_symbol_key(provider_id: &str, parts: &[serde_json::Value]) -> String {
    let prefix: String = provider_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(6)
        .collect::<String>()
        .to_ascii_lowercase();
    let mut values = Vec::with_capacity(parts.len() + 1);
    values.push(serde_json::Value::String(provider_id.to_string()));
    values.extend(parts.iter().cloned());
    let json = serde_json::to_string(&values).unwrap_or_default();
    format!("{prefix}_{}", sha256_hex_prefix32(&json))
}

fn string_part(value: impl Into<String>) -> serde_json::Value {
    serde_json::Value::String(value.into())
}

fn number_part(value: u32) -> serde_json::Value {
    serde_json::Value::Number(value.into())
}

fn contains(list: &[&str], value: &str) -> bool {
    list.iter().any(|item| *item == value)
}

fn symbol_kind_for(spec: &LanguageSpec, node_type: &str, container_kind: Option<&str>) -> Option<&'static str> {
    if contains(spec.method, node_type) {
        return Some("method");
    }
    if contains(spec.function, node_type) {
        return Some(if matches!(container_kind, Some("class") | Some("interface")) { "method" } else { "function" });
    }
    if contains(spec.class, node_type) {
        return Some("class");
    }
    if contains(spec.interface, node_type) {
        return Some("interface");
    }
    if contains(spec.r#struct, node_type) {
        return Some("class");
    }
    if contains(spec.r#enum, node_type) {
        return Some("enum");
    }
    if contains(spec.type_alias, node_type) {
        return Some("type");
    }
    if contains(spec.namespace, node_type) {
        return Some("namespace");
    }
    if contains(spec.field, node_type) || contains(spec.property, node_type) {
        return Some("property");
    }
    if contains(spec.variable, node_type) {
        return Some("variable");
    }
    None
}

static OBJC_METHOD_RE: OnceLock<Regex> = OnceLock::new();
static OBJC_DECL_RE: OnceLock<Regex> = OnceLock::new();
static PUBLIC_RE: OnceLock<Regex> = OnceLock::new();
static PUB_RE: OnceLock<Regex> = OnceLock::new();
static EXPORT_RE: OnceLock<Regex> = OnceLock::new();
static GO_EXPORT_RE: OnceLock<Regex> = OnceLock::new();
static BASH_IMPORT_RE: OnceLock<Regex> = OnceLock::new();
static RUBY_IMPORT_RE: OnceLock<Regex> = OnceLock::new();
static BASH_IS_IMPORT_RE: OnceLock<Regex> = OnceLock::new();
static RUBY_IS_IMPORT_RE: OnceLock<Regex> = OnceLock::new();
static INCLUDE_RE: OnceLock<Regex> = OnceLock::new();
static FROM_RE: OnceLock<Regex> = OnceLock::new();
static PY_FROM_RE: OnceLock<Regex> = OnceLock::new();
static IMPORT_START_RE: OnceLock<Regex> = OnceLock::new();
static IMPORT_KW_RE: OnceLock<Regex> = OnceLock::new();
static AS_SPLIT_RE: OnceLock<Regex> = OnceLock::new();
static BARE_IMPORT_RE: OnceLock<Regex> = OnceLock::new();
static USING_START_RE: OnceLock<Regex> = OnceLock::new();
static USING_ALIAS_RE: OnceLock<Regex> = OnceLock::new();
static USING_DIRECT_RE: OnceLock<Regex> = OnceLock::new();
static USE_START_RE: OnceLock<Regex> = OnceLock::new();
static USE_RE: OnceLock<Regex> = OnceLock::new();
static ANY_QUOTE_RE: OnceLock<Regex> = OnceLock::new();

fn re<'a>(slot: &'a OnceLock<Regex>, pattern: &str) -> &'a Regex {
    slot.get_or_init(|| Regex::new(pattern).expect("valid regex"))
}

fn first_named_child_of_type(node: Node<'_>, source: &str, types: &[&str]) -> Option<String> {
    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        if types.contains(&child.kind()) {
            return Some(text(child, source).trim().to_string());
        }
    }
    None
}

fn resolve_declarator(node: Node<'_>, source: &str, types: &[&str]) -> Option<String> {
    let mut declarator = node.child_by_field_name("declarator");
    for _ in 0..8 {
        let current = declarator?;
        if types.contains(&current.kind()) {
            return Some(text(current, source).trim().to_string());
        }
        declarator = current.child_by_field_name("declarator").or_else(|| current.child_by_field_name("name"));
    }
    None
}

fn resolve_name(spec: &LanguageSpec, node: Node<'_>, source: &str) -> Option<String> {
    let direct = node
        .child_by_field_name("name")
        .map(|child| text(child, source).trim().to_string())
        .filter(|name| !name.is_empty());
    match spec.resolve_name {
        ResolveName::None => direct,
        ResolveName::CDeclarator => direct.or_else(|| {
            resolve_declarator(
                node,
                source,
                &[
                    "identifier",
                    "field_identifier",
                    "type_identifier",
                    "qualified_identifier",
                    "operator_name",
                    "destructor_name",
                    "namespace_identifier",
                ],
            )
        }),
        ResolveName::KotlinSwift => direct.or_else(|| {
            first_named_child_of_type(node, source, &["type_identifier", "simple_identifier", "identifier"])
        }),
        ResolveName::Dart => direct.or_else(|| first_named_child_of_type(node, source, &["identifier"])),
        ResolveName::ObjC => {
            let node_text = text(node, source).trim();
            if let Some(captures) = re(&OBJC_METHOD_RE, r"^[+-]\s*\([^)]*\)\s*([A-Za-z_][A-Za-z0-9_]*)").captures(node_text) {
                if let Some(m) = captures.get(1) {
                    return Some(m.as_str().to_string());
                }
            }
            if let Some(captures) = re(&OBJC_DECL_RE, r"^@(?:interface|implementation)\s+([A-Za-z_][A-Za-z0-9_]*)").captures(node_text) {
                if let Some(m) = captures.get(1) {
                    return Some(m.as_str().to_string());
                }
            }
            direct.or_else(|| resolve_declarator(node, source, &["identifier", "field_identifier", "type_identifier"]))
        }
    }
}

fn is_exported(spec: &LanguageSpec, node_text: &str) -> Option<bool> {
    match spec.exported {
        ExportedRule::None => None,
        ExportedRule::PublicWord => Some(re(&PUBLIC_RE, r"\bpublic\b").is_match(node_text)),
        ExportedRule::PubWord => Some(re(&PUB_RE, r"\bpub\b").is_match(node_text)),
        ExportedRule::ExportPrefix => Some(re(&EXPORT_RE, r"^\s*export\b").is_match(node_text)),
        ExportedRule::GoCapital => {
            let captures = re(&GO_EXPORT_RE, r"\b(?:func|type)\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)").captures(node_text);
            let exported = captures
                .and_then(|c| c.get(1))
                .and_then(|m| m.as_str().chars().next())
                .map(|c| c.is_ascii_uppercase())
                .unwrap_or(false);
            Some(exported)
        }
    }
}

fn is_import_text(spec: &LanguageSpec, node_text: &str) -> bool {
    let trimmed = node_text.trim();
    match spec.import_rule {
        ImportRule::Generic => false,
        ImportRule::Bash => re(&BASH_IS_IMPORT_RE, r"^(?:source|\.)\s+").is_match(trimmed),
        ImportRule::Ruby => re(&RUBY_IS_IMPORT_RE, r"^(?:require|require_relative|load)\b").is_match(trimmed),
    }
}

fn generic_import_specifiers(text: &str) -> Vec<String> {
    let trimmed = text.trim();
    if let Some(captures) = re(&INCLUDE_RE, r#"^#\s*(?:include|import)\s*[<"]([^>"]+)[>"]"#).captures(trimmed) {
        if let Some(m) = captures.get(1) {
            return vec![m.as_str().to_string()];
        }
    }
    if let Some(captures) = re(&FROM_RE, r#"\bfrom\s+['"]([^'"]+)['"]"#).captures(trimmed) {
        if let Some(m) = captures.get(1) {
            return vec![m.as_str().to_string()];
        }
    }
    if let Some(captures) = re(&PY_FROM_RE, r"^from\s+([.A-Za-z0-9_]+)\s+import\b").captures(trimmed) {
        if let Some(m) = captures.get(1) {
            return vec![m.as_str().to_string()];
        }
    }
    if re(&IMPORT_START_RE, r"^import\b").is_match(trimmed) {
        let quoted: Vec<String> = re(&ANY_QUOTE_RE, r#"['"]([^'"]+)['"]"#)
            .captures_iter(trimmed)
            .filter_map(|c| c.get(1))
            .map(|m| m.as_str().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if !quoted.is_empty() {
            return quoted;
        }
        let rest = re(&IMPORT_KW_RE, r"^\s*import\b")
            .replace(trimmed, "")
            .trim_end_matches(|c: char| c == ';' || c.is_whitespace())
            .trim()
            .to_string();
        if rest.contains(',') {
            let mut names = Vec::new();
            for part in rest.split(',') {
                let piece = part.trim();
                let name = re(&AS_SPLIT_RE, r"\s+as\s+").split(piece).next().unwrap_or(piece).trim();
                if !name.is_empty() {
                    names.push(name.to_string());
                }
            }
            if !names.is_empty() {
                return names;
            }
        }
        if let Some(captures) = re(&BARE_IMPORT_RE, r"^(?:static\s+)?([A-Za-z_][A-Za-z0-9_.:*]*)").captures(&rest) {
            if let Some(m) = captures.get(1) {
                return vec![m.as_str().to_string()];
            }
        }
    }
    if re(&USING_START_RE, r"^using\b").is_match(trimmed) {
        if let Some(captures) = re(&USING_ALIAS_RE, r"^using\s+(?:alias\s*=\s*)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*([A-Za-z_][A-Za-z0-9_.]*)").captures(trimmed) {
            if let Some(m) = captures.get(2) {
                return vec![m.as_str().to_string()];
            }
        }
        if let Some(captures) = re(&USING_DIRECT_RE, r"^using\s+(?:static\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*;").captures(trimmed) {
            if let Some(m) = captures.get(1) {
                return vec![m.as_str().to_string()];
            }
        }
    }
    if re(&USE_START_RE, r"^use\b").is_match(trimmed) {
        if let Some(captures) = re(&USE_RE, r"^use\s+([^;]+);?").captures(trimmed) {
            if let Some(m) = captures.get(1) {
                let cleaned: String = m.as_str().chars().filter(|c| !c.is_whitespace()).collect();
                let cleaned = cleaned.strip_prefix("::").unwrap_or(&cleaned);
                if !cleaned.is_empty() {
                    return vec![cleaned.to_string()];
                }
            }
        }
    }
    if let Some(captures) = re(&ANY_QUOTE_RE, r#"['"]([^'"]+)['"]"#).captures(trimmed) {
        if let Some(m) = captures.get(1) {
            return vec![m.as_str().to_string()];
        }
    }
    Vec::new()
}

fn extract_import_specifiers(spec: &LanguageSpec, node_text: &str) -> Vec<String> {
    let trimmed = node_text.trim();
    match spec.import_rule {
        ImportRule::Bash => {
            if let Some(captures) = re(&BASH_IMPORT_RE, r#"^(?:source|\.)\s+['"]?([^\s'"]+)['"]?"#).captures(trimmed) {
                if let Some(m) = captures.get(1) {
                    return vec![m.as_str().to_string()];
                }
            }
        }
        ImportRule::Ruby => {
            if let Some(captures) = re(&RUBY_IMPORT_RE, r#"^(?:require|require_relative|load)[\s(]+['"]([^'"]+)['"]"#).captures(trimmed) {
                if let Some(m) = captures.get(1) {
                    return vec![m.as_str().to_string()];
                }
            }
        }
        ImportRule::Generic => {}
    }
    generic_import_specifiers(trimmed)
}

fn extract_call_target(node: Node<'_>, source: &str) -> Option<(String, bool)> {
    let object = node.child_by_field_name("object");
    let name_field = node.child_by_field_name("name");
    let raw = match (object, name_field) {
        (Some(obj), Some(name)) => format!("{}.{}", text(obj, source).trim(), text(name, source).trim()),
        _ => {
            let callee = node
                .child_by_field_name("function")
                .or_else(|| node.child_by_field_name("callee"))
                .or_else(|| node.child_by_field_name("name"))
                .or_else(|| node.child_by_field_name("method"))
                .or_else(|| {
                    let mut cursor = node.walk();
                    node.named_children(&mut cursor).next()
                })?;
            text(callee, source).trim().to_string()
        }
    };
    if raw.is_empty() {
        return None;
    }
    let qualified = raw.contains('.') || raw.contains(':') || raw.contains("->");
    let last = raw
        .split(|c| c == '.' || c == '(' || c == ':')
        .filter(|part| !part.is_empty())
        .last()
        .unwrap_or(&raw);
    let cleaned: String = last
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '$' || (*c as u32) >= 0x80)
        .collect();
    let cleaned = slice_utf16(&cleaned, 512);
    if cleaned.is_empty() {
        return None;
    }
    let name = if qualified {
        raw.split_whitespace().collect::<Vec<_>>().join(" ")
    } else {
        cleaned
    };
    Some((slice_utf16(&name, 512), qualified))
}

pub fn extract_file(
    spec: &LanguageSpec,
    file: &str,
    content_hash: &str,
    grammar_version: Option<String>,
    root: Node<'_>,
    source: &str,
) -> FileResult {
    let lines = LineIndex::new(source);
    let mut symbols: Vec<ProviderSymbol> = Vec::new();
    let module_key = stable_symbol_key(spec.id, &[string_part("module"), string_part(file)]);
    let basename = file.rsplit('/').next().unwrap_or(file).to_string();
    symbols.push(ProviderSymbol {
        key: module_key.clone(),
        kind: "module",
        name: basename,
        qualified_name: file.to_string(),
        container: None,
        parent_symbol_key: None,
        exported: None,
        span: span_of(root, source, &lines),
        identity_quality: "syntax-location-v1",
        origin: "ast",
        analysis_level: "syntax",
    });
    let mut edges: Vec<ProviderEdge> = Vec::new();
    let mut seen_keys: HashSet<String> = HashSet::new();
    let mut parse_error = root.has_error();

    fn walk(
        spec: &LanguageSpec,
        file: &str,
        module_key: &str,
        source: &str,
        lines: &LineIndex,
        node: Node<'_>,
        container: Option<&ProviderSymbol>,
        symbols: &mut Vec<ProviderSymbol>,
        edges: &mut Vec<ProviderEdge>,
        seen_keys: &mut HashSet<String>,
        parse_error: &mut bool,
    ) {
        if node.is_missing() || node.is_error() || node.kind() == "ERROR" {
            *parse_error = true;
            return;
        }
        if node.kind() == "MISSING" {
            *parse_error = true;
            return;
        }
        let kind = symbol_kind_for(spec, node.kind(), container.map(|c| c.kind));
        let mut next_container: Option<ProviderSymbol> = None;
        if let Some(kind) = kind {
            if symbols.len() < MAX_SYMBOLS {
                if let Some(name) = resolve_name(spec, node, source).filter(|name| !name.is_empty()) {
                    let qualified_name = match container {
                        Some(parent) => format!("{}.{}", parent.qualified_name, name),
                        None => name.clone(),
                    };
                    let span = span_of(node, source, lines);
                    let key = stable_symbol_key(
                        spec.id,
                        &[
                            string_part(file),
                            string_part(kind),
                            string_part(qualified_name.clone()),
                            number_part(span.start_line),
                            number_part(span.start_column),
                        ],
                    );
                    if seen_keys.insert(key.clone()) {
                        let node_text = text(node, source);
                        let exported = is_exported(spec, node_text);
                        let symbol = ProviderSymbol {
                            key,
                            kind,
                            name: slice_utf16(&name, 512),
                            qualified_name: slice_utf16(&qualified_name, 1024),
                            container: container.map(|parent| slice_utf16(&parent.qualified_name, 512)),
                            parent_symbol_key: container.map(|parent| parent.key.clone()),
                            exported,
                            span,
                            identity_quality: "syntax-location-v1",
                            origin: "ast",
                            analysis_level: "syntax",
                        };
                        next_container = Some(symbol.clone());
                        symbols.push(symbol);
                    }
                }
            }
        }
        let container_ref = next_container.as_ref().or(container);
        let node_text = text(node, source);
        let is_import_node = contains(spec.import, node.kind())
            || (contains(spec.call, node.kind()) && is_import_text(spec, node_text));
        if is_import_node && edges.len() < MAX_EDGES_PER_FILE {
            let (line, column) = lines.line_col(source, node.start_byte());
            for specifier in extract_import_specifiers(spec, node_text) {
                if specifier.is_empty() || edges.len() >= MAX_EDGES_PER_FILE {
                    continue;
                }
                edges.push(ProviderEdge {
                    relation: "imports",
                    from: EdgeFrom { file: file.to_string(), symbol_key: Some(module_key.to_string()) },
                    to: EdgeTo { file: None, symbol_key: None, r#ref: Some(slice_utf16(&specifier, 512)) },
                    resolution: "unresolved",
                    origin: "ast",
                    analysis_level: "syntax",
                    metadata: None,
                    evidence: Evidence { file: file.to_string(), line, column },
                });
            }
        }
        if contains(spec.call, node.kind()) && !is_import_node && edges.len() < MAX_EDGES_PER_FILE {
            if let Some((name, qualified)) = extract_call_target(node, source) {
                let (line, column) = lines.line_col(source, node.start_byte());
                edges.push(ProviderEdge {
                    relation: "calls",
                    from: EdgeFrom {
                        file: file.to_string(),
                        symbol_key: Some(container_ref.map(|c| c.key.clone()).unwrap_or_else(|| module_key.to_string())),
                    },
                    to: EdgeTo { file: None, symbol_key: None, r#ref: Some(name) },
                    resolution: "unresolved",
                    origin: "ast",
                    analysis_level: "syntax",
                    metadata: if qualified {
                        Some(serde_json::json!({ "qualifiedCallee": true }))
                    } else {
                        None
                    },
                    evidence: Evidence { file: file.to_string(), line, column },
                });
            }
        }
        if contains(spec.instantiate, node.kind()) && !is_import_node && edges.len() < MAX_EDGES_PER_FILE {
            if let Some((name, qualified)) = extract_call_target(node, source) {
                let (line, column) = lines.line_col(source, node.start_byte());
                edges.push(ProviderEdge {
                    relation: "instantiates",
                    from: EdgeFrom {
                        file: file.to_string(),
                        symbol_key: Some(container_ref.map(|c| c.key.clone()).unwrap_or_else(|| module_key.to_string())),
                    },
                    to: EdgeTo { file: None, symbol_key: None, r#ref: Some(name) },
                    resolution: "unresolved",
                    origin: "ast",
                    analysis_level: "syntax",
                    metadata: if qualified {
                        Some(serde_json::json!({ "qualifiedCallee": true }))
                    } else {
                        None
                    },
                    evidence: Evidence { file: file.to_string(), line, column },
                });
            }
        }
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            walk(spec, file, module_key, source, lines, child, container_ref, symbols, edges, seen_keys, parse_error);
        }
    }

    walk(spec, file, &module_key, source, &lines, root, None, &mut symbols, &mut edges, &mut seen_keys, &mut parse_error);
    let truncated = symbols.len() >= MAX_SYMBOLS || edges.len() >= MAX_EDGES_PER_FILE;
    FileResult {
        file: file.to_string(),
        content_hash: content_hash.to_string(),
        status: if parse_error { "partial" } else { "ok" },
        reason: if parse_error { Some("parse-errors".to_string()) } else { None },
        analysis_level: Some("syntax"),
        origin: Some("ast"),
        symbols,
        edges,
        diagnostics: if parse_error {
            Some(vec![Diagnostic { severity: "warning", message: "parse produced ERROR/MISSING nodes" }])
        } else {
            None
        },
        truncated: if truncated { Some(true) } else { None },
        grammar: Some(GrammarInfo { id: spec.id, version: grammar_version }),
    }
}
