//! A debug session for a `blood run` task: the program is built first, then the debugger starts it.

use zed_extension_api::{LaunchRequest, Os, TaskTemplate};

/// The program's arguments travel in the build step's environment under this name and a number: Zed gives
/// `launch` only the finished build step, and `blood build` takes no arguments for the program.
const ARGUMENT: &str = "ZED_BLOOD_ARG_";

/// `blood run` as `blood build --dev --symbols`, with its output somewhere below `dir`. `None` for what cannot be
/// built that way, or for a flag that would mean something else.
pub fn build(
    task: TaskTemplate,
    os: Os,
    dir: &str,
    off_path: Option<&str>,
) -> Option<TaskTemplate> {
    // Not `Path`: it knows only this machine's separators, and here that is always WebAssembly's.
    let program = task.command.rsplit(['/', '\\']).next()?;
    let mut words = task.args.iter().map(|word| unquoted(word));
    if program.strip_suffix(".exe").unwrap_or(program) != "blood" || words.next() != Some("run") {
        return None;
    }

    let mut name = None;
    for word in words.by_ref().take_while(|word| *word != "--") {
        match word {
            "--dev" | "--symbols" => {}
            _ if word.starts_with('-') || name.is_some() || is_file(word) => return None,
            _ => name = Some(word),
        }
    }
    let mut env = task.env.clone();
    env.extend(
        words
            .enumerate()
            .map(|(i, word)| (format!("{ARGUMENT}{i}"), word.to_owned())),
    );

    // One output for each source file, so that two projects' `main.blood` do not overwrite each other.
    let output = match (os, name) {
        // The folder begins with a drive there and cannot be part of the path, but the full name can.
        (Os::Windows, Some(name)) => format!("{dir}\\{name}-$ZED_STEM.exe"),
        (Os::Windows, None) => format!("{dir}\\$ZED_STEM.exe"),
        _ => format!("{dir}$ZED_DIRNAME/$ZED_STEM"),
    };
    let args = ["build", "--dev", "--symbols", "-o", &output]
        .into_iter()
        .chain(name)
        .map(String::from)
        .collect();
    Some(TaskTemplate {
        label: "blood build --dev --symbols".into(),
        command: off_path.map(String::from).unwrap_or(task.command),
        args,
        env,
        cwd: task.cwd,
    })
}

/// What the debugger starts once the build step is done.
pub fn launch(build: TaskTemplate) -> Result<LaunchRequest, String> {
    let program = build
        .args
        .iter()
        .skip_while(|arg| *arg != "-o")
        .nth(1)
        .ok_or("the build step does not say where its program goes")?
        .clone();
    let (args, envs): (Vec<_>, Vec<_>) = build
        .env
        .into_iter()
        .partition(|(key, _)| key.starts_with(ARGUMENT));
    let mut args: Vec<(usize, String)> = args
        .into_iter()
        .filter_map(|(key, value)| Some((key[ARGUMENT.len()..].parse().ok()?, value)))
        .collect();
    args.sort();
    Ok(LaunchRequest {
        program,
        cwd: build.cwd,
        args: args.into_iter().map(|(_, value)| value).collect(),
        envs,
    })
}

/// A task's arguments may bring quotes for the shell, but Zed quotes those of a build step itself.
fn unquoted(word: &str) -> &str {
    ['"', '\'']
        .into_iter()
        .find_map(|quote| word.strip_prefix(quote)?.strip_suffix(quote))
        .unwrap_or(word)
}

/// `blood run` takes a file, `blood build` only a name.
fn is_file(word: &str) -> bool {
    word.ends_with(".blood") || word.contains("ZED_FILE") || word.contains("ZED_RELATIVE_FILE")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn task(command: &str, args: &[&str]) -> TaskTemplate {
        TaskTemplate {
            label: "a task".into(),
            command: command.into(),
            args: args.iter().map(|arg| arg.to_string()).collect(),
            env: vec![("PORT".into(), "80".into())],
            cwd: Some("/shop".into()),
        }
    }

    fn built(args: &[&str]) -> Option<TaskTemplate> {
        build(task("blood", args), Os::Linux, "/ext/debug", None)
    }

    /// What the debugger would start for a task with these arguments.
    fn launched(args: &[&str]) -> LaunchRequest {
        launch(built(args).unwrap()).unwrap()
    }

    #[test]
    fn builds_the_program_that_the_task_runs() {
        let start = [
            "build",
            "--dev",
            "--symbols",
            "-o",
            "/ext/debug$ZED_DIRNAME/$ZED_STEM",
        ];
        assert_eq!(built(&["run"]).unwrap().args, start);
        for args in [
            &["run", "$ZED_CUSTOM_blood_ns.main"][..],
            &["run", "\"$ZED_CUSTOM_blood_ns.main\""],
            &[
                "run",
                "--dev",
                "$ZED_CUSTOM_blood_ns.main",
                "--",
                "--release",
            ],
        ] {
            let build = built(args).unwrap();
            assert_eq!(build.args[..5], start);
            assert_eq!(build.args[5..], ["$ZED_CUSTOM_blood_ns.main"]);
            assert_eq!(build.cwd.as_deref(), Some("/shop"));
        }
    }

    #[test]
    fn starts_the_program_with_its_arguments() {
        let request = launched(&[
            "run",
            "shop.main",
            "--",
            "--port",
            "80",
            "\"a b\"",
            "\"\"",
            "--",
            "it's",
            "'x'",
            "7",
            "8",
            "9",
            "10",
            "11",
        ]);
        assert_eq!(request.program, "/ext/debug$ZED_DIRNAME/$ZED_STEM");
        assert_eq!(
            request.args,
            [
                "--port", "80", "a b", "", "--", "it's", "x", "7", "8", "9", "10", "11"
            ]
        );
        assert_eq!(request.envs, [("PORT".to_string(), "80".to_string())]);
        assert_eq!(request.cwd.as_deref(), Some("/shop"));
        assert!(launched(&["run", "shop.main"]).args.is_empty());
    }

    #[test]
    fn refuses_what_it_cannot_build() {
        for args in [
            &[][..],
            &["test", "shop.adds"],
            &["run", "--release", "shop.main"],
            &["run", "--target", "wasm32", "shop.main"],
            &["run", "$$ZED_FILENAME"],
            &["run", "\"$ZED_FILE\""],
            &["run", "s.blood"],
            &["run", "shop.main", "shop.other"],
        ] {
            assert!(built(args).is_none(), "{args:?}");
        }
        assert!(build(task("cargo", &["run"]), Os::Linux, "/ext/debug", None).is_none());
        assert!(launch(task("blood", &["build"])).is_err());
    }

    #[test]
    fn finds_the_toolchain_and_its_output_everywhere() {
        let args = ["run", "$ZED_CUSTOM_blood_ns.main"];
        let build = |command, os, off_path| build(task(command, &args), os, "D", off_path).unwrap();
        assert_eq!(
            build("/opt/blood", Os::Mac, None).command,
            "/opt/blood".to_string()
        );
        assert_eq!(
            build("blood", Os::Linux, Some("/ext/blood")).command,
            "/ext/blood".to_string()
        );
        assert_eq!(
            build("C:\\blood\\blood.exe", Os::Windows, None).args[4],
            "D\\$ZED_CUSTOM_blood_ns.main-$ZED_STEM.exe"
        );
    }
}
