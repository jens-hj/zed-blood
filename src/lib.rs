//! Finds (or downloads) the Blood toolchain, starts the language server in `server/` in front of it, and
//! turns `blood run` tasks into debug sessions.

mod debug;
mod label;
mod toolchain;

use std::{env, fs, path::Path};
use zed_extension_api::{
    self as zed, BuildTaskDefinition, BuildTaskDefinitionTemplatePayload, DebugRequest,
    DebugScenario, LanguageServerId, Os, Result, TaskTemplate, Worktree,
    serde_json::{Value, json},
    settings::LspSettings,
};

/// The language server, written next to the extension's other files because Node cannot read them from here.
const SERVER: &[(&str, &str)] = &[
    ("actions.mjs", include_str!("../server/actions.mjs")),
    ("calls.mjs", include_str!("../server/calls.mjs")),
    ("checkouts.mjs", include_str!("../server/checkouts.mjs")),
    ("collide.mjs", include_str!("../server/collide.mjs")),
    ("complete.mjs", include_str!("../server/complete.mjs")),
    ("diagnostics.mjs", include_str!("../server/diagnostics.mjs")),
    ("files.mjs", include_str!("../server/files.mjs")),
    ("format.mjs", include_str!("../server/format.mjs")),
    ("hints.mjs", include_str!("../server/hints.mjs")),
    ("indexer.mjs", include_str!("../server/indexer.mjs")),
    ("infer.mjs", include_str!("../server/infer.mjs")),
    ("lexer.mjs", include_str!("../server/lexer.mjs")),
    ("library.mjs", include_str!("../server/library.mjs")),
    ("lint.mjs", include_str!("../server/lint.mjs")),
    ("main.mjs", include_str!("../server/main.mjs")),
    ("native.mjs", include_str!("../server/native.mjs")),
    ("navigate.mjs", include_str!("../server/navigate.mjs")),
    ("progress.mjs", include_str!("../server/progress.mjs")),
    ("render.mjs", include_str!("../server/render.mjs")),
    ("resolve.mjs", include_str!("../server/resolve.mjs")),
    ("rpc.mjs", include_str!("../server/rpc.mjs")),
    ("settings.mjs", include_str!("../server/settings.mjs")),
    ("syntax.mjs", include_str!("../server/syntax.mjs")),
    ("tables.mjs", include_str!("../server/tables.mjs")),
    ("text.mjs", include_str!("../server/text.mjs")),
    ("turns.mjs", include_str!("../server/turns.mjs")),
    ("workspace.mjs", include_str!("../server/workspace.mjs")),
];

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

/// Writes the server out and returns the path of its entry point.
fn install_server() -> Result<String> {
    fs::create_dir_all("server").map_err(|e| format!("cannot create the server directory: {e}"))?;
    for (name, source) in SERVER {
        let path = Path::new("server").join(name);
        if fs::read_to_string(&path).is_ok_and(|old| old == *source) {
            continue;
        }
        fs::write(&path, source).map_err(|e| format!("cannot write {name}: {e}"))?;
    }
    work_path("server/main.mjs")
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
        let node = zed::node_binary_path().or_else(|error| worktree.which("node").ok_or(error))?;
        // Most new objects are gone at once. With little room for them, 100 MB less stay in use.
        let mut args = vec!["--max-semi-space-size=8".to_string()];
        // Enough for the largest project we know. The server stops reading files before it runs out.
        if !limits_memory(&environment) {
            args.push("--max-old-space-size=1024".into());
        }
        args.extend([install_server()?, "--blood".into(), blood, "--".into()]);
        args.extend(arguments);
        Ok(zed::Command {
            command: node,
            args,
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

/// Whether the user has set how much memory Node may use, which an argument of ours would overrule.
fn limits_memory(environment: &[(String, String)]) -> bool {
    environment.iter().any(|(key, value)| {
        key == "NODE_OPTIONS" && value.replace('_', "-").contains("--max-old-space-size")
    })
}

/// A boolean in the user's `lsp.blood.settings`.
fn flag(settings: Option<&Value>, key: &str) -> Option<bool> {
    settings?.get(key)?.as_bool()
}

zed::register_extension!(Blood);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installs_every_file_of_the_server() {
        let mut files: Vec<_> = fs::read_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/server"))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .filter(|name| name.ends_with(".mjs"))
            .collect();
        files.sort();
        let installed: Vec<_> = SERVER.iter().map(|(name, _)| *name).collect();
        assert_eq!(installed, files);
    }

    #[test]
    fn leaves_a_memory_limit_of_the_users_own_alone() {
        let with = |value: &str| vec![("NODE_OPTIONS".to_string(), value.to_string())];
        assert!(limits_memory(&with(
            "--no-warnings --max-old-space-size=4096"
        )));
        assert!(limits_memory(&with("--max_old_space_size=4096")));
        assert!(!limits_memory(&with("--no-warnings")));
        assert!(!limits_memory(&[]));
    }
}
