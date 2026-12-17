use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use serde::Serialize;
use tauri::{command, State};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, Mutex};

const MAX_LOG_LINES: usize = 1000;

#[derive(Debug, Serialize, Clone)]
pub struct ProcessSummary {
    pub id: String,
    pub command: String,
    pub cwd: Option<String>,
    pub running: bool,
    pub pid: Option<u32>,
    pub started_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub initial_logs: Option<String>,
}

#[derive(Debug, Serialize, Clone)]
pub struct ProcessLogs {
    pub id: String,
    pub running: bool,
    pub lines: Vec<String>,
}

struct ActiveProcess {
    command: String,
    cwd: Option<String>,
    running: Arc<AtomicBool>,
    pid: Option<u32>,
    started_at: u64,
    logs: Arc<Mutex<Vec<String>>>,
    kill_tx: mpsc::Sender<()>,
}

#[derive(Clone, Default)]
pub struct ProcessState {
    processes: Arc<Mutex<HashMap<String, ActiveProcess>>>,
}

#[command]
pub async fn spawn_background_process(
    id: String,
    command: String,
    cwd: Option<String>,
    state: State<'_, ProcessState>,
) -> Result<ProcessSummary, String> {
    let trimmed_cmd = command.trim().to_string();
    if trimmed_cmd.is_empty() {
        return Err("Cannot spawn background process with an empty command.".to_string());
    }

    // If a process with this ID is already running, stop it first so restarts work seamlessly
    {
        let procs = state.processes.lock().await;
        if let Some(existing) = procs.get(&id) {
            if existing.running.load(Ordering::SeqCst) {
                let _ = existing.kill_tx.send(()).await;
            }
        }
    }
    tokio::time::sleep(Duration::from_millis(120)).await;

    #[cfg(target_os = "windows")]
    let mut cmd = Command::new("cmd");
    #[cfg(target_os = "windows")]
    cmd.arg("/C").arg(&trimmed_cmd);

    #[cfg(not(target_os = "windows"))]
    let mut cmd = Command::new("sh");
    #[cfg(not(target_os = "windows"))]
    cmd.arg("-c").arg(&trimmed_cmd);

    #[cfg(not(target_os = "windows"))]
    cmd.env("PATH", crate::commands::shell::build_developer_path());

    cmd.env("CI", "true");
    cmd.env("npm_config_yes", "true");
    cmd.env("BROWSER", "none");
    cmd.env("PYTHONUNBUFFERED", "1");

    if let Some(ref dir) = cwd {
        if !dir.trim().is_empty() {
            if !std::path::Path::new(dir).is_dir() {
                return Err(format!("Working directory does not exist: {}", dir));
            }
            cmd.current_dir(dir);
        }
    }

    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn background process: {}", e))?;

    let pid = child.id();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let running = Arc::new(AtomicBool::new(true));
    let logs = Arc::new(Mutex::new(Vec::<String>::new()));
    let (kill_tx, mut kill_rx) = mpsc::channel::<()>(1);

    let started_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let logs_clone = logs.clone();
    let running_clone = running.clone();
    let proc_id = id.clone();

    // Background task to read stdout, stderr, and monitor exit or kill signal
    tokio::spawn(async move {
        let stdout_reader = stdout.map(|s| BufReader::new(s).lines());
        let stderr_reader = stderr.map(|s| BufReader::new(s).lines());

        let logs_stdout = logs_clone.clone();
        if let Some(mut lines) = stdout_reader {
            let proc_id_c = proc_id.clone();
            tokio::spawn(async move {
                while let Ok(Some(line)) = lines.next_line().await {
                    let mut lock = logs_stdout.lock().await;
                    if lock.len() >= MAX_LOG_LINES {
                        lock.remove(0);
                    }
                    lock.push(format!("[{}] {}", proc_id_c, line));
                }
            });
        }

        let logs_stderr = logs_clone.clone();
        if let Some(mut lines) = stderr_reader {
            let proc_id_c = proc_id.clone();
            tokio::spawn(async move {
                while let Ok(Some(line)) = lines.next_line().await {
                    let mut lock = logs_stderr.lock().await;
                    if lock.len() >= MAX_LOG_LINES {
                        lock.remove(0);
                    }
                    lock.push(format!("[{}:err] {}", proc_id_c, line));
                }
            });
        }

        tokio::select! {
            res = child.wait() => {
                match res {
                    Ok(status) => {
                        let mut lock = logs_clone.lock().await;
                        lock.push(format!("--- Process exited with status: {} ---", status));
                    }
                    Err(e) => {
                        let mut lock = logs_clone.lock().await;
                        lock.push(format!("--- Process wait error: {} ---", e));
                    }
                }
                running_clone.store(false, Ordering::SeqCst);
            }
            _ = kill_rx.recv() => {
                let _ = child.kill().await;
                let mut lock = logs_clone.lock().await;
                lock.push("--- Process terminated by user ---".to_string());
                running_clone.store(false, Ordering::SeqCst);
            }
        }
    });

    {
        let mut procs = state.processes.lock().await;
        procs.insert(
            id.clone(),
            ActiveProcess {
                command: trimmed_cmd.clone(),
                cwd: cwd.clone(),
                running: running.clone(),
                pid,
                started_at,
                logs: logs.clone(),
                kill_tx,
            },
        );
    }

    // Wait up to 1.5s to capture initial startup logs or immediate exit status
    for _ in 0..10 {
        tokio::time::sleep(Duration::from_millis(150)).await;
        if !running.load(Ordering::SeqCst) {
            break;
        }
    }

    let is_still_running = running.load(Ordering::SeqCst);
    let captured_logs = {
        let lock = logs.lock().await;
        if lock.is_empty() {
            None
        } else {
            Some(lock.join("\n"))
        }
    };

    Ok(ProcessSummary {
        id,
        command: trimmed_cmd,
        cwd,
        running: is_still_running,
        pid,
        started_at,
        initial_logs: captured_logs,
    })
}

#[command]
pub async fn read_process_logs(
    id: String,
    tail: Option<usize>,
    state: State<'_, ProcessState>,
) -> Result<ProcessLogs, String> {
    let procs = state.processes.lock().await;
    let proc = procs
        .get(&id)
        .ok_or_else(|| format!("No process found with id '{}'", id))?;

    let is_running = proc.running.load(Ordering::SeqCst);
    let all_logs = proc.logs.lock().await;

    let count = tail.unwrap_or(100);
    let start_idx = if all_logs.len() > count {
        all_logs.len() - count
    } else {
        0
    };

    let lines = all_logs[start_idx..].to_vec();

    Ok(ProcessLogs {
        id,
        running: is_running,
        lines,
    })
}

#[command]
pub async fn kill_background_process(
    id: String,
    state: State<'_, ProcessState>,
) -> Result<bool, String> {
    let procs = state.processes.lock().await;
    if let Some(proc) = procs.get(&id) {
        if proc.running.load(Ordering::SeqCst) {
            let _ = proc.kill_tx.send(()).await;
            return Ok(true);
        }
        return Ok(false);
    }
    Err(format!("No process found with id '{}'", id))
}

#[command]
pub async fn list_background_processes(
    state: State<'_, ProcessState>,
) -> Result<Vec<ProcessSummary>, String> {
    let procs = state.processes.lock().await;
    let mut list = Vec::new();

    for (id, p) in procs.iter() {
        list.push(ProcessSummary {
            id: id.clone(),
            command: p.command.clone(),
            cwd: p.cwd.clone(),
            running: p.running.load(Ordering::SeqCst),
            pid: p.pid,
            started_at: p.started_at,
            initial_logs: None,
        });
    }

    Ok(list)
}
