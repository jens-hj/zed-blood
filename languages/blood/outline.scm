(doc_comment) @annotation
(attribute) @annotation

(namespace_item
  "namespace" @context
  [(identifier) (raw_identifier) "."]+ @name) @item

(fn_item
  (visibility)? @context
  "fn" @context
  [(identifier) (raw_identifier) "."]+ @name
  parameters: (parameters)) @item

(struct_item
  (visibility)? @context
  "linear"? @context
  "struct" @context
  [(identifier) (raw_identifier) "."]+ @name) @item

(field
  (visibility)? @context
  name: (_) @name) @item

(enum_item
  (visibility)? @context
  "linear"? @context
  "enum" @context
  [(identifier) (raw_identifier) "."]+ @name) @item

(variant
  name: (_) @name) @item

(trait_item
  (visibility)? @context
  "trait" @context
  [(identifier) (raw_identifier) "."]+ @name) @item

(impl_item
  "impl" @context
  trait: (_) @name
  "for" @context
  type: (_) @name) @item

(type_item
  (visibility)? @context
  "type" @context
  [(identifier) (raw_identifier) "."]+ @name) @item

(const_item
  (visibility)? @context
  "const" @context
  [(identifier) (raw_identifier) "."]+ @name) @item

(service_item
  (visibility)? @context
  "service" @context
  [(identifier) (raw_identifier) "."]+ @name) @item

(layer_item
  (visibility)? @context
  "layer" @context
  [(identifier) (raw_identifier) "."]+ @name) @item

(bundle_item
  (visibility)? @context
  "bundle" @context
  [(identifier) (raw_identifier) "."]+ @name) @item

(test_item
  ["test" "prop"] @context
  name: (string) @name) @item
