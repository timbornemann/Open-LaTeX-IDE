use crate::{
    dependency_scan::mask_literal_examples_and_comments,
    project_completion::{group, whitespace},
};
use std::{borrow::Cow, ops::Range};

pub(crate) type MaskedSpan = Range<(u32, u32)>;

/// Give LTeX prose around expl3 code while preserving its UTF-16 LSP coordinates.
pub(crate) fn ltex_latex_text(text: &str) -> (Cow<'_, str>, Vec<MaskedSpan>) {
    if !text.contains([':', '_']) || !text.contains('\\') {
        return (Cow::Borrowed(text), Vec::new());
    }

    // This scan view preserves byte offsets, including inside Unicode comments.
    // Only the original document is used to construct the text sent to LTeX.
    let scan = mask_literal_examples_and_comments(text);
    let bytes = scan.as_bytes();
    let mut output = None;
    let mut spans: Vec<MaskedSpan> = Vec::new();
    let mut position = (0, 0);
    let mut unchanged = 0;
    let mut cursor = 0;
    while let Some(offset) = scan[cursor..].find('\\') {
        let start = cursor + offset;
        let name_start = start + 1;
        if bytes.get(name_start) == Some(&b'\\') {
            cursor = name_start + 1;
            continue;
        }
        let name_end = name_start
            + bytes[name_start..]
                .iter()
                .take_while(|byte| byte.is_ascii_alphanumeric() || b"@_:".contains(byte))
                .count();
        let name = &scan[name_start..name_end];
        cursor = name_end;
        if !is_expl3_identifier(name) {
            continue;
        }
        cursor = (0..technical_argument_groups(name))
            .try_fold(name_end, |end, _| {
                group(&scan, whitespace(bytes, end), b'{', b'}').map(|(_, end)| end)
            })
            .unwrap_or(name_end);
        let output = output.get_or_insert_with(|| String::with_capacity(text.len()));
        let preceding = &text[unchanged..start];
        let code = &text[start..cursor];
        output.push_str(preceding);
        let from = position_after(position, preceding);
        position = position_after(from, code);
        if let Some(last) = spans.last_mut().filter(|_| preceding.trim().is_empty()) {
            last.end = position;
        } else {
            spans.push(from..position);
        }
        for line in code.split_inclusive('\n') {
            if line.trim_start().starts_with("% LTeX:") {
                output.push_str(line);
                continue;
            }
            for character in line.chars() {
                match character {
                    '\r' | '\n' => output.push(character),
                    _ => output.extend(std::iter::repeat_n(' ', character.len_utf16())),
                }
            }
        }
        unchanged = cursor;
    }

    match output {
        Some(mut output) => {
            output.push_str(&text[unchanged..]);
            (Cow::Owned(output), spans)
        }
        None => (Cow::Borrowed(text), spans),
    }
}

fn technical_argument_groups(name: &str) -> usize {
    let Some((function, signature)) = name.split_once(':') else {
        return 0;
    };
    match function {
        "keys_define" => 2,
        // A message declaration starts with the module and message identifiers.
        "msg_new" | "msg_set" if signature.starts_with("nn") => 2,
        // In c-type arguments the group supplies a control sequence name.
        _ if function.starts_with("cs_") && signature.starts_with('c') => 1,
        _ => 0,
    }
}

fn position_after((mut line, mut column): (u32, u32), source: &str) -> (u32, u32) {
    let mut previous_cr = false;
    for character in source.chars() {
        match character {
            '\n' if previous_cr => {}
            '\n' | '\r' => {
                line += 1;
                column = 0;
            }
            _ => column += character.len_utf16() as u32,
        }
        previous_cr = character == '\r';
    }
    (line, column)
}

fn is_expl3_identifier(name: &str) -> bool {
    if !name.starts_with(|character: char| character.is_ascii_alphabetic())
        && !name.starts_with("__")
    {
        return false;
    }
    if let Some((stem, signature)) = name.split_once(':') {
        return !stem.is_empty()
            && (stem.contains('_') || !signature.is_empty())
            && signature
                .bytes()
                .all(|token| b"NncoVvefxTFpwD".contains(&token));
    }
    name.split_once('_').is_some_and(|(scope, rest)| {
        (matches!(scope, "c" | "g" | "l") && rest.contains('_'))
            || (matches!(scope, "q" | "s") && !rest.is_empty())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_expl3_declarations_and_key_definitions_without_moving_prose() {
        let source = concat!(
            "% LTeX: language=de-DE\r\n",
            "\\tl_new:N \\l__thesis_bild_position_tl\r\n",
            "\\dim_new:N \\l__thesis_bild_breite_dim\r\n",
            "\\keys_define:nn {thesis/bild} % comment with a fake }\r\n",
            "  { position .choices:nn = {gleitend,hier,links,rechts},\r\n",
            "    datei .tl_set:N = \\l__thesis_bild_datei_tl,\r\n",
            "    grafik .initial:n = {größer 🖼},\r\n",
            "  } \\caption{Beschriebung}\r\n",
            "Dieser Feler bleibt sichtbar.\r\n",
        );
        let (checked, spans) = ltex_latex_text(source);
        assert!(checked.starts_with("% LTeX: language=de-DE\r\n"));
        assert!(checked.ends_with("\\caption{Beschriebung}\r\nDieser Feler bleibt sichtbar.\r\n"));
        assert!(!checked.contains("thesis"));
        assert!(!checked.contains("choices"));
        assert!(!checked.contains("gleitend"));
        assert!(!checked.contains("🖼"));
        assert_eq!(source.matches('\n').count(), checked.matches('\n').count());
        assert_eq!(spans, [(1, 0)..(7, 3)]);
        for (original, prepared) in source.split('\n').zip(checked.split('\n')) {
            assert_eq!(
                original.encode_utf16().count(),
                prepared.encode_utf16().count()
            );
            assert_eq!(original.ends_with('\r'), prepared.ends_with('\r'));
        }
    }

    #[test]
    fn retains_text_inside_other_macros_and_handles_private_functions() {
        let source = r"\ExplSyntaxOn
\cs_new_protected:Npn \__thesis_title:n #1 {\textbf{Der Tietel #1}}
\tl_set:Nn \l_tmpa_tl {Diese Beschriebung erscheint später.}
\use:n {Ein Feler}
\ExplSyntaxOff";
        let (checked, _) = ltex_latex_text(source);
        assert!(!checked.contains("thesis_title"));
        assert!(!checked.contains("l_tmpa"));
        assert!(!checked.contains("\\use:n"));
        assert!(checked.contains(r"\textbf{Der Tietel #1}"));
        assert!(checked.contains("Diese Beschriebung erscheint später."));
        assert!(checked.contains("Ein Feler"));
        assert!(checked.contains(r"\ExplSyntaxOff"));
    }

    #[test]
    fn masks_message_and_constructed_command_names_but_keeps_prose_arguments() {
        let source = r"\msg_new:nnn {thesis_ausgabemodul} {bild_parameter_unbekannt}
  {Dieser Beispiltext bleibt sichtbar.}
\cs_new:cpn {bilder_ausgabe_intern:nn} #1#2 {\textbf{Dies ist ein Beispil.}}
\tl_set:Nn \l_tmpa_tl {Diese Beschriebung erscheint später.}";
        let (checked, _) = ltex_latex_text(source);
        assert!(!checked.contains("thesis_ausgabemodul"));
        assert!(!checked.contains("bild_parameter_unbekannt"));
        assert!(!checked.contains("bilder_ausgabe_intern"));
        assert!(checked.contains("{Dieser Beispiltext bleibt sichtbar.}"));
        assert!(checked.contains(r"\textbf{Dies ist ein Beispil.}"));
        assert!(checked.contains("{Diese Beschriebung erscheint später.}"));
    }

    #[test]
    fn preserves_literal_examples_comments_and_ordinary_latex() {
        let source = r"% \keys_define:nn {x} {example}
\verb|\tl_new:N|
\begin{verbatim}
\keys_define:nn {x} {example}
\end{verbatim}
\\tl_new:N
\TeX: ein Feler und \_test:n";
        assert!(matches!(ltex_latex_text(source), (Cow::Borrowed(_), spans) if spans.is_empty()));
    }

    #[test]
    fn keeps_following_text_when_key_definition_is_incomplete() {
        let source = r"\keys_define:nn {thesis/bild} {
   datei .tl_set:N = \l__thesis_bild_datei_tl,
\caption{Ein Feler}";
        assert!(ltex_latex_text(source).0.contains(r"\caption{Ein Feler}"));
    }

    #[test]
    fn preserves_ltex_directives_inside_key_definitions() {
        let source = r"% LTeX: enabled=false
\keys_define:nn {thesis/bild} {
   % LTeX: enabled=true
   datei .tl_set:N = \l__thesis_bild_datei_tl,
}
Ein Feler.";
        let (checked, _) = ltex_latex_text(source);
        assert!(checked.contains("   % LTeX: enabled=true\n"));
        assert!(!checked.contains("thesis"));
    }

    #[test]
    fn reports_utf16_spans_before_and_after_unicode_text() {
        let source = r"🧪 \keys_define:nn {größer} {bild .initial:n = {🖼}} Titel \tl_new:N";
        let (prose, spans) = ltex_latex_text(source);
        let title = source
            .split_once(" Titel")
            .unwrap()
            .0
            .encode_utf16()
            .count() as u32;
        assert_eq!(spans, [(0, 3)..(0, title), (0, title + 7)..(0, title + 16)]);
        assert_eq!(prose.encode_utf16().count(), source.encode_utf16().count());
    }
}
