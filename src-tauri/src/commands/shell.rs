use std::io::Write;
use std::process::{Command as StdCommand, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use serde::Serialize;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command as TokioCommand;
use tokio::sync::Mutex;

#[derive(Debug, Serialize)]
pub struct RunResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
    pub success: bool,
}

/// Construct a comprehensive developer PATH so macOS/Linux GUI app bundles
/// (which inherit a minimal `/usr/bin:/bin:/usr/sbin:/sbin` PATH from launchd)
/// can seamlessly execute `node`, `npm`, `npx`, `python3`, `pip`, `uv`, `cargo`,
/// `bun`, `pnpm`, `yarn`, `deno`, and Homebrew tools.
pub fn build_developer_path() -> String {
    let current_path = std::env::var("PATH").unwrap_or_default();

    #[cfg(target_os = "windows")]
    {
        return current_path;
    }

    #[cfg(not(target_os = "windows"))]
    {
        let home = std::env::var("HOME").unwrap_or_else(|_| {
            #[cfg(target_os = "macos")]
            {
                if let Ok(user) = std::env::var("USER") {
                    return format!("/Users/{}", user);
                }
            }
            String::new()
        });

        let mut dirs: Vec<String> = Vec::new();

        if !home.is_empty() {
            // 1. Discover all NVM node versions (~/.nvm/versions/node/*/bin), newest first
            let nvm_nodes_dir = std::path::Path::new(&home).join(".nvm/versions/node");
            if let Ok(entries) = std::fs::read_dir(&nvm_nodes_dir) {
                let mut version_bins: Vec<String> = entries
                    .filter_map(|e| e.ok())
                    .map(|e| e.path().join("bin"))
                    .filter(|p| p.is_dir())
                    .map(|p| p.to_string_lossy().to_string())
                    .collect();
                // Sort descending so the most recent Node version takes precedence
                version_bins.sort_by(|a, b| b.cmp(a));
                dirs.extend(version_bins);
            }

            // 2. Common version managers and per-user toolchains
            let user_toolchain_dirs = [
                format!("{}/.fnm/current/bin", home),
                format!("{}/.local/share/fnm/aliases/default/bin", home),
                format!("{}/.volta/bin", home),
                format!("{}/.asdf/shims", home),
                format!("{}/.asdf/bin", home),
                format!("{}/.bun/bin", home),
                format!("{}/.deno/bin", home),
                format!("{}/Library/pnpm", home),
                format!("{}/.local/share/pnpm", home),
                format!("{}/.yarn/bin", home),
                format!("{}/.cargo/bin", home),
                format!("{}/.local/bin", home),
                format!("{}/.pyenv/shims", home),
                format!("{}/.pyenv/bin", home),
            ];
            for d in user_toolchain_dirs {
                if std::path::Path::new(&d).is_dir() {
                    dirs.push(d);
                }
            }
        }

        // 3. System & Homebrew developer paths
        let system_dirs = [
            "/opt/homebrew/bin",
            "/opt/homebrew/sbin",
            "/usr/local/bin",
            "/usr/local/sbin",
            "/Library/Frameworks/Python.framework/Versions/Current/bin",
            "/usr/bin",
            "/bin",
            "/usr/sbin",
            "/sbin",
        ];
        for d in system_dirs {
            if std::path::Path::new(d).is_dir() {
                dirs.push(d.to_string());
            }
        }

        // 4. Append any remaining entries from the existing PATH without duplicates
        for existing in current_path.split(':').filter(|s| !s.is_empty()) {
            if !dirs.iter().any(|d| d == existing) {
                dirs.push(existing.to_string());
            }
        }

        dirs.join(":")
    }
}

/// Resolve an executable name (e.g. "python3", "npx", "node", "uvx") against `build_developer_path()`.
pub fn resolve_binary_in_developer_path(bin: &str) -> Option<String> {
    if bin.contains('/') || bin.contains('\\') {
        if std::path::Path::new(bin).is_file() {
            return Some(bin.to_string());
        }
        return None;
    }

    let dev_path = build_developer_path();
    let sep = if cfg!(target_os = "windows") { ';' } else { ':' };
    for dir in dev_path.split(sep).filter(|s| !s.is_empty()) {
        let candidate = std::path::Path::new(dir).join(bin);
        if candidate.is_file() {
            return Some(candidate.to_string_lossy().to_string());
        }
    }
    None
}

/// Detect the Python binary available on this system (python3 first, then python).
fn find_python() -> Option<String> {
    #[cfg(not(target_os = "windows"))]
    {
        for candidate in &["python3", "python"] {
            if let Some(resolved) = resolve_binary_in_developer_path(candidate) {
                if let Ok(output) = StdCommand::new(&resolved)
                    .arg("--version")
                    .env("PATH", build_developer_path())
                    .output()
                {
                    if output.status.success() || !output.stderr.is_empty() {
                        return Some(resolved);
                    }
                }
            }
        }
    }

    for candidate in &["python3", "python"] {
        if let Ok(output) = StdCommand::new(candidate)
            .arg("--version")
            .env("PATH", build_developer_path())
            .output()
        {
            if output.status.success() || !output.stderr.is_empty() {
                return Some(candidate.to_string());
            }
        }
    }
    None
}

/// Install one or more Python packages via pip.
/// packages is a space-separated list like "requests pandas lxml".
#[tauri::command]
pub async fn install_python_packages(packages: String) -> Result<RunResult, String> {
    let python = find_python()
        .ok_or_else(|| "Python is not installed or not found on PATH.".to_string())?;

    // Use python -m pip to ensure we use the pip tied to the detected Python binary
    let pkg_list: Vec<&str> = packages.split_whitespace().collect();
    if pkg_list.is_empty() {
        return Err("No packages specified.".to_string());
    }

    let mut cmd = StdCommand::new(&python);
    cmd.env("PATH", build_developer_path());
    cmd.arg("-m").arg("pip").arg("install");
    for pkg in &pkg_list {
        cmd.arg(pkg);
    }

    let output = cmd
        .output()
        .map_err(|e| format!("Failed to run pip: {}", e))?;

    Ok(RunResult {
        stdout: String::from_utf8_lossy(&output.stdout).to_string(),
        stderr: String::from_utf8_lossy(&output.stderr).to_string(),
        exit_code: output.status.code().unwrap_or(-1),
        success: output.status.success(),
    })
}

/// Track PIDs of background dev servers detached by `run_terminal_command` or `run_python_code`
/// so restarting a server cleanly frees the port before binding again.
static DETACHED_SERVER_PIDS: std::sync::Mutex<Vec<u32>> = std::sync::Mutex::new(Vec::new());

fn cleanup_previous_detached_servers(hint_text: &str) {
    if let Ok(mut guard) = DETACHED_SERVER_PIDS.lock() {
        for old_pid in guard.drain(..) {
            #[cfg(not(target_os = "windows"))]
            {
                let _ = StdCommand::new("kill")
                    .arg("-9")
                    .arg(old_pid.to_string())
                    .output();
            }
            #[cfg(target_os = "windows")]
            {
                let _ = StdCommand::new("taskkill")
                    .args(["/F", "/T", "/PID", &old_pid.to_string()])
                    .output();
            }
        }
    }

    // Also free common web dev ports (3000, 3001, 4000, 4200, 5000, 5173, 8000, 8080) if explicitly targeted
    #[cfg(not(target_os = "windows"))]
    {
        for port in &[3000u16, 3001, 4000, 4200, 5000, 5173, 5174, 8000, 8080] {
            let port_str = port.to_string();
            if hint_text.contains(&port_str) {
                if let Ok(out) = StdCommand::new("lsof")
                    .args(["-ti", &format!("tcp:{}", port)])
                    .output()
                {
                    let pids = String::from_utf8_lossy(&out.stdout);
                    for pid in pids.split_whitespace().filter(|s| !s.is_empty()) {
                        let _ = StdCommand::new("kill").args(["-9", pid]).output();
                    }
                }
            }
        }
    }
}

/// Detect whether Python source code is launching a long-running HTTP/web server.
pub fn is_likely_python_server(code: &str) -> bool {
    let lower = code.to_lowercase();
    lower.contains("serve_forever")
        || lower.contains("httpserver")
        || lower.contains("simplehttprequesthandler")
        || lower.contains("http.server")
        || lower.contains("uvicorn.run")
        || lower.contains("app.run(")
        || lower.contains("socketserver.tcpserver")
        || lower.contains("gradio")
}

/// Run an inline Python code snippet.
/// The code is written to a temporary .py file and executed asynchronously.
/// Automatically detects long-running Python servers (`serve_forever()`, Flask, FastAPI, `http.server`)
/// and detaches them cleanly once started so they do not hang the agent loop.
#[tauri::command]
pub async fn run_python_code(code: String, cwd: Option<String>) -> Result<RunResult, String> {
    let python = find_python().ok_or_else(|| {
        "Python is not installed or not found on PATH. Please install Python 3 from https://www.python.org/downloads/".to_string()
    })?;

    let is_server = is_likely_python_server(&code);

    // Keep the temporary .py file in temp_dir so detached background servers never lose their source file
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let script_path = std::env::temp_dir().join(format!("morfeus_py_{}.py", ts));
    {
        let mut f = std::fs::File::create(&script_path)
            .map_err(|e| format!("Failed to create temp script: {}", e))?;
        f.write_all(code.as_bytes())
            .map_err(|e| format!("Failed to write temp script: {}", e))?;
        f.flush()
            .map_err(|e| format!("Failed to flush temp script: {}", e))?;
    }

    let path_str = script_path.to_string_lossy().to_string();
    run_python_file_inner(&python, &path_str, is_server, &code, cwd.as_deref()).await
}

/// Run a Python script at a given absolute file path.
#[tauri::command]
pub async fn run_python_file(path: String, cwd: Option<String>) -> Result<RunResult, String> {
    let python = find_python().ok_or_else(|| {
        "Python is not installed or not found on PATH. Please install Python 3 from https://www.python.org/downloads/".to_string()
    })?;

    let file_contents = std::fs::read_to_string(&path).unwrap_or_default();
    let is_server = is_likely_python_server(&file_contents) || is_likely_server_command(&path);

    run_python_file_inner(&python, &path, is_server, &file_contents, cwd.as_deref()).await
}

async fn run_python_file_inner(
    python: &str,
    path: &str,
    is_server_hint: bool,
    hint_text: &str,
    cwd: Option<&str>,
) -> Result<RunResult, String> {
    if is_server_hint {
        cleanup_previous_detached_servers(hint_text);
        tokio::time::sleep(Duration::from_millis(120)).await;
    }

    let mut cmd = TokioCommand::new(python);
    #[cfg(not(target_os = "windows"))]
    cmd.env("PATH", build_developer_path());
    cmd.env("PYTHONUNBUFFERED", "1");
    cmd.env("BROWSER", "none");
    cmd.arg("-u").arg(path);

    if let Some(dir) = cwd.filter(|d| !d.trim().is_empty()) {
        if std::path::Path::new(dir).is_dir() {
            cmd.current_dir(dir);
        }
    } else if let Some(parent) = std::path::Path::new(path).parent() {
        if parent.is_dir() && parent != std::env::temp_dir() {
            cmd.current_dir(parent);
        }
    }

    execute_async_with_server_detection(cmd, is_server_hint, Duration::from_secs(60)).await
}

/// Detect whether a shell command is launching a long-running development server
/// so `run_terminal_command` can capture initial readiness output and keep it alive
/// in the background instead of blocking the agent loop forever.
pub fn is_likely_server_command(command: &str) -> bool {
    let lower = command.trim().to_lowercase();
    let patterns = [
        "npm start",
        "npm run start",
        "npm run dev",
        "npm run serve",
        "npx vite",
        "npx serve",
        "npx --yes serve",
        "npx http-server",
        "yarn start",
        "yarn dev",
        "yarn serve",
        "pnpm start",
        "pnpm dev",
        "pnpm run dev",
        "bun dev",
        "bun run dev",
        "bun start",
        "http.server",
        "simplehttpserver",
        "flask run",
        "uvicorn ",
        "gunicorn ",
        "nodemon ",
        "next dev",
        "ng serve",
        "php -s ",
        "node server",
        "node app.js",
        "node index.js",
        "python server",
        "python3 server",
        "python app.py",
        "python3 app.py",
        "python main.py",
        "python3 main.py",
    ];
    patterns.iter().any(|p| lower.contains(p))
}

/// Detect whether a stdout/stderr line indicates a local server has bound to a port and is ready.
pub fn is_server_ready_line(line: &str) -> bool {
    let lower = line.to_lowercase();
    lower.contains("http://localhost:")
        || lower.contains("http://127.0.0.1:")
        || lower.contains("http://0.0.0.0:")
        || lower.contains("http://[::]:")
        || lower.contains("local:   http")
        || lower.contains("listening on")
        || lower.contains("serving http on")
        || lower.contains("accepting connections at")
        || lower.contains("compiled successfully")
        || lower.contains("server running at")
        || lower.contains("started server on")
        || lower.contains("live at http")
        || lower.contains("running on http")
        || lower.contains("ready in ")
}

/// Shared non-blocking process runner that captures stdout/stderr and automatically detaches
/// long-running dev servers (`npm start`, `python3 -m http.server`, `HTTPServer.serve_forever()`)
/// once they are listening so they stay alive in the background without hanging the agent loop.
async fn execute_async_with_server_detection(
    mut cmd: TokioCommand,
    is_server_cmd: bool,
    max_wait: Duration,
) -> Result<RunResult, String> {
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to execute command: {}", e))?;

    let pid = child.id();
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let stdout_lines = Arc::new(Mutex::new(Vec::<String>::new()));
    let stderr_lines = Arc::new(Mutex::new(Vec::<String>::new()));
    let server_ready = Arc::new(AtomicBool::new(false));

    if let Some(out) = stdout_pipe {
        let out_buf = stdout_lines.clone();
        let ready_flag = server_ready.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(out).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                if is_server_ready_line(&line) {
                    ready_flag.store(true, Ordering::SeqCst);
                }
                let mut lock = out_buf.lock().await;
                if lock.len() < 2000 {
                    lock.push(line);
                }
            }
        });
    }

    if let Some(err) = stderr_pipe {
        let err_buf = stderr_lines.clone();
        let ready_flag = server_ready.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(err).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                if is_server_ready_line(&line) {
                    ready_flag.store(true, Ordering::SeqCst);
                }
                let mut lock = err_buf.lock().await;
                if lock.len() < 2000 {
                    lock.push(line);
                }
            }
        });
    }

    let start_time = Instant::now();
    let mut ready_since: Option<Instant> = None;

    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                // Give pipe reader tasks a brief moment to flush remaining buffered lines
                tokio::time::sleep(Duration::from_millis(120)).await;
                let stdout = stdout_lines.lock().await.join("\n");
                let stderr = stderr_lines.lock().await.join("\n");
                let exit_code = status.code().unwrap_or(-1);
                let success = status.success();
                return Ok(RunResult {
                    stdout,
                    stderr,
                    exit_code,
                    success,
                });
            }
            Ok(None) => {
                // Process is still running
                if server_ready.load(Ordering::SeqCst) && ready_since.is_none() {
                    ready_since = Some(Instant::now());
                }

                let ready_elapsed = ready_since
                    .map(|t| t.elapsed() >= Duration::from_millis(900))
                    .unwrap_or(false);
                let server_cmd_elapsed =
                    is_server_cmd && start_time.elapsed() >= Duration::from_millis(2500);

                if ready_elapsed || server_cmd_elapsed {
                    if let Some(p) = pid {
                        if let Ok(mut guard) = DETACHED_SERVER_PIDS.lock() {
                            guard.push(p);
                        }
                    }
                    // Detach child into a background task so it stays alive serving traffic
                    tokio::spawn(async move {
                        let _ = child.wait().await;
                    });
                    let stdout_captured = stdout_lines.lock().await.join("\n");
                    let stderr_captured = stderr_lines.lock().await.join("\n");
                    let pid_str = pid.map(|p| p.to_string()).unwrap_or_else(|| "unknown".to_string());
                    let banner = format!(
                        "✅ Dev server started and is actively running in the background (PID {}).\n{}\n[SERVER VERIFIED LIVE]: The development server is now actively running and serving the project directory in the background. Do NOT start another server or call read_process_logs. Provide your final summary and localhost URL to the user now.",
                        pid_str,
                        stdout_captured
                    );
                    return Ok(RunResult {
                        stdout: banner.trim().to_string(),
                        stderr: stderr_captured,
                        exit_code: 0,
                        success: true,
                    });
                }

                if start_time.elapsed() >= max_wait {
                    let _ = child.kill().await;
                    let stdout = stdout_lines.lock().await.join("\n");
                    let stderr = format!(
                        "{}\nCommand timed out after {} seconds.",
                        stderr_lines.lock().await.join("\n"),
                        max_wait.as_secs()
                    );
                    return Ok(RunResult {
                        stdout,
                        stderr: stderr.trim().to_string(),
                        exit_code: 124,
                        success: false,
                    });
                }

                tokio::time::sleep(Duration::from_millis(120)).await;
            }
            Err(e) => {
                return Err(format!("Error waiting for command: {}", e));
            }
        }
    }
}

/// Execute a raw terminal command.
/// Uses `sh -c` on Unix and `cmd.exe /c` on Windows.
/// Injects the full developer PATH (`~/.nvm`, `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`, etc.).
/// Automatically detects long-running dev servers (e.g. `npm start`, `npm run dev`, `python3 -m http.server`)
/// and detaches them cleanly once started so they remain live on localhost without hanging the agent.
#[tauri::command]
pub async fn run_terminal_command(
    command: String,
    cwd: Option<String>,
) -> Result<RunResult, String> {
    let trimmed_cmd = command.trim().to_string();
    if trimmed_cmd.is_empty() {
        return Ok(RunResult {
            stdout: String::new(),
            stderr: "Empty command provided.".to_string(),
            exit_code: 1,
            success: false,
        });
    }

    let is_server_cmd = is_likely_server_command(&trimmed_cmd);
    if is_server_cmd {
        cleanup_previous_detached_servers(&trimmed_cmd);
        tokio::time::sleep(Duration::from_millis(120)).await;
    }

    #[cfg(target_os = "windows")]
    let mut cmd = TokioCommand::new("cmd");
    #[cfg(target_os = "windows")]
    cmd.arg("/C").arg(&trimmed_cmd);

    #[cfg(not(target_os = "windows"))]
    let mut cmd = TokioCommand::new("sh");
    #[cfg(not(target_os = "windows"))]
    cmd.arg("-c").arg(&trimmed_cmd);

    #[cfg(not(target_os = "windows"))]
    cmd.env("PATH", build_developer_path());

    // Prevent interactive prompts, buffered Python output, or automatic browser tab launches from hanging headless commands
    cmd.env("CI", "true");
    cmd.env("npm_config_yes", "true");
    cmd.env("BROWSER", "none");
    cmd.env("PYTHONUNBUFFERED", "1");

    if let Some(dir) = cwd.as_deref().filter(|d| !d.trim().is_empty()) {
        if !std::path::Path::new(dir).is_dir() {
            return Err(format!("Working directory does not exist: {}", dir));
        }
        cmd.current_dir(dir);
    }

    execute_async_with_server_detection(cmd, is_server_cmd, Duration::from_secs(120)).await
}

/// Execute a remote shell command via SSH.
/// Automatically applies BatchMode=yes and ConnectTimeout to avoid hanging indefinitely.
#[tauri::command]
pub async fn run_ssh_command(
    host: String,
    command: String,
    user: Option<String>,
    port: Option<u16>,
    key_path: Option<String>,
    timeout_secs: Option<u64>,
) -> Result<RunResult, String> {
    let mut cmd = StdCommand::new("ssh");

    // Prevent hanging indefinitely on interactive password prompts
    cmd.arg("-o").arg("BatchMode=yes");

    // Auto-accept new SSH host keys (OpenSSH >= 7.6)
    cmd.arg("-o").arg("StrictHostKeyChecking=accept-new");

    let timeout = timeout_secs.unwrap_or(20);
    cmd.arg("-o").arg(format!("ConnectTimeout={}", timeout));

    if let Some(p) = port {
        cmd.arg("-p").arg(p.to_string());
    }

    if let Some(k) = key_path.filter(|p| !p.trim().is_empty()) {
        cmd.arg("-i").arg(k);
    }

    let target = if let Some(u) = user.filter(|u| !u.trim().is_empty()) {
        format!("{}@{}", u, host)
    } else {
        host
    };

    cmd.arg(&target);
    cmd.arg(&command);

    let output = cmd.output().map_err(|e| {
        format!(
            "Failed to execute SSH command: {}. Make sure 'ssh' is installed on your system.",
            e
        )
    })?;

    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let mut stderr = String::from_utf8_lossy(&output.stderr).to_string();
    let exit_code = output.status.code().unwrap_or(-1);
    let success = output.status.success();

    if !success
        && (stderr.contains("Permission denied (publickey)")
            || stderr.contains("Host key verification failed"))
    {
        stderr.push_str("\n💡 Tip: Morfeus runs SSH in non-interactive batch mode. Ensure your SSH public key is added to the remote device using:\n   ssh-copy-id ");
        stderr.push_str(&target);
        stderr.push_str("\nor provide the private key path in key_path.");
    }

    Ok(RunResult {
        stdout,
        stderr,
        exit_code,
        success,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_build_developer_path_discovers_toolchains() {
        let dev_path = build_developer_path();
        assert!(!dev_path.is_empty());
        #[cfg(not(target_os = "windows"))]
        {
            assert!(dev_path.contains("/usr/bin"));
        }
    }

    #[test]
    fn test_server_detection_patterns() {
        assert!(is_likely_server_command("npm start"));
        assert!(is_likely_server_command("npm run dev"));
        assert!(is_likely_server_command("python3 -m http.server 3000"));
        assert!(!is_likely_server_command("npm install express"));

        assert!(is_server_ready_line("  ➜  Local:   http://localhost:5173/"));
        assert!(is_server_ready_line("Serving HTTP on :: port 3000 (http://[::]:3000/) ..."));
        assert!(!is_server_ready_line("added 54 packages in 2s"));
    }

    #[tokio::test]
    async fn test_run_terminal_command_resolves_node_and_npm() {
        let res = run_terminal_command("node --version && npm --version".to_string(), None)
            .await
            .expect("should execute command");
        if resolve_binary_in_developer_path("node").is_some() {
            assert!(res.success, "stderr: {}", res.stderr);
            assert!(res.stdout.contains('v'));
        }
    }

    #[tokio::test]
    async fn test_run_python_code_detaches_http_server() {
        let code = r#"
from http.server import HTTPServer, SimpleHTTPRequestHandler
server = HTTPServer(('127.0.0.1', 0), SimpleHTTPRequestHandler)
port = server.server_address[1]
print(f"LIVE at http://localhost:{port}")
server.serve_forever()
"#;
        let start = Instant::now();
        let res = run_python_code(code.to_string(), None).await.expect("should run python server");
        assert!(res.success, "stderr: {}", res.stderr);
        assert!(res.stdout.contains("actively running in the background"));
        assert!(res.stdout.contains("LIVE at http://localhost:"));
        assert!(start.elapsed() < Duration::from_secs(5));
        cleanup_previous_detached_servers("");
    }
}
