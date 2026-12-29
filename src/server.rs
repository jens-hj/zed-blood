//! Where the language server comes from: a setting, or a download that is checked before it runs. Its source is in
//! `server/`, and a tag `server-v…` has `.github/workflows/server.yml` build and release it.

use crate::{toolchain, work_path};
use sha2::{Digest, Sha256};
use std::{fs, path::Path};
use zed_extension_api::{
    self as zed, Architecture, DownloadedFileType, LanguageServerId,
    LanguageServerInstallationStatus as Status, Os, Result, serde_json::Value,
};

const RELEASES: &str = "https://github.com/jens-hj/zed-blood/releases/download";

/// The release this extension works with.
const VERSION: &str = "0.1.0";

/// What the programs of that release hash to (SHA-256), as its workflow prints them. Nothing else is ever run.
const PROGRAMS: &[(&str, &str)] = &[
    (
        "blood-server-linux-arm64",
        "791ba838135689b5c2ae6417756cd7a11920d74ebea8c237db832eedee274c34",
    ),
    (
        "blood-server-linux-x86_64",
        "ee72c03b0f8ee8a0f96bb2349f9c625750293f615c8c6115373f37ceec90d320",
    ),
    (
        "blood-server-macos-arm64",
        "1e68dd1194103c4d7b4edbde509b5d71c16c66d0cc13ec4645328b87a4ec4299",
    ),
    (
        "blood-server-windows-x86_64.exe",
        "783834d5dbf1b33bc1adf49263f5e3ecd8eb8794c7b63d5bf96d15ed3463ec15",
    ),
];

/// Where programs are kept, and what the server itself puts beside them.
const DIR: &str = "server";
const MARK: &str = ".told-about-path";

/// Path of the program to run.
pub fn find(
    environment: &[(String, String)],
    settings: Option<&Value>,
    id: &LanguageServerId,
) -> Result<String> {
    if let Some(path) = settings.and_then(|s| s.get("server")?.as_str()) {
        return Ok(toolchain::expand(path, environment));
    }
    let (os, architecture) = zed::current_platform();
    let (name, hash) = program(os, architecture)?;
    let path = format!("{DIR}/{VERSION}-{name}");
    if !is_right(&path, hash) {
        zed::set_language_server_installation_status(id, &Status::Downloading);
        if let Err(error) = download(name, hash, &path) {
            let error = format!(
                "{error}. Without it, `\"extras\": false` in `lsp.blood.settings` runs the toolchain's own server."
            );
            zed::set_language_server_installation_status(id, &Status::Failed(error.clone()));
            return Err(error);
        }
        zed::set_language_server_installation_status(id, &Status::None);
    }
    work_path(&path)
}

/// What to start the program with, in front of `blood` and its `arguments`.
pub fn arguments(blood: String, arguments: Vec<String>, settings: Option<&Value>) -> Vec<String> {
    let mut all = vec!["--blood".into(), blood];
    // In MB. The server has a limit of its own, enough for the largest project we know.
    if let Some(memory) = settings.and_then(|s| s.get("memory")?.as_u64()) {
        all.extend(["--memory".into(), memory.to_string()]);
    }
    all.push("--".into());
    all.extend(arguments);
    all
}

/// Name and hash of the program for a computer.
fn program(os: Os, architecture: Architecture) -> Result<(&'static str, &'static str)> {
    let platform = match (os, architecture) {
        (Os::Linux, Architecture::X8664) => "linux-x86_64",
        (Os::Linux, Architecture::Aarch64) => "linux-arm64",
        (Os::Mac, Architecture::Aarch64) => "macos-arm64",
        (Os::Windows, Architecture::X8664) => "windows-x86_64.exe",
        _ => "",
    };
    PROGRAMS
        .iter()
        .find(|(name, hash)| name.strip_prefix("blood-server-") == Some(platform) && !hash.is_empty())
        .copied()
        .ok_or_else(|| {
            "There is no language server for this platform. Build the one in `server/` and name it in \
             `lsp.blood.settings.server`, or set `\"extras\": false` there to run the toolchain's own server."
                .into()
        })
}

/// Fetches a program, and leaves it at `path` only if it is the one we expect.
fn download(name: &str, hash: &str, path: &str) -> Result<()> {
    fs::create_dir_all(DIR).map_err(|e| format!("cannot create the server directory: {e}"))?;
    let url = format!("{RELEASES}/server-v{VERSION}/{name}");
    zed::download_file(&url, path, DownloadedFileType::Uncompressed)
        .map_err(|e| format!("Downloading the language server failed: {e}"))?;
    if !is_right(path, hash) {
        fs::remove_file(path).ok();
        return Err(format!("{url} is not the program that was released"));
    }
    if zed::current_platform().0 != Os::Windows {
        zed::make_file_executable(path)?;
    }
    clean_up(Path::new(DIR), path);
    Ok(())
}

fn is_right(path: &str, hash: &str) -> bool {
    fs::read(path).is_ok_and(|program| hash_of(&program) == hash)
}

fn hash_of(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Deletes the servers of earlier versions. One that still runs on Windows stays until next time.
fn clean_up(dir: &Path, keep: &str) {
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        let name = entry.file_name();
        if name != MARK && Some(name.as_os_str()) != Path::new(keep).file_name() {
            fs::remove_file(entry.path()).ok();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zed_extension_api::serde_json::json;

    #[test]
    fn starts_in_front_of_the_toolchain() {
        let with = |settings| arguments("/b".into(), vec!["lsp".into()], Some(&settings));
        assert_eq!(with(json!({})), ["--blood", "/b", "--", "lsp"]);
        let more = with(json!({ "memory": 3072 }));
        assert_eq!(more, ["--blood", "/b", "--memory", "3072", "--", "lsp"]);
        assert_eq!(with(json!({ "memory": "all" })).len(), 4);
    }

    #[test]
    fn hashes_as_the_release_does() {
        // What `printf abc | sha256sum` prints.
        let abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        assert_eq!(hash_of(b"abc"), abc);
    }

    #[test]
    fn runs_only_what_has_the_right_hash() {
        let dir = scratch("hash");
        let path = dir.join("program");
        let path = path.to_str().unwrap();
        assert!(!is_right(path, ""));
        fs::write(path, "abc").unwrap();
        assert!(is_right(path, &hash_of(b"abc")));
        fs::write(path, "abd").unwrap();
        assert!(!is_right(path, &hash_of(b"abc")));
        assert!(!is_right(path, ""));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn hashes_are_whole_or_missing() {
        for (name, hash) in PROGRAMS {
            let whole = hash.len() == 64 && hash.bytes().all(|b| b"0123456789abcdef".contains(&b));
            assert!(whole || hash.is_empty(), "{name}");
        }
    }

    #[test]
    fn has_a_program_for_every_platform_of_the_toolchain() {
        for (os, architecture) in [
            (Os::Linux, Architecture::X8664),
            (Os::Linux, Architecture::Aarch64),
            (Os::Mac, Architecture::Aarch64),
            (Os::Windows, Architecture::X8664),
        ] {
            program(os, architecture).unwrap();
        }
    }

    #[test]
    fn says_what_to_do_where_there_is_no_program() {
        let error = program(Os::Mac, Architecture::X8664).unwrap_err();
        assert!(error.contains("lsp.blood.settings.server"));
    }

    #[test]
    fn deletes_earlier_servers_and_keeps_the_mark() {
        let dir = scratch("clean");
        for name in ["main.mjs", "0.0.9-blood-server", "0.1.0-blood-server", MARK] {
            fs::write(dir.join(name), "").unwrap();
        }
        clean_up(&dir, "server/0.1.0-blood-server");
        let mut left: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        left.sort();
        assert_eq!(left, [MARK, "0.1.0-blood-server"]);
        fs::remove_dir_all(dir).unwrap();
    }

    /// An empty directory of a test's own.
    fn scratch(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("zed-blood-{name}-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }
}
