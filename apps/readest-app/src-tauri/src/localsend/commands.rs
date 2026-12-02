use super::events::*;
use super::{host::LocalSendHost, operations, LocalSendState};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

impl<R: Runtime> LocalSendHost for AppHandle<R> {
    fn state(&self) -> Option<LocalSendState> {
        self.try_state::<LocalSendState>()
            .map(|s| s.inner().clone())
    }
    fn data_dir(&self) -> Result<std::path::PathBuf, String> {
        self.path().app_data_dir().map_err(|e| e.to_string())
    }

    fn emit<P: serde::Serialize + Clone>(&self, name: &str, payload: P) -> Result<(), String> {
        Emitter::emit(self, name, payload).map_err(|e| e.to_string())
    }
}

#[tauri::command]
pub async fn localsend_start<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, LocalSendState>,
    alias: String,
    device_model: String,
) -> Result<LocalSendStatus, String> {
    operations::localsend_start(app, state.inner(), alias, device_model).await
}

#[tauri::command]
pub async fn localsend_stop<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, LocalSendState>,
) -> Result<(), String> {
    operations::localsend_stop(app, state.inner()).await
}

#[tauri::command]
pub async fn localsend_get_status(
    state: State<'_, LocalSendState>,
) -> Result<LocalSendStatus, String> {
    operations::localsend_get_status(state.inner()).await
}

#[tauri::command]
pub async fn localsend_list_devices(
    state: State<'_, LocalSendState>,
) -> Result<Vec<DevicePayload>, String> {
    operations::localsend_list_devices(state.inner()).await
}

#[tauri::command]
pub async fn localsend_announce(
    state: State<'_, LocalSendState>,
    scan: bool,
) -> Result<(), String> {
    operations::localsend_announce(state.inner(), scan).await
}

#[tauri::command]
pub async fn localsend_is_alive(state: State<'_, LocalSendState>) -> Result<bool, String> {
    operations::localsend_is_alive(state.inner()).await
}

#[tauri::command]
pub async fn localsend_set_discoverable(
    state: State<'_, LocalSendState>,
    active: bool,
) -> Result<(), String> {
    operations::localsend_set_discoverable(state.inner(), active).await
}

#[tauri::command]
pub async fn localsend_respond<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, LocalSendState>,
    session_id: String,
    accept_file_ids: Option<Vec<String>>,
) -> Result<bool, String> {
    operations::localsend_respond(app, state.inner(), session_id, accept_file_ids).await
}

#[tauri::command]
pub async fn localsend_cancel_receive(
    state: State<'_, LocalSendState>,
    session_id: String,
) -> Result<(), String> {
    operations::localsend_cancel_receive(state.inner(), session_id).await
}

#[tauri::command]
pub async fn localsend_send_files<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, LocalSendState>,
    fingerprint: String,
    files: Vec<SendFileInput>,
) -> Result<(), String> {
    operations::localsend_send_files(app, state.inner(), fingerprint, files).await
}

#[tauri::command]
pub async fn localsend_cancel_send(state: State<'_, LocalSendState>) -> Result<(), String> {
    operations::localsend_cancel_send(state.inner()).await
}
