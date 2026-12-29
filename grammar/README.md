# tree-sitter-blood

Copy of [`editors/tree-sitter`](https://github.com/anomalyco/blood/tree/7cc7a124636b7b9cccf887a5d717dc2b81079a32/editors/tree-sitter)
from the Blood repository (MIT, see [LICENSE](LICENSE)), with these changes:

- `tagged_string`: `sql"..."`, `html.strict"""..."""`
- `block_string` parses its interpolations and escapes
- `namespace_path` holds a namespace's whole name
- `interpolation_name` holds the name in `$name` as an `identifier`, for the language of a tagged string

The published mirror (`anomalyco/tree-sitter-blood`) lags behind the compiler and splits tagged strings
into two statements, which breaks any expression around them.

Run `tree-sitter generate && tree-sitter test` here after changing `grammar.js` or `src/scanner.c`, and
commit `src/`. Then point `rev` in `extension.toml` at that commit.
