use std::{sync::Arc, time::Duration};

use serde_json::Value;
use tauri::State;

use crate::core::{mcp, skill_store::SkillStore};

#[tauri::command]
pub async fn mcp_request(
    store: State<'_, Arc<SkillStore>>,
    project_id: Option<String>,
    request: mcp::Request,
) -> Result<Value, String> {
    let store = Arc::clone(store.inner());
    tauri::async_runtime::spawn_blocking(move || {
        mcp::execute(&store, project_id.as_deref(), request).map_err(|error| format!("{error:#}"))
    })
    .await
    .map_err(|_| "MCP operation did not finish".to_string())?
}

#[tauri::command]
pub async fn mcp_registry(query: String, cursor: Option<String>) -> Result<Value, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|_| "Could not initialize the MCP Registry connection".to_string())?;
    let mut request = client
        .get("https://registry.modelcontextprotocol.io/v0.1/servers")
        .query(&[
            ("search", query.trim()),
            ("limit", "24"),
            ("version", "latest"),
        ]);
    if let Some(cursor) = &cursor {
        request = request.query(&[("cursor", cursor)]);
    }
    let response = request
        .send()
        .await
        .and_then(|response| response.error_for_status())
        .map_err(|_| "Could not load the MCP Registry".to_string())?;
    response
        .json()
        .await
        .map_err(|_| "Unexpected MCP Registry response".to_string())
}
