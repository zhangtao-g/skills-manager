use std::{
    collections::{BTreeMap, BTreeSet},
    env,
    fs::{self, File},
    io::{self, Write},
    path::{Path, PathBuf},
};

use anyhow::{anyhow, bail, ensure, Context, Result};
use fs2::FileExt;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{
    crypto,
    mcp_adapters::{self, Format, Target},
    skill_store::SkillStore,
    tool_service,
};

const DIRECT: &str = "direct";
pub(super) const CODEX_OPTIONS: &[&str] = &[
    "env_vars",
    "startup_timeout_sec",
    "tool_timeout_sec",
    "enabled_tools",
    "disabled_tools",
    "required",
];

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Server {
    pub(super) transport: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) command: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) args: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(super) env: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) url: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(super) headers: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) bearer_token_env_var: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(super) env_http_headers: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(super) codex_options: BTreeMap<String, Value>,
}

impl Server {
    pub(super) fn validate(&self) -> Result<()> {
        for (name, value) in &self.codex_options {
            let valid = match name.as_str() {
                "env_vars" | "enabled_tools" | "disabled_tools" => value
                    .as_array()
                    .is_some_and(|items| items.iter().all(Value::is_string)),
                "startup_timeout_sec" | "tool_timeout_sec" => {
                    value.as_f64().is_some_and(|seconds| seconds > 0.0)
                }
                "required" => value.is_boolean(),
                _ => false,
            };
            ensure!(valid, "Invalid Codex-specific MCP setting");
        }
        match self.transport.as_str() {
            "stdio" => {
                ensure!(
                    self.command.as_ref().is_some_and(|v| !v.trim().is_empty()),
                    "Enter an MCP startup command"
                );
                ensure!(
                    self.url.is_none()
                        && self.headers.is_empty()
                        && self.bearer_token_env_var.is_none()
                        && self.env_http_headers.is_empty(),
                    "A stdio server cannot define HTTP settings"
                );
            }
            "http" | "sse" => {
                let url = self
                    .url
                    .as_deref()
                    .ok_or_else(|| anyhow!("Enter an MCP server URL"))?;
                if !url.starts_with("${") && !url.starts_with("{env:") {
                    let parsed = reqwest::Url::parse(url)
                        .map_err(|_| anyhow!("Enter a valid HTTP(S) MCP URL"))?;
                    ensure!(
                        matches!(parsed.scheme(), "http" | "https") && parsed.host().is_some(),
                        "Enter a valid HTTP(S) MCP URL"
                    );
                }
                ensure!(
                    self.command.is_none()
                        && self.args.is_empty()
                        && self.env.is_empty()
                        && self.cwd.is_none(),
                    "An HTTP server cannot define a startup command"
                );
            }
            _ => bail!("Unsupported MCP transport"),
        }
        Ok(())
    }

    fn validate_project(&self) -> Result<()> {
        let sensitive_key = |key: &str| {
            let key = key.to_ascii_lowercase();
            [
                "token",
                "secret",
                "password",
                "credential",
                "authorization",
                "api-key",
                "api_key",
                "cookie",
                "apikey",
            ]
            .iter()
            .any(|part| key.contains(part))
        };
        let literal_value =
            |value: &str| !value.is_empty() && !value.contains("${") && !value.contains("{env:");
        let has_values = self
            .env
            .iter()
            .chain(self.headers.iter())
            .any(|(name, value)| sensitive_key(name) && literal_value(value));
        let has_url_credentials = self
            .url
            .as_ref()
            .and_then(|url| reqwest::Url::parse(url).ok())
            .is_some_and(|url| {
                !url.username().is_empty()
                    || url.password().is_some()
                    || url
                        .query_pairs()
                        .any(|(name, value)| sensitive_key(&name) && literal_value(&value))
            });
        ensure!(
            !has_values && !has_url_credentials,
            "Use variable references or a global target for MCP settings that contain credentials"
        );
        Ok(())
    }
}

#[derive(Clone, Deserialize, Serialize)]
struct Entry {
    server: Server,
    #[serde(default)]
    description: String,
    #[serde(default)]
    tags: BTreeSet<String>,
    #[serde(default)]
    presets: BTreeSet<String>,
}

#[derive(Clone, Deserialize, PartialEq, Serialize)]
struct Deployment {
    path: PathBuf,
    name: String,
    fingerprint: String,
    owners: BTreeSet<String>,
}

#[derive(Deserialize, Serialize)]
struct Backup {
    version: u32,
    salt: String,
    ciphertext: String,
}

#[derive(Clone, Deserialize, Serialize)]
struct ConfigDelta {
    path: PathBuf,
    format: Format,
    name: String,
    before: Option<Value>,
    after: Option<Value>,
}

#[derive(Clone, Deserialize, Serialize)]
struct Undo {
    configs: Vec<ConfigDelta>,
    deployments: Vec<Deployment>,
}

#[derive(Deserialize, Serialize)]
struct Journal {
    next_library: String,
    configs: Vec<ConfigDelta>,
}

#[derive(Clone, Default, Deserialize, Serialize)]
struct Library {
    #[serde(default)]
    entries: BTreeMap<String, Entry>,
    #[serde(default)]
    deployments: Vec<Deployment>,
    #[serde(default)]
    undo: Option<Undo>,
    #[serde(default)]
    overrides: BTreeMap<String, BTreeMap<String, Override>>,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Override {
    path: PathBuf,
    format: Format,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum Request {
    Snapshot,
    Detail {
        name: String,
    },
    Render {
        names: Vec<String>,
        format: String,
    },
    Save {
        name: String,
        server: Server,
        description: String,
        tags: Vec<String>,
        update: bool,
    },
    ImportText {
        text: String,
        format: Option<String>,
    },
    ImportAgent {
        agent: String,
        name: String,
    },
    ImportClients {
        agents: Vec<String>,
    },
    Delete {
        name: String,
    },
    Release {
        agent: String,
        name: String,
    },
    Deploy {
        agents: Vec<String>,
        #[serde(default)]
        names: Vec<String>,
        preset: Option<String>,
        enable: bool,
        #[serde(default)]
        preview: bool,
        #[serde(default)]
        adopt: bool,
    },
    Membership {
        name: String,
        preset: String,
        include: bool,
    },
    Override {
        agent: String,
        config: Option<Override>,
    },
    ExportBackup {
        password: String,
    },
    RestoreBackup {
        password: String,
        text: String,
    },
    Undo,
}

fn validate_name(name: &str) -> Result<()> {
    ensure!(
        !name.trim().is_empty() && name.len() <= 200 && !name.chars().any(char::is_control),
        "MCP server names must contain 1–200 bytes and no control characters"
    );
    ensure!(
        !matches!(name, "__proto__" | "constructor" | "prototype"),
        "Reserved MCP server name"
    );
    Ok(())
}

#[derive(Clone)]
struct Agent {
    name: String,
    target: Option<Target>,
    mode: Option<Format>,
}

struct Session {
    agents: BTreeMap<String, Agent>,
    scope: String,
    presets: BTreeSet<String>,
    project: Option<PathBuf>,
}

impl Session {
    fn new(store: &SkillStore, project_id: Option<&str>, library: &Library) -> Result<Self> {
        let home = env::var_os("SKILLS_MANAGER_MCP_AGENT_HOME")
            .map(PathBuf::from)
            .or_else(dirs::home_dir)
            .ok_or_else(|| anyhow!("User home directory is unavailable"))?;
        let config = env::var_os("SKILLS_MANAGER_MCP_AGENT_CONFIG")
            .map(PathBuf::from)
            .or_else(dirs::config_dir)
            .unwrap_or_else(|| home.join(".config"));
        let project = project_id
            .map(|id| {
                let project = store
                    .get_project_by_id(id)?
                    .ok_or_else(|| anyhow!("Unknown project workspace"))?;
                let path = PathBuf::from(project.path);
                ensure!(path.is_dir(), "Project directory is unavailable");
                Ok::<_, anyhow::Error>(path)
            })
            .transpose()?;
        let scope = project_id.unwrap_or("global").to_string();
        let overrides = library.overrides.get(&scope);
        let tools = tool_service::list_tool_info(store);
        let installed: BTreeSet<&str> = tools
            .iter()
            .filter(|tool| tool.installed)
            .map(|tool| tool.key.as_str())
            .collect();
        let mut agents = BTreeMap::new();
        for adapter in mcp_adapters::adapters(&home, &config, project.as_deref()) {
            let found_config = adapter.global.as_ref().is_some_and(|t| t.path.is_file())
                || adapter.project.as_ref().is_some_and(|t| t.path.is_file());
            if adapter.evidence
                || found_config
                || installed.contains(adapter.key)
                || overrides.is_some_and(|items| items.contains_key(adapter.key))
            {
                let target = if project.is_some() {
                    adapter.project
                } else {
                    adapter.global
                };
                agents.insert(
                    adapter.key.into(),
                    Agent {
                        name: adapter.name.into(),
                        mode: target.as_ref().map(|t| t.format),
                        target,
                    },
                );
            }
        }
        for tool in tools.into_iter().filter(|tool| tool.installed) {
            agents.entry(tool.key).or_insert(Agent {
                name: tool.display_name,
                target: None,
                mode: None,
            });
        }
        if let Some(overrides) = overrides {
            for (key, config) in overrides {
                let agent = agents.entry(key.clone()).or_insert(Agent {
                    name: key.clone(),
                    target: None,
                    mode: None,
                });
                agent.target = Some(Target {
                    path: config.path.clone(),
                    format: config.format,
                });
                agent.mode = Some(config.format);
            }
        }
        let presets = store
            .get_all_scenarios()?
            .into_iter()
            .map(|preset| preset.id)
            .collect();
        Ok(Self {
            agents,
            scope,
            presets,
            project,
        })
    }

    fn target(&self, key: &str) -> Result<Target> {
        let agent = self
            .agents
            .get(key)
            .ok_or_else(|| anyhow!("Unknown MCP client: {key}"))?;
        let mut target = agent
            .target
            .clone()
            .ok_or_else(|| anyhow!("{} needs an MCP configuration path", agent.name))?;
        target.path = resolved_path(&target.path)?;
        if let Some(root) = &self.project {
            let root = dunce::canonicalize(root)?;
            ensure!(
                target.path.starts_with(&root),
                "Project MCP configuration resolves outside the project"
            );
        }
        Ok(target)
    }
}

fn resolved_path(path: &Path) -> Result<PathBuf> {
    if path.exists() {
        let canonical = dunce::canonicalize(path)?;
        ensure!(canonical.is_file(), "Expected a configuration file");
        return Ok(canonical);
    }
    let mut parent = path;
    let mut suffix = Vec::new();
    while !parent.exists() {
        suffix.push(
            parent
                .file_name()
                .ok_or_else(|| anyhow!("Invalid configuration path"))?,
        );
        parent = parent
            .parent()
            .ok_or_else(|| anyhow!("Invalid configuration path"))?;
    }
    ensure!(parent.is_dir(), "Configuration parent is not a directory");
    let mut full_path = dunce::canonicalize(parent)?;
    for part in suffix.into_iter().rev() {
        full_path.push(part);
    }
    Ok(full_path)
}

fn read_optional(path: &Path) -> Result<Option<String>> {
    match fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error).with_context(|| format!("Cannot read {}", path.display())),
    }
}

fn write_atomic(path: &Path, text: &str) -> Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| anyhow!("Invalid configuration path"))?;
    fs::create_dir_all(parent)?;
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    if let Ok(metadata) = fs::metadata(path) {
        file.as_file().set_permissions(metadata.permissions())?;
    }
    file.write_all(text.as_bytes())?;
    file.as_file().sync_all()?;
    file.persist(path).map_err(|error| error.error)?;
    Ok(())
}

fn fingerprint(value: &Value) -> String {
    hex::encode(Sha256::digest(value.to_string().as_bytes()))
}

struct PendingFile {
    initial: Option<String>,
    staged: String,
}

#[derive(Default)]
struct Changes {
    files: BTreeMap<PathBuf, PendingFile>,
    deltas: Vec<ConfigDelta>,
}

impl Changes {
    fn current(&mut self, target: &Target, name: &str) -> Result<Option<Value>> {
        let text = &self.file(&target.path)?.staged;
        Ok(target.format.parse(text)?.remove(name))
    }

    fn file(&mut self, path: &Path) -> Result<&mut PendingFile> {
        if !self.files.contains_key(path) {
            let initial = read_optional(path)?;
            let staged = initial.clone().unwrap_or_default();
            self.files
                .insert(path.to_path_buf(), PendingFile { initial, staged });
        }
        Ok(self.files.get_mut(path).expect("pending file was inserted"))
    }

    fn stage(
        &mut self,
        target: &Target,
        name: &str,
        before: Option<Value>,
        after: Option<Value>,
    ) -> Result<()> {
        if before == after {
            return Ok(());
        }
        let file = self.file(&target.path)?;
        let mut expected = target.format.parse(&file.staged)?;
        match &after {
            Some(value) => {
                expected.insert(name.into(), value.clone());
            }
            None => {
                expected.remove(name);
            }
        }
        let output = target.format.edit(&file.staged, name, after.as_ref())?;
        ensure!(
            target.format.parse(&output)? == expected,
            "The client configuration could not be edited without changing other MCP entries"
        );
        file.staged = output;
        self.deltas.push(ConfigDelta {
            path: target.path.clone(),
            format: target.format,
            name: name.into(),
            before,
            after,
        });
        Ok(())
    }

    fn commit(&self, save: impl FnOnce() -> Result<()>) -> Result<()> {
        let files: Vec<_> = self
            .files
            .iter()
            .filter(|(_, p)| p.initial.as_deref().unwrap_or_default() != p.staged)
            .collect();
        for (path, file) in &files {
            ensure!(
                read_optional(path)? == file.initial,
                "Configuration changed outside Skills Manager: {}",
                path.display()
            );
        }
        let mut applied = Vec::new();
        let result = (|| {
            for (path, file) in files {
                ensure!(
                    read_optional(path)? == file.initial,
                    "Configuration changed outside Skills Manager: {}",
                    path.display()
                );
                write_atomic(path, &file.staged)?;
                applied.push((path, file));
            }
            save()
        })();
        if let Err(error) = result {
            let mut failures = Vec::new();
            for (path, file) in applied.into_iter().rev() {
                let restored = (|| {
                    ensure!(
                        read_optional(path)?.as_deref() == Some(file.staged.as_str()),
                        "Configuration changed outside Skills Manager"
                    );
                    match &file.initial {
                        Some(original) => write_atomic(path, original)?,
                        None => fs::remove_file(path)?,
                    }
                    Ok::<_, anyhow::Error>(())
                })();
                if restored.is_err() {
                    failures.push(path.display().to_string());
                }
            }
            ensure!(
                failures.is_empty(),
                "{error:#}. Could not roll back these configurations: {}",
                failures.join(", ")
            );
            return Err(error);
        }
        Ok(())
    }
}

fn active(raw: &Value) -> bool {
    raw.get("disabled").and_then(Value::as_bool) != Some(true)
        && raw.get("enabled").and_then(Value::as_bool) != Some(false)
}

fn snapshot(session: &Session, library: &Library) -> Value {
    let clients: Vec<_> = session.agents.iter().map(|(key, agent)| {
        let target = session.target(key);
        let config = target.as_ref().map_err(|error| format!("{error:#}")).and_then(|target| {
            let text = read_optional(&target.path).map_err(|e| format!("{e:#}"))?;
            target.format.parse(text.as_deref().unwrap_or_default()).map_err(|e| format!("{e:#}"))
        });
        let empty = serde_json::Map::new();
        let actual = config.as_ref().unwrap_or(&empty);
        let names: BTreeSet<_> = actual.keys().chain(library.entries.keys()).collect();
        let servers: Vec<_> = names.into_iter().map(|name| {
            let existing = actual.get(name);
            let entry = library.entries.get(name);
            let record = target.as_ref().ok().and_then(|t| library.deployments.iter().find(|d| d.name == *name && d.path == t.path));
            let decoded = existing.and_then(|v| target.as_ref().ok()?.format.decode(v).ok());
            let status = match (existing, entry, record) {
                (None, _, Some(_)) => "missing",
                (None, _, _) => "absent",
                (Some(raw), _, Some(d)) if fingerprint(raw) != d.fingerprint => "changed",
                (Some(raw), Some(entry), Some(_)) if target.as_ref().is_ok_and(|t| t.format.render(&entry.server).is_ok_and(|new| new != *raw)) => "outdated",
                (Some(raw), _, Some(_)) if active(raw) => "managed",
                (Some(raw), _, _) if !active(raw) => "disabled",
                (Some(_), Some(entry), _) if decoded.as_ref() != Some(&entry.server) => "conflict",
                (Some(_), _, _) => "external",
            };
            json!({ "name": name, "status": status, "importable": decoded.is_some(), "owners": record.map(|r| &r.owners) })
        }).collect();
        json!({ "key": key, "name": agent.name, "path": agent.target.as_ref().map(|t| &t.path),
            "format": agent.mode, "error": config.err(), "servers": servers })
    }).collect();
    let entries: Vec<_> = library.entries.iter().map(|(name, item)| {
        json!({ "name": name, "description": item.description, "tags": item.tags,
            "presets": item.presets.intersection(&session.presets).collect::<Vec<_>>(), "transport": item.server.transport })
    }).collect();
    json!({ "entries": entries, "agents": clients, "can_undo": library.undo.is_some() })
}

fn import(
    library: &mut Library,
    items: impl IntoIterator<Item = (String, Server)>,
) -> Result<Value> {
    let mut added = Vec::new();
    let mut skipped = Vec::new();
    for (name, server) in items {
        validate_name(&name)?;
        server.validate()?;
        if let std::collections::btree_map::Entry::Vacant(slot) =
            library.entries.entry(name.clone())
        {
            slot.insert(Entry {
                server,
                description: String::new(),
                tags: BTreeSet::new(),
                presets: BTreeSet::new(),
            });
            added.push(name);
        } else {
            skipped.push(name);
        }
    }
    Ok(json!({ "added": added, "skipped": skipped }))
}

fn edit_deployment(
    library: &mut Library,
    changes: &mut Changes,
    target: &Target,
    name: &str,
    owner: &str,
    enable: bool,
    adopt: bool,
) -> Result<&'static str> {
    let existing = changes.current(target, name)?;
    let index = library
        .deployments
        .iter()
        .position(|item| item.path == target.path && item.name == name);
    if let Some(index) = index {
        let record = &mut library.deployments[index];
        ensure!(
            existing
                .as_ref()
                .is_none_or(|value| fingerprint(value) == record.fingerprint),
            "The MCP entry was modified outside Skills Manager"
        );
        if enable {
            let server = &library
                .entries
                .get(name)
                .ok_or_else(|| anyhow!("MCP server is not in the library"))?
                .server;
            let entry = target.format.render(server)?;
            record.owners.insert(owner.into());
            record.fingerprint = fingerprint(&entry);
            let outcome = if existing.as_ref() == Some(&entry) {
                "unchanged"
            } else {
                "write"
            };
            changes.stage(target, name, existing, Some(entry))?;
            return Ok(outcome);
        }
        if !record.owners.remove(owner) {
            return Ok("unchanged");
        }
        if !record.owners.is_empty() {
            return Ok("retained");
        }
        library.deployments.remove(index);
        changes.stage(target, name, existing, None)?;
        return Ok("remove");
    }
    if !enable {
        return Ok("unchanged");
    }
    let server = &library
        .entries
        .get(name)
        .ok_or_else(|| anyhow!("MCP server is not in the library"))?
        .server;
    if let Some(current) = &existing {
        ensure!(
            target
                .format
                .decode(current)
                .is_ok_and(|configured| configured == *server),
            "An existing entry with the same name has different settings"
        );
        if !adopt {
            ensure!(
                active(current),
                "The existing MCP entry is disabled in this client"
            );
            return Ok("external");
        }
        let desired = target.format.render(server)?;
        library.deployments.push(Deployment {
            path: target.path.clone(),
            name: name.into(),
            fingerprint: fingerprint(&desired),
            owners: BTreeSet::from([owner.into()]),
        });
        changes.stage(target, name, existing, Some(desired))?;
        return Ok("adopt");
    }
    let entry = target.format.render(server)?;
    library.deployments.push(Deployment {
        path: target.path.clone(),
        name: name.into(),
        fingerprint: fingerprint(&entry),
        owners: BTreeSet::from([owner.into()]),
    });
    changes.stage(target, name, None, Some(entry))?;
    Ok("write")
}

fn state_dir() -> Result<PathBuf> {
    if let Some(path) = env::var_os("SKILLS_MANAGER_MCP_HOME") {
        return Ok(PathBuf::from(path));
    }
    Ok(dirs::data_local_dir()
        .ok_or_else(|| anyhow!("Local data directory is unavailable"))?
        .join("com.agentskills.desktop")
        .join("mcp"))
}

fn backup_key(password: &str, salt: &[u8]) -> [u8; 32] {
    let mut key = [0u8; 32];
    pbkdf2::pbkdf2_hmac::<Sha256>(password.as_bytes(), salt, 600_000, &mut key);
    key
}

fn lock_library(root: &Path) -> Result<File> {
    fs::create_dir_all(root)?;
    let file = File::options()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(root.join("library.lock"))?;
    FileExt::lock_exclusive(&file)?;
    Ok(file)
}

fn restore_deltas(configs: Vec<ConfigDelta>, recovery: bool) -> Result<Changes> {
    let mut changes = Changes::default();
    for delta in configs.into_iter().rev() {
        let target = Target {
            path: delta.path,
            format: delta.format,
        };
        ensure!(
            resolved_path(&target.path)? == target.path,
            "Configuration path changed after deployment"
        );
        let current = changes.current(&target, &delta.name)?;
        if recovery && current == delta.before {
            continue;
        }
        ensure!(
            current == delta.after,
            "An MCP entry changed after deployment: {}",
            delta.name
        );
        changes.stage(&target, &delta.name, current, delta.before)?;
    }
    Ok(changes)
}

fn recover_journal(path: &Path, next_library: Option<&str>, key: &[u8; 32]) -> Result<()> {
    let Some(encrypted) = read_optional(path)? else {
        return Ok(());
    };
    let journal: Journal = serde_json::from_str(&crypto::decrypt(key, &encrypted)?)?;
    let committed = next_library
        .is_some_and(|text| hex::encode(Sha256::digest(text.as_bytes())) == journal.next_library);
    if !committed {
        restore_deltas(journal.configs, true)?.commit(|| Ok(()))?;
    }
    fs::remove_file(path)?;
    Ok(())
}

pub fn execute(store: &SkillStore, project_id: Option<&str>, request: Request) -> Result<Value> {
    let root = state_dir()?;
    let _lock = lock_library(&root)?;
    let key = crypto::load_or_create_key(&root.join(".secret.key"))?;
    let path = root.join("library.enc");
    let journal = root.join("pending.enc");
    let encrypted = read_optional(&path)?;
    recover_journal(&journal, encrypted.as_deref(), &key)
        .context("Could not recover the interrupted MCP deployment")?;
    let mut library: Library = encrypted
        .map(|encrypted| {
            Ok::<_, anyhow::Error>(serde_json::from_str(&crypto::decrypt(&key, &encrypted)?)?)
        })
        .transpose()?
        .unwrap_or_default();
    let session = Session::new(store, project_id, &library)?;
    let mut changes = Changes::default();
    let original_deployments = library.deployments.clone();
    let result = match request {
        Request::Snapshot => return Ok(snapshot(&session, &library)),
        Request::Detail { name } => {
            return Ok(serde_json::to_value(
                library
                    .entries
                    .get(&name)
                    .ok_or_else(|| anyhow!("Unknown MCP server"))?,
            )?);
        }
        Request::Render { names, format } => {
            ensure!(!names.is_empty(), "Select at least one MCP server");
            let format: Format = serde_json::from_value(json!(format))?;
            let mut text = String::new();
            for name in BTreeSet::from_iter(names) {
                let entry = library
                    .entries
                    .get(&name)
                    .ok_or_else(|| anyhow!("Unknown MCP server"))?;
                let raw = format.render(&entry.server)?;
                text = format.edit(&text, &name, Some(&raw))?;
            }
            return Ok(json!({ "text": text }));
        }
        Request::ExportBackup { password } => {
            ensure!(
                password.chars().count() >= 10,
                "Use a backup password of at least 10 characters"
            );
            let mut salt = [0u8; 16];
            rand::thread_rng().fill_bytes(&mut salt);
            let key = backup_key(&password, &salt);
            let ciphertext = crypto::encrypt(&key, &serde_json::to_string(&library.entries)?)?;
            let backup = Backup {
                version: 1,
                salt: hex::encode(salt),
                ciphertext,
            };
            return Ok(json!({ "text": serde_json::to_string(&backup)? }));
        }
        Request::RestoreBackup { password, text } => {
            let backup: Backup =
                serde_json::from_str(&text).map_err(|_| anyhow!("Invalid MCP backup file"))?;
            ensure!(backup.version == 1, "Unsupported MCP backup version");
            let salt: [u8; 16] = hex::decode(&backup.salt)?
                .try_into()
                .map_err(|_| anyhow!("Invalid MCP backup salt"))?;
            let plaintext = crypto::decrypt(&backup_key(&password, &salt), &backup.ciphertext)
                .map_err(|_| {
                    anyhow!("The MCP backup password is incorrect or the backup is damaged")
                })?;
            let entries: BTreeMap<String, Entry> = serde_json::from_str(&plaintext)?;
            let mut added = Vec::new();
            let mut skipped = Vec::new();
            for (name, mut entry) in entries {
                validate_name(&name)?;
                entry.server.validate()?;
                if let std::collections::btree_map::Entry::Vacant(slot) =
                    library.entries.entry(name.clone())
                {
                    entry.presets.retain(|id| session.presets.contains(id));
                    slot.insert(entry);
                    added.push(name);
                } else {
                    skipped.push(name);
                }
            }
            json!({ "added": added, "skipped": skipped })
        }
        Request::Save {
            name,
            server,
            description,
            tags,
            update,
        } => {
            validate_name(&name)?;
            server.validate()?;
            ensure!(
                library.entries.contains_key(&name) == update,
                "The library changed. Refresh before saving this MCP server"
            );
            let presets = library
                .entries
                .get(&name)
                .map(|entry| entry.presets.clone())
                .unwrap_or_default();
            library.entries.insert(
                name,
                Entry {
                    server,
                    description,
                    tags: tags
                        .into_iter()
                        .map(|v| v.trim().to_owned())
                        .filter(|v| !v.is_empty())
                        .collect(),
                    presets,
                },
            );
            json!({})
        }
        Request::ImportText { text, format } => {
            let format = format
                .map(|value| serde_json::from_value(json!(value)))
                .transpose()?
                .unwrap_or(Format::Standard);
            let entries = format.parse(&text)?;
            ensure!(
                !entries.is_empty(),
                "The document contains no MCP server entries"
            );
            let mut supported = Vec::new();
            let mut unsupported = Vec::new();
            for (name, value) in entries {
                match (validate_name(&name), format.decode(&value)) {
                    (Ok(()), Ok(server)) => supported.push((name, server)),
                    _ => unsupported.push(name),
                }
            }
            let mut result = import(&mut library, supported)?;
            result["unsupported"] = json!(unsupported);
            result
        }
        Request::ImportAgent { agent, name } => {
            let target = session.target(&agent)?;
            let raw = changes
                .current(&target, &name)?
                .ok_or_else(|| anyhow!("The MCP entry no longer exists"))?;
            let server = target.format.decode(&raw)?;
            import(&mut library, [(name, server)])?
        }
        Request::ImportClients { agents } => {
            ensure!(!agents.is_empty(), "Select at least one MCP client");
            let mut items = BTreeMap::new();
            let mut conflicts = BTreeSet::new();
            let mut unsupported = Vec::new();
            for agent in BTreeSet::from_iter(agents) {
                let target = session.target(&agent)?;
                let text = read_optional(&target.path)?.unwrap_or_default();
                for (name, raw) in target.format.parse(&text)? {
                    match (validate_name(&name), target.format.decode(&raw)) {
                        (Ok(()), Ok(server)) => {
                            let candidate =
                                items.entry(name.clone()).or_insert_with(|| server.clone());
                            if *candidate != server {
                                conflicts.insert(name);
                            }
                        }
                        _ => unsupported.push(name),
                    }
                }
            }
            let mut result = import(
                &mut library,
                items
                    .into_iter()
                    .filter(|(name, _)| !conflicts.contains(name)),
            )?;
            unsupported.extend(conflicts);
            result["unsupported"] = json!(unsupported);
            result
        }
        Request::Delete { name } => {
            ensure!(
                !library.deployments.iter().any(|record| record.name == name),
                "Remove the managed deployments before deleting this MCP server"
            );
            if library
                .undo
                .as_ref()
                .is_some_and(|undo| undo.deployments.iter().any(|record| record.name == name))
            {
                library.undo = None;
            }
            library.entries.remove(&name);
            json!({})
        }
        Request::Release { agent, name } => {
            let target = session.target(&agent)?;
            library
                .deployments
                .retain(|item| item.path != target.path || item.name != name);
            library.undo = None;
            json!({})
        }
        Request::Membership {
            name,
            preset,
            include,
        } => {
            ensure!(session.presets.contains(&preset), "Unknown preset");
            let entry = library
                .entries
                .get_mut(&name)
                .ok_or_else(|| anyhow!("Unknown MCP server"))?;
            if include {
                entry.presets.insert(preset);
            } else {
                entry.presets.remove(&preset);
            }
            json!({})
        }
        Request::Override { agent, config } => {
            ensure!(session.agents.contains_key(&agent), "Unknown MCP client");
            let current = session.target(&agent).ok();
            let same = config.as_ref().is_some_and(|config| {
                current.as_ref().is_some_and(|current| {
                    resolved_path(&config.path).is_ok_and(|p| p == current.path)
                        && config.format == current.format
                })
            });
            ensure!(
                same || !current.is_some_and(|target| library
                    .deployments
                    .iter()
                    .any(|record| record.path == target.path)),
                "Remove managed deployments before changing this configuration path"
            );
            let overrides = library.overrides.entry(session.scope.clone()).or_default();
            if let Some(config) = config {
                ensure!(
                    config.path.is_absolute(),
                    "Use an absolute configuration path"
                );
                let path = resolved_path(&config.path)?;
                if let Some(root) = &session.project {
                    ensure!(
                        path.starts_with(dunce::canonicalize(root)?),
                        "Project MCP configuration must be inside the project"
                    );
                }
                if let Some(text) = read_optional(&path)? {
                    config.format.parse(&text)?;
                }
                overrides.insert(agent, config);
            } else {
                overrides.remove(&agent);
            }
            json!({})
        }
        Request::Deploy {
            agents,
            names,
            preset,
            enable,
            preview,
            adopt,
        } => {
            ensure!(!agents.is_empty(), "Select at least one MCP client");
            let owner = if let Some(id) = &preset {
                ensure!(session.presets.contains(id) || !enable, "Unknown preset");
                format!("preset:{id}")
            } else {
                DIRECT.into()
            };
            let names: BTreeSet<_> = if let Some(id) = &preset {
                library
                    .entries
                    .iter()
                    .filter(|(_, entry)| entry.presets.contains(id))
                    .map(|(name, _)| name.clone())
                    .collect()
            } else {
                names.into_iter().collect()
            };
            let mut operations = Vec::new();
            let mut formats = BTreeMap::new();
            for agent in BTreeSet::from_iter(agents) {
                let target = session.target(&agent)?;
                if let Some(previous) = formats.insert(target.path.clone(), target.format) {
                    ensure!(
                        previous == target.format,
                        "Selected clients use different MCP formats in the same configuration file"
                    );
                }
                let mut selected = names.clone();
                if preset.is_some() && !enable {
                    selected.extend(
                        library
                            .deployments
                            .iter()
                            .filter(|d| d.path == target.path && d.owners.contains(&owner))
                            .map(|d| d.name.clone()),
                    );
                }
                for name in selected {
                    if enable && session.project.is_some() {
                        library
                            .entries
                            .get(&name)
                            .ok_or_else(|| anyhow!("Unknown MCP server"))?
                            .server
                            .validate_project()?;
                    }
                    let outcome = edit_deployment(
                        &mut library,
                        &mut changes,
                        &target,
                        &name,
                        &owner,
                        enable,
                        adopt,
                    )
                    .with_context(|| format!("{agent} / {name}"))?;
                    operations.push(json!({ "agent": agent, "name": name, "outcome": outcome }));
                }
            }
            ensure!(!operations.is_empty(), "Select at least one MCP server");
            if preview {
                return Ok(json!({ "operations": operations }));
            }
            if !changes.deltas.is_empty() || library.deployments != original_deployments {
                library.undo = Some(Undo {
                    configs: changes.deltas.clone(),
                    deployments: original_deployments,
                });
            }
            json!({ "operations": operations })
        }
        Request::Undo => {
            let undo = library
                .undo
                .take()
                .ok_or_else(|| anyhow!("No MCP deployment to undo"))?;
            changes = restore_deltas(undo.configs, false)?;
            library.deployments = undo.deployments;
            json!({})
        }
    };
    let saved = crypto::encrypt(&key, &serde_json::to_string(&library)?)?;
    if !changes.deltas.is_empty() {
        let data = Journal {
            next_library: hex::encode(Sha256::digest(saved.as_bytes())),
            configs: changes.deltas.clone(),
        };
        write_atomic(
            &journal,
            &crypto::encrypt(&key, &serde_json::to_string(&data)?)?,
        )?;
    }
    changes.commit(|| write_atomic(&path, &saved))?;
    if journal.is_file() {
        fs::remove_file(journal)?;
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Server {
        serde_json::from_value(json!({
            "transport": "stdio", "command": "python", "args": ["server.py", "--profile", "example"],
            "env": { "EXAMPLE": "a value" }
        })).unwrap()
    }

    fn library(name: &str) -> Library {
        let mut library = Library::default();
        import(&mut library, [(name.to_string(), sample())]).unwrap();
        library
    }

    #[test]
    fn supported_formats_round_trip_without_removing_other_settings() {
        let fixtures = [
            (
                Format::Standard,
                "{\n  // keep me\n  \"other\": 19,\n  \"mcpServers\": {},\n}\n",
            ),
            (Format::Claude, "{\"other\":19,\"mcpServers\":{}}"),
            (Format::VsCode, "{\"other\":19,\"servers\":{}}"),
            (Format::OpenCode, "{\"other\":19,\"mcp\":{}}"),
            (Format::Gemini, "{\"other\":19,\"mcpServers\":{}}"),
            (Format::Antigravity, "{\"other\":19,\"mcpServers\":{}}"),
            (Format::Copilot, "{\"other\":19,\"mcpServers\":{}}"),
            (
                Format::Codex,
                "# keep me\nother = 19\n\n[mcp_servers.existing]\ncommand = \"other\"\n",
            ),
            (
                Format::Hermes,
                "# keep me\nother: 19\nmcp_servers:\n  existing:\n    command: other\n",
            ),
        ];
        for (format, original) in fixtures {
            let before = format.parse(original).unwrap();
            let rendered = format.render(&sample()).unwrap();
            let edited = format
                .edit(original, "example.name", Some(&rendered))
                .unwrap();
            let mut after = format.parse(&edited).unwrap();
            let entry = after
                .remove("example.name")
                .unwrap_or_else(|| panic!("{format:?}: {edited}"));
            assert_eq!(format.decode(&entry).unwrap(), sample(), "{format:?}");
            assert_eq!(after, before, "{format:?}");
            assert!(
                edited.contains("other") && edited.contains("19"),
                "{format:?}"
            );
            if original.contains("keep me") {
                assert!(edited.contains("keep me"), "{format:?}");
            }
            let removed = format.edit(&edited, "example.name", None).unwrap();
            assert_eq!(format.parse(&removed).unwrap(), before, "{format:?}");
        }
    }

    #[test]
    fn can_create_config_files_for_each_format() {
        let server: Server = serde_json::from_value(json!({
            "transport": "http", "url": "https://example.org/mcp", "headers": { "X-Example": "value" }
        })).unwrap();
        for format in [
            Format::Claude,
            Format::VsCode,
            Format::OpenCode,
            Format::Gemini,
            Format::Antigravity,
            Format::Copilot,
            Format::Codex,
            Format::Hermes,
        ] {
            let entry = format.render(&server).unwrap();
            let output = format.edit("", "sample", Some(&entry)).unwrap();
            assert_eq!(
                format.parse(&output).unwrap().get("sample"),
                Some(&entry),
                "{format:?}: {output}"
            );
            assert_eq!(format.decode(&entry).unwrap(), server, "{format:?}");
        }
    }

    #[test]
    fn external_changes_block_removal_and_preserve_unrelated_settings_on_undo() {
        let root = tempfile::tempdir().unwrap();
        let target = Target {
            path: resolved_path(&root.path().join("mcp.json")).unwrap(),
            format: Format::Standard,
        };
        let mut library = library("example");
        let mut changes = Changes::default();
        edit_deployment(
            &mut library,
            &mut changes,
            &target,
            "example",
            DIRECT,
            true,
            false,
        )
        .unwrap();
        assert!(!target.path.exists(), "preview must not write files");
        changes.commit(|| Ok(())).unwrap();
        let configured: Value =
            serde_json::from_str(&fs::read_to_string(&target.path).unwrap()).unwrap();
        let mut altered = configured.clone();
        altered["mcpServers"]["example"]["command"] = json!("external");
        write_atomic(&target.path, &altered.to_string()).unwrap();
        assert!(edit_deployment(
            &mut library,
            &mut Changes::default(),
            &target,
            "example",
            DIRECT,
            false,
            false
        )
        .is_err());
        let mut unrelated = configured;
        unrelated["other"] = json!(123);
        write_atomic(&target.path, &unrelated.to_string()).unwrap();
        restore_deltas(changes.deltas, false)
            .unwrap()
            .commit(|| Ok(()))
            .unwrap();
        let restored: Value =
            serde_json::from_str(&fs::read_to_string(&target.path).unwrap()).unwrap();
        assert_eq!(restored["other"], json!(123));
        assert!(restored["mcpServers"].get("example").is_none());
    }

    #[test]
    fn removing_a_preset_keeps_a_direct_deployment() {
        let root = tempfile::tempdir().unwrap();
        let target = Target {
            path: root.path().join("mcp.json"),
            format: Format::Standard,
        };
        let mut library = library("example");
        let mut changes = Changes::default();
        for owner in [DIRECT, "preset:demo"] {
            edit_deployment(
                &mut library,
                &mut changes,
                &target,
                "example",
                owner,
                true,
                false,
            )
            .unwrap();
        }
        let outcome = edit_deployment(
            &mut library,
            &mut changes,
            &target,
            "example",
            "preset:demo",
            false,
            false,
        )
        .unwrap();
        assert_eq!(outcome, "retained");
        changes.commit(|| Ok(())).unwrap();
        assert!(target
            .format
            .parse(&fs::read_to_string(&target.path).unwrap())
            .unwrap()
            .contains_key("example"));
    }
}
