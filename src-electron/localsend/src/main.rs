#[path = "../../../apps/readest-app/src-tauri/src/localsend/events.rs"]
mod events;
#[path = "../../../apps/readest-app/src-tauri/src/localsend/host.rs"]
mod host;
#[path = "../../../apps/readest-app/src-tauri/src/localsend/identity.rs"]
mod identity;
#[path = "../../../apps/readest-app/src-tauri/src/localsend/operations.rs"]
mod operations;
#[path = "../../../apps/readest-app/src-tauri/src/localsend/service.rs"]
mod service;

use host::LocalSendHost;
use operations::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    io::{self, Write},
    path::PathBuf,
};
use tokio::io::{AsyncBufReadExt, BufReader};

#[derive(Clone)]
struct ElectronHost(PathBuf, LocalSendState);

fn write_message(value: Value) -> Result<(), String> {
    let mut output = io::stdout().lock();
    writeln!(output, "{value}")
        .and_then(|_| output.flush())
        .map_err(|e| e.to_string())
}

impl LocalSendHost for ElectronHost {
    fn state(&self) -> Option<LocalSendState> {
        Some(self.1.clone())
    }
    fn data_dir(&self) -> Result<PathBuf, String> {
        Ok(self.0.clone())
    }
    fn emit<P: Serialize + Clone>(&self, name: &str, payload: P) -> Result<(), String> {
        write_message(json!({ "event": name, "payload": payload }))
    }
}

#[derive(Deserialize)]
struct Request {
    id: u64,
    #[serde(flatten)]
    cmd: Command,
}

#[derive(Deserialize)]
#[serde(tag = "command", content = "args", rename_all_fields = "camelCase")]
enum Command {
    Start {
        alias: String,
        device_model: String,
    },
    Stop {},
    Status {},
    Devices {},
    Announce {
        scan: bool,
    },
    Alive {},
    Discoverable {
        active: bool,
    },
    Respond {
        session_id: String,
        accept_file_ids: Option<Vec<String>>,
    },
    CancelReceive {
        session_id: String,
    },
    Send {
        fingerprint: String,
        files: Vec<events::SendFileInput>,
    },
    CancelSend {},
}

async fn execute(
    cmd: Command,
    host: &ElectronHost,
    state: &LocalSendState,
) -> Result<Value, String> {
    Ok(match cmd {
        Command::Start {
            alias,
            device_model,
        } => json!(localsend_start(host.clone(), state, alias, device_model).await?),
        Command::Stop {} => json!(localsend_stop(host.clone(), state).await?),
        Command::Status {} => json!(localsend_get_status(state).await?),
        Command::Devices {} => json!(localsend_list_devices(state).await?),
        Command::Announce { scan } => json!(localsend_announce(state, scan).await?),
        Command::Alive {} => json!(localsend_is_alive(state).await?),
        Command::Discoverable { active } => json!(localsend_set_discoverable(state, active).await?),
        Command::Respond {
            session_id,
            accept_file_ids,
        } => json!(localsend_respond(host.clone(), state, session_id, accept_file_ids).await?),
        Command::CancelReceive { session_id } => {
            json!(localsend_cancel_receive(state, session_id).await?)
        }
        Command::Send { fingerprint, files } => {
            json!(localsend_send_files(host.clone(), state, fingerprint, files).await?)
        }
        Command::CancelSend {} => json!(localsend_cancel_send(state).await?),
    })
}

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let state = LocalSendState::default();
    let host = ElectronHost(
        std::env::args_os()
            .nth(1)
            .ok_or("Missing App data directory")?
            .into(),
        state.clone(),
    );
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = lines.next_line().await? {
        let request: Request = serde_json::from_str(&line)?;
        let result = match execute(request.cmd, &host, &state).await {
            Ok(value) => json!({"id":request.id,"value":value}),
            Err(error) => json!({"id":request.id,"error":error}),
        };
        write_message(result)?;
    }
    localsend_stop(host, &state).await?;
    Ok(())
}
