; Zed shows one button a row and keeps the last match, and matches come in the order in which they end. So of
; several namespaces the nearest above counts, and what needs none has to come first and end a node earlier.
;
; Zed pastes captures into a shell command. A title therefore stands in double quotes and may hold nothing that a
; shell, PowerShell included, reads inside them; a namespace has to be a plain name, without a comment inside.

; Without a namespace, only the file can name them.
((fn_item
  name: (identifier) @run)
  (#eq? @run "main")
  (#set! tag blood-script))

((test_item
  ["test" "prop"] @run)
  (#set! tag blood-test-file))

((fn_item
  name: (identifier) @run)
  (#match? @run "^bench_")
  (#set! tag blood-bench-file))

; fn main
((source_file
  (namespace_item
    name: (namespace_path) @blood_ns)
  (fn_item
    name: (identifier) @run
    .
    parameters: (parameters)))
  (#eq? @run "main")
  (#match? @blood_ns "^[A-Za-z0-9_.#]+$")
  (#set! tag blood-main))

; test "..." and prop "..."
((source_file
  (namespace_item
    name: (namespace_path) @blood_ns)
  (test_item
    "test" @run
    name: (string . (string_content) @blood_test .)))
  (#match? @blood_ns "^[A-Za-z0-9_.#]+$")
  (#not-match? @blood_test "[$`\\\\\"\n\r“”„]")
  (#set! tag blood-test))

((source_file
  (namespace_item
    name: (namespace_path) @blood_ns)
  (test_item
    "prop" @run
    name: (string . (string_content) @blood_test .)))
  (#match? @blood_ns "^[A-Za-z0-9_.#]+$")
  (#not-match? @blood_test "[$`\\\\\"\n\r“”„]")
  (#set! tag blood-prop))

; fn bench_...
((source_file
  (namespace_item
    name: (namespace_path) @blood_ns)
  (fn_item
    name: (identifier) @run @blood_bench
    .
    parameters: (parameters)))
  (#match? @blood_bench "^bench_")
  (#match? @blood_ns "^[A-Za-z0-9_.#]+$")
  (#set! tag blood-bench))
