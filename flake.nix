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

      # The compiler the server is written for, as its manifest pins it. There is none for Intel Macs.
      bloodSdk = {
        version = lib.head (lib.match ".*toolchain: \"([0-9.]+)\".*" (lib.readFile ./server/package.blood));
        platforms = {
          x86_64-linux = { name = "linux-x86_64"; sha256 = "48d8559540831112ae35d5699db990eec5176566eee8e3ac29505fd34e62c1e6"; };
          aarch64-linux = { name = "linux-arm64"; sha256 = "5dfb7513c951b806aa32caf6c2bfedefd07e509571634624f5f27062ad219870"; };
          aarch64-darwin = { name = "macos-arm64"; sha256 = "d057a989731a975d68da322a5cee546b72dff5a0553ae9a7df0bf3cdbe2bf028"; };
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

          hasBlood = bloodSdk.platforms ? ${system};

          blood =
            let platform = bloodSdk.platforms.${system};
            in pkgs.stdenv.mkDerivation {
              pname = "blood";
              inherit (bloodSdk) version;
              src = pkgs.fetchurl {
                url = "https://github.com/anomalyco/blood/releases/download/v${bloodSdk.version}/blood-${bloodSdk.version}-${platform.name}.tar.gz";
                inherit (platform) sha256;
              };
              sourceRoot = ".";
              nativeBuildInputs = [ pkgs.makeWrapper ] ++ lib.optional pkgs.stdenv.hostPlatform.isLinux pkgs.autoPatchelfHook;
              buildInputs = lib.optional pkgs.stdenv.hostPlatform.isLinux pkgs.stdenv.cc.cc.lib;
              dontStrip = true;
              # It looks for its library beside itself, and for a C compiler and linker on the PATH.
              installPhase = ''
                mkdir -p $out/lib/blood $out/bin
                cp -r blood std-store share $out/lib/blood/
                makeWrapper $out/lib/blood/blood $out/bin/blood --suffix PATH : ${lib.makeBinPath [ pkgs.clang pkgs.lld ]}
              '';
            };

          server = pkgs.stdenv.mkDerivation {
            pname = "blood-server";
            inherit (manifest) version;
            src = lib.fileset.toSource {
              root = ./.;
              fileset = lib.fileset.unions [
                ./.github/smoke.sh
                (lib.fileset.difference (lib.fileset.fileFilter (file: file.hasExt "blood") ./server) (lib.fileset.maybeMissing ./server/test))
              ];
            };
            nativeBuildInputs = [ blood ];
            buildPhase = ''
              export HOME=$TMPDIR
              (cd server && BLOOD_CPU=generic blood build server.main -o ../blood-server)
            '';
            installPhase = "install -D blood-server $out/bin/blood-server";
            doInstallCheck = true;
            installCheckPhase = "bash .github/smoke.sh $out/bin/blood-server";
            meta.mainProgram = "blood-server";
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
          packages = { default = extension; inherit wasi-sdk; } // lib.optionalAttrs hasBlood { inherit blood server; };
          apps.default = { type = "app"; program = lib.getExe install; meta.description = "Install the extension into Zed"; };
          devShells.default = pkgs.mkShell {
            packages = [ rust pkgs.nodejs pkgs.tree-sitter ] ++ lib.optional hasBlood blood;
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
