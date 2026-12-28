; fn main
((fn_item
  name: (identifier) @run
  .
  parameters: (parameters))
  (#eq? @run "main")
  (#set! tag blood-main))

; test "..." and prop "...": only plain names, since `-k` matches the text literally.
(test_item
  "test" @run
  name: (string . (string_content) @blood_test .)
  (#set! tag blood-test))

(test_item
  "prop" @run
  name: (string . (string_content) @blood_test .)
  (#set! tag blood-prop))
