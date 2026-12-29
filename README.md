<img src="assets/icon.svg" width="64" height="64" alt="">

# zed-blood

[Blood](https://github.com/anomalyco/blood) for [Zed](https://zed.dev), in one extension.

- **Highlighting** for the whole language, including code inside `"${...}"`. Tagged strings such as ``sql"..."`` and ``html"..."`` are highlighted as the language they hold. SQL needs a SQL extension; HTML has the one Zed installs by itself.
- **Completion** of fields, methods, variants, match patterns, struct fields, types, services, layers and manifest keys, with signatures and docs. Names from other namespaces are inserted fully qualified.
- **Errors** from the compiler as you type, and `blood lint` findings when you save.
- **Quick fixes**: extend `needs` or `fails`, add missing arms or fields, correct a misspelled name, convert a number, pass with `mut`, and more. Where `blood lint --fix` is offered, it fixes everything it can in the file.
- **Navigation**: definition, type definition, implementations, references, call hierarchy, symbols, outline, and hover for locals and fields too.
- **Rename** across the workspace. It refuses when it finds a use it cannot place, when the new name already means something there, and while the project is still being indexed, and says why.
- **Inlay hints** for types and argument names, and signature help.
- **Formatting**: indentation, trailing space and blank lines. What is inside a line stays as you wrote it. With `"hard_tabs": true` it indents with tabs.
- **Run buttons** next to every `main`, test, prop and benchmark. Each runs exactly the item beside it, by its full name. Without a namespace, or with a `$`, a backtick or an escape in a test's title, the whole file runs instead. The other `blood` commands you need every day are tasks.
- **Debugging**: set a breakpoint and choose `debug: blood run …` next to `main`. A `blood run` task of your own can be debugged too, with its arguments. Scripts outside a package can be run, not debugged. While it is stopped, the values of numbers and booleans stand in the code; other types, parameters and variables of a `for` loop may show none.
- **Snippets**, bracket matching, text objects and folding. Zed folds by indentation. For the server's folds, runs of comments among them, set `"document_folding_ranges": "on"`.

## Install

The extension is not in Zed's extension list yet.

**With Nix**, build it and copy it into Zed, then run `zed: reload extensions`:

```sh
nix run github:jens-hj/zed-blood      # or `nix run .` in a clone
```

**Without Nix**, clone this repository, run `zed: install dev extension` in Zed and pick the clone. This needs Rust from [rustup](https://rustup.rs).

## Requirements

| For | You need |
| --- | --- |
| Editing | Nothing. The extension downloads its language server once, and a `blood` when there is none on your machine. |
| Tasks and run buttons | `blood` on the `PATH` of your login shell |
| Running, testing, building | Clang 16 or newer, and `lld`. On a Mac, [Apple clang 17 or newer](https://github.com/anomalyco/blood/issues/1926). |
| Debugging | GDB on Linux. It shows locals and struct fields. macOS uses LLDB, which can step and show the stack but not Blood values. |

The extension looks for `blood` in this order: the `toolchain` setting, `PATH`, `$BLOOD_HOME/bin`, `~/.blood/bin`, and last a download from Blood's GitHub releases. A download follows the `toolchain:` in the manifest of the folder you opened, which has to be a version number such as `0.0.26`.

## Settings

All of them are optional. These are the defaults, except for `toolchain`:

```json
{
  "lsp": {
    "blood": {
      "settings": {
        "toolchain": "~/.blood/bin/blood",
        "download": true,
        "lint": true,
        "format": true,
        "inlay_hints": { "types": true, "arguments": true },
        "extras": true
      }
    }
  }
}
```

- `toolchain`: the `blood` program to use.
- `download`: whether to fetch a toolchain when there is none.
- `extras`: set it to `false` to run the toolchain's own `blood lsp` alone.
- `memory`: how many MB the language server may use, instead of 1536.
- `server`: another program to use as the language server, such as one you built.

Zed itself shows inlay hints and formats on save only when you ask for it:

```json
{
  "inlay_hints": { "enabled": true },
  "languages": { "Blood": { "format_on_save": "on" } }
}
```

With `"format_on_save": "modifications"`, only the lines you changed are formatted.

Use `toolchain`, not Zed's `lsp.blood.binary.path`. Zed runs the latter by itself, without this extension's language server.

## How it works

`blood lsp` reports errors and answers some requests, but it has no completion, references, rename or formatting. While a program does not load, for example because of a misspelled name or a missing brace, it only knows the last version that did, and answers nothing if there was none. The language server in [`server/`](server) runs in front of it. It passes on what `blood lsp` answers and fills in the rest from its own index of your workspace and the standard library. When a later Blood release answers more, those answers win.

Names, completion, references and renames stay inside one program. The server finds it as the compiler does: a `workspace.blood` with its members, or the nearest `package.blood`, also when it lies above the folder you opened. A file without either is a program of its own.

When you open a folder, the server reads the programs in it, and the status bar shows how far it is. Until it is done, completion can lack names. References, renames and call hierarchy wait up to 10 seconds for it. It may use 1.5 GB of memory. A program that needs more is read as far as that goes, and a message says so. References can then miss uses, and only locals can be renamed. To give it more, set `memory`.

| Path | Holds |
| --- | --- |
| `grammar/` | The Tree-sitter grammar, from [anomalyco/tree-sitter-blood](https://github.com/anomalyco/tree-sitter-blood) with tagged strings added |
| `languages/blood/` | Queries, tasks and editor settings |
| `server/` | The language server, written in Blood |
| `src/` | The extension itself: finds the toolchain and the server, starts them, sets up debugging |

## Development

`nix develop` gives you Rust, Blood and Tree-sitter.

```sh
cd server && blood check && blood lint && blood test
cargo test
cd grammar && tree-sitter test
```

To try a change to the server, build it with `blood build server.main -o blood-server` in `server/`, or with `nix build .#server`, and name the program in the setting `server`.

The extension runs only a server whose hash it knows. To release a new one:

1. Push a tag `server-v<version>`. A workflow builds the programs, makes a release of them and prints their hashes.
2. Put the version and the hashes into `src/server.rs`.
3. Publish the extension.

`blood test` runs the parts of the server in memory. To try a built one as a whole, there is a program that plays the editor in front of it and the toolchain behind it. Name a real toolchain to compare the server with that instead, which is worth doing for each new release of Blood:

```sh
cd server
blood run server.trial.main -- ./blood-server
blood run server.trial.main -- ./blood-server ~/.blood/bin/blood
```

`extension.toml` pins the grammar to a commit of this repository. After changing `grammar/`, commit it, then put the new hash in `rev`.

## License

MIT. The grammar is Anomaly's work, under its own [MIT license](grammar/LICENSE).
