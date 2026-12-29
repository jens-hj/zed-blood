//! Finds (or downloads) the Blood toolchain and the language server in `server/`, starts the latter in front of the
//! former, and turns `blood run` tasks into debug sessions.

mod debug;
mod label;
mod server;
mod toolchain;

use std::env;
use zed_extension_api::{
    self as zed, BuildTaskDefinition, BuildTaskDefinitionTemplatePayload, DebugRequest,
    DebugScenario, LanguageServerId, Os, Result, TaskTemplate, Worktree,
    serde_json::{Value, json},
    settings::LspSettings,
};

struct Blood {
    toolchain: toolchain::Downloaded,
    /// The program in use when the shell would not find `blood` by itself.
    off_path: Option<String>,
}

/// Absolute path of a file in the extension's working directory.
fn work_path(name: &str) -> Result<String> {
    let dir = env::current_dir().map_err(|e| format!("no working directory: {e}"))?;
    Ok(dir.join(name).to_string_lossy().into_owned())
}

impl zed::Extension for Blood {
    fn new() -> Self {
        Self {
            toolchain: None,
            off_path: None,
        }
    }

    fn language_server_command(
        &mut self,
        id: &LanguageServerId,
        worktree: &Worktree,
    ) -> Result<zed::Command> {
        let settings = LspSettings::for_worktree(id.as_ref(), worktree).unwrap_or_default();
        // With `binary.path` set, Zed runs that program itself and never asks here.
        let (arguments, overrides) = match settings.binary {
            Some(binary) => (binary.arguments, binary.env),
            None => (None, None),
        };
        let mut environment = worktree.shell_env();
        if let Some(overrides) = overrides {
            environment.retain(|(key, _)| !overrides.contains_key(key));
            environment.extend(overrides);
        }

        let blood = toolchain::find(
            worktree,
            &environment,
            settings.settings.as_ref(),
            id,
            &mut self.toolchain,
        )?;
        self.off_path = worktree.which("blood").is_none().then(|| blood.clone());
        let arguments = arguments.unwrap_or_else(|| vec!["lsp".into()]);

        // `"extras": false` runs the toolchain's server alone.
        if flag(settings.settings.as_ref(), "extras") == Some(false) {
            return Ok(zed::Command {
                command: blood,
                args: arguments,
                env: environment,
            });
        }
        let server = server::find(&environment, settings.settings.as_ref(), id)?;
        Ok(zed::Command {
            command: server,
            args: server::arguments(blood, arguments, settings.settings.as_ref()),
            env: environment,
        })
    }

    fn language_server_initialization_options(
        &mut self,
        id: &LanguageServerId,
        worktree: &Worktree,
    ) -> Result<Option<Value>> {
        let settings = LspSettings::for_worktree(id.as_ref(), worktree)?;
        if flag(settings.settings.as_ref(), "extras") == Some(false) {
            return Ok(settings.initialization_options);
        }
        // Both, because the server replaces the latter when they change and keeps the former.
        Ok(Some(json!({
            "blood": settings.initialization_options,
            "settings": settings.settings,
        })))
    }

    fn language_server_workspace_configuration(
        &mut self,
        id: &LanguageServerId,
        worktree: &Worktree,
    ) -> Result<Option<Value>> {
        Ok(LspSettings::for_worktree(id.as_ref(), worktree)?.settings)
    }

    fn label_for_completion(
        &self,
        _id: &LanguageServerId,
        completion: zed::lsp::Completion,
    ) -> Option<zed::CodeLabel> {
        label::completion(completion)
    }

    fn label_for_symbol(
        &self,
        _id: &LanguageServerId,
        symbol: zed::lsp::Symbol,
    ) -> Option<zed::CodeLabel> {
        label::symbol(symbol)
    }

    /// `blood run` becomes `blood build --dev --symbols`, whose output the debugger then launches.
    fn dap_locator_create_scenario(
        &mut self,
        locator: String,
        task: TaskTemplate,
        label: String,
        adapter: String,
    ) -> Option<DebugScenario> {
        let (os, _) = zed::current_platform();
        let dir = work_path("debug").ok()?;
        let template = debug::build(task, os, &dir, self.off_path.as_deref())?;
        Some(DebugScenario {
            label,
            // GDB does not run on Apple silicon.
            adapter: if os == Os::Mac {
                "CodeLLDB".into()
            } else {
                adapter
            },
            build: Some(BuildTaskDefinition::Template(
                BuildTaskDefinitionTemplatePayload {
                    locator_name: Some(locator),
                    template,
                },
            )),
            config: "{}".into(),
            tcp_connection: None,
        })
    }

    fn run_dap_locator(
        &mut self,
        _locator: String,
        build: TaskTemplate,
    ) -> Result<DebugRequest, String> {
        debug::launch(build).map(DebugRequest::Launch)
    }
}

/// A boolean in the user's `lsp.blood.settings`.
fn flag(settings: Option<&Value>, key: &str) -> Option<bool> {
    settings?.get(key)?.as_bool()
}

zed::register_extension!(Blood);
