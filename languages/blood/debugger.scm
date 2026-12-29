; The names Zed shows a value for while the debugger is stopped. GDB reports a struct, an enum or a `str` without a
; value, and Zed would print `name: `. So only names where a number or a boolean usually stands are captured.

(let_statement
  pattern: (primary (path . (path_segment name: (identifier) @debug-variable) .))
  !type
  value: [
    (primary [(number) (boolean) (path)])
    (binary_expr) (unary_expr) (cast_expr) (call_expr) (question_expr) (index_expr) (if_expr) (match_expr) (try_expr)
  ])

(let_statement
  pattern: (primary (path . (path_segment name: (identifier) @debug-variable) .))
  type: (scalar_type) @_type
  (#not-eq? @_type "str"))

(parameter
  name: (identifier) @debug-variable
  type: (scalar_type) @_type
  (#not-eq? @_type "str"))

(closure_parameter
  name: (identifier) @debug-variable)

(loop_state
  name: (identifier) @debug-variable)

; Not `??` and `is`, which take an option or an enum.
(binary_expr
  left: (primary (path . (path_segment name: (identifier) @debug-variable) .))
  ["||" "&&" "<" "<=" ">" ">=" "|" "^" "&" "<<" ">>" "+" "-" "*" "/" "%" ".." "..="])

(binary_expr
  ["||" "&&" "<" "<=" ">" ">=" "|" "^" "&" "<<" ">>" "+" "-" "*" "/" "%" ".." "..="]
  right: (primary (path . (path_segment name: (identifier) @debug-variable) .)))

; Text and enums are compared this way too.
(binary_expr
  left: (primary (path . (path_segment name: (identifier) @debug-variable) .))
  ["==" "!="]
  right: [(primary [(number) (boolean)]) (binary_expr) (unary_expr) (cast_expr)])

(unary_expr
  ["!" "-" "~"]
  (primary (path . (path_segment name: (identifier) @debug-variable) .)))

(assignment_expr
  left: (primary (path . (path_segment name: (identifier) @debug-variable) .))
  "="
  right: [(primary [(number) (boolean)]) (binary_expr) (unary_expr) (cast_expr)])

(assignment_expr
  left: (primary (path . (path_segment name: (identifier) @debug-variable) .))
  ["+=" "-=" "*=" "/=" "%=" "&=" "|=" "^=" "<<=" ">>="])

(assignment_expr
  ["+=" "-=" "*=" "/=" "%=" "&=" "|=" "^=" "<<=" ">>="]
  right: (primary (path . (path_segment name: (identifier) @debug-variable) .)))

(if_expr
  condition: (primary (path . (path_segment name: (identifier) @debug-variable) .)))

(while_expr
  condition: (primary (path . (path_segment name: (identifier) @debug-variable) .)))

(index_expr
  index: (primary (path . (path_segment name: (identifier) @debug-variable) .)))

; What a name is visible in. A whole function, not only its block, so that its parameters count.
[
  (fn_item)
  (test_item)
  (closure)
  (block)
  (match_arm)
  (for_expr)
  (loop_expr)
] @debug-scope
