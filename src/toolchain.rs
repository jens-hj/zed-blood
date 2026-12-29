//! Where the `blood` program comes from: settings, the shell's `PATH`, the installer's directory, a download.

use crate::{flag, work_path};
use std::{fmt, fs, path::Path};
use zed_extension_api::{
    self as zed, Architecture, DownloadedFileType, GithubReleaseOptions, LanguageServerId,
    LanguageServerInstallationStatus as Status, Os, Result, Worktree, serde_json::Value,
};

const REPOSITORY: &str = "anomalyco/blood";

/// A release of Blood. Text from a manifest or a server gets into a URL or a path only through this.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Version([u32; 3]);

impl Version {
    /// Reads `1.2.3` or `v1.2.3`, and nothing else.
    fn parse(text: &str) -> Option<Self> {
        let mut parts = text
            .strip_prefix('v')
            .unwrap_or(text)
            .split('.')
            .map(|part| {
                let digits = part.bytes().all(|b| b.is_ascii_digit());
                digits.then(|| part.parse().ok())?
            });
        let version = [parts.next()??, parts.next()??, parts.next()??];
        parts.next().is_none().then_some(Self(version))
    }

    /// The directory it is unpacked to.
    fn dir(self) -> String {
        format!("blood-{self}")
    }
}

impl fmt::Display for Version {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        let [major, minor, patch] = self.0;
        write!(f, "{major}.{minor}.{patch}")
    }
}

/// The program downloaded in this session, and the pin it was downloaded for.
pub type Downloaded = Option<(Option<Version>, String)>;

pub fn find(
    worktree: &Worktree,
    environment: &[(String, String)],
    settings: Option<&Value>,
    id: &LanguageServerId,
    downloaded: &mut Downloaded,
) -> Result<String> {
    let configured = settings.and_then(|s| s.get("toolchain")?.as_str());
    if let Some(path) = configured {
        return Ok(expand(path, environment));
    }
    let installed = worktree
        .which("blood")
        .or_else(|| {
            let own = variable(environment, "BLOOD_HOME")?;
            worktree.which(&format!("{own}/bin/blood"))
        })
        .or_else(|| worktree.which(&format!("{}/.blood/bin/blood", home(environment)?)));
    if let Some(path) = installed {
        return Ok(path);
    }
    if flag(settings, "download") == Some(false) {
        return Err(
            "`blood` is not on PATH. Install it, or set `lsp.blood.settings.toolchain`.".into(),
        );
    }
    let pin = pinned(worktree)?;
    if let Some((_, path)) = downloaded
        .as_ref()
        .filter(|(for_pin, path)| *for_pin == pin && Path::new(path).is_file())
    {
        return Ok(path.clone());
    }
    let path = download(id, pin)
        .map_err(|e| format!("`blood` is not installed, and downloading it failed: {e}"))?;
    *downloaded = Some((pin, path.clone()));
    Ok(path)
}

/// The value of an environment variable, unless it is empty.
fn variable<'a>(environment: &'a [(String, String)], name: &str) -> Option<&'a str> {
    let (_, value) = environment.iter().find(|(key, _)| key == name)?;
    (!value.is_empty()).then_some(value)
}

fn home(environment: &[(String, String)]) -> Option<&str> {
    variable(environment, "HOME").or_else(|| variable(environment, "USERPROFILE"))
}

/// A path from the settings, where `~/` is the user's directory.
pub fn expand(path: &str, environment: &[(String, String)]) -> String {
    match (path.strip_prefix("~/"), home(environment)) {
        (Some(rest), Some(home)) => format!("{home}/{rest}"),
        _ => path.into(),
    }
}

/// The version a project's manifest asks for with `toolchain: "0.0.26"`. Only the opened folder's own manifests
/// can be read from here: the pin of a workspace above it is out of reach.
fn pinned(worktree: &Worktree) -> Result<Option<Version>> {
    for name in ["workspace.blood", "package.blood"] {
        let Ok(manifest) = worktree.read_text_file(name) else {
            continue;
        };
        if let Some(version) = pin(&manifest)? {
            return Ok(Some(version));
        }
    }
    Ok(None)
}

/// The pin in a manifest. One that is not a version is an error: taking the latest release instead would
/// quietly run another compiler than the project asks for.
fn pin(manifest: &str) -> Result<Option<Version>> {
    let code: Vec<_> = manifest
        .lines()
        .filter_map(|line| line.split("//").next())
        .collect();
    let code = code.join("\n");
    let text = code
        .split_once("toolchain:")
        .and_then(|(_, value)| value.trim_start().strip_prefix('"')?.split('"').next());
    let Some(text) = text else { return Ok(None) };
    let version = Version::parse(text).ok_or_else(|| {
        format!(
            "`toolchain: \"{text}\"` is not a version number. \
             Fix it in the manifest, or set `lsp.blood.settings.toolchain`."
        )
    })?;
    Ok(Some(version))
}

/// Where the program and the standard library are in the archive for a system.
fn layout(os: Os) -> (&'static str, &'static str) {
    match os {
        Os::Windows => ("bin/blood.exe", "share/blood/std-store"),
        _ => ("blood", "std-store"),
    }
}

fn is_complete(dir: &str, os: Os) -> bool {
    let (program, library) = layout(os);
    Path::new(dir).join(program).is_file() && Path::new(dir).join(library).is_dir()
}

/// Toolchains downloaded earlier, newest last.
fn cached(os: Os) -> Vec<(Version, String)> {
    let mut found: Vec<_> = fs::read_dir(".")
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let dir = entry.file_name().into_string().ok()?;
            Some((Version::parse(dir.strip_prefix("blood-")?)?, dir))
        })
        .filter(|(_, dir)| is_complete(dir, os))
        .collect();
    found.sort();
    found
}

/// What to delete after unpacking `keep`: all but that one and the newest of the others.
fn stale(cached: &[(Version, String)], keep: &str) -> Vec<String> {
    let others = cached.iter().rev().filter(|(_, dir)| dir != keep);
    others.skip(1).map(|(_, dir)| dir.clone()).collect()
}

fn download(id: &LanguageServerId, pin: Option<Version>) -> Result<String> {
    zed::set_language_server_installation_status(id, &Status::CheckingForUpdate);
    let (os, architecture) = zed::current_platform();
    let result = fetch(id, pin, os, architecture).or_else(|error| match (pin, cached(os).pop()) {
        // Offline: an older download still works, unless the project asks for another version.
        (None, Some((_, dir))) => Ok(dir),
        _ => Err(error),
    });
    match result {
        Ok(dir) => {
            zed::set_language_server_installation_status(id, &Status::None);
            work_path(&format!("{dir}/{}", layout(os).0))
        }
        Err(error) => {
            zed::set_language_server_installation_status(id, &Status::Failed(error.clone()));
            Err(error)
        }
    }
}

fn fetch(
    id: &LanguageServerId,
    pin: Option<Version>,
    os: Os,
    architecture: Architecture,
) -> Result<String> {
    if let Some(dir) = pin.map(Version::dir).filter(|dir| is_complete(dir, os)) {
        return Ok(dir);
    }
    let release = match pin {
        Some(version) => zed::github_release_by_tag_name(REPOSITORY, &format!("v{version}"))?,
        None => zed::latest_github_release(
            REPOSITORY,
            GithubReleaseOptions {
                require_assets: true,
                pre_release: false,
            },
        )?,
    };
    let version = Version::parse(&release.version)
        .ok_or_else(|| format!("`{}` is not a version number", release.version))?;
    let (platform, kind) = match (os, architecture) {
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
    let dir = version.dir();
    if is_complete(&dir, os) {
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
    if !is_complete(&dir, os) {
        fs::remove_dir_all(&dir).ok();
        return Err(format!("{name} does not hold a complete toolchain"));
    }
    if os != Os::Windows {
        zed::make_file_executable(&format!("{dir}/{}", layout(os).0))?;
    }
    for old in stale(&cached(os), &dir) {
        fs::remove_dir_all(old).ok();
    }
    Ok(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pinned(value: &str) -> Result<Option<Version>> {
        pin(&format!("Package {{\n    toolchain: \"{value}\"\n}}"))
    }

    #[test]
    fn reads_versions() {
        assert_eq!(Version::parse("0.0.26"), Some(Version([0, 0, 26])));
        assert_eq!(Version::parse("v1.2.3"), Some(Version([1, 2, 3])));
        for text in ["", "1.2", "1.2.3.4", "1.2.+3", "1..3", "vv1.2.3", "nightly"] {
            assert_eq!(Version::parse(text), None, "{text}");
        }
        assert_eq!(Version([0, 0, 26]).to_string(), "0.0.26");
    }

    #[test]
    fn finds_the_users_directory() {
        let with = |name: &str, value: &str| vec![(name.to_string(), value.to_string())];
        assert_eq!(expand("~/b", &with("HOME", "/h")), "/h/b");
        assert_eq!(expand("~/b", &with("USERPROFILE", "C:/u")), "C:/u/b");
        assert_eq!(expand("~/b", &with("HOME", "")), "~/b");
        assert_eq!(expand("/a/~/b", &with("HOME", "/h")), "/a/~/b");
    }

    #[test]
    fn reads_the_pinned_toolchain() {
        assert_eq!(pinned("v0.0.23"), Ok(Some(Version([0, 0, 23]))));
        let same_line = "Package { name: \"a\", toolchain: \"0.0.26\" }";
        assert_eq!(pin(same_line), Ok(Some(Version([0, 0, 26]))));
        let next_line = "Package { toolchain: // ours\n    \"0.0.26\" }";
        assert_eq!(pin(next_line), Ok(Some(Version([0, 0, 26]))));
        let comment = "Package {\n    // toolchain: \"1.0.0\"\n    name: \"a\"\n}";
        assert_eq!(pin(comment), Ok(None));
    }

    #[test]
    fn refuses_a_pin_that_is_not_a_version() {
        for text in [
            "x/../../../zed/releases/tags/v1.30.2",
            "../1.2.3",
            "1.2.3/..",
            "1.2.3-rc1",
            "1.2",
            "",
        ] {
            let error = pinned(text).unwrap_err();
            assert!(error.contains(&format!("\"{text}\"` is not a version number")));
        }
    }

    #[test]
    fn knows_a_complete_toolchain_of_each_system() {
        let dir = std::env::temp_dir().join(format!("zed-blood-toolchain-{}", std::process::id()));
        for (os, files) in [
            (Os::Linux, ["blood", "std-store/sysroot.k2"]),
            (Os::Mac, ["blood", "std-store/sysroot.k2"]),
            (
                Os::Windows,
                ["bin/blood.exe", "share/blood/std-store/sysroot.k2"],
            ),
        ] {
            for file in files {
                assert!(!is_complete(dir.to_str().unwrap(), os), "{os:?} {file}");
                let file = dir.join(file);
                fs::create_dir_all(file.parent().unwrap()).unwrap();
                fs::write(file, "").unwrap();
            }
            assert!(is_complete(dir.to_str().unwrap(), os), "{os:?}");
            fs::remove_dir_all(&dir).unwrap();
        }
    }

    #[test]
    fn keeps_the_new_toolchain_and_the_newest_other() {
        let cached = [24, 25, 26].map(|n| (Version([0, 0, n]), format!("blood-0.0.{n}")));
        assert_eq!(stale(&cached, "blood-0.0.24"), ["blood-0.0.25"]);
        assert_eq!(stale(&cached, "blood-0.0.26"), ["blood-0.0.24"]);
        assert!(stale(&cached[..1], "blood-0.0.24").is_empty());
    }
}
