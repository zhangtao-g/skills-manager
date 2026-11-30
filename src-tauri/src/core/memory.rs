use std::{
    collections::BTreeMap,
    env, fs,
    io::{Read, Seek, SeekFrom, Write},
    net::{SocketAddr, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Mutex, OnceLock},
    thread,
    time::{Duration, Instant},
};

use anyhow::{anyhow, bail, ensure, Context, Result};
use reqwest::{blocking::Client, redirect::Policy};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const DEFAULT_PORT: u16 = 1933;
const INTERVAL: Duration = Duration::from_millis(400);
const REQUIRED_BYPASS: &str = "10.200.20.8,127.0.0.1,localhost,::1";
static SERVICE: Mutex<Service> = Mutex::new(Service { child: None });
static HISTORY_IMPORT: Mutex<()> = Mutex::new(());

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum Request {
    Snapshot,
    Start,
    Stop,
    Restart,
    SaveConfig {
        config: MemoryConfig,
    },
    TestModels,
    ImportHistory {
        dry_run: Option<bool>,
        limit: Option<u32>,
        no_commit: Option<bool>,
        sources: Option<String>,
    },
    Api {
        method: String,
        path: String,
        body: Option<Value>,
    },
}

#[derive(Deserialize, Serialize)]
pub struct MemoryConfig {
    vlm_provider: String,
    vlm_model: String,
    embedding_provider: String,
    embedding_api_base: String,
    embedding_model: String,
    embedding_dimension: u32,
    workspace: String,
    host: String,
    port: u16,
}

#[derive(Serialize)]
struct MemorySnapshot {
    installed: bool,
    running: bool,
    healthy: bool,
    version: Option<String>,
    runtime_dir: PathBuf,
    config_path: PathBuf,
    studio_url: String,
    mcp_url: String,
    opencode_auth_ready: bool,
    config: MemoryConfig,
    port: u16,
    error: Option<&'static str>,
    log_tail: String,
}

struct Runtime {
    dir: PathBuf,
    server: PathBuf,
    python: PathBuf,
    config: PathBuf,
    cli_config: Option<PathBuf>,
}

struct Service {
    child: Option<(Child, u16)>,
}

fn discover_runtime() -> Runtime {
    let home = dirs::home_dir();
    let mut candidates: Vec<PathBuf> = env::var_os("OPENVIKING_HOME")
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .into_iter()
        .collect();
    if cfg!(windows) {
        candidates.push(PathBuf::from("D:/software/openviking"));
    }
    if let Some(home) = &home {
        candidates.push(home.join("openviking"));
    }
    let scripts = if cfg!(windows) {
        ".venv/Scripts"
    } else {
        ".venv/bin"
    };
    let server_name = if cfg!(windows) {
        "openviking-server.exe"
    } else {
        "openviking-server"
    };
    let dir = candidates
        .iter()
        .find(|dir| dir.join(scripts).join(server_name).is_file())
        .or_else(|| candidates.iter().find(|dir| dir.is_dir()))
        .or_else(|| candidates.first())
        .cloned()
        .unwrap_or_else(|| PathBuf::from("openviking"));
    let dir = std::path::absolute(&dir).unwrap_or(dir);
    let local = dir.join("ov.local.conf");
    let cli_config = home.map(|path| path.join(".openviking/ov.conf"));
    let config = if dir.is_dir() {
        local
    } else {
        cli_config.clone().unwrap_or(local)
    };
    Runtime {
        server: dir.join(scripts).join(server_name),
        python: dir.join(scripts).join(if cfg!(windows) {
            "python.exe"
        } else {
            "python"
        }),
        dir,
        config,
        cli_config,
    }
}

fn read_config(path: &Path) -> Result<Value> {
    let raw = match fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(json!({})),
        Err(_) => bail!("Could not read OpenViking configuration"),
    };
    let value: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}'))
        .map_err(|_| anyhow!("OpenViking configuration is not valid JSON"))?;
    ensure!(
        value.is_object(),
        "OpenViking configuration must be a JSON object"
    );
    Ok(value)
}

impl MemoryConfig {
    fn summarize(value: &Value, runtime_dir: &Path) -> Self {
        let string = |pointer, default: &str| {
            value
                .pointer(pointer)
                .and_then(Value::as_str)
                .unwrap_or(default)
                .to_owned()
        };
        let integer = |pointer| value.pointer(pointer).and_then(Value::as_u64);
        Self {
            vlm_provider: string("/vlm/provider", "opencode-go"),
            vlm_model: string("/vlm/model", "deepseek-v4.1-flash"),
            embedding_provider: string("/embedding/dense/provider", "openai"),
            embedding_api_base: string("/embedding/dense/api_base", "http://10.200.20.8:8001/v1"),
            embedding_model: string("/embedding/dense/model", "youtu-embedding"),
            embedding_dimension: integer("/embedding/dense/dimension")
                .and_then(|n| u32::try_from(n).ok())
                .filter(|n| *n > 0)
                .unwrap_or(2048),
            workspace: string(
                "/storage/workspace",
                &runtime_dir.join("data").to_string_lossy(),
            ),
            host: string("/server/host", "127.0.0.1"),
            port: integer("/server/port")
                .and_then(|n| u16::try_from(n).ok())
                .filter(|n| *n > 0)
                .unwrap_or(DEFAULT_PORT),
        }
    }

    fn apply(&self, value: &mut Value) -> Result<()> {
        fn merge(value: &mut Value, section: &str, fields: Value) -> Result<()> {
            if value[section].is_null() {
                value[section] = json!({});
            }
            let object = value[section].as_object_mut().ok_or_else(|| {
                anyhow!("OpenViking configuration section {section} must be an object")
            })?;
            object.extend(fields.as_object().unwrap().clone());
            Ok(())
        }
        merge(
            value,
            "vlm",
            json!({ "provider": self.vlm_provider.trim(), "model": self.vlm_model.trim() }),
        )?;
        if value["embedding"].is_null() {
            value["embedding"] = json!({});
        }
        ensure!(
            value["embedding"].is_object(),
            "OpenViking embedding configuration must be an object"
        );
        merge(
            &mut value["embedding"],
            "dense",
            json!({
                "provider": self.embedding_provider.trim(),
                "api_base": self.embedding_api_base.trim(),
                "model": self.embedding_model.trim(),
                "dimension": self.embedding_dimension
            }),
        )?;
        merge(
            value,
            "storage",
            json!({ "workspace": self.workspace.trim() }),
        )?;
        merge(
            value,
            "server",
            json!({ "host": self.host.trim(), "port": self.port }),
        )
    }

    fn validate(&self) -> Result<()> {
        ensure!(
            self.port > 0 && self.embedding_dimension > 0,
            "Port and embedding dimension must be positive"
        );
        validate_host(self.host.trim())?;
        ensure!(
            [
                &self.vlm_provider,
                &self.vlm_model,
                &self.embedding_provider,
                &self.embedding_model,
                &self.workspace
            ]
            .iter()
            .all(|text| !text.trim().is_empty()),
            "Model, provider and workspace fields are required"
        );
        let url = reqwest::Url::parse(self.embedding_api_base.trim())
            .map_err(|_| anyhow!("Enter a valid embedding API URL"))?;
        ensure!(
            matches!(url.scheme(), "http" | "https")
                && url.host().is_some()
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none(),
            "Enter an HTTP(S) embedding API base URL without credentials, a query, or a fragment"
        );
        Ok(())
    }
}

fn validate_host(host: &str) -> Result<()> {
    ensure!(
        matches!(host, "127.0.0.1" | "localhost" | "0.0.0.0"),
        "Host must be 127.0.0.1, localhost, or 0.0.0.0"
    );
    Ok(())
}

fn opencode_auth() -> (bool, Vec<String>) {
    let env_key = env::var("OPENCODE_GO_API_KEY").unwrap_or_default();
    let mut ready = !env_key.trim().is_empty();
    let mut secrets = vec![env_key.trim().to_owned()];
    let paths = [
        env::var_os("OPENCODE_AUTH_PATH").map(PathBuf::from),
        dirs::home_dir().map(|path| path.join(".local/share/opencode/auth.json")),
        env::var_os("LOCALAPPDATA").map(|path| PathBuf::from(path).join("opencode/auth.json")),
    ];
    for path in paths.into_iter().flatten() {
        if let Ok(value) = read_config(&path) {
            ready |= value
                .pointer("/opencode-go/key")
                .and_then(Value::as_str)
                .is_some_and(|key| !key.trim().is_empty());
            collect_secrets(&value, &mut secrets);
        }
    }
    (ready, secrets)
}

fn secret_field(key: &str) -> bool {
    let key = key.to_ascii_lowercase().replace(['-', '_'], "");
    key.ends_with("apikey")
        || matches!(key.as_str(), "key" | "authorization" | "token" | "password")
}

fn collect_secrets(value: &Value, secrets: &mut Vec<String>) {
    match value {
        Value::Object(fields) => {
            for (key, value) in fields {
                if let Some(secret) = value.as_str().filter(|_| secret_field(key)) {
                    secrets.push(secret.to_owned());
                    secrets.push(secret.trim().to_owned());
                } else {
                    collect_secrets(value, secrets);
                }
            }
        }
        Value::Array(values) => values
            .iter()
            .for_each(|value| collect_secrets(value, secrets)),
        _ => {}
    }
}

fn redact_known(mut text: String, secrets: &[String]) -> String {
    for secret in secrets.iter().filter(|secret| !secret.is_empty()) {
        text = text.replace(secret, "[redacted]");
    }
    text
}

fn redact_value(value: &mut Value, secrets: &[String]) {
    match value {
        Value::Object(fields) => {
            for (key, value) in std::mem::take(fields) {
                let safe_key = if secrets.contains(&key) {
                    "[redacted]".to_owned()
                } else {
                    key.clone()
                };
                let mut value = value;
                if secret_field(&key) {
                    value = json!("[redacted]");
                } else {
                    redact_value(&mut value, secrets);
                }
                fields.insert(safe_key, value);
            }
        }
        Value::Array(values) => values
            .iter_mut()
            .for_each(|value| redact_value(value, secrets)),
        Value::String(text) => *text = redact_known(std::mem::take(text), secrets),
        _ => {}
    }
}

fn merge_no_proxy(upper: &str, lower: &str) -> String {
    let mut hosts = Vec::new();
    for host in [upper, lower, REQUIRED_BYPASS]
        .into_iter()
        .flat_map(|value| value.split(','))
    {
        let host = host.trim();
        if !host.is_empty()
            && !hosts
                .iter()
                .any(|item: &&str| item.eq_ignore_ascii_case(host))
        {
            hosts.push(host);
        }
    }
    hosts.join(",")
}

fn hidden_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    command.stdin(Stdio::null()).stderr(Stdio::null());
    command
}

impl Runtime {
    fn command(&self, path: &Path) -> Command {
        let bypass = merge_no_proxy(
            &env::var("NO_PROXY").unwrap_or_default(),
            &env::var("no_proxy").unwrap_or_default(),
        );
        let mut command = hidden_command(path);
        command
            .current_dir(&self.dir)
            .env("OPENVIKING_CONFIG_FILE", &self.config)
            .env("PYTHONUNBUFFERED", "1")
            .env("NO_PROXY", &bypass)
            .env("no_proxy", &bypass);
        command
    }

    fn logs(&self) -> PathBuf {
        self.dir.join("logs")
    }

    fn log_file(&self) -> PathBuf {
        self.logs().join("openviking-server.log")
    }

    fn installed_version(&self) -> Option<String> {
        let lib = self.dir.join(".venv/Lib");
        let packages = if cfg!(windows) {
            lib.join("site-packages")
        } else {
            fs::read_dir(self.dir.join(".venv/lib"))
                .ok()?
                .flatten()
                .find(|entry| entry.file_name().to_string_lossy().starts_with("python"))?
                .path()
                .join("site-packages")
        };
        fs::read_dir(packages).ok()?.flatten().find_map(|entry| {
            let name = entry.file_name();
            let version = name
                .to_str()?
                .strip_prefix("openviking-")?
                .strip_suffix(".dist-info")?;
            semver::Version::parse(version)
                .ok()
                .map(|version| version.to_string())
        })
    }
}

fn tail_log(path: &Path, secrets: &[String]) -> Option<String> {
    let mut file = fs::File::open(path).ok()?;
    let start = file.metadata().ok()?.len().saturating_sub(65_536);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut buffer = Vec::new();
    file.take(65_536).read_to_end(&mut buffer).ok()?;
    let lines = String::from_utf8_lossy(&buffer);
    let lines = if start == 0 {
        &lines
    } else {
        lines.split_once('\n')?.1
    };
    let lines = lines
        .split_inclusive('\n')
        .filter(|line| line.ends_with('\n'));
    let mut tail: Vec<_> = lines.rev().take(120).collect();
    tail.reverse();
    let mut variants = secrets.to_vec();
    for secret in secrets.iter().filter(|secret| !secret.is_empty()) {
        variants.push(urlencoding::encode(secret).into_owned());
        let escaped = json!(secret).to_string();
        variants.push(escaped[1..escaped.len() - 1].to_owned());
    }
    variants.sort_by_key(|value| std::cmp::Reverse(value.len()));
    variants.dedup();
    static CREDENTIAL: OnceLock<regex::Regex> = OnceLock::new();
    let pattern = CREDENTIAL.get_or_init(|| regex::Regex::new(
        r#"(?i)(?:[\w-]*api[_-]?key|authorization|bearer|opencode_go_api_key)\s*["']?\s*[:= ]\s*(?:bearer\s+)?(?:"[^"]*"|'[^']*'|[^\s,;]+)"#
    ).unwrap());
    Some(
        pattern
            .replace_all(&redact_known(tail.concat(), &variants), "[redacted]")
            .into_owned(),
    )
}

fn client() -> Result<Client> {
    Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        .build()
        .map_err(|_| anyhow!("Could not initialize the OpenViking connection"))
}

fn base_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}")
}

fn listening(port: u16) -> bool {
    TcpStream::connect_timeout(
        &SocketAddr::from(([127, 0, 0, 1], port)),
        Duration::from_millis(200),
    )
    .is_ok()
}

fn health(client: &Client, port: u16) -> Option<(bool, String)> {
    let value: Value = client
        .get(format!("{}/health", base_url(port)))
        .timeout(Duration::from_millis(800))
        .send()
        .ok()?
        .error_for_status()
        .ok()?
        .json()
        .ok()?;
    let version = value["version"].as_str()?;
    let healthy = value["healthy"].as_bool()?;
    Some((healthy && value["status"] == "ok", version.to_owned()))
}

impl Service {
    fn active_port(&mut self, runtime: &Runtime, configured: u16, client: &Client) -> u16 {
        if let Some((child, port)) = &mut self.child {
            if !matches!(child.try_wait(), Ok(Some(_))) {
                return *port;
            }
            self.child = None;
        }
        let previous = fs::read_to_string(runtime.logs().join("active-port"))
            .ok()
            .and_then(|port| port.trim().parse::<u16>().ok());
        previous
            .filter(|port| {
                *port != configured && listening(*port) && health(client, *port).is_some()
            })
            .unwrap_or(configured)
    }

    fn start(&mut self, runtime: &Runtime, config: &MemoryConfig, client: &Client) -> Result<()> {
        let port = self.active_port(runtime, config.port, client);
        if health(client, port).is_some_and(|(healthy, _)| healthy) {
            return Ok(());
        }
        ensure!(
            self.child.is_none() && !listening(port),
            "The OpenViking port is in use or still starting"
        );
        ensure!(
            runtime.server.is_file(),
            "OpenViking server executable is missing"
        );
        ensure!(
            runtime.config.is_file(),
            "Save OpenViking configuration before starting the service"
        );
        validate_host(&config.host)?;
        fs::create_dir_all(runtime.logs()).context("Could not create OpenViking log directory")?;
        let log = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(runtime.log_file())
            .context("Could not open the OpenViking log")?;
        let mut command = runtime.command(&runtime.server);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        let child = command
            .arg("--config")
            .arg(&runtime.config)
            .args(["--host", &config.host, "--port", &config.port.to_string()])
            .stdout(log.try_clone()?)
            .stderr(log)
            .spawn()
            .context("Could not start OpenViking")?;
        self.child = Some((child, config.port));
        let deadline = Instant::now() + Duration::from_secs(45);
        while Instant::now() < deadline {
            if self.active_port(runtime, config.port, client) != config.port || self.child.is_none()
            {
                bail!("OpenViking exited during startup. Check the service log");
            }
            if health(client, config.port).is_some_and(|(healthy, _)| healthy) {
                let _ = fs::write(runtime.logs().join("active-port"), config.port.to_string());
                return Ok(());
            }
            thread::sleep(INTERVAL);
        }
        bail!("OpenViking did not become healthy within 45 seconds. Check the service log")
    }

    fn stop(&mut self, runtime: &Runtime, configured: u16, client: &Client) -> Result<()> {
        let port = self.active_port(runtime, configured, client);
        if let Some((child, _)) = &mut self.child {
            stop_child(child)?;
        } else if listening(port) {
            stop_external(runtime, port)?;
        }
        let deadline = Instant::now() + Duration::from_secs(8);
        while listening(port) && Instant::now() < deadline {
            thread::sleep(INTERVAL);
        }
        ensure!(!listening(port), "The OpenViking port is still listening");
        let _ = fs::remove_file(runtime.logs().join("active-port"));
        self.child = None;
        Ok(())
    }
}

#[cfg(windows)]
fn stop_child(child: &mut Child) -> Result<()> {
    let pid = child.id().to_string();
    let result = hidden_command("taskkill.exe")
        .args(["/PID", &pid, "/T"])
        .stdout(Stdio::null())
        .status();
    if result.is_ok_and(|status| status.success()) {
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            if child.try_wait()?.is_some() {
                return Ok(());
            }
            thread::sleep(INTERVAL);
        }
    }
    if child.try_wait()?.is_none() {
        let status = hidden_command("taskkill.exe")
            .args(["/PID", &pid, "/T", "/F"])
            .stdout(Stdio::null())
            .status()?;
        ensure!(
            status.success() || child.try_wait()?.is_some(),
            "Could not stop the OpenViking process"
        );
    }
    child.wait()?;
    Ok(())
}

#[cfg(windows)]
fn stop_external(runtime: &Runtime, port: u16) -> Result<()> {
    let script = r#"
$ErrorActionPreference = 'Stop'
$listeners = @(Get-NetTCPConnection -State Listen -LocalPort $env:SKILLS_OV_PORT -ErrorAction SilentlyContinue |
    Where-Object { $_.LocalAddress -in @('127.0.0.1', '0.0.0.0', '::', '::ffff:127.0.0.1') } |
    Select-Object -ExpandProperty OwningProcess -Unique)
if ($listeners.Count -ne 1) { exit 1 }
$process = Get-CimInstance Win32_Process -Filter "ProcessId = $($listeners[0])"
$launcher = $env:SKILLS_OV_SERVER.Replace('/', '\')
if ($process.Name -eq 'openviking-server.exe' -or
    ($process.Name -in @('python.exe', 'pythonw.exe') -and $process.CommandLine -and
    $process.CommandLine.Replace('/', '\').IndexOf($launcher, [StringComparison]::OrdinalIgnoreCase) -ge 0)) {
    Stop-Process -Id $process.ProcessId
    exit 0
}
exit 1
"#;
    let status = hidden_command("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .env("SKILLS_OV_PORT", port.to_string())
        .env("SKILLS_OV_SERVER", &runtime.server)
        .stdout(Stdio::null())
        .status()?;
    ensure!(
        status.success(),
        "Could not verify and stop the OpenViking listener"
    );
    Ok(())
}

#[cfg(not(windows))]
fn signal(pid: &str) -> Result<()> {
    let status = hidden_command("kill")
        .args(["-TERM", pid])
        .stdout(Stdio::null())
        .status()?;
    ensure!(status.success(), "Could not stop the OpenViking process");
    Ok(())
}

#[cfg(not(windows))]
fn stop_child(child: &mut Child) -> Result<()> {
    signal(&child.id().to_string())
}

#[cfg(not(windows))]
fn stop_external(_runtime: &Runtime, port: u16) -> Result<()> {
    // Resolve and verify the listener before signaling a process we did not launch.
    let selector = format!("-iTCP:{port}");
    let output = hidden_command("lsof")
        .args(["-t", &selector, "-sTCP:LISTEN"])
        .output()?;
    let pids = String::from_utf8_lossy(&output.stdout);
    let mut pids = pids.lines();
    let pid = pids.next().filter(|pid| pid.parse::<u32>().is_ok());
    let Some(pid) = pid.filter(|_| pids.next().is_none()) else {
        bail!("Could not verify the OpenViking listener");
    };
    let info = hidden_command("ps")
        .args(["-p", pid, "-o", "args="])
        .output()?;
    ensure!(
        String::from_utf8_lossy(&info.stdout)
            .split_whitespace()
            .any(|arg| Path::new(arg)
                .file_name()
                .is_some_and(|name| name == "openviking-server")),
        "Could not verify the OpenViking listener"
    );
    signal(pid)
}

fn save_config(runtime: &Runtime, update: &MemoryConfig, active: Option<u16>) -> Result<()> {
    fn stage(path: &Path, value: &Value) -> Result<tempfile::NamedTempFile> {
        let parent = path
            .parent()
            .ok_or_else(|| anyhow!("Invalid configuration path"))?;
        fs::create_dir_all(parent)?;
        let mut file = tempfile::NamedTempFile::new_in(parent)?;
        if let Ok(metadata) = fs::metadata(path) {
            file.as_file().set_permissions(metadata.permissions())?;
        }
        serde_json::to_writer_pretty(&mut file, value)?;
        file.write_all(b"\n")?;
        file.as_file().sync_all()?;
        Ok(file)
    }
    update.validate()?;
    let original = read_config(&runtime.config)?;
    let mut next = original.clone();
    update.apply(&mut next)?;
    let config_file =
        stage(&runtime.config, &next).context("Could not stage OpenViking configuration")?;
    let mut mirror = None;
    if let Some(path) = runtime.cli_config.as_ref().filter(|path| path.is_file()) {
        let same = fs::canonicalize(path)
            .ok()
            .zip(fs::canonicalize(&runtime.config).ok())
            .is_some_and(|(left, right)| left == right);
        if !same {
            let mut config = read_config(path)?;
            update.apply(&mut config)?;
            mirror = Some((
                path,
                stage(path, &config).context("Could not stage the OpenViking CLI configuration")?,
            ));
        }
    }
    if let Some(port) = active.filter(|port| *port != update.port) {
        fs::create_dir_all(runtime.logs())?;
        fs::write(runtime.logs().join("active-port"), port.to_string())
            .context("Could not record the running OpenViking port")?;
    }
    config_file
        .persist(&runtime.config)
        .map_err(|error| error.error)
        .context("Could not save OpenViking configuration")?;
    if let Some((path, file)) = mirror {
        if file.persist(path).is_err() {
            let rollback = stage(&runtime.config, &original).and_then(|file| {
                file.persist(&runtime.config)
                    .map(|_| ())
                    .map_err(|error| error.error.into())
            });
            ensure!(rollback.is_ok(), "Could not update the OpenViking CLI configuration or restore the server configuration");
            bail!("Could not update the OpenViking CLI configuration. The server configuration was restored");
        }
    }
    Ok(())
}

const MODEL_PROBE: &str = r#"
import asyncio
import json
import os

output = os.fdopen(os.dup(1), "w", encoding="utf-8")
with open(os.devnull, "w") as quiet:
    os.dup2(quiet.fileno(), 1)
from openviking.server.model_connection_test import probe_model

with open(os.environ["OPENVIKING_CONFIG_FILE"], encoding="utf-8-sig") as source:
    config = json.load(source)

async def test(kind, settings):
    credential = {key: value for key, value in settings.items() if key not in ("credentials", "backup")}
    for entry in settings.get("credentials") or []:
        if not credential.get("provider") or credential["provider"] == entry.get("provider"):
            credential = {**credential, **entry}
            break
    try:
        return await probe_model(kind, credential, settings, thinking=settings.get("thinking"))
    except (Exception, SystemExit):
        return {"ok": False, "code": "failed"}

async def main():
    return await asyncio.gather(test("vlm", config.get("vlm", {})),
                                test("embedding", config.get("embedding", {}).get("dense", {})))

json.dump(asyncio.run(main()), output)
output.close()
"#;

fn test_models(runtime: &Runtime) -> Result<Value> {
    ensure!(
        runtime.python.is_file(),
        "OpenViking Python executable is missing"
    );
    ensure!(
        runtime.config.is_file(),
        "Save OpenViking configuration before testing models"
    );
    let mut child = runtime
        .command(&runtime.python)
        .args(["-c", MODEL_PROBE])
        .stdout(Stdio::piped())
        .spawn()
        .context("Could not start the model probes")?;
    let deadline = Instant::now() + Duration::from_secs(40);
    while child.try_wait()?.is_none() {
        if Instant::now() >= deadline {
            #[cfg(windows)]
            let _ = stop_child(&mut child);
            #[cfg(not(windows))]
            {
                let _ = child.kill();
                let _ = child.wait();
            }
            bail!("The OpenViking model probes timed out");
        }
        thread::sleep(INTERVAL);
    }
    let output = child.wait_with_output()?;
    let [vlm, embedding]: [Value; 2] = serde_json::from_slice(&output.stdout)
        .ok()
        .filter(|_| output.status.success())
        .ok_or_else(|| anyhow!("Could not run the OpenViking model probes"))?;
    let summarize = |value: Value| {
        let ok = value["ok"] == true;
        let code = value["code"].as_str().unwrap_or("failed");
        let error = match code {
            "unsupported"
            | "invalidResponse"
            | "timeout"
            | "invalid_request"
            | "network"
            | "authentication_error"
            | "rate_limit_error"
            | "permission_error" => code,
            _ => "failed",
        };
        (ok, value["ms"].as_u64(), (!ok).then(|| error.to_owned()))
    };
    let (vlm_ok, vlm_ms, vlm_error) = summarize(vlm);
    let (embedding_ok, embedding_ms, embedding_error) = summarize(embedding);
    Ok(
        json!({ "vlm_ok": vlm_ok, "vlm_ms": vlm_ms, "vlm_error": vlm_error,
        "embedding_ok": embedding_ok, "embedding_ms": embedding_ms, "embedding_error": embedding_error }),
    )
}

fn validate_history_sources(sources: &str) -> Result<()> {
    ensure!(
        sources.split(',').all(|source| {
            !source.is_empty() && source.bytes().all(|byte| byte.is_ascii_lowercase())
        }),
        "History sources must be comma-separated lowercase names"
    );
    Ok(())
}

#[derive(Deserialize, Serialize)]
struct HistoryImportSummary {
    ok: bool,
    dry_run: bool,
    discovered: BTreeMap<String, u64>,
    planned_resources: Option<u64>,
    planned_chunks: Option<u64>,
    imported_resources: u64,
    committed_chunks: u64,
    skipped_noise: u64,
    skipped_cached: u64,
    failed_items: u64,
}

fn parse_history_summary(
    output: &[u8],
    dry_run: bool,
    success: bool,
) -> Result<HistoryImportSummary> {
    let invalid = || anyhow!("Unexpected OpenViking history import summary");
    let mut summary: HistoryImportSummary =
        serde_json::from_slice(output).map_err(|_| invalid())?;
    ensure!(
        summary.dry_run == dry_run
            && summary.ok == success
            && summary.ok == (summary.failed_items == 0),
        invalid()
    );
    // The importer may include private history or credentials in its diagnostics.
    // Only return counters and the supported source names.
    summary.discovered.retain(|source, _| {
        matches!(
            source.as_str(),
            "codex" | "claude" | "workbuddy" | "codebuddy"
        )
    });
    ensure!(!summary.discovered.is_empty(), invalid());
    Ok(summary)
}

fn import_history(
    runtime: &Runtime,
    port: u16,
    dry_run: bool,
    limit: Option<u32>,
    no_commit: bool,
    sources: Option<String>,
) -> Result<Value> {
    if let Some(sources) = &sources {
        validate_history_sources(sources)?;
    }
    let _import = HISTORY_IMPORT
        .try_lock()
        .map_err(|_| anyhow!("An OpenViking history import is already running"))?;
    let script = runtime.dir.join("scripts/import_history.py");
    ensure!(
        script.is_file(),
        "OpenViking history import script is missing (scripts/import_history.py)"
    );
    ensure!(
        runtime.python.is_file(),
        "OpenViking Python executable is missing"
    );
    let mut output = tempfile::tempfile().context("Could not capture history import output")?;
    let mut command = runtime.command(&runtime.python);
    command
        .arg(script)
        .arg("--json")
        .arg("--server")
        .arg(base_url(port))
        .env("PYTHONIOENCODING", "utf-8")
        .stdout(output.try_clone()?);
    if dry_run {
        command.arg("--dry-run");
    }
    if let Some(limit) = limit {
        command.args(["--limit", &limit.to_string()]);
    }
    if no_commit {
        command.arg("--no-commit");
    }
    if let Some(sources) = sources {
        command.args(["--sources", &sources]);
    }
    // The command runs on Tauri's blocking pool. Script output may contain history
    // or credentials, so only return validated counts or a fixed error message.
    let status = command
        .status()
        .context("Could not run the OpenViking history importer")?;
    const MAX_SUMMARY_BYTES: u64 = 1024 * 1024;
    ensure!(
        output.metadata()?.len() <= MAX_SUMMARY_BYTES,
        "OpenViking history summary is too large"
    );
    output.rewind()?;
    let mut bytes = Vec::new();
    output.take(MAX_SUMMARY_BYTES).read_to_end(&mut bytes)?;
    let summary = parse_history_summary(&bytes, dry_run, status.success())
        .with_context(|| format!("OpenViking history importer returned {status}"))?;
    Ok(serde_json::to_value(summary)?)
}

fn valid_api_request(method: &str, path: &str) -> bool {
    if !path.starts_with("/api/v1/") && path != "/health" {
        return false;
    }
    if path.contains(['#', '\\']) || path.chars().any(char::is_control) {
        return false;
    }
    let route = path.split_once('?').map_or(path, |(route, _)| route);
    match (method, route) {
        (
            "GET",
            "/health"
            | "/api/v1/fs/ls"
            | "/api/v1/fs/tree"
            | "/api/v1/content/read"
            | "/api/v1/content/abstract"
            | "/api/v1/content/overview"
            | "/api/v1/fs/stat",
        ) => true,
        ("POST", "/api/v1/search/find" | "/api/v1/content/write" | "/api/v1/sessions") => true,
        ("POST", route) => route
            .strip_prefix("/api/v1/sessions/")
            .and_then(|route| route.strip_suffix("/messages"))
            .is_some_and(|id| {
                !id.is_empty()
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            }),
        _ => false,
    }
}

fn proxy(
    client: &Client,
    port: u16,
    method: &str,
    path: &str,
    body: Option<Value>,
    secrets: &[String],
) -> Result<Value> {
    ensure!(
        valid_api_request(method, path),
        "Unsupported OpenViking API route"
    );
    let url = format!("{}{path}", base_url(port));
    let request = if method == "GET" {
        client.get(url)
    } else {
        client.post(url)
    };
    let request = match body {
        Some(body) => request.json(&body),
        None => request,
    };
    let response = request
        .timeout(Duration::from_secs(60))
        .send()
        .map_err(|_| anyhow!("Could not reach the local OpenViking API"))?;
    let status = response.status();
    let payload: Option<Value> = response.json().ok();
    if !status.is_success()
        || payload
            .as_ref()
            .is_some_and(|value| value["status"] == "error")
    {
        // The provider's error text may contain credentials or request data.
        let code = payload
            .as_ref()
            .and_then(|value| value.pointer("/error/code"))
            .and_then(Value::as_str)
            .filter(|value| {
                value.len() <= 48
                    && value
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'_')
            })
            .map(|code| format!(" / {}", redact_known(code.to_owned(), secrets)))
            .unwrap_or_default();
        bail!("OpenViking API request failed (HTTP {status}{code})");
    }
    let mut value = payload.ok_or_else(|| anyhow!("Unexpected OpenViking API response"))?;
    redact_value(&mut value, secrets);
    Ok(value)
}

pub fn execute(request: Request) -> Result<Value> {
    let runtime = discover_runtime();
    let client = client()?;
    let mut service = SERVICE
        .lock()
        .map_err(|_| anyhow!("OpenViking service state is unavailable"))?;
    let (opencode_auth_ready, mut secrets) = opencode_auth();
    let disk_config = read_config(&runtime.config);
    let config_error = disk_config.is_err();
    if let Ok(value) = &disk_config {
        collect_secrets(value, &mut secrets);
    }
    if let Some(path) = &runtime.cli_config {
        if let Ok(value) = read_config(path) {
            collect_secrets(&value, &mut secrets);
        }
    }
    let mut config =
        MemoryConfig::summarize(disk_config.as_ref().unwrap_or(&Value::Null), &runtime.dir);
    match request {
        Request::Snapshot => {}
        Request::Start => {
            disk_config.as_ref().map_err(|error| anyhow!("{error}"))?;
            service.start(&runtime, &config, &client)?;
        }
        Request::Stop => service.stop(&runtime, config.port, &client)?,
        Request::Restart => {
            disk_config.as_ref().map_err(|error| anyhow!("{error}"))?;
            ensure!(
                runtime.server.is_file() && runtime.config.is_file(),
                "OpenViking server executable or configuration is missing"
            );
            validate_host(&config.host)?;
            service.stop(&runtime, config.port, &client)?;
            service.start(&runtime, &config, &client)?;
        }
        Request::SaveConfig { config: update } => {
            ensure!(
                ![
                    &update.vlm_provider,
                    &update.vlm_model,
                    &update.embedding_provider,
                    &update.embedding_api_base,
                    &update.embedding_model,
                    &update.workspace,
                    &update.host
                ]
                .iter()
                .any(|field| field.contains("[redacted]")),
                "Replace masked values before saving OpenViking configuration"
            );
            let port = service.active_port(&runtime, config.port, &client);
            let active =
                (service.child.is_some() || health(&client, port).is_some()).then_some(port);
            save_config(&runtime, &update, active)?;
            config = MemoryConfig::summarize(&read_config(&runtime.config)?, &runtime.dir);
        }
        Request::TestModels => return test_models(&runtime),
        Request::ImportHistory {
            dry_run,
            limit,
            no_commit,
            sources,
        } => {
            let port = service.active_port(&runtime, config.port, &client);
            drop(service);
            return import_history(
                &runtime,
                port,
                dry_run.unwrap_or_default(),
                limit,
                no_commit.unwrap_or_default(),
                sources,
            );
        }
        Request::Api { method, path, body } => {
            let port = service.active_port(&runtime, config.port, &client);
            drop(service);
            return proxy(&client, port, &method, &path, body, &secrets);
        }
    }
    let port = service.active_port(&runtime, config.port, &client);
    let health = health(&client, port);
    let running = health.is_some() || service.child.is_some();
    let installed = runtime.server.is_file();
    let base = base_url(port);
    let snapshot = MemorySnapshot {
        installed,
        running,
        healthy: health.as_ref().is_some_and(|(healthy, _)| *healthy),
        version: health
            .map(|(_, version)| version)
            .or_else(|| runtime.installed_version()),
        runtime_dir: runtime.dir.clone(),
        config_path: runtime.config.clone(),
        studio_url: format!("{base}/studio/"),
        mcp_url: format!("{base}/mcp"),
        opencode_auth_ready,
        config,
        port,
        error: if config_error {
            Some("invalidConfig")
        } else if !installed && !running {
            Some("runtimeMissing")
        } else if !running && listening(port) {
            Some("portInUse")
        } else {
            None
        },
        log_tail: tail_log(&runtime.log_file(), &secrets).unwrap_or_default(),
    };
    let mut value = serde_json::to_value(snapshot)?;
    redact_value(&mut value, &secrets);
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_summary_excludes_credentials_and_updates_preserve_them() {
        let mut raw = json!({
            "vlm": { "model": "custom", "api_key": "vlm-credential" },
            "embedding": { "dense": { "api_key": "embedding-credential", "dimension": 1024 } },
            "server": { "port": 1940 }, "other": true
        });
        let mut summary = MemoryConfig::summarize(&raw, Path::new("/runtime"));
        assert_eq!(summary.vlm_model, "custom");
        assert_eq!(summary.embedding_dimension, 1024);
        assert_eq!(summary.port, 1940);
        assert!(!json!(&summary).to_string().contains("credential"));
        summary.vlm_model = "new-model".into();
        summary.apply(&mut raw).unwrap();
        assert_eq!(raw["vlm"]["model"], "new-model");
        assert_eq!(raw["vlm"]["api_key"], "vlm-credential");
        assert_eq!(raw["embedding"]["dense"]["api_key"], "embedding-credential");
        assert_eq!(raw["other"], true);
        let mut secrets = Vec::new();
        collect_secrets(&raw, &mut secrets);
        let mut value =
            json!({ "message": "rejected: embedding-credential", "api_key": "vlm-credential" });
        redact_value(&mut value, &secrets);
        assert_eq!(value["message"], "rejected: [redacted]");
        assert_eq!(value["api_key"], "[redacted]");
    }

    #[test]
    fn bypass_merges_both_variables_and_deduplicates_hosts() {
        assert_eq!(
            merge_no_proxy(" internal,LOCALHOST ", "internal, 127.0.0.1"),
            "internal,LOCALHOST,127.0.0.1,10.200.20.8,::1"
        );
        assert_eq!(merge_no_proxy("", ""), REQUIRED_BYPASS);
    }

    #[test]
    fn config_mirror_retains_each_files_credentials() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = Runtime {
            dir: dir.path().to_owned(),
            server: dir.path().join("openviking-server"),
            python: dir.path().join("python"),
            config: dir.path().join("ov.local.conf"),
            cli_config: Some(dir.path().join("ov.conf")),
        };
        let mirror = runtime.cli_config.as_ref().unwrap();
        fs::write(&runtime.config, r#"{"vlm":{"api_key":"server-test-only"}}"#).unwrap();
        fs::write(mirror, r#"{"vlm":{"api_key":"cli-test-only"}}"#).unwrap();
        let mut config = MemoryConfig::summarize(&Value::Null, dir.path());
        config.vlm_model = "custom-model".to_owned();
        config.port = 1940;
        save_config(&runtime, &config, Some(1933)).unwrap();
        for (path, key) in [
            (&runtime.config, "server-test-only"),
            (mirror, "cli-test-only"),
        ] {
            let saved = read_config(path).unwrap();
            assert_eq!(saved["vlm"]["api_key"], key);
            assert_eq!(saved["vlm"]["model"], "custom-model");
            assert_eq!(saved["server"]["port"], 1940);
        }
        assert_eq!(
            fs::read_to_string(runtime.logs().join("active-port")).unwrap(),
            "1933"
        );
    }

    #[test]
    fn log_tail_redacts_plain_and_encoded_credentials() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("openviking-server.log");
        fs::write(
            &file,
            "client test:key and test%3Akey\napi_key=older-key\nunfinished",
        )
        .unwrap();
        let tail = tail_log(&file, &["test:key".into()]).unwrap();
        assert!(tail.contains("[redacted]"));
        assert!(!tail.contains("test:key"));
        assert!(!tail.contains("test%3Akey"));
        assert!(!tail.contains("older-key"));
        assert!(!tail.contains("unfinished"));
    }

    #[test]
    fn history_import_request_accepts_optional_flags_and_validates_sources() {
        let request: Request = serde_json::from_value(json!({
            "action": "import_history", "dry_run": true, "limit": 12,
            "no_commit": true, "sources": "codex,claude,workbuddy",
        }))
        .unwrap();
        let Request::ImportHistory {
            dry_run: Some(true),
            limit: Some(12),
            no_commit: Some(true),
            sources: Some(sources),
        } = request
        else {
            panic!("history import flags did not deserialize");
        };
        assert!(validate_history_sources(&sources).is_ok());
        for source in [
            "",
            "codex,",
            "codex,,claude",
            "codex --json",
            "Codex",
            "codebuddy1",
        ] {
            assert!(validate_history_sources(source).is_err());
        }
        assert!(matches!(
            serde_json::from_value::<Request>(json!({"action": "import_history"})).unwrap(),
            Request::ImportHistory {
                dry_run: None,
                limit: None,
                no_commit: None,
                sources: None
            }
        ));
    }

    #[test]
    fn history_import_summary_only_exposes_counts() {
        let mut raw = json!({
            "ok": true, "dry_run": true, "discovered": { "codex": 2, "claude": 3, "hidden": 1 },
            "planned_resources": 4, "planned_chunks": 5, "imported_resources": 0,
            "committed_chunks": 0, "skipped_noise": 1, "skipped_cached": 0, "failed_items": 0,
            "errors": ["token=hidden"]
        });
        let preview = parse_history_summary(raw.to_string().as_bytes(), true, true).unwrap();
        assert_eq!(preview.planned_resources, Some(4));
        assert_eq!(preview.discovered["codex"], 2);
        assert!(!serde_json::to_string(&preview).unwrap().contains("hidden"));
        raw["ok"] = false.into();
        raw["dry_run"] = false.into();
        raw["imported_resources"] = 3.into();
        raw["failed_items"] = 1.into();
        let result = parse_history_summary(raw.to_string().as_bytes(), false, false).unwrap();
        assert_eq!(result.imported_resources, 3);
        assert_eq!(result.failed_items, 1);
        for output in [
            raw.to_string().as_bytes(),
            br#"{"status":"error","message":"token=hidden"}"#,
            b"invalid JSON with a token=hidden",
        ] {
            let error = parse_history_summary(output, true, true)
                .err()
                .unwrap()
                .to_string();
            assert!(!error.contains("hidden"));
        }
    }

    #[test]
    fn api_only_accepts_supported_loopback_routes() {
        assert!(valid_api_request("GET", "/health"));
        assert!(valid_api_request(
            "GET",
            "/api/v1/fs/ls?uri=viking%3A%2F%2Fresources"
        ));
        assert!(valid_api_request(
            "GET",
            "/api/v1/fs/tree?uri=viking%3A%2F%2Fresources"
        ));
        assert!(valid_api_request(
            "POST",
            "/api/v1/sessions/note_123/messages"
        ));
        for path in [
            "//127.0.0.1/api/v1/fs/ls",
            "/api/v1/../health",
            "/api/v1/%2e%2e/health",
            "/api/v1/admin/config",
            "/api/v1/fs/ls#fragment",
            "/api/v1/fs/ls?uri=a\r\nb",
        ] {
            assert!(!valid_api_request("GET", path), "{path}");
        }
        assert!(!valid_api_request("POST", "/api/v1/sessions/%2f/messages"));
        assert!(!valid_api_request("DELETE", "/api/v1/content/write"));
    }
}
