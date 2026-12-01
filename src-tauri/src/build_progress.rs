use serde::Serialize;

const MAX_LATEXMK_PROGRESS_LINE_BYTES: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum LatexmkPhase {
    Typesetting,
    Bibliography,
    Indexing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub(crate) struct LatexmkStage {
    phase: LatexmkPhase,
    pass: u32,
}

#[derive(Default)]
pub(crate) struct LatexmkProgress {
    line: String,
    skipping_long_line: bool,
}

impl LatexmkProgress {
    pub(crate) fn observe_stdout(&mut self, text: &str) -> Option<LatexmkStage> {
        let mut latest = None;
        for segment in text.split_inclusive('\n') {
            let complete = segment.ends_with('\n');
            let content = segment.strip_suffix('\n').unwrap_or(segment);
            if !self.skipping_long_line {
                if self.line.len() + content.len() > MAX_LATEXMK_PROGRESS_LINE_BYTES {
                    self.line.clear();
                    self.skipping_long_line = true;
                } else {
                    self.line.push_str(content);
                }
            }
            if complete {
                if !self.skipping_long_line {
                    if let Some(stage) = parse_stage(&self.line) {
                        latest = Some(stage);
                    }
                }
                self.line.clear();
                self.skipping_long_line = false;
            }
        }
        latest
    }
}

fn parse_stage(line: &str) -> Option<LatexmkStage> {
    let line = line.strip_suffix('\r').unwrap_or(line);
    let line = line.strip_prefix("Latexmk: ").unwrap_or(line);
    let (pass, rule) = line.strip_prefix("Run number ")?.split_once(" of rule '")?;
    if !pass.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let pass: u32 = pass.parse().ok()?;
    if pass == 0 {
        return None;
    }
    let phase = match rule.strip_suffix('\'')? {
        "pdflatex" | "xelatex" | "lualatex" => LatexmkPhase::Typesetting,
        rule => match rule.split_once(' ')? {
            ("bibtex" | "biber", target) if !target.trim().is_empty() => LatexmkPhase::Bibliography,
            ("makeindex", target) if !target.trim().is_empty() => LatexmkPhase::Indexing,
            _ => return None,
        },
    };
    Some(LatexmkStage { phase, pass })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_completed_latexmk_lines_with_passes_scoped_to_the_current_rule() {
        let mut progress = LatexmkProgress::default();
        assert_eq!(progress.observe_stdout("------------\nRun num"), None);
        assert_eq!(progress.observe_stdout("ber 2 of rule 'xelatex'\r"), None);
        assert_eq!(
            progress.observe_stdout("\n------------\n"),
            Some(LatexmkStage {
                phase: LatexmkPhase::Typesetting,
                pass: 2,
            })
        );
        assert_eq!(
            progress.observe_stdout("Latexmk: Run number 1 of rule 'biber doc/name'\n"),
            Some(LatexmkStage {
                phase: LatexmkPhase::Bibliography,
                pass: 1,
            })
        );
        assert_eq!(
            progress.observe_stdout("Run number 1 of rule 'bibtex main'\n"),
            Some(LatexmkStage {
                phase: LatexmkPhase::Bibliography,
                pass: 1,
            })
        );
        assert_eq!(
            progress.observe_stdout("Run number 1 of rule 'makeindex main.idx'\n"),
            Some(LatexmkStage {
                phase: LatexmkPhase::Indexing,
                pass: 1,
            })
        );
    }

    #[test]
    fn ignores_arbitrary_lines_and_recovers_after_a_long_line() {
        let mut progress = LatexmkProgress::default();
        for line in [
            "TeX printed Run number 2 of rule 'lualatex'\n",
            "Run number 0 of rule 'pdflatex'\n",
            "Run number +2 of rule 'pdflatex'\n",
            "Run number 4294967296 of rule 'pdflatex'\n",
            "Run number 1 of rule 'custom'\n",
            "Run number 1 of rule 'lualatex' and other output\n",
        ] {
            assert_eq!(progress.observe_stdout(line), None);
        }
        assert_eq!(
            progress.observe_stdout(&"x".repeat(MAX_LATEXMK_PROGRESS_LINE_BYTES + 1)),
            None
        );
        assert_eq!(
            progress.observe_stdout("Run number 1 of rule 'pdflatex'\n"),
            None
        );
        assert_eq!(
            progress.observe_stdout("Run number 2 of rule 'pdflatex'\nordinary output\nRun number 3 of rule 'pdflatex'\n"),
            Some(LatexmkStage {
                phase: LatexmkPhase::Typesetting,
                pass: 3,
            })
        );
    }
}
