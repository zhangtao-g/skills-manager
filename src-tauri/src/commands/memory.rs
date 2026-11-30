use serde_json::Value;

use crate::core::memory;

#[tauri::command]
pub async fn memory_request(request: memory::Request) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        memory::execute(request).map_err(|error| format!("{error:#}"))
    })
    .await
    .map_err(|_| "OpenViking operation did not finish".to_string())?
}
