//! Where the `blood` program comes from: settings, the shell's `PATH`, the installer's directory, a download.

use crate::{flag, work_path};
use std::{fs, path::Path};
use zed_extension_api::{
    self as zed, Architecture, DownloadedFileType, GithubReleaseOptions, LanguageServerId,
    LanguageServerInstallationStatus as Status, Os, Result, Worktree, serde_json::Value,
};

const REPOSITORY: &str = "anomalyco/blood";

pub fn find(
    worktree: &Worktree,
    environment: &[(String, String)],
    settings: Option<&Value>,
    id: &LanguageServerId,
    downloaded: &mut Option<String>,
) -> Result<String> {
    let get = |name: &str| {
        environment
            .iter()
            .find(|(key, value)| key == name && !value.is_empty())
            .map(|(_, value)| value.as_str())
    };
    let home = get("HOME").or_else(|| get("USERPROFILE"));
    let configured = settings.and_then(|s| s.get("toolchain")?.as_str());
    if let Some(path) = configured {
        return Ok(match (path.strip_prefix("~/"), home) {
            (Some(rest), Some(home)) => format!("{home}/{rest}"),
            _ => path.into(),
        });
    }
    let installed = worktree
        .which("blood")
        .or_else(|| worktree.which(&format!("{}/bin/blood", get("BLOOD_HOME")?)))
        .or_else(|| worktree.which(&format!("{}/.blood/bin/blood", home?)));
    if let Some(path) = installed {
        return Ok(path);
    }
    if flag(settings, "download") == Some(false) {
        return Err(
            "`blood` is not on PATH. Install it, or set `lsp.blood.settings.toolchain`.".into(),
        );
    }
    if let Some(path) = downloaded.as_ref().filter(|path| Path::new(path).is_file()) {
        return Ok(path.clone());
    }
    let path = download(id, pinned(worktree))
        .map_err(|e| format!("`blood` is not installed, and downloading it failed: {e}"))?;
    *downloaded = Some(path.clone());
    Ok(path)
}

/// The version a project's manifest asks for with `toolchain: "0.0.26"`.
fn pinned(worktree: &Worktree) -> Option<String> {
    ["workspace.blood", "package.blood"]
        .iter()
        .find_map(|name| toolchain_field(&worktree.read_text_file(name).ok()?))
}

fn toolchain_field(manifest: &str) -> Option<String> {
    manifest.lines().find_map(|line| {
        let line = line.split("//").next()?;
        let (_, value) = line.split_once("toolchain:")?;
        let version = value.split('"').nth(1)?.trim_start_matches('v');
        (!version.is_empty()).then(|| version.to_owned())
    })
}

fn executable() -> &'static str {
    if zed::current_platform().0 == Os::Windows {
        "blood.exe"
    } else {
        "blood"
    }
}

fn is_complete(dir: &str) -> bool {
    Path::new(dir).join(executable()).is_file() && Path::new(dir).join("std-store").is_dir()
}

/// Toolchains downloaded earlier, newest last.
fn cached() -> Vec<([u32; 3], String)> {
    let mut found: Vec<_> = fs::read_dir(".")
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let dir = entry.file_name().into_string().ok()?;
            Some((parse_version(dir.strip_prefix("blood-")?)?, dir))
        })
        .filter(|(_, dir)| is_complete(dir))
        .collect();
    found.sort();
    found
}

fn parse_version(text: &str) -> Option<[u32; 3]> {
    let mut parts = text
        .trim_start_matches('v')
        .split('.')
        .map(|part| part.parse().ok());
    let version = [parts.next()??, parts.next()??, parts.next()??];
    parts.next().is_none().then_some(version)
}

fn download(id: &LanguageServerId, pinned: Option<String>) -> Result<String> {
    zed::set_language_server_installation_status(id, &Status::CheckingForUpdate);
    let result = fetch(id, pinned.as_deref()).or_else(|error| {
        // Offline: an older download still works, unless the project asks for another version.
        let old = cached()
            .into_iter()
            .rev()
            .map(|(_, dir)| dir)
            .find(|dir| pinned.as_ref().is_none_or(|v| *dir == format!("blood-{v}")));
        old.ok_or(error)
    });
    match result {
        Ok(dir) => {
            zed::set_language_server_installation_status(id, &Status::None);
            work_path(&format!("{dir}/{}", executable()))
        }
        Err(error) => {
            zed::set_language_server_installation_status(id, &Status::Failed(error.clone()));
            Err(error)
        }
    }
}

fn fetch(id: &LanguageServerId, pinned: Option<&str>) -> Result<String> {
    if let Some(dir) = pinned
        .map(|version| format!("blood-{version}"))
        .filter(|dir| is_complete(dir))
    {
        return Ok(dir);
    }
    let release = match pinned {
        Some(version) => zed::github_release_by_tag_name(REPOSITORY, &format!("v{version}"))?,
        None => zed::latest_github_release(
            REPOSITORY,
            GithubReleaseOptions {
                require_assets: true,
                pre_release: false,
            },
        )?,
    };
    let version = release.version.trim_start_matches('v');
    let (platform, kind) = match zed::current_platform() {
        (Os::Linux, Architecture::X8664) => ("linux-x86_64.tar.gz", DownloadedFileType::GzipTar),
        (Os::Linux, Architecture::Aarch64) => ("linux-arm64.tar.gz", DownloadedFileType::GzipTar),
        (Os::Mac, Architecture::Aarch64) => ("macos-arm64.tar.gz", DownloadedFileType::GzipTar),
        (Os::Windows, Architecture::X8664) => ("windows-x86_64.zip", DownloadedFileType::Zip),
        _ => {
            return Err(
                "Blood has no toolchain for this platform; set `lsp.blood.settings.toolchain`"
                    .into(),
            );
        }
    };
    let dir = format!("blood-{version}");
    if is_complete(&dir) {
        return Ok(dir);
    }
    let name = format!("blood-{version}-{platform}");
    let asset = release
        .assets
        .iter()
        .find(|asset| asset.name == name)
        .ok_or_else(|| format!("release {version} has no {name}"))?;
    zed::set_language_server_installation_status(id, &Status::Downloading);
    zed::download_file(&asset.download_url, &dir, kind)
        .map_err(|e| format!("downloading {name}: {e}"))?;
    if !is_complete(&dir) {
        fs::remove_dir_all(&dir).ok();
        return Err(format!("{name} does not hold a complete toolchain"));
    }
    if kind_is_unix() {
        zed::make_file_executable(&format!("{dir}/{}", executable()))?;
    }
    // Keep this one and what it replaces; anything older is dead weight.
    let old = cached();
    for (_, stale) in old.iter().rev().skip(2) {
        fs::remove_dir_all(stale).ok();
    }
    Ok(dir)
}

fn kind_is_unix() -> bool {
    zed::current_platform().0 != Os::Windows
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_versions() {
        assert_eq!(parse_version("0.0.26"), Some([0, 0, 26]));
        assert_eq!(parse_version("v1.2.3"), Some([1, 2, 3]));
        assert_eq!(parse_version("1.2"), None);
        assert_eq!(parse_version("1.2.3.4"), None);
        assert_eq!(parse_version("nightly"), None);
    }

    #[test]
    fn reads_the_pinned_toolchain() {
        assert_eq!(
            toolchain_field("Workspace {\n    toolchain: \"v0.0.23\"\n}"),
            Some("0.0.23".into())
        );
        assert_eq!(
            toolchain_field("Package { name: \"a\", toolchain: \"0.0.26\" }"),
            Some("0.0.26".into())
        );
        assert_eq!(
            toolchain_field("Package {\n    // toolchain: \"1.0.0\"\n    name: \"a\"\n}"),
            None
        );
    }
}
