((line_comment) @injection.content
  (#set! injection.language "comment"))

((doc_comment) @injection.content
  (#set! injection.language "comment"))

; sql"SELECT ..." and sql"""..."""
(tagged_string
  tag: (primary (path . (path_segment (identifier) @_tag) .))
  content: (_ [
    (string_content) @injection.content
    (interpolation_name)
    (interpolation_expression)
    (escape_sequence)
    (string_dollar)
    (string_dollar_raw)
  ]+)
  (#eq? @_tag "sql")
  (#set! injection.language "sql"))

; html"..." and html.strict"..."
(tagged_string
  tag: (primary (path . (path_segment (identifier) @_tag) .))
  content: (_ [
    (string_content) @injection.content
    (interpolation_name)
    (interpolation_expression)
    (escape_sequence)
    (string_dollar)
    (string_dollar_raw)
  ]+)
  (#eq? @_tag "html")
  (#set! injection.language "html"))
(tagged_string
  tag: (member_expr object: (primary (path . (path_segment (identifier) @_tag) .)))
  content: (_ [
    (string_content) @injection.content
    (interpolation_name)
    (interpolation_expression)
    (escape_sequence)
    (string_dollar)
    (string_dollar_raw)
  ]+)
  (#eq? @_tag "html")
  (#set! injection.language "html"))
