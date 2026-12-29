//! Finds (or downloads) the Blood toolchain, starts the language server in `server/` in front of it, and
//! turns `blood run` tasks into debug sessions.

mod label;
mod toolchain;

use std::{env, fs, path::Path};
use zed_extension_api::{
    self as zed, BuildTaskDefinition, BuildTaskDefinitionTemplatePayload, DebugRequest,
    DebugScenario, LanguageServerId, LaunchRequest, Os, Result, TaskTemplate, Worktree,
    serde_json::Value, settings::LspSettings,
};

/// The language server, written next to the extension's other files because Node cannot read them from here.
const SERVER: &[(&str, &str)] = &[
    ("actions.mjs", include_str!("../server/actions.mjs")),
    ("complete.mjs", include_str!("../server/complete.mjs")),
    ("format.mjs", include_str!("../server/format.mjs")),
    ("hints.mjs", include_str!("../server/hints.mjs")),
    ("infer.mjs", include_str!("../server/infer.mjs")),
    ("lexer.mjs", include_str!("../server/lexer.mjs")),
    ("main.mjs", include_str!("../server/main.mjs")),
    ("native.mjs", include_str!("../server/native.mjs")),
    ("navigate.mjs", include_str!("../server/navigate.mjs")),
    ("render.mjs", include_str!("../server/render.mjs")),
    ("resolve.mjs", include_str!("../server/resolve.mjs")),
    ("rpc.mjs", include_str!("../server/rpc.mjs")),
    ("syntax.mjs", include_str!("../server/syntax.mjs")),
    ("text.mjs", include_str!("../server/text.mjs")),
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
        let mut args = vec![install_server()?, "--blood".into(), blood, "--".into()];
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
        Ok(settings.initialization_options.or(settings.settings))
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
        let program = Path::new(&task.command).file_stem()?.to_str()?;
        if program != "blood"
            || task.args.first().map(String::as_str) != Some("run")
            || task.args.iter().any(|a| a == "--release")
        {
            return None;
        }
        let (os, _) = zed::current_platform();
        // One output per source file, so that two projects' `main.blood` do not overwrite each other.
        let output = match os {
            Os::Windows => work_path("debug\\$ZED_STEM.exe").ok()?,
            _ => format!("{}$ZED_DIRNAME/$ZED_STEM", work_path("debug").ok()?),
        };
        let mut args: Vec<String> = ["build", "--dev", "--symbols", "-o"]
            .map(String::from)
            .into();
        args.push(output);
        // Whatever names the program stays; what follows `--` is for the program itself. Zed quotes the arguments
        // of a build step, but not those of a task, which may bring quotes of their own.
        let named = task.args.iter().skip(1).take_while(|a| *a != "--");
        args.extend(named.map(|a| a.trim_matches('"').to_owned()));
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
                    template: TaskTemplate {
                        label: "blood build --dev --symbols".into(),
                        command: self.off_path.clone().unwrap_or(task.command),
                        args,
                        env: task.env,
                        cwd: task.cwd,
                    },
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
        let output = build
            .args
            .iter()
            .position(|a| a == "-o")
            .and_then(|i| build.args.get(i + 1));
        let program = output
            .ok_or("the build step does not say where its program goes")?
            .clone();
        Ok(DebugRequest::Launch(LaunchRequest {
            program,
            cwd: build.cwd,
            args: Vec::new(),
            envs: build.env,
        }))
    }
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
}
