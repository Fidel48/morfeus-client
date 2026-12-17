pub mod models;
pub mod commands;
pub mod lsp;
pub mod mcp;
pub mod logger;

use commands::voice::RecordingBuffer;
use commands::db::get_migrations;
use tauri_plugin_sql::Builder as SqlBuilder;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(
            SqlBuilder::default()
                .add_migrations(
                    "sqlite:morfeus.db",
                    get_migrations(),
                )
                .build(),
        )
        .manage(RecordingBuffer::default())
        .manage(commands::process::ProcessState::default())
        .manage(mcp::McpState::default())
        .manage(lsp::LspState::default())
        .setup(|_app| {
            // Auto-start Kokoro neural TTS server on app boot
            tauri::async_runtime::spawn(async {
                let _ = commands::voice::start_kokoro_server().await;
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // Kokoro + Phonon Neural TTS
            commands::voice::is_kokoro_running,
            commands::voice::start_kokoro_server,
            commands::voice::get_tts_engines_status,
            commands::voice::install_phonon_voices,
            commands::voice::kokoro_speak_native,
            commands::voice::kokoro_preview_native,
            // MCP
            mcp::mcp_start_server,
            mcp::mcp_list_tools,
            mcp::mcp_call_tool,
            mcp::mcp_stop_server,
            mcp::mcp_list_active_servers,
            mcp::mcp_import_claude_desktop,
            // LSP
            lsp::lsp_start_server,
            lsp::lsp_goto_definition,
            // Settings
            commands::settings::get_settings,
            commands::settings::save_settings,
            // LLM proxy (bypasses CORS — all API calls go through Rust)
            commands::llm::proxy_test_connection,
            commands::llm::proxy_fetch_models,
            commands::llm::proxy_get_ollama_context,
            commands::llm::proxy_stream_chat,
            commands::llm::proxy_cancel_stream,
            // Voice / STT
            commands::voice::start_recording,
            commands::voice::stop_recording,
            commands::voice::stop_and_transcribe,
            commands::voice::check_microphone,
            commands::voice::get_audio_devices,
            commands::voice::transcribe_native,
            commands::voice::speak_text,
            commands::voice::get_voices,
            commands::voice::stop_speaking,
            commands::voice::set_continuous_mode,
            commands::voice::set_ai_speaking,
            commands::voice::clear_recording_buffer,
            // Full-Duplex Hands-Free Voice
            commands::handsfree::start_handsfree_session,
            commands::handsfree::stop_handsfree_session,
            commands::handsfree::set_handsfree_tts_hold,
            commands::handsfree::set_handsfree_sensitivity,
            commands::handsfree::is_handsfree_active,
            // Web Tools
            commands::web::search_duckduckgo,
            commands::web::fetch_webpage,
            // Files
            commands::files::parse_local_file,
            commands::files::read_file_bytes,
            commands::files::read_text_file,
            commands::files::list_directory,
            commands::files::get_special_dirs,
            commands::files::search_files,
            commands::files::write_to_file,
            commands::files::delete_file,
            commands::files::grep_search,
            commands::files::read_file_range,
            commands::files::replace_in_file,
            commands::rules::find_project_rules,
            // YouTube
            commands::youtube::read_youtube_transcript,
            // Logger
            logger::append_system_log,
            logger::get_system_logs,
            logger::open_log_folder,
            // Shell / Script execution / SSH
            commands::shell::run_python_code,
            commands::shell::run_python_file,
            commands::shell::install_python_packages,
            commands::shell::run_terminal_command,
            commands::shell::run_ssh_command,
            // Background Process Runner (Phase 4)
            commands::process::spawn_background_process,
            commands::process::read_process_logs,
            commands::process::kill_background_process,
            commands::process::list_background_processes,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Morfeus");
}
