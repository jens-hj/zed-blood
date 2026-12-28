; fn main
((fn_item
  name: (identifier) @run
  .
  parameters: (parameters))
  (#eq? @run "main")
  (#set! tag blood-main))

; pub fn bench_...
((fn_item
  name: (identifier) @run @blood_bench
  .
  parameters: (parameters))
  (#match? @blood_bench "^bench_")
  (#set! tag blood-bench))

; test "..." and prop "...": only plain names, since `-k` matches the text literally. Zed pastes the name into
; a shell command, where `$` and backticks inside quotes would run.
((test_item
  "test" @run
  name: (string . (string_content) @blood_test .))
  (#not-match? @blood_test "[$`]")
  (#set! tag blood-test))

((test_item
  "prop" @run
  name: (string . (string_content) @blood_test .))
  (#not-match? @blood_test "[$`]")
  (#set! tag blood-prop))

; The rest run with their file.
((test_item
  ["test" "prop"] @run
  name: (string) @_name)
  (#match? @_name "[$`\\\\]")
  (#set! tag blood-test-file))
