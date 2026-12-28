//! Completion and symbol labels, highlighted as Blood code.

use zed_extension_api::{
    CodeLabel, CodeLabelSpan,
    lsp::{Completion, CompletionKind, Symbol, SymbolKind},
};

/// Shows `code[from..]`, with typing matched against the first `name` bytes of it.
fn code(prefix: &str, name: &str, rest: &str, suffix: &str) -> CodeLabel {
    let shown = prefix.len()..prefix.len() + name.len() + rest.len();
    CodeLabel {
        code: format!("{prefix}{name}{rest}{suffix}"),
        spans: vec![CodeLabelSpan::code_range(shown)],
        filter_range: (0..name.len()).into(),
    }
}

fn literal(name: &str, highlight: &str, note: &str) -> CodeLabel {
    let mut spans = vec![CodeLabelSpan::literal(name, Some(highlight.into()))];
    if !note.is_empty() {
        spans.push(CodeLabelSpan::literal(
            format!(" {note}"),
            Some("comment".into()),
        ));
    }
    CodeLabel {
        code: String::new(),
        spans,
        filter_range: (0..name.len()).into(),
    }
}

pub fn completion(item: Completion) -> Option<CodeLabel> {
    let (detail, description) = item
        .label_details
        .map(|d| (d.detail, d.description))
        .unwrap_or_default();
    describe(
        &item.label,
        item.kind?,
        detail.unwrap_or_default(),
        description.unwrap_or_default(),
    )
}

fn describe(
    name: &str,
    kind: CompletionKind,
    detail: String,
    description: String,
) -> Option<CodeLabel> {
    Some(match kind {
        CompletionKind::Function | CompletionKind::Method if detail.starts_with('(') => {
            let rest = if description.is_empty() {
                detail
            } else {
                format!("{detail} {description}")
            };
            code("fn ", name, &rest, " {}")
        }
        CompletionKind::Field if detail.starts_with(": ") => {
            code("struct S { ", name, &detail, " }")
        }
        CompletionKind::Variable | CompletionKind::Constant if detail.starts_with(": ") => {
            code("let ", name, &detail, " = 0")
        }
        CompletionKind::EnumMember => {
            let mut label = literal(name, "variant", &description);
            label.spans.insert(1, CodeLabelSpan::literal(detail, None));
            label
        }
        CompletionKind::Struct
        | CompletionKind::Enum
        | CompletionKind::Interface
        | CompletionKind::Class
        | CompletionKind::TypeParameter => literal(name, "type", &description),
        CompletionKind::Module => literal(name, "namespace", &description),
        CompletionKind::Keyword => literal(name, "keyword", &detail),
        CompletionKind::Property => literal(name, "attribute", &detail),
        _ => return None,
    })
}

pub fn symbol(symbol: Symbol) -> Option<CodeLabel> {
    let name = symbol.name.as_str();
    Some(match symbol.kind {
        SymbolKind::Function | SymbolKind::Method => code("fn ", name, "", "() {}"),
        SymbolKind::Struct | SymbolKind::Class => code("struct ", name, "", " {}"),
        SymbolKind::Enum => code("enum ", name, "", " {}"),
        SymbolKind::Interface => code("trait ", name, "", " {}"),
        SymbolKind::Constant => code("const ", name, "", ": u64 = 0"),
        SymbolKind::TypeParameter => code("type ", name, "", " = u64"),
        SymbolKind::Event => literal(name, "string", ""),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn functions_show_their_signature() {
        let label = describe(
            "push",
            CompletionKind::Method,
            "(move x: T)".into(),
            "-> u64".into(),
        )
        .unwrap();
        assert_eq!(label.code, "fn push(move x: T) -> u64 {}");
        assert_eq!((label.filter_range.start, label.filter_range.end), (0, 4));
        let CodeLabelSpan::CodeRange(range) = &label.spans[0] else {
            panic!("expected a code range")
        };
        assert_eq!(
            &label.code[range.start as usize..range.end as usize],
            "push(move x: T) -> u64"
        );
    }

    #[test]
    fn unknown_kinds_keep_the_default_label() {
        assert!(describe("x", CompletionKind::Color, String::new(), String::new()).is_none());
    }
}
