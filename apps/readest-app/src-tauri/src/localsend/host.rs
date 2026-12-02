use serde::Serialize;
use std::path::PathBuf;

pub trait LocalSendHost: Clone + Send + Sync + 'static {
    fn state(&self) -> Option<super::operations::LocalSendState>;
    fn data_dir(&self) -> Result<PathBuf, String>;
    fn emit<P: Serialize + Clone>(&self, name: &str, payload: P) -> Result<(), String>;
}
