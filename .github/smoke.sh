#!/usr/bin/env bash
# smoke.sh PROGRAM: speaks to the language server for a moment, without a toolchain behind it. It has to format a file,
# and to end by itself when told to.
set -euo pipefail

say() { printf 'Content-Length: %d\r\n\r\n%s' "${#1}" "$1"; }
document='"textDocument":{"uri":"file:///smoke/a.blood"'

replies=$(
  {
    say '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"rootUri":null,"capabilities":{}}}'
    say '{"jsonrpc":"2.0","method":"initialized","params":{}}'
    say '{"jsonrpc":"2.0","method":"textDocument/didOpen","params":{'"$document"',"languageId":"blood","version":1,"text":"namespace a\nfn f() {\ng()\n}\n"}}}'
    say '{"jsonrpc":"2.0","id":2,"method":"textDocument/formatting","params":{'"$document"'},"options":{"tabSize":4,"insertSpaces":true}}}'
    say '{"jsonrpc":"2.0","id":3,"method":"shutdown"}'
    say '{"jsonrpc":"2.0","method":"exit"}'
  } | "$1" --blood no-such-program
)
for part in '"id":1' '"newText":"    g()\n"' '"id":3'; do
  if [[ $replies != *"$part"* ]]; then
    printf 'no %s in:\n%s\n' "$part" "$replies" >&2
    exit 1
  fi
done
echo "$1 answers"
