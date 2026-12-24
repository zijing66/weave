mod extract;
mod specs;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::{self, BufRead, Write};
use std::path::Path;
use std::time::Instant;
use tree_sitter::{Language, Parser};

use extract::{error_result, extract_file, skipped_result, FileResult};
use specs::LanguageSpec;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileInput {
    path: String,
    content_hash: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    id: Value,
    #[serde(default)]
    method: String,
    #[serde(default)]
    workspace_id: Option<String>,
    #[serde(default)]
    root: Option<String>,
    #[serde(default)]
    spec_id: Option<String>,
    #[serde(default)]
    grammar_version: Option<String>,
    #[serde(default)]
    files: Vec<FileInput>,
    #[serde(default)]
    max_file_bytes: Option<usize>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AnalyzeStats {
    files: usize,
    symbols: usize,
    edges: usize,
    elapsed_ms: u128,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AnalyzeResult {
    workspace_id: String,
    files: Vec<FileResult>,
    stats: AnalyzeStats,
    truncated: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum GrammarKey {
    Bash,
    C,
    Cpp,
    CSharp,
    Dart,
    Go,
    Java,
    JavaScript,
    Kotlin,
    ObjC,
    Php,
    Python,
    Ruby,
    Rust,
    Swift,
    Tsx,
    TypeScript,
}

impl GrammarKey {
    fn language(self) -> Language {
        match self {
            GrammarKey::Bash => tree_sitter_bash::LANGUAGE.into(),
            GrammarKey::C => tree_sitter_c::LANGUAGE.into(),
            GrammarKey::Cpp => tree_sitter_cpp::LANGUAGE.into(),
            GrammarKey::CSharp => tree_sitter_c_sharp::LANGUAGE.into(),
            GrammarKey::Dart => tree_sitter_dart::LANGUAGE.into(),
            GrammarKey::Go => tree_sitter_go::LANGUAGE.into(),
            GrammarKey::Java => tree_sitter_java::LANGUAGE.into(),
            GrammarKey::JavaScript => tree_sitter_javascript::LANGUAGE.into(),
            GrammarKey::Kotlin => tree_sitter_kotlin_sg::LANGUAGE.into(),
            GrammarKey::ObjC => tree_sitter_objc::LANGUAGE.into(),
            GrammarKey::Php => tree_sitter_php::LANGUAGE_PHP.into(),
            GrammarKey::Python => tree_sitter_python::LANGUAGE.into(),
            GrammarKey::Ruby => tree_sitter_ruby::LANGUAGE.into(),
            GrammarKey::Rust => tree_sitter_rust::LANGUAGE.into(),
            GrammarKey::Swift => tree_sitter_swift::LANGUAGE.into(),
            GrammarKey::Tsx => tree_sitter_typescript::LANGUAGE_TSX.into(),
            GrammarKey::TypeScript => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
        }
    }
}

fn grammar_for(spec_id: &str, path: &str) -> Option<GrammarKey> {
    let lower = path.to_ascii_lowercase();
    match spec_id {
        "bash" => Some(GrammarKey::Bash),
        "c" => Some(GrammarKey::C),
        "cpp" => Some(GrammarKey::Cpp),
        "csharp" => Some(GrammarKey::CSharp),
        "dart" => Some(GrammarKey::Dart),
        "go" => Some(GrammarKey::Go),
        "java" => Some(GrammarKey::Java),
        "javascript" => Some(GrammarKey::JavaScript),
        "kotlin" => Some(GrammarKey::Kotlin),
        "objc" => Some(GrammarKey::ObjC),
        "php" => Some(GrammarKey::Php),
        "python" => Some(GrammarKey::Python),
        "ruby" => Some(GrammarKey::Ruby),
        "rust" => Some(GrammarKey::Rust),
        "swift" => Some(GrammarKey::Swift),
        "typescript" => {
            if lower.ends_with(".tsx") {
                Some(GrammarKey::Tsx)
            } else if lower.ends_with(".js")
                || lower.ends_with(".jsx")
                || lower.ends_with(".mjs")
                || lower.ends_with(".cjs")
            {
                Some(GrammarKey::JavaScript)
            } else {
                Some(GrammarKey::TypeScript)
            }
        }
        _ => None,
    }
}

fn parser_for<'a>(parsers: &'a mut HashMap<GrammarKey, Parser>, key: GrammarKey) -> Option<&'a mut Parser> {
    if !parsers.contains_key(&key) {
        let mut parser = Parser::new();
        parser.set_language(&key.language()).ok()?;
        parsers.insert(key, parser);
    }
    parsers.get_mut(&key)
}

fn read_workspace_file(root_abs: &Path, rel: &str, max_bytes: usize) -> Option<String> {
    let candidate = root_abs.join(rel);
    let canonical = fs::canonicalize(&candidate).ok()?;
    if !canonical.starts_with(root_abs) {
        return None;
    }
    let metadata = fs::metadata(&canonical).ok()?;
    if !metadata.is_file() || metadata.len() > max_bytes as u64 {
        return None;
    }
    let bytes = fs::read(&canonical).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

fn analyze_request(
    req: &Request,
    spec: &LanguageSpec,
    parsers: &mut HashMap<GrammarKey, Parser>,
) -> Result<AnalyzeResult, String> {
    let started = Instant::now();
    let root = req.root.clone().ok_or_else(|| "missing-root".to_string())?;
    let root_abs = fs::canonicalize(&root).map_err(|err| format!("root-unavailable: {err}"))?;
    let max_file_bytes = req.max_file_bytes.unwrap_or(1_048_576);
    let mut files = Vec::with_capacity(req.files.len());
    let mut symbol_count = 0usize;
    let mut edge_count = 0usize;
    let mut truncated = false;

    for input in &req.files {
        if !spec.supports_extension(&input.path) {
            files.push(skipped_result(&input.path, &input.content_hash, "unsupported-extension"));
            continue;
        }
        let Some(content) = read_workspace_file(&root_abs, &input.path, max_file_bytes) else {
            files.push(skipped_result(&input.path, &input.content_hash, "read-failed-or-too-large"));
            continue;
        };
        let Some(grammar_key) = grammar_for(spec.id, &input.path) else {
            files.push(skipped_result(&input.path, &input.content_hash, "unsupported-extension"));
            continue;
        };
        let Some(parser) = parser_for(parsers, grammar_key) else {
            files.push(error_result(&input.path, &input.content_hash, "parse-failed"));
            continue;
        };
        let Some(tree) = parser.parse(&content, None) else {
            files.push(error_result(&input.path, &input.content_hash, "parse-failed"));
            continue;
        };
        let result = extract_file(
            spec,
            &input.path,
            &input.content_hash,
            req.grammar_version.clone(),
            tree.root_node(),
            &content,
        );
        symbol_count += result.symbols.len();
        edge_count += result.edges.len();
        if result.truncated == Some(true) {
            truncated = true;
        }
        files.push(result);
    }

    let workspace_id = req.workspace_id.clone().unwrap_or_else(|| "baseline".to_string());
    Ok(AnalyzeResult {
        workspace_id,
        files,
        stats: AnalyzeStats {
            files: req.files.len(),
            symbols: symbol_count,
            edges: edge_count,
            elapsed_ms: started.elapsed().as_millis(),
        },
        truncated,
    })
}

fn write_response(stdout: &mut io::StdoutLock<'_>, value: &Value) {
    let _ = writeln!(stdout, "{value}");
    let _ = stdout.flush();
}

fn main() {
    let stdin = io::stdin();
    let mut stdout = io::stdout().lock();
    let mut parsers: HashMap<GrammarKey, Parser> = HashMap::new();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req: Request = match serde_json::from_str(trimmed) {
            Ok(req) => req,
            Err(err) => {
                write_response(&mut stdout, &json!({"id": Value::Null, "error": {"code": "invalid-request", "message": err.to_string()}}));
                continue;
            }
        };
        if req.method == "ping" {
            write_response(&mut stdout, &json!({"id": req.id, "result": {"ok": true}}));
            continue;
        }
        if req.method != "analyze" {
            write_response(&mut stdout, &json!({"id": req.id, "error": {"code": "unknown-method", "message": req.method}}));
            continue;
        }
        let Some(spec_id) = req.spec_id.as_deref() else {
            write_response(&mut stdout, &json!({"id": req.id, "error": {"code": "missing-spec", "message": "specId is required"}}));
            continue;
        };
        let Some(spec) = specs::spec_for(spec_id) else {
            write_response(&mut stdout, &json!({"id": req.id, "error": {"code": "unknown-spec", "message": spec_id}}));
            continue;
        };
        match analyze_request(&req, &spec, &mut parsers) {
            Ok(result) => write_response(&mut stdout, &json!({"id": req.id, "result": result})),
            Err(message) => write_response(&mut stdout, &json!({"id": req.id, "error": {"code": "analyze-failed", "message": message}})),
        }
    }
}

