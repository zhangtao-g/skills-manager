use std::{
    env,
    path::{Path, PathBuf},
};

use anyhow::{bail, ensure, Result};
use jsonc_parser::cst::{CstInputValue, CstRootNode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use toml_edit::{DocumentMut, Item, Table};

use super::mcp::{Server, CODEX_OPTIONS};

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Format {
    Standard,
    Claude,
    Codex,
    VsCode,
    OpenCode,
    Gemini,
    Hermes,
    Antigravity,
    Copilot,
}

#[derive(Clone, Debug)]
pub(super) struct Target {
    pub path: PathBuf,
    pub format: Format,
}

pub(super) struct Adapter {
    pub key: &'static str,
    pub name: &'static str,
    pub global: Option<Target>,
    pub project: Option<Target>,
    pub evidence: bool,
}

fn target(path: PathBuf, format: Format) -> Option<Target> {
    Some(Target { path, format })
}

pub(super) fn adapters(home: &Path, config: &Path, project: Option<&Path>) -> Vec<Adapter> {
    use Format::*;
    let project_file = |file: &str, format| project.and_then(|p| target(p.join(file), format));
    let env_path = |key: &str, fallback: PathBuf| {
        env::var_os(key)
            .filter(|p| !p.is_empty())
            .map(PathBuf::from)
            .unwrap_or(fallback)
    };
    let prefer = |dir: &Path, first: &str, second: &str| {
        let second = dir.join(second);
        if second.is_file() {
            second
        } else {
            dir.join(first)
        }
    };
    let codex = env_path("CODEX_HOME", home.join(".codex"));
    let claude = env_path("CLAUDE_CONFIG_DIR", home.to_path_buf());
    let opencode = env_path("XDG_CONFIG_HOME", home.join(".config")).join("opencode");
    let copilot = env_path("COPILOT_HOME", home.join(".copilot"));
    let hermes = env_path("HERMES_HOME", home.join(".hermes"));
    let junie_ide = home.join(".junie/mcp/mcp.json");
    let junie_cli = home.join(".jetbrains/mcp/mcp.json");
    let junie = if junie_cli.is_file() && !junie_ide.is_file() {
        junie_cli
    } else {
        junie_ide
    };
    let lingma = home.join(".lingma/lingma_mcp.json");
    let antigravity = home.join(".gemini/config/mcp_config.json");
    let antigravity_legacy = home.join(".gemini/antigravity/mcp_config.json");
    let antigravity = if antigravity.is_file() || !antigravity_legacy.is_file() {
        antigravity
    } else {
        antigravity_legacy
    };
    let mut result = vec![
        Adapter {
            key: "claude_code",
            name: "Claude Code",
            global: target(claude.join(".claude.json"), Claude),
            project: project_file(".mcp.json", Claude),
            evidence: false,
        },
        Adapter {
            key: "codex",
            name: "Codex",
            global: target(codex.join("config.toml"), Codex),
            project: project_file(".codex/config.toml", Codex),
            evidence: false,
        },
        Adapter {
            key: "cursor",
            name: "Cursor",
            global: target(home.join(".cursor/mcp.json"), Standard),
            project: project_file(".cursor/mcp.json", Standard),
            evidence: config.join("Cursor/User").is_dir(),
        },
        Adapter {
            key: "github_copilot",
            name: "GitHub Copilot CLI",
            global: target(copilot.join("mcp-config.json"), Copilot),
            project: project.and_then(|path| {
                let shared = path.join(".mcp.json");
                if shared.is_file() && !path.join(".github/mcp.json").is_file() {
                    target(shared, Claude)
                } else {
                    target(path.join(".github/mcp.json"), Copilot)
                }
            }),
            evidence: copilot.join("config.json").is_file(),
        },
        Adapter {
            key: "vscode",
            name: "VS Code",
            global: target(config.join("Code/User/mcp.json"), VsCode),
            project: project_file(".vscode/mcp.json", VsCode),
            evidence: config.join("Code/User").is_dir(),
        },
        Adapter {
            key: "gemini_cli",
            name: "Gemini CLI",
            global: target(home.join(".gemini/settings.json"), Gemini),
            project: project_file(".gemini/settings.json", Gemini),
            evidence: false,
        },
        Adapter {
            key: "opencode",
            name: "OpenCode",
            global: target(
                env_path(
                    "OPENCODE_CONFIG",
                    prefer(&opencode, "opencode.json", "opencode.jsonc"),
                ),
                OpenCode,
            ),
            project: project
                .and_then(|p| target(prefer(p, "opencode.json", "opencode.jsonc"), OpenCode)),
            evidence: config.join("OpenCode").is_dir(),
        },
        Adapter {
            key: "hermes",
            name: "Hermes Agent",
            global: target(hermes.join("config.yaml"), Hermes),
            project: None,
            evidence: false,
        },
        Adapter {
            key: "codebuddy",
            name: "CodeBuddy",
            global: target(home.join(".codebuddy/mcp.json"), Claude),
            project: project_file(".mcp.json", Claude),
            evidence: config.join("CodeBuddy CN").is_dir(),
        },
        Adapter {
            key: "workbuddy",
            name: "WorkBuddy",
            global: target(home.join(".workbuddy/mcp.json"), Claude),
            project: project_file(".workbuddy/mcp.json", Claude),
            evidence: config.join("WorkBuddy").is_dir(),
        },
        Adapter {
            key: "workbuddy_overseas",
            name: "WorkBuddy AI",
            global: target(home.join(".workbuddy-ai/mcp.json"), Claude),
            project: project_file(".workbuddy-ai/mcp.json", Claude),
            evidence: config.join("WorkBuddy AI").is_dir()
                || home.join(".workbuddy-ai/settings.json").is_file(),
        },
        Adapter {
            key: "junie",
            name: "Junie",
            global: target(junie, Standard),
            project: project_file(".junie/mcp/mcp.json", Standard),
            evidence: home.join(".junie/mcp").is_dir(),
        },
        Adapter {
            key: "lingma",
            name: "通义灵码",
            global: target(lingma, Standard),
            project: None,
            evidence: home.join(".lingma/extension/local").is_dir(),
        },
        Adapter {
            key: "antigravity",
            name: "Antigravity",
            global: target(antigravity, Antigravity),
            project: None,
            evidence: home.join(".gemini/antigravity-cli").is_dir()
                || config.join("antigravity").is_dir(),
        },
        Adapter {
            key: "manowork",
            name: "海岳 ManoWork",
            global: None,
            project: None,
            evidence: config.join("manowork").is_dir(),
        },
    ];
    if cfg!(target_os = "macos") {
        if let Some(vscode) = result.iter_mut().find(|item| item.key == "vscode") {
            vscode.evidence |= home.join(".vscode/extensions").is_dir();
        }
    }
    result
}

impl Format {
    fn key(self) -> &'static str {
        match self {
            Self::Codex | Self::Hermes => "mcp_servers",
            Self::VsCode => "servers",
            Self::OpenCode => "mcp",
            _ => "mcpServers",
        }
    }

    pub(super) fn parse(self, text: &str) -> Result<Map<String, Value>> {
        let text = text.trim_start_matches('\u{feff}');
        if text.trim().is_empty() {
            return Ok(Map::new());
        }
        let root: Value = match self {
            Self::Codex => toml_edit::de::from_str(text)
                .map_err(|_| anyhow::anyhow!("Invalid TOML configuration"))?,
            Self::Hermes => serde_yaml::from_str(text)
                .map_err(|_| anyhow::anyhow!("Invalid YAML configuration"))?,
            _ => jsonc_parser::parse_to_serde_value(text, &Default::default())
                .map_err(|_| anyhow::anyhow!("Invalid JSON configuration"))?,
        };
        if root.is_null() && !matches!(self, Self::Codex) && text.trim() != "null" {
            return Ok(Map::new());
        }
        let root = root
            .as_object()
            .ok_or_else(|| anyhow::anyhow!("Configuration root must be an object"))?;
        match root.get(self.key()) {
            None => Ok(Map::new()),
            Some(value) => value
                .as_object()
                .cloned()
                .ok_or_else(|| anyhow::anyhow!("Invalid MCP server map")),
        }
    }

    pub(super) fn edit(self, text: &str, name: &str, entry: Option<&Value>) -> Result<String> {
        let bom = text.starts_with('\u{feff}');
        let text = text.trim_start_matches('\u{feff}');
        let key = self.key();
        let output = match self {
            Self::Codex => {
                let mut doc = text
                    .parse::<DocumentMut>()
                    .map_err(|_| anyhow::anyhow!("Invalid TOML configuration"))?;
                if !doc.contains_key(key) {
                    doc[key] = Item::Table(Table::new());
                }
                if let Some(entry) = entry {
                    let table = toml_edit::ser::to_document(entry)?.into_table();
                    if let Some(inline) = doc[key].as_inline_table_mut() {
                        inline.insert(
                            name,
                            toml_edit::Value::InlineTable(table.into_inline_table()),
                        );
                    } else {
                        let servers = doc[key]
                            .as_table_like_mut()
                            .ok_or_else(|| anyhow::anyhow!("Invalid MCP server table"))?;
                        servers.insert(name, Item::Table(table));
                    }
                } else {
                    let servers = doc[key]
                        .as_table_like_mut()
                        .ok_or_else(|| anyhow::anyhow!("Invalid MCP server table"))?;
                    servers.remove(name);
                }
                doc.to_string()
            }
            Self::Hermes => edit_hermes(text, name, entry)?,
            _ => {
                let doc = CstRootNode::parse(text, &Default::default())
                    .map_err(|_| anyhow::anyhow!("Invalid JSON configuration"))?;
                let root = doc
                    .object_value_or_create()
                    .ok_or_else(|| anyhow::anyhow!("Invalid JSON configuration root"))?;
                let servers = root
                    .object_value_or_create(key)
                    .ok_or_else(|| anyhow::anyhow!("Invalid MCP server map"))?;
                if let Some(entry) = entry {
                    if let Some(prop) = servers.get(name) {
                        prop.set_value(cst_value(entry));
                    } else {
                        servers.append(name, cst_value(entry));
                    }
                } else if let Some(prop) = servers.get(name) {
                    prop.remove();
                }
                doc.to_string()
            }
        };
        if bom {
            Ok(format!("\u{feff}{output}"))
        } else {
            Ok(output)
        }
    }

    pub(super) fn render(self, server: &Server) -> Result<Value> {
        let mut entry = Map::new();
        if let Some(command) = &server.command {
            match self {
                Self::OpenCode => {
                    let command_line: Vec<_> =
                        std::iter::once(command).chain(&server.args).collect();
                    entry.insert("type".into(), json!("local"));
                    entry.insert("command".into(), json!(command_line));
                    if !server.env.is_empty() {
                        entry.insert("environment".into(), json!(server.env));
                    }
                }
                _ => {
                    entry.insert("command".into(), json!(command));
                    if !server.args.is_empty() {
                        entry.insert("args".into(), json!(server.args));
                    }
                    if !server.env.is_empty() {
                        entry.insert("env".into(), json!(server.env));
                    }
                    if matches!(self, Self::Claude | Self::VsCode | Self::Copilot) {
                        entry.insert(
                            "type".into(),
                            json!(if self == Self::Copilot {
                                "local"
                            } else {
                                "stdio"
                            }),
                        );
                    }
                }
            }
            if let Some(cwd) = &server.cwd {
                ensure!(
                    matches!(
                        self,
                        Self::Codex
                            | Self::VsCode
                            | Self::Gemini
                            | Self::Hermes
                            | Self::Antigravity
                            | Self::Standard
                    ),
                    "This client does not support a working directory in its MCP configuration"
                );
                entry.insert("cwd".into(), json!(cwd));
            }
        } else if let Some(url) = &server.url {
            let sse = server.transport == "sse";
            let (url_key, transport) = match self {
                Self::Codex | Self::Hermes => {
                    if sse {
                        bail!("This client requires Streamable HTTP");
                    }
                    ("url", None)
                }
                Self::OpenCode => {
                    if sse {
                        bail!("OpenCode selects the transport automatically");
                    }
                    ("url", Some("remote"))
                }
                Self::Gemini => (if sse { "url" } else { "httpUrl" }, None),
                Self::Antigravity => ("serverUrl", None),
                Self::VsCode | Self::Copilot | Self::Claude => {
                    ("url", Some(if sse { "sse" } else { "http" }))
                }
                Self::Standard => ("url", sse.then_some("sse")),
            };
            entry.insert(url_key.into(), json!(url));
            if let Some(transport) = transport {
                entry.insert("type".into(), json!(transport));
            }
            if !server.headers.is_empty() {
                entry.insert(
                    if self == Self::Codex {
                        "http_headers"
                    } else {
                        "headers"
                    }
                    .into(),
                    json!(server.headers),
                );
            }
            if let Some(token) = &server.bearer_token_env_var {
                ensure!(
                    self == Self::Codex,
                    "This client cannot use Codex's bearer-token environment field"
                );
                entry.insert("bearer_token_env_var".into(), json!(token));
            }
            if !server.env_http_headers.is_empty() {
                ensure!(
                    self == Self::Codex,
                    "This client cannot use Codex's environment header fields"
                );
                entry.insert("env_http_headers".into(), json!(server.env_http_headers));
            }
        }
        if self == Self::Codex {
            entry.extend(server.codex_options.clone());
        }
        if self == Self::Copilot {
            entry.insert("tools".into(), json!(["*"]));
        }
        Ok(Value::Object(entry))
    }

    pub(super) fn decode(self, raw: &Value) -> Result<Server> {
        let mut entry = raw
            .as_object()
            .cloned()
            .ok_or_else(|| anyhow::anyhow!("Invalid MCP entry"))?;
        let transport = entry.remove("type").or_else(|| entry.remove("transport"));
        let transport = transport
            .as_ref()
            .and_then(Value::as_str)
            .unwrap_or_default();
        if self == Self::OpenCode {
            if let Some(command) = entry.remove("command") {
                let args = command
                    .as_array()
                    .ok_or_else(|| anyhow::anyhow!("Invalid OpenCode command"))?;
                if let Some((executable, args)) = args.split_first() {
                    entry.insert("command".into(), executable.clone());
                    entry.insert("args".into(), json!(args));
                }
            }
            rename(&mut entry, "environment", "env");
        }
        let gemini_sse = self == Self::Gemini && entry.contains_key("url");
        rename(&mut entry, "httpUrl", "url");
        rename(&mut entry, "serverUrl", "url");
        rename(&mut entry, "http_headers", "headers");
        let stdio = entry.contains_key("command");
        let known_transport = transport.is_empty()
            || matches!(
                transport,
                "stdio"
                    | "local"
                    | "http"
                    | "remote"
                    | "streamable-http"
                    | "streamable_http"
                    | "streamableHttp"
                    | "sse"
                    | "url"
            );
        ensure!(known_transport, "Unsupported MCP transport");
        entry.insert(
            "transport".into(),
            json!(if stdio {
                "stdio"
            } else if transport == "sse" || gemini_sse {
                "sse"
            } else {
                "http"
            }),
        );
        for key in ["disabled", "enabled"] {
            entry.remove(key);
        }
        if self == Self::Codex {
            let options: Map<_, _> = CODEX_OPTIONS
                .iter()
                .filter_map(|key| entry.remove(*key).map(|value| (key.to_string(), value)))
                .collect();
            if !options.is_empty() {
                entry.insert("codex_options".into(), Value::Object(options));
            }
        }
        if self == Self::Copilot && entry.get("tools") == Some(&json!(["*"])) {
            entry.remove("tools");
        }
        let server: Server = serde_json::from_value(Value::Object(entry))
            .map_err(|_| anyhow::anyhow!("Unsupported MCP fields or types"))?;
        server.validate()?;
        Ok(server)
    }
}

fn rename(map: &mut Map<String, Value>, from: &str, to: &str) {
    if let Some(value) = map.remove(from) {
        map.entry(to).or_insert(value);
    }
}

fn edit_hermes(text: &str, name: &str, entry: Option<&Value>) -> Result<String> {
    let mut servers = Format::Hermes.parse(text)?;
    if let Some(entry) = entry {
        servers.insert(name.to_string(), entry.clone());
    } else {
        servers.remove(name);
    }
    let replacement = serde_json::to_string(&servers)?;
    let mut output = text.to_string();
    let parsed = yaml_edit::YamlFile::parse(text);
    let yaml = parsed.tree();
    let newline = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let Some(root) = yaml.documents().next().and_then(|doc| doc.as_mapping()) else {
        ensure!(
            text.lines()
                .all(|line| line.trim().is_empty() || line.trim_start().starts_with('#')),
            "Invalid YAML configuration root"
        );
        if !output.is_empty() && !output.ends_with('\n') {
            output.push_str(newline);
        }
        output.push_str(&format!("mcp_servers: {replacement}{newline}"));
        return Ok(output);
    };
    if let Some(value) = root.get_mapping("mcp_servers") {
        let span = value.byte_range();
        let old = &text[span.start as usize..span.end as usize];
        let prefix = &old[..old.len() - old.trim_start().len()];
        let suffix = &old[old.trim_end().len()..];
        output.replace_range(
            span.start as usize..span.end as usize,
            &format!("{prefix}{replacement}{suffix}"),
        );
    } else {
        ensure!(
            root.get("mcp_servers").is_none(),
            "Invalid MCP server mapping"
        );
        let span = root.byte_range();
        let contents = &text[span.start as usize..span.end as usize];
        if let Some(open) = contents.starts_with('{').then_some(span.start as usize + 1) {
            let comma = if root.entries().next().is_some() {
                ","
            } else {
                ""
            };
            output.insert_str(open, &format!("\"mcp_servers\":{replacement}{comma}"));
        } else {
            let end = span.end as usize;
            let separator = if text[..end].ends_with('\n') {
                ""
            } else {
                newline
            };
            output.insert_str(
                end,
                &format!("{separator}mcp_servers: {replacement}{newline}"),
            );
        }
    }
    Ok(output)
}

fn cst_value(value: &Value) -> CstInputValue {
    match value {
        Value::Null => CstInputValue::Null,
        Value::Bool(value) => (*value).into(),
        Value::Number(value) => CstInputValue::Number(value.to_string()),
        Value::String(value) => value.as_str().into(),
        Value::Array(values) => CstInputValue::Array(values.iter().map(cst_value).collect()),
        Value::Object(values) => CstInputValue::Object(
            values
                .iter()
                .map(|(key, value)| (key.clone(), cst_value(value)))
                .collect(),
        ),
    }
}
