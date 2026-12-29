;;; Comments — `//` line comments and `///` doc comments (no `/* */`).
(doc_comment) @comment.doc
(line_comment) @comment
(shebang) @comment

;;; Strings
(string) @string
(raw_string) @string
(block_string) @string
(bytes_string) @string
(c_string) @string
(escape_sequence) @string.escape
(string_dollar) @string.escape
(interpolation_name) @variable.special
; What a theme has no colour for would otherwise look like the string around it.
(interpolation_expression) @embedded
(tagged_string tag: (primary (path (path_segment [(identifier) (raw_identifier)] @function.call))))
(tagged_string tag: (member_expr property: (identifier) @function.call))
(char) @string

;;; Numbers and booleans
(number) @number
(boolean) @boolean

;;; Visibility & keywords
(visibility) @keyword

[
  "namespace"
  "struct"
  "enum"
  "const"
  "test"
  "prop"
  "trait"
  "impl"
  "type"
  "service"
  "shareable"
  "extern"
  "default"
  "layer"
  "bundle"
  "linear"
  "dyn"
  "requires"
  "ensures"
  "needs"
  "fails"
  "where"
  "let"
  "mut"
  "move"
  "view"
  "is"
  "in"
  "from"
  "catch"
  "provide"
  "defer"
  "errdefer"
  "fn"
] @keyword

[
  "if"
  "else"
  "match"
  "loop"
  "while"
  "for"
  "continue"
  "return"
  "break"
  "try"
  "assert"
  "fail"
  "scope"
  "fork"
  "all"
  "race"
  "race_ok"
  "with_timeout"
] @keyword.control

(self) @variable.special
(self_type) @type.builtin

;;; Raw identifiers (`r#fn`, `r#requires`, `r#test`); placed before role-specific
;;; captures so type paths, declarations, and fields retain their role color.
(raw_identifier) @variable

;;; Paths and members; the sections below refine the ones with a clearer role.
(member_expr property: [(identifier) (raw_identifier)] @property)
((member_expr property: (identifier) @type)
  (#match? @type "^[A-Z]"))
((member_expr property: (identifier) @constant)
  (#match? @constant "^[A-Z][A-Z0-9_]+$"))
;;; What stands before a capitalized name is its namespace: `std.sys` in `std.sys.Stdio`.
((member_expr
  object: (member_expr property: (identifier) @variable)
  property: (identifier) @_name)
  (#match? @_name "^[A-Z]")
  (#match? @variable "^[a-z_]"))
((path_segment (identifier) @type)
  (#match? @type "^[A-Z]"))
((path_segment (identifier) @constant)
  (#match? @constant "^[A-Z][A-Z0-9_]+$"))
((brace_list (identifier) @type)
  (#match? @type "^[A-Z]"))

;;; Declared names
(struct_item [(identifier) (raw_identifier)] @type)
(enum_item [(identifier) (raw_identifier)] @type)
(type_item [(identifier) (raw_identifier)] @type)
(trait_item [(identifier) (raw_identifier)] @type)
(service_item [(identifier) (raw_identifier)] @type)
(layer_item [(identifier) (raw_identifier)] @type)
(bundle_item [(identifier) (raw_identifier)] @type)
(const_item [(identifier) (raw_identifier)] @constant)
((fn_item (identifier) @type)
  (#match? @type "^[A-Z]"))

;;; Types
(type_path) @type
(type_parameter name: [(identifier) (raw_identifier)] @type)
(scalar_type) @type.builtin
((type_segment (identifier) @type.builtin)
  (#any-of? @type.builtin "simd" "buf"))

;;; Functions
;;; `field('name', $._bare_path)` repeats `name` on every dotted segment, and a
;;; `name:` query only matches the first; anchor on the trailing header node so
;;; `fn Type.method` captures `method`.
(fn_item
  [(identifier) (raw_identifier)] @function
  .
  [(type_parameters) (parameters)])
(call_expr
  function: (primary (path (path_segment (identifier) @function.call))))
(call_expr
  function: (member_expr property: (identifier) @function.method.call))
(generic_call_expr
  function: (primary (path (path_segment (identifier) @function.call))))
(generic_call_expr
  function: (member_expr property: (identifier) @function.method.call))
(call_block_expr
  function: (path (path_segment (identifier) @function.call)))
(call_block_expr
  function: (member_expr property: (identifier) @function.method.call))

;;; Members, fields, parameters
(field name: [(identifier) (raw_identifier)] @property)
(field_initializer name: [(identifier) (raw_identifier)] @property)
(parameter name: [(identifier) (raw_identifier)] @variable.parameter)
(closure_parameter name: [(identifier) (raw_identifier)] @variable.parameter)
(block_params name: [(identifier) (raw_identifier)] @variable.parameter)

;;; Constructors and variants
(construct_expr
  (path (path_segment (identifier) @constructor)))
(construct_expr
  (member_expr property: (identifier) @constructor))
(implicit_variant) @constructor
(manifest_item ["Package" "Workspace"] @constructor)
(variant name: [(identifier) (raw_identifier)] @constant @variant)

;;; Attributes and pins
(attribute) @attribute
(pin) @attribute

;;; Quote holes and splices
(dollar_hole) @string.special.symbol
(quote_open) @keyword

;;; Operators
[
  "+"
  "-"
  "*"
  "/"
  "%"
  "&"
  "|"
  "^"
  "!"
  "~"
  ".."
  "..="
  "..."
  "->"
  "=>"
  "=="
  "!="
  "<="
  ">="
  "<<"
  ">>"
  "&&"
  "||"
  "??"
  "+="
  "-="
  "*="
  "/="
  "%="
  "&="
  "|="
  "^="
  "<<="
  ">>="
  "="
  "<"
  ">"
  "?"
] @operator

;;; Punctuation
["(" ")" "[" "]" "{" "}"] @punctuation.bracket
["," ";" ":" "::" "."] @punctuation.delimiter
; After the brackets, since the last rule for a node counts.
(interpolation_expression ["${" "}"] @punctuation.special)
