{
  description = "Blood language support for Zed";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    rust-overlay = {
      url = "github:oxalica/rust-overlay";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs =
    { self, nixpkgs, rust-overlay }:
    let
      inherit (nixpkgs) lib;

      # The compiler Zed builds grammars with.
      wasiSdk = {
        version = "34";
        platforms = {
          x86_64-linux = { name = "x86_64-linux"; hash = "sha256-t2HjoHIduunAmgBZ5f2yv5F9G0qKe0MPs7Wq+wmEssQ="; };
          aarch64-linux = { name = "arm64-linux"; hash = "sha256-9+JD3/VNYLzFdulNYWa2n0EPJQCuSpzu80MVvhDneXE="; };
          x86_64-darwin = { name = "x86_64-macos"; hash = "sha256-h9J/qK3Gje5Zv78uIqbTTvcXw01r8divKlb8kp2c4Os="; };
          aarch64-darwin = { name = "arm64-macos"; hash = "sha256-nFk5gQa0F/jxSRM4D98Al6jMD/SvnrPOAGWoWeiNSek="; };
        };
      };

      perSystem = lib.genAttrs (lib.attrNames wasiSdk.platforms) (
        system:
        let
          pkgs = import nixpkgs { inherit system; overlays = [ rust-overlay.overlays.default ]; };
          rust = pkgs.rust-bin.stable.latest.default.override { targets = [ "wasm32-wasip2" ]; };
          manifest = lib.importTOML ./extension.toml;

          wasi-sdk =
            let platform = wasiSdk.platforms.${system};
            in pkgs.stdenv.mkDerivation {
              pname = "wasi-sdk";
              inherit (wasiSdk) version;
              src = pkgs.fetchurl {
                url = "https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-${wasiSdk.version}/wasi-sdk-${wasiSdk.version}.0-${platform.name}.tar.gz";
                inherit (platform) hash;
              };
              nativeBuildInputs = lib.optional pkgs.stdenv.isLinux pkgs.autoPatchelfHook;
              buildInputs = lib.optionals pkgs.stdenv.isLinux [ pkgs.ncurses pkgs.stdenv.cc.cc.lib pkgs.zlib ];
              autoPatchelfIgnoreMissingDeps = true;
              dontStrip = true;
              installPhase = "cp -r . $out";
            };

          extension = pkgs.stdenv.mkDerivation {
            pname = "zed-blood";
            inherit (manifest) version;
            src = lib.fileset.toSource {
              root = ./.;
              fileset = lib.fileset.unions [
                ./Cargo.toml ./Cargo.lock ./LICENSE ./extension.toml ./grammar/src ./languages ./server ./snippets ./src
              ];
            };
            cargoDeps = pkgs.rustPlatform.importCargoLock { lockFile = ./Cargo.lock; };
            nativeBuildInputs = [ rust pkgs.rustPlatform.cargoSetupHook ];
            buildPhase = ''
              runHook preBuild
              cargo build --release --offline --target wasm32-wasip2 &
              ${wasi-sdk}/bin/clang -fPIC -shared -Os -Wl,--export=tree_sitter_blood -Wl,--max-memory=4294967296 \
                -o blood.wasm -I grammar/src grammar/src/parser.c grammar/src/scanner.c
              wait $!
              runHook postBuild
            '';
            installPhase = ''
              runHook preInstall
              mkdir -p $out/grammars
              cp target/wasm32-wasip2/release/zed_blood.wasm $out/extension.wasm
              cp blood.wasm $out/grammars/
              cp -r extension.toml languages snippets LICENSE $out/
              runHook postInstall
            '';
            dontFixup = true;
          };

          install = pkgs.writeShellApplication {
            name = "install-zed-blood";
            text = ''
              case "$(uname)" in
                Darwin) data="$HOME/Library/Application Support/Zed" ;;
                *) data="''${XDG_DATA_HOME:-$HOME/.local/share}/zed" ;;
              esac
              target="''${1:-$data/extensions/installed}/blood"
              if [ -L "$target" ]; then
                echo "$target is a dev extension; uninstall it in Zed first" >&2
                exit 1
              fi
              mkdir -p "$(dirname "$target")"
              new="$(mktemp -d "$(dirname "$(dirname "$target")")/blood.XXXXXX")"
              cp -r ${extension}/. "$new"
              chmod -R u+w "$new"
              rm -rf "$target"
              mv "$new" "$target"
              echo "Installed Blood ${manifest.version} to $target. Restart Zed, or run \"zed: reload extensions\"."
            '';
          };
        in
        {
          packages = { default = extension; inherit wasi-sdk; };
          apps.default = { type = "app"; program = lib.getExe install; meta.description = "Install the extension into Zed"; };
          devShells.default = pkgs.mkShell {
            packages = [ rust pkgs.nodejs pkgs.tree-sitter ];
            env = { WASI_SDK_PATH = "${wasi-sdk}"; RUSTC_WRAPPER = ""; };
          };
        }
      );
    in
    {
      packages = lib.mapAttrs (_: s: s.packages) perSystem;
      apps = lib.mapAttrs (_: s: s.apps) perSystem;
      devShells = lib.mapAttrs (_: s: s.devShells) perSystem;
    };
}
