use latex_services::*;
#[cfg(any(windows, target_os = "linux"))]
use serde_json::json;
use std::io::{Read, Write};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
};
#[cfg(windows)]
static MIKTEX_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn fake_distribution() -> Distribution {
    Distribution {
        kind: DistributionKind::TexLive,
        bin_dir: PathBuf::from("."),
        programs: HashMap::new(),
        version: "test".into(),
    }
}

#[cfg(windows)]
#[test]
fn batch_installs_reviewed_ids_in_order_and_stops_on_failure() {
    let temp = tempfile::tempdir().unwrap();
    let marker = temp.path().join("unexpected-later-action");
    let action = |name: &str, script: String| PackageAction {
        package: name.into(),
        command: vec![
            "pwsh".into(),
            "-NoProfile".into(),
            "-Command".into(),
            script,
        ],
        requires_confirmation: true,
        manual_instruction: "manual installation".into(),
    };
    let first = action("first", "Write-Output first".into());
    let second = action("second", "Write-Output second".into());
    let cancellation = PackageInstallCancellation::default();
    let mut progress = Vec::new();
    assert_eq!(
        install_package_batch_with_progress(
            &[first.clone(), second.clone()],
            true,
            &cancellation,
            |event| progress.push(event)
        )
        .unwrap(),
        ["first", "second"]
    );
    assert_eq!(
        progress
            .iter()
            .filter(|event| event.stream == "status")
            .map(|event| (
                event.package_index,
                event.package_count,
                event.package.as_str()
            ))
            .collect::<Vec<_>>(),
        [(1, 2, "first"), (2, 2, "second")]
    );
    assert!(progress
        .iter()
        .any(|event| event.stream == "stdout" && event.text.contains("second")));
    assert_eq!(
        install_package_batch_with_progress(
            std::slice::from_ref(&first),
            false,
            &cancellation,
            |_| {}
        )
        .unwrap_err()
        .code,
        "PACKAGE_INSTALL_DENIED"
    );
    let failing = action("failing", "exit 7".into());
    let later = action(
        "later",
        format!(
            "[IO.File]::WriteAllText('{}', 'ran')",
            marker.to_string_lossy().replace('\'', "''")
        ),
    );
    assert_eq!(
        install_package_batch_with_progress(&[first, failing, later], true, &cancellation, |_| {})
            .unwrap_err()
            .code,
        "PACKAGE_INSTALL_FAILED"
    );
    assert!(!marker.exists());
}

#[cfg(windows)]
#[test]
fn package_probes_are_read_only_and_distinguish_missing_file() {
    let temp = tempfile::tempdir().unwrap();
    let bin = temp.path().join("miktex/bin/x64");
    fs::create_dir_all(&bin).unwrap();
    fs::create_dir_all(temp.path().join("miktex/config")).unwrap();
    fs::write(
        temp.path().join("miktex/config/package-manifests.ini"),
        "[sample-owner]\nrun[]=tex/latex/sample/known.sty\nrun[]=tex/latex/sample/missing.sty\n",
    )
    .unwrap();
    let args = temp.path().join("findtexmf-args.txt");
    fs::write(bin.join("findtexmf.cmd"), format!("@echo off\necho %* > \"{}\"\nif \"%1\"==\"known.sty\" (echo C:\\tex\\known.sty& exit /b 0)\nexit /b 1\n", args.display())).unwrap();
    let mut distribution = Distribution {
        kind: DistributionKind::Miktex,
        bin_dir: bin.clone(),
        programs: HashMap::from([("findtexmf".into(), bin.join("findtexmf.cmd"))]),
        version: "fixture".into(),
    };
    assert!(tex_file_available(&distribution, "known.sty").unwrap());
    assert!(!fs::read_to_string(&args).unwrap().contains("must-exist"));
    assert!(!tex_file_available(&distribution, "unknown.sty").unwrap());
    let kpse = temp.path().join("kpsewhich.cmd");
    fs::write(
        &kpse,
        "@echo off\nif \"%4\"==\"known.sty\" (echo C:\\tex\\known.sty& exit /b 0)\nexit /b 1\n",
    )
    .unwrap();
    distribution.kind = DistributionKind::TexLive;
    distribution.programs = HashMap::from([("kpsewhich".into(), kpse)]);
    assert!(tex_file_available(&distribution, "known.sty").unwrap());
    assert!(!tex_file_available(&distribution, "missing.sty").unwrap());
    assert_eq!(
        tex_file_available(&distribution, "../unsafe.sty")
            .unwrap_err()
            .code,
        "PACKAGE_INVALID"
    );
}

#[test]
fn selected_real_distribution_probe_is_read_only_when_requested() {
    let Some(bin) = std::env::var_os("OPEN_LATEX_TEST_TEX_BIN").map(PathBuf::from) else {
        return;
    };
    let canonical = bin.canonicalize().unwrap();
    let distribution = detect_distributions(Some(&bin))
        .into_iter()
        .find(|candidate| candidate.bin_dir == canonical)
        .expect("Selected TeX distribution was not detected");
    assert!(tex_file_available(&distribution, "article.cls").unwrap());
    if distribution.kind != DistributionKind::Miktex {
        assert!(!tex_file_available(&distribution, "openlatexmissingfixture999.sty").unwrap());
    }
}

#[cfg(windows)]
#[test]
fn package_install_streams_bounded_output_and_honors_consent() {
    let action = PackageAction {
        package: "fixture".into(),
        command: vec![
            "pwsh".into(),
            "-NoProfile".into(),
            "-Command".into(),
            "[Console]::Out.Write('a' * 4500000); [Console]::Error.Write('warning')".into(),
        ],
        requires_confirmation: true,
        manual_instruction: "manual install".into(),
    };
    let cancellation = PackageInstallCancellation::default();
    assert_eq!(
        install_package_with_progress(&action, false, &cancellation, |_| {})
            .unwrap_err()
            .code,
        "PACKAGE_INSTALL_DENIED"
    );
    let mut chunks = Vec::new();
    let log =
        install_package_with_progress(&action, true, &cancellation, |chunk| chunks.push(chunk))
            .unwrap();
    assert!(log.len() <= 4 * 1024 * 1024 + 16);
    assert!(chunks
        .iter()
        .any(|chunk| chunk.stream == "stdout" && chunk.truncated));
    assert!(chunks
        .iter()
        .any(|chunk| chunk.stream == "stderr" && chunk.text.contains("warning")));
    assert!(chunks.iter().all(|chunk| chunk.package == "fixture"));
}

#[cfg(windows)]
#[test]
fn package_install_cancellation_terminates_nested_process() {
    let temp = tempfile::tempdir().unwrap();
    let marker = temp.path().join("late-marker.txt");
    let escaped = marker.to_string_lossy().replace('\'', "''");
    let action = PackageAction {
        package: "fixture".into(),
        command: vec![
            "pwsh".into(),
            "-NoProfile".into(),
            "-Command".into(),
            format!("[Console]::Out.WriteLine('started'); & cmd /C 'ping -n 5 127.0.0.1 >nul'; [IO.File]::WriteAllText('{escaped}', 'late')"),
        ],
        requires_confirmation: false,
        manual_instruction: "manual install".into(),
    };
    let cancellation = PackageInstallCancellation::default();
    let result = install_package_with_progress(&action, true, &cancellation, |chunk| {
        if chunk.text.contains("started") {
            cancellation.cancel();
        }
    });
    assert_eq!(result.unwrap_err().code, "PACKAGE_INSTALL_CANCELED");
    std::thread::sleep(std::time::Duration::from_secs(5));
    assert!(
        !marker.exists(),
        "Nested installer helper survived cancellation"
    );
}
fn custom_request(workspace: &Path, executable: PathBuf, args: Vec<String>) -> BuildRequest {
    BuildRequest {
        workspace: workspace.into(),
        main_document: "main.tex".into(),
        target: BuildTarget::Pdf,
        profile: BuildProfile::Custom {
            executable,
            args,
            working_directory: ".".into(),
            environment: HashMap::new(),
            output_path: "result.pdf".into(),
        },
        revision: 1,
        package_mode: PackageMode::Never,
        trusted_fingerprint: None,
        output_directory: None,
    }
}

#[test]
fn build_diagnostics_resolve_relative_files_from_the_process_directory() {
    let dir = tempfile::tempdir().unwrap();
    let nested = dir.path().join("nested");
    fs::create_dir(&nested).unwrap();
    fs::write(dir.path().join("main.tex"), "").unwrap();
    fs::write(nested.join("main.tex"), "").unwrap();
    #[cfg(windows)]
    let (runner, prefix) = ("powershell.exe", vec!["-NoProfile", "-Command"]);
    #[cfg(not(windows))]
    let (runner, prefix) = ("/bin/sh", vec!["-c"]);
    let args = prefix
        .into_iter()
        .chain(["echo './main.tex:17: Undefined control sequence'; exit 1"])
        .map(str::to_owned)
        .collect();
    let mut request = custom_request(dir.path(), runner.into(), args);
    if let BuildProfile::Custom {
        working_directory, ..
    } = &mut request.profile
    {
        *working_directory = "nested".into();
    }
    request.trusted_fingerprint = trust_fingerprint(&request).unwrap();

    let result = BuildCoordinator::new()
        .build(request, &fake_distribution())
        .unwrap();
    let diagnostic = &result.diagnostics[0];
    assert_eq!(result.state, BuildState::Failed);
    assert_eq!(diagnostic.line, Some(17));
    assert_eq!(
        Path::new(diagnostic.file.as_deref().unwrap())
            .canonicalize()
            .unwrap(),
        nested.join("main.tex").canonicalize().unwrap()
    );
}

#[test]
fn trust_changes_when_script_changes() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("main.tex"), "\\documentclass{article}").unwrap();
    fs::write(dir.path().join(".latexmkrc"), "$pdf_mode = 1;").unwrap();
    let mut request = custom_request(dir.path(), PathBuf::from("ignored"), vec![]);
    request.profile = BuildProfile::Latexmk {
        engine: PdfEngine::Pdflatex,
        shell_escape: false,
        use_project_rc: true,
    };
    let first = trust_fingerprint(&request).unwrap().unwrap();
    fs::write(dir.path().join(".latexmkrc"), "$pdf_mode = 4;").unwrap();
    assert_ne!(first, trust_fingerprint(&request).unwrap().unwrap());
    request.profile = BuildProfile::Latexmk {
        engine: PdfEngine::Pdflatex,
        shell_escape: false,
        use_project_rc: false,
    };
    assert!(trust_fingerprint(&request).unwrap().is_none());
}

#[test]
fn custom_trust_is_stable_and_binds_project_script_content() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("main.tex"), "text").unwrap();
    fs::write(dir.path().join("build.ps1"), "Write-Output first").unwrap();
    let mut request = custom_request(
        dir.path(),
        PathBuf::from("powershell.exe"),
        vec!["-File".into(), "build.ps1".into()],
    );
    if let BuildProfile::Custom { environment, .. } = &mut request.profile {
        environment.insert("B".into(), "2".into());
        environment.insert("A".into(), "1".into());
    }
    let fingerprint = trust_fingerprint(&request).unwrap();
    let mut other = request.clone();
    if let BuildProfile::Custom { environment, .. } = &mut other.profile {
        environment.clear();
        environment.insert("A".into(), "1".into());
        environment.insert("B".into(), "2".into());
    }
    assert_eq!(fingerprint, trust_fingerprint(&other).unwrap());
    fs::write(dir.path().join("build.ps1"), "Write-Output second").unwrap();
    assert_ne!(fingerprint, trust_fingerprint(&request).unwrap());
    fs::write(dir.path().join("build.ps1"), vec![b'x'; 1024 * 1024 + 1]).unwrap();
    assert_eq!(
        trust_fingerprint(&request).unwrap_err().code,
        "PROJECT_SCRIPT_TOO_LARGE"
    );
}

#[test]
fn html_ancestor_script_requires_trust() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("main.tex"), "\\documentclass{article}").unwrap();
    fs::write(dir.path().join(".make4ht"), "print('unsafe')").unwrap();
    let mut request = custom_request(dir.path(), PathBuf::from("ignored"), vec![]);
    request.target = BuildTarget::Html;
    request.profile = BuildProfile::Make4ht {
        use_project_mk4: false,
    };
    assert!(trust_fingerprint(&request).unwrap().is_some());
}

#[test]
fn parsing_missing_package_and_diagnostics() {
    let log = "! LaTeX Error: File `tikz.sty' not found.\nLaTeX Warning: bad reference";
    assert_eq!(missing_package(log), Some("tikz.sty".into()));
    let babel_log = "[ERROR] htlatex: ./main.tex ? Package babel Error: Unknown option 'ngerman'. Either you misspelled it\n";
    assert_eq!(missing_package(babel_log), Some("ngerman.ldf".into()));
    let babel_diagnostics = parse_diagnostics(babel_log, "make4ht");
    assert_eq!(babel_diagnostics.len(), 1);
    assert_eq!(babel_diagnostics[0].file.as_deref(), Some("./main.tex"));
    assert_eq!(
        babel_diagnostics[0].message,
        "Package babel Error: Unknown option 'ngerman'. Either you misspelled it"
    );
    assert_eq!(parse_diagnostics(log, "latexmk").len(), 2);
    let with_path = parse_diagnostics(
        "C:\\Project Files\\Überprüfung\\main.tex:12: Undefined control sequence.",
        "latexmk",
    );
    assert_eq!(
        with_path[0].file.as_deref(),
        Some("C:\\Project Files\\Überprüfung\\main.tex")
    );
    assert_eq!(with_path[0].line, Some(12));
    assert_eq!(
        parse_tlmgr_owner(
            "puyotikz:\n texmf-dist/tex/puyotikz.sty\npgf:\n texmf-dist/tex/latex/pgf/tikz.sty\n",
            "tikz.sty"
        ),
        Some("pgf".into())
    );
    assert_eq!(
        parse_miktex_owner(
            "[puyotikz]\nrun[]=texmf/tex/puyotikz.sty\n[pgf]\nrun[]=texmf/tex/latex/pgf/tikz.sty\n",
            "tikz.sty"
        ),
        Some("pgf".into())
    );
    assert!(parse_miktex_owner(
        "[one]\nrun[]=a/tikz.sty\n[two]\nrun[]=b/tikz.sty\n",
        "tikz.sty"
    )
    .is_none());
}

#[test]
fn tex_diagnostics_join_package_context_and_deduplicate_engine_passes() {
    let fontspec = r#"C:\TeX\fontspec.sty:100:
 Fatal Package fontspec Error: The fontspec package requires either XeTeX or
(fontspec)                      LuaTeX.
(fontspec)
(fontspec)                      You must change your typesetting engine to,
(fontspec)                      e.g., "xelatex" or "lualatex" instead of
(fontspec)                      "latex" or "pdflatex".

Type <return> to continue.
l.100 \msg_fatal:nn {fontspec} {cannot-use-pdftex}
C:\TeX\fontspec.sty:100:
  ==> Fatal error occurred, no output PDF file produced!"#;
    let warning = "Package hyperref Warning: Token not allowed in a PDF string:\n\
                   (hyperref)                removing a command on input line 27.";
    let log = format!(
        "Run number 1 of rule 'pdflatex'\n./chapter.tex:27: {warning}\n{fontspec}\n\
         Run number 2 of rule 'pdflatex'\nchapter.tex:27: {warning}\n{fontspec}\n\
         other.tex:27: {warning}\nchapter.tex:28: {warning}"
    );
    let diagnostics = parse_diagnostics(&log, "latexmk");
    assert_eq!(diagnostics.len(), 4);
    let package_error = &diagnostics[1];
    assert_eq!(package_error.source, "latexmk");
    assert_eq!(package_error.file.as_deref(), Some(r"C:\TeX\fontspec.sty"));
    assert_eq!(package_error.line, Some(100));
    assert_eq!(package_error.severity, "error");
    assert_eq!(
        package_error.message,
        "Fatal Package fontspec Error: The fontspec package requires either XeTeX or LuaTeX. You must change your typesetting engine to, e.g., \"xelatex\" or \"lualatex\" instead of \"latex\" or \"pdflatex\"."
    );
    assert_eq!(diagnostics[0].file.as_deref(), Some("./chapter.tex"));
    assert_eq!(diagnostics[0].line, Some(27));
    assert_eq!(diagnostics[0].severity, "warning");
    assert_eq!(
        diagnostics[0].message,
        "Package hyperref Warning: Token not allowed in a PDF string: removing a command on input line 27."
    );
    assert_eq!(diagnostics[2].file.as_deref(), Some("other.tex"));
    assert_eq!(diagnostics[3].line, Some(28));
}

#[test]
fn tex_diagnostics_handle_output_wraps_and_unexplained_fatal_summaries() {
    let tail = r"\babel.sty:4459: Pa";
    let directory = "a".repeat(79 - r"C:\".len() - tail.len());
    let log = format!(
        "C:\\{directory}{tail}\nckage babel Error: Unknown option 'ngerman'.\n\
         Run number 2 of rule 'pdflatex'\nempty.tex:87:\n\n\
         main.tex:42: ==> Fatal error occurred, no output PDF file produced!"
    );
    assert_eq!(missing_package(&log), Some("ngerman.ldf".into()));
    let diagnostics = parse_diagnostics(&log, "latexmk");
    assert_eq!(diagnostics.len(), 2);
    assert_eq!(diagnostics[0].line, Some(4459));
    assert_eq!(
        diagnostics[0].message,
        "Package babel Error: Unknown option 'ngerman'."
    );
    assert_eq!(diagnostics[1].file.as_deref(), Some("main.tex"));
    assert_eq!(diagnostics[1].line, Some(42));
}

#[test]
fn wrapped_babel_error_identifies_only_safe_missing_language_files() {
    let wrapped = "C:\\Fixture\\tex\\generic\\babel\\babel.sty:4459: Pa\nckage babel Error: Unknown option 'ngerman'. Either you misspelled it\n";
    assert_eq!(missing_package(wrapped), Some("ngerman.ldf".into()));
    let windows_wrapped =
        "C:\\Fixture\\babel.sty:4459: Pac\r\nkage babel Error: Unknown option 'ngerman'.\r\n";
    assert_eq!(missing_package(windows_wrapped), Some("ngerman.ldf".into()));
    assert_eq!(
        missing_package("ordinary source text Pa\nckage babel Error: Unknown option 'ngerman'."),
        None
    );
    assert_eq!(
        missing_package("C:\\Fixture\\babel.sty:4459: Pa\nckage babel Error: Unknown option 'ngerman/../../other'."),
        None
    );
    assert_eq!(
        missing_package("C:\\Fixture\\babel.sty:4459: Pa\nckage unrelated error"),
        None
    );
}

#[test]
fn assistant_is_pure_and_collision_is_detected() {
    let source = "\\documentclass{article}\n\\begin{document}\nHello\n\\end{document}";
    let plan = plan_assistant(AssistantKind::Index, "main.tex", source).unwrap();
    assert_eq!(plan.edits[0].before, source);
    assert!(plan.edits[0].after.contains("\\printindex"));
    assert!(citation_key_exists(
        "@article{smith2020,\n title={X}\n}",
        "smith2020"
    ));
    for kind in [
        AssistantKind::Index,
        AssistantKind::Glossary,
        AssistantKind::Nomenclature,
    ] {
        let plan = plan_assistant_with_input(AssistantInput {
            kind,
            relative_path: "main.tex".into(),
            source: source.into(),
            entry_key: "sample".into(),
            entry_name: "Example".into(),
            description: "A sample entry".into(),
            latexmkrc: None,
        })
        .unwrap();
        assert_eq!(plan.edits.len(), 2);
        assert!(plan.edits[0].after.contains("Example"));
        assert_eq!(plan.edits[1].relative_path, ".latexmkrc");
        assert!(plan.edits[1]
            .after
            .contains("BEGIN Open-LaTeX-IDE assistant"));
    }
}

#[test]
fn assistant_reuses_managed_rules_and_combines_kinds() {
    let mut source =
        "\\documentclass{article}\n\\begin{document}\nHello\n\\end{document}".to_owned();
    let mut rc = None;
    for (kind, key) in [
        (AssistantKind::Index, "alpha"),
        (AssistantKind::Index, "beta"),
        (AssistantKind::Glossary, "gamma"),
        (AssistantKind::Nomenclature, "delta"),
    ] {
        let plan = plan_assistant_with_input(AssistantInput {
            kind,
            relative_path: "main.tex".into(),
            source: source.clone(),
            entry_key: key.into(),
            entry_name: key.into(),
            description: "description".into(),
            latexmkrc: rc.clone(),
        })
        .unwrap();
        source = plan.edits[0].after.clone();
        if let Some(rule) = plan
            .edits
            .iter()
            .find(|edit| edit.relative_path == ".latexmkrc")
        {
            rc = Some(rule.after.clone());
        }
    }
    assert_eq!(source.matches("\\usepackage{makeidx}").count(), 1);
    assert_eq!(source.matches("\\printindex").count(), 1);
    assert_eq!(source.matches("\\index{").count(), 2);
    assert_eq!(
        rc.as_ref()
            .unwrap()
            .matches("BEGIN Open-LaTeX-IDE assistant")
            .count(),
        3
    );
    let print_at = source.find("\\printindex").unwrap();
    assert!(source.find("\\index{beta}").unwrap() < print_at);
}

#[test]
fn assistant_preserves_existing_template_text_and_skips_commented_markers() {
    let source = "% \\begin{document}\n\\documentclass{article}\n% \\usepackage{makeidx}\n\\begin{document}\n\\index{term}\n\\end{document}\n% \\end{document}\n";
    let plan = plan_assistant_with_input(AssistantInput {
        kind: AssistantKind::Index,
        relative_path: "main.tex".into(),
        source: source.into(),
        entry_key: "new".into(),
        entry_name: "new".into(),
        description: "".into(),
        latexmkrc: None,
    })
    .unwrap();
    let after = &plan.edits[0].after;
    assert_eq!(after.matches("\\index{term}").count(), 1);
    assert_eq!(after.matches("\\index{new}").count(), 1);
    assert_eq!(after.matches("\\usepackage{makeidx}").count(), 2); // one comment, one live setup
    assert!(after.find("\\index{new}").unwrap() < after.find("\\printindex").unwrap());
    assert!(citation_key_exists(
        "@book(\n  alpha, title={A}) @article{beta,title={B}}",
        "alpha"
    ));
    assert!(citation_key_exists(
        "@book(\n  alpha, title={A}) @article{beta,title={B}}",
        "beta"
    ));
    assert!(!citation_key_exists(
        "@comment{gamma} @string{delta={X}}",
        "gamma"
    ));
}

#[cfg(windows)]
const WRITE_PDF_FIXTURE: &str = "[IO.File]::Copy('fixture.pdf','result.pdf',$true)";

#[cfg(windows)]
fn write_pdf_fixture(workspace: &Path) {
    // A one-page PDF with byte offsets for the catalog, page tree and page.
    let pdf = concat!(
        "%PDF-1.4\n",
        "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
        "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] >>\nendobj\n",
        "xref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n",
        "0000000058 00000 n \n0000000115 00000 n \n",
        "trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n184\n%%EOF\n",
    );
    fs::write(workspace.join("fixture.pdf"), pdf).unwrap();
}

#[cfg(windows)]
#[test]
fn custom_build_snapshots_artifact_and_retains_last_good() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("main.tex"), "hello").unwrap();
    write_pdf_fixture(dir.path());
    let mut request = custom_request(
        dir.path(),
        PathBuf::from("powershell.exe"),
        vec![
            "-NoProfile".into(),
            "-Command".into(),
            WRITE_PDF_FIXTURE.into(),
        ],
    );
    request.trusted_fingerprint = trust_fingerprint(&request).unwrap();
    let coordinator = BuildCoordinator::new();
    let first = coordinator
        .build(request.clone(), &fake_distribution())
        .unwrap();
    assert_eq!(first.state, BuildState::Succeeded, "{}", first.log);
    let retained = first.artifact.unwrap();
    fs::write(dir.path().join("result.pdf"), "bad").unwrap();
    assert!(fs::read(&retained.path).unwrap().starts_with(b"%PDF-"));

    request.revision = 2;
    if let BuildProfile::Custom { args, .. } = &mut request.profile {
        args[2] = "[IO.File]::WriteAllText('result.pdf','%PDF-1.4 incomplete')".into();
    }
    request.trusted_fingerprint = trust_fingerprint(&request).unwrap();
    let truncated = coordinator
        .build(request.clone(), &fake_distribution())
        .unwrap();
    assert_eq!(truncated.state, BuildState::Failed);
    assert!(truncated.artifact.is_none());
    assert_eq!(
        coordinator
            .last_good(dir.path(), BuildTarget::Pdf)
            .unwrap()
            .id,
        retained.id
    );

    request.revision = 3;
    request.profile = BuildProfile::Custom {
        executable: "powershell.exe".into(),
        args: vec!["-NoProfile".into(), "-Command".into(), "exit 1".into()],
        working_directory: ".".into(),
        environment: HashMap::new(),
        output_path: "result.pdf".into(),
    };
    request.trusted_fingerprint = trust_fingerprint(&request).unwrap();
    let second = coordinator.build(request, &fake_distribution()).unwrap();
    assert_eq!(second.state, BuildState::Failed);
    assert_eq!(
        coordinator
            .last_good(dir.path(), BuildTarget::Pdf)
            .unwrap()
            .path,
        retained.path
    );
}

#[cfg(windows)]
#[test]
fn build_streams_bounded_progress_before_process_completion() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("main.tex"), "hello").unwrap();
    write_pdf_fixture(dir.path());
    let script = format!("[Console]::WriteLine('first line'); Start-Sleep -Milliseconds 1200; [Console]::WriteLine('last line'); {WRITE_PDF_FIXTURE}");
    let mut request = custom_request(
        dir.path(),
        "powershell.exe".into(),
        vec!["-NoProfile".into(), "-Command".into(), script],
    );
    request.trusted_fingerprint = trust_fingerprint(&request).unwrap();
    let start = std::time::Instant::now();
    let started_at = std::cell::Cell::new(None);
    let mut first_at = None;
    let mut chunks = Vec::new();
    let result = BuildCoordinator::new()
        .build_with_progress_and_start(
            request,
            &fake_distribution(),
            |started| {
                assert!(!started.build_id.is_empty());
                assert_eq!(started.revision, 1);
                assert_eq!(started.target, BuildTarget::Pdf);
                started_at.set(Some(start.elapsed()));
            },
            |chunk| {
                assert!(
                    started_at.get().is_some(),
                    "log arrived before actual runner started"
                );
                if chunk.text.contains("first line") {
                    first_at = Some(start.elapsed());
                }
                assert!(!chunk.build_id.is_empty());
                assert_eq!(chunk.revision, 1);
                assert_eq!(chunk.target, BuildTarget::Pdf);
                chunks.push(chunk.text);
            },
        )
        .unwrap();
    assert_eq!(result.state, BuildState::Succeeded, "{}", result.log);
    assert!(started_at.get().is_some_and(|at| at < first_at.unwrap()));
    assert!(
        first_at.is_some_and(|at| at + std::time::Duration::from_millis(500) < start.elapsed()),
        "First log line was delivered only at build completion"
    );
    assert!(chunks.iter().any(|text| text.contains("last line")));
}

#[cfg(windows)]
#[test]
fn custom_html_snapshot_keeps_local_assets_immutable() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("main.tex"), "hello").unwrap();
    fs::write(
        dir.path().join("result.html"),
        "<html><link href=\"style.css\"><img src=\"figure.png\"></html>",
    )
    .unwrap();
    fs::write(dir.path().join("style.css"), "body{color:red}").unwrap();
    fs::write(dir.path().join("figure.png"), [137, 80, 78, 71]).unwrap();
    let mut request = custom_request(
        dir.path(),
        "powershell.exe".into(),
        vec!["-NoProfile".into(), "-Command".into(), "exit 0".into()],
    );
    request.target = BuildTarget::Html;
    if let BuildProfile::Custom { output_path, .. } = &mut request.profile {
        *output_path = "result.html".into();
    }
    request.trusted_fingerprint = trust_fingerprint(&request).unwrap();
    let result = BuildCoordinator::new()
        .build(request, &fake_distribution())
        .unwrap();
    assert_eq!(result.state, BuildState::Succeeded, "{}", result.log);
    let artifact = result.artifact.unwrap();
    fs::write(dir.path().join("style.css"), "body{color:blue}").unwrap();
    assert_eq!(
        fs::read_to_string(artifact.path.parent().unwrap().join("style.css")).unwrap(),
        "body{color:red}"
    );
    assert!(artifact.path.parent().unwrap().join("figure.png").is_file());
}

#[cfg(windows)]
#[test]
fn custom_html_snapshot_resolves_parent_relative_assets_inside_output() {
    let dir = tempfile::tempdir().unwrap();
    let site = dir.path().join("site");
    fs::create_dir_all(site.join("chapters")).unwrap();
    fs::create_dir(site.join("figures")).unwrap();
    fs::write(dir.path().join("main.tex"), "hello").unwrap();
    fs::write(
        site.join("result.html"),
        r#"<html><body><a href="chapters/part.html">Part</a></body></html>"#,
    )
    .unwrap();
    fs::write(
        site.join("chapters/part.html"),
        r#"<html><body><img src="../figures/plot.png"><img src="../../outside.png"></body></html>"#,
    )
    .unwrap();
    fs::write(site.join("figures/plot.png"), b"image").unwrap();
    fs::write(dir.path().join("outside.png"), b"outside output").unwrap();
    let mut request = custom_request(
        dir.path(),
        "powershell.exe".into(),
        vec!["-NoProfile".into(), "-Command".into(), "exit 0".into()],
    );
    request.target = BuildTarget::Html;
    if let BuildProfile::Custom { output_path, .. } = &mut request.profile {
        *output_path = "site/result.html".into();
    }
    request.trusted_fingerprint = trust_fingerprint(&request).unwrap();
    let result = BuildCoordinator::new()
        .build(request, &fake_distribution())
        .unwrap();
    assert_eq!(result.state, BuildState::Succeeded, "{}", result.log);
    let artifact = result.artifact.unwrap();
    let snapshot = artifact.path.parent().unwrap();
    assert!(snapshot.join("chapters/part.html").is_file());
    assert_eq!(
        fs::read(snapshot.join("figures/plot.png")).unwrap(),
        b"image"
    );
    assert!(!snapshot.join("outside.png").exists());
}

#[cfg(windows)]
#[test]
fn successful_html_process_cannot_promote_missing_image() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("main.tex"), "hello").unwrap();
    fs::write(
        dir.path().join("result.html"),
        "<html><img src=\"missing-math.png\"></html>",
    )
    .unwrap();
    let mut request = custom_request(
        dir.path(),
        "powershell.exe".into(),
        vec!["-NoProfile".into(), "-Command".into(), "exit 0".into()],
    );
    request.target = BuildTarget::Html;
    if let BuildProfile::Custom { output_path, .. } = &mut request.profile {
        *output_path = "result.html".into();
    }
    request.trusted_fingerprint = trust_fingerprint(&request).unwrap();
    let result = BuildCoordinator::new()
        .build(request, &fake_distribution())
        .unwrap();
    assert_eq!(result.state, BuildState::Failed);
    assert!(result.artifact.is_none());
    assert!(result
        .diagnostics
        .iter()
        .any(|diagnostic| { diagnostic.message.contains("missing-math.png") }));
}

#[cfg(windows)]
#[test]
fn real_tinytex_pdf_when_installed() {
    let tiny = std::env::var_os("OPEN_LATEX_TEST_TEX_BIN")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("APPDATA").map(|p| PathBuf::from(p).join("TinyTeX/bin/windows"))
        })
        .unwrap_or_default();
    let Some(distribution) = detect_distributions(Some(&tiny))
        .into_iter()
        .find(|d| d.bin_dir == tiny.canonicalize().unwrap_or_default())
    else {
        eprintln!("SKIPPED local TinyTeX PDF matrix: no installation");
        return;
    };
    if distribution.program("latexmk").is_err() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join("main.tex"),
        "\\documentclass{article}\n\\begin{document}Hello\\end{document}\n",
    )
    .unwrap();
    for engine in [PdfEngine::Pdflatex, PdfEngine::Xelatex, PdfEngine::Lualatex] {
        let request = BuildRequest {
            workspace: dir.path().into(),
            main_document: "main.tex".into(),
            target: BuildTarget::Pdf,
            profile: BuildProfile::Latexmk {
                engine,
                shell_escape: false,
                use_project_rc: false,
            },
            revision: 1,
            package_mode: PackageMode::Never,
            trusted_fingerprint: None,
            output_directory: None,
        };
        let result = BuildCoordinator::new()
            .build(request, &distribution)
            .unwrap();
        assert_eq!(
            result.state,
            BuildState::Succeeded,
            "engine {:?}: {}",
            engine,
            result.log
        );
    }
}

#[cfg(windows)]
#[test]
fn required_miktex_registered_perl_fallback() {
    if std::env::var("OPEN_LATEX_REQUIRE_REGISTERED_PERL_FALLBACK")
        .ok()
        .as_deref()
        != Some("1")
    {
        eprintln!("SKIPPED registered Perl fallback; set OPEN_LATEX_REQUIRE_REGISTERED_PERL_FALLBACK=1 and OPEN_LATEX_TEST_TEX_BIN");
        return;
    }
    let bin = PathBuf::from(
        std::env::var("OPEN_LATEX_TEST_TEX_BIN").expect("OPEN_LATEX_TEST_TEX_BIN required"),
    );
    let distribution = detect_distributions(Some(&bin))
        .into_iter()
        .find(|item| item.bin_dir == bin.canonicalize().unwrap())
        .expect("Selected MiKTeX distribution not detected");
    assert_eq!(distribution.kind, DistributionKind::Miktex);
    distribution.program("latexmk").expect("latexmk missing");
    distribution.program("pdflatex").expect("pdflatex missing");
    assert!(
        std::env::var_os("PATH")
            .map(|path| std::env::split_paths(&path).all(|dir| !dir.join("perl.exe").is_file()))
            .unwrap_or(true),
        "Inherited PATH must not already contain a Perl executable"
    );
    let workspace = tempfile::tempdir().unwrap();
    fs::write(
        workspace.path().join("main.tex"),
        "\\documentclass{article}\n\\begin{document}Registered Perl fallback\\end{document}\n",
    )
    .unwrap();
    let result = BuildCoordinator::new()
        .build(
            BuildRequest {
                workspace: workspace.path().into(),
                main_document: "main.tex".into(),
                target: BuildTarget::Pdf,
                profile: BuildProfile::Latexmk {
                    engine: PdfEngine::Pdflatex,
                    shell_escape: false,
                    use_project_rc: false,
                },
                revision: 1,
                package_mode: PackageMode::Never,
                trusted_fingerprint: None,
                output_directory: None,
            },
            &distribution,
        )
        .unwrap();
    assert_eq!(result.state, BuildState::Succeeded, "{}", result.log);
    assert!(result.artifact.unwrap().path.is_file());
}

#[cfg(windows)]
#[test]
fn pinned_texlab_responds_to_initialize() {
    let executable = Path::new("../../sidecars-cache/prepared/TexLab/texlab.exe");
    if !executable.is_file() {
        return;
    }
    let mut lsp = LspSupervisor::new(LanguageServer::Texlab, executable);
    lsp.start().unwrap();
    lsp.send(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"processId":null,"rootUri":null,"capabilities":{}}})).unwrap();
    let mut response = None;
    for _ in 0..100 {
        if let Some(Ok(message)) = lsp.try_receive() {
            if message.get("id") == Some(&json!(1)) {
                response = Some(message);
                break;
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    assert!(response.is_some(), "TexLab did not initialize");
}

#[cfg(any(windows, target_os = "linux"))]
#[test]
fn pinned_texlab_accepts_macro_labels_and_reports_an_unclosed_label() {
    let prepared = if cfg!(windows) {
        "../../sidecars-cache/prepared/TexLab/texlab.exe"
    } else {
        "../../sidecars-cache/linux-x64/prepared/texlab"
    };
    let executable = match std::env::var_os("OPEN_LATEX_TEST_TEXLAB") {
        Some(path) => {
            let path = PathBuf::from(path);
            assert!(path.is_file(), "TexLab test binary missing: {path:?}");
            path
        }
        None if Path::new(prepared).is_file() => PathBuf::from(prepared),
        None => {
            eprintln!("SKIPPED TexLab macro labels; prepare the pinned sidecar first");
            return;
        }
    };

    let dir = tempfile::tempdir().unwrap();
    let document = Path::new("main.tex");
    let source = r"\newcommand{\teilA}{a}
\newcommand{\teilB}{b}
\label{einzeln:\teilA}
\label{mehrfach:\teilA\teilB}
\ExplSyntaxOn
\label{offen:\seq_count:N \g__thesis_notizen_seq}
\ExplSyntaxOff
\label{n:offen";
    let unclosed_line = source.lines().count() - 1;
    fs::write(dir.path().join(document), source).unwrap();
    let mut session = LspSession::new(LanguageServer::Texlab, executable, dir.path()).unwrap();
    session.start().unwrap();
    session.did_open(document, "latex", source, 1).unwrap();
    let document_uri = session.document_uri(document).unwrap().to_owned();

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while std::time::Instant::now() < deadline {
        for event in session.poll().unwrap() {
            if let LspEvent::Diagnostics { uri, diagnostics } = event {
                if uri != document_uri {
                    continue;
                }
                let syntax_errors: Vec<_> = diagnostics
                    .iter()
                    .filter(|item| matches!(item["code"].as_u64(), Some(1 | 2)))
                    .collect();
                if syntax_errors.is_empty() {
                    continue;
                }
                assert_eq!(
                    syntax_errors.len(),
                    1,
                    "TexLab should report only the genuinely unclosed label: {syntax_errors:?}"
                );
                let missing_brace = syntax_errors[0];
                assert_eq!(missing_brace["source"], "texlab");
                assert_eq!(missing_brace["code"], 2);
                assert_eq!(missing_brace["severity"], 1);
                assert_eq!(missing_brace["range"]["start"]["line"], unclosed_line);
                return;
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    panic!("TexLab did not diagnose the genuinely unclosed label");
}

#[cfg(windows)]
#[test]
fn pinned_texlab_returns_hierarchy_for_the_synchronized_unsaved_revision() {
    let executable = Path::new("../../sidecars-cache/prepared/TexLab/texlab.exe");
    if !executable.is_file() {
        return;
    }
    let dir = tempfile::Builder::new()
        .prefix("TexLab # outline ")
        .tempdir()
        .unwrap();
    let disk = "\\documentclass{article}\n\\begin{document}\n\\section{Old}\n\\end{document}\n";
    let changed = "\\documentclass{article}\n\\begin{document}\n\\section{Current}\n\\label{sec:current}\n\\subsection{Child}\n\\begin{enumerate}\n\\item One\n\\end{enumerate}\n\\end{document}\n";
    fs::write(dir.path().join("main.tex"), disk).unwrap();
    let mut session = LspSession::new(LanguageServer::Texlab, executable, dir.path()).unwrap();
    session.start().unwrap();
    session
        .did_open(Path::new("main.tex"), "latex", disk, 1)
        .unwrap();
    assert_eq!(
        session
            .ensure_document_version(Path::new("main.tex"), 1)
            .unwrap_err()
            .code,
        "LSP_DOCUMENT_NOT_SYNCHRONIZED"
    );
    let start = std::time::Instant::now();
    while session
        .ensure_document_version(Path::new("main.tex"), 1)
        .is_err()
        && start.elapsed().as_secs() < 10
    {
        session.poll().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    session
        .ensure_document_version(Path::new("main.tex"), 1)
        .unwrap();
    assert!(session
        .ensure_document_version(Path::new("main.tex"), 2)
        .is_err());
    session
        .did_change(Path::new("main.tex"), changed, 2)
        .unwrap();
    assert!(session
        .ensure_document_version(Path::new("main.tex"), 1)
        .is_err());
    let start = std::time::Instant::now();
    while session
        .ensure_document_version(Path::new("main.tex"), 2)
        .is_err()
        && start.elapsed().as_secs() < 10
    {
        session.poll().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    session
        .ensure_document_version(Path::new("main.tex"), 2)
        .unwrap();
    let uri = session
        .document_uri(Path::new("main.tex"))
        .unwrap()
        .to_owned();
    assert!(uri.contains("TexLab%20%23%20outline%20"));
    let id = session
        .request(
            "textDocument/documentSymbol",
            json!({"textDocument":{"uri":uri}}),
        )
        .unwrap();
    let start = std::time::Instant::now();
    let mut result = None;
    while result.is_none() && start.elapsed().as_secs() < 10 {
        for event in session.poll().unwrap() {
            if let LspEvent::Response {
                id: response_id,
                result: value,
                error,
                ..
            } = event
            {
                if response_id == id {
                    assert!(error.is_none(), "TexLab symbol error: {error:?}");
                    result = value;
                }
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    let result = result.expect("TexLab did not return document symbols");
    let section = result
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["name"] == "Current")
        .expect("missing unsaved section");
    assert_eq!(section["kind"], 2);
    assert_eq!(section["range"]["start"]["line"], 2);
    assert_eq!(section["selectionRange"]["start"]["line"], 3);
    assert!(section["children"]
        .as_array()
        .unwrap()
        .iter()
        .any(|child| child["name"] == "Child"));
    assert!(!result.to_string().contains("Old"));
    assert_eq!(
        fs::read_to_string(dir.path().join("main.tex")).unwrap(),
        disk
    );
}

#[cfg(windows)]
#[test]
fn pinned_texlab_completes_local_imported_and_unsaved_commands_and_references() {
    let executable = Path::new("../../sidecars-cache/prepared/TexLab/texlab.exe");
    if !executable.is_file() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir_all(dir.path().join("parts")).unwrap();
    let main = "\\documentclass{article}\n\\input{parts/outer}\n\\addbibresource{refs.bib}\n\\newcommand{\\projlocal}[1]{#1}\n\\begin{document}\n\\label{sec:sample}\n\\proj\n\\projlocal\n\\sect\n\\ref{sec:}\n\\cite{smi}\n\\end{document}\n";
    let inner_disk = "\\newcommand{\\projold}{x}\n";
    let inner_unsaved = "\\newcommand{\\projinner}[2]{#1#2}\n";
    fs::write(dir.path().join("main.tex"), main).unwrap();
    fs::write(
        dir.path().join("parts/outer.tex"),
        "\\input{parts/inner}\n\\newcommand{\\projouter}{x}\n",
    )
    .unwrap();
    fs::write(dir.path().join("parts/inner.tex"), inner_disk).unwrap();
    fs::write(
        dir.path().join("refs.bib"),
        "@book{smith2024, title={Example}, author={Smith}, year={2024}}\n",
    )
    .unwrap();
    let mut session = LspSession::new(LanguageServer::Texlab, executable, dir.path()).unwrap();
    session.start().unwrap();
    session
        .did_open(Path::new("main.tex"), "latex", main, 1)
        .unwrap();
    session
        .did_open(Path::new("parts/inner.tex"), "latex", inner_disk, 1)
        .unwrap();
    session
        .did_change(Path::new("parts/inner.tex"), inner_unsaved, 2)
        .unwrap();
    let start = std::time::Instant::now();
    while (!session.is_ready()
        || session
            .ensure_document_version(Path::new("parts/inner.tex"), 2)
            .is_err())
        && start.elapsed().as_secs() < 10
    {
        session.poll().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    session
        .ensure_document_version(Path::new("parts/inner.tex"), 2)
        .unwrap();
    let uri = session
        .document_uri(Path::new("main.tex"))
        .unwrap()
        .to_owned();
    let query = |session: &mut LspSession, line: usize, character: usize| -> serde_json::Value {
        let id = session
            .request(
                "textDocument/completion",
                json!({"textDocument":{"uri":uri},"position":{"line":line,"character":character}}),
            )
            .unwrap();
        let start = std::time::Instant::now();
        while start.elapsed().as_secs() < 5 {
            for event in session.poll().unwrap() {
                if let LspEvent::Response {
                    id: response_id,
                    result,
                    error,
                    ..
                } = event
                {
                    if response_id == id {
                        assert!(error.is_none(), "completion error: {error:?}");
                        return result.unwrap_or_default();
                    }
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        panic!("TexLab completion timed out");
    };
    let start = std::time::Instant::now();
    let commands = loop {
        let payload = query(&mut session, 6, 5);
        let text = payload.to_string();
        if ["projlocal", "projouter", "projinner"]
            .iter()
            .all(|name| text.contains(name))
        {
            break payload;
        }
        assert!(start.elapsed().as_secs() < 8, "missing commands: {text}");
        std::thread::sleep(std::time::Duration::from_millis(150));
    };
    assert!(!commands.to_string().contains("projold"));
    let item = commands
        .as_array()
        .or_else(|| commands.get("items").and_then(|items| items.as_array()))
        .unwrap()
        .iter()
        .find(|item| item["label"] == "projlocal")
        .unwrap();
    assert_eq!(item["textEdit"]["range"]["start"]["character"], 1);
    assert_eq!(item["textEdit"]["newText"], "projlocal");
    let middle = query(&mut session, 7, 5);
    let matching = middle["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["label"] == "projlocal")
        .unwrap();
    assert_eq!(matching["textEdit"]["range"]["end"]["character"], 10);
    assert!(query(&mut session, 8, 5).to_string().contains("section"));
    let start = std::time::Instant::now();
    loop {
        let references = query(&mut session, 9, 9).to_string();
        let citations = query(&mut session, 10, 9).to_string();
        if references.contains("sec:sample") && citations.contains("smith2024") {
            break;
        }
        assert!(
            start.elapsed().as_secs() < 8,
            "missing ref/cite: {references} {citations}"
        );
        std::thread::sleep(std::time::Duration::from_millis(150));
    }
    assert_eq!(
        fs::read_to_string(dir.path().join("parts/inner.tex")).unwrap(),
        inner_disk
    );
}

#[cfg(windows)]
#[test]
fn pinned_ltex_responds_to_initialize() {
    let executable = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../sidecars-cache/curated/LTeX--LS/ltex-ls-plus-18.7.0/bin/ltex-ls-plus.bat");
    assert!(
        executable.is_file(),
        "Prepare the curated LTeX+ runtime first"
    );
    let mut lsp = LspSupervisor::new(LanguageServer::LtexPlus, executable);
    lsp.start().unwrap();
    lsp.send(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"processId":null,"rootUri":null,"capabilities":{}}})).unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    loop {
        if let Some(message) = lsp.try_receive() {
            let message = message.unwrap_or_else(|error| {
                panic!(
                    "LTeX+ protocol error: {}\n{}",
                    error.detail,
                    lsp.stderr_tail()
                )
            });
            if message.get("id") == Some(&json!(1)) {
                assert!(
                    message["result"]["capabilities"].is_object(),
                    "Unexpected LTeX+ initialize response: {message}"
                );
                return;
            }
        }
        assert!(
            lsp.is_alive(),
            "LTeX+ exited before initializing:\n{}",
            lsp.stderr_tail()
        );
        assert!(
            std::time::Instant::now() < deadline,
            "LTeX+ did not initialize within 30 seconds:\n{}",
            lsp.stderr_tail()
        );
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

#[cfg(windows)]
#[test]
fn lsp_stalled_reader_never_blocks_send_and_is_terminated() {
    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("unresponsive.bat");
    fs::write(
        &script,
        "@echo off\r\npowershell.exe -NoProfile -Command \"Start-Sleep -Seconds 30\"\r\n",
    )
    .unwrap();
    let mut lsp = LspSupervisor::new(LanguageServer::Texlab, &script);
    lsp.start().unwrap();
    let payload = "x".repeat(4 * 1024 * 1024);
    let start = std::time::Instant::now();
    lsp.send(&json!({"jsonrpc":"2.0","method":"test/large","params":{"text":payload}}))
        .unwrap();
    assert!(
        start.elapsed().as_secs_f64() < 1.0,
        "LSP send blocked on stalled reader"
    );
    std::thread::sleep(std::time::Duration::from_millis(3300));
    assert!(
        !lsp.is_alive(),
        "Stalled language server was not terminated"
    );
}

#[cfg(any(windows, target_os = "linux"))]
#[test]
fn pinned_ltex_spells_prose_without_flagging_latex3_code() {
    let prepared = if cfg!(windows) {
        "../../sidecars-cache/curated/LTeX--LS/ltex-ls-plus-18.7.0/bin/ltex-ls-plus.bat"
    } else {
        "../../sidecars-cache/linux-x64/prepared/ltex/bin/ltex-ls-plus"
    };
    let executable = match std::env::var_os("OPEN_LATEX_TEST_LTEX_BIN") {
        Some(path) => {
            let path = PathBuf::from(path);
            assert!(path.is_file(), "LTeX+ test binary missing: {path:?}");
            path
        }
        None if Path::new(prepared).is_file() => PathBuf::from(prepared),
        None => {
            eprintln!("SKIPPED LTeX+ LaTeX3 spelling; prepare the pinned sidecar first");
            return;
        }
    };
    let dir = tempfile::tempdir().unwrap();
    let document = Path::new("main.tex");
    let source = r"\documentclass{article}
\begin{document}
\ExplSyntaxOn
\tl_new:N \l__thesis_bild_position_tl
\dim_new:N \l__thesis_bild_breite_dim
\msg_new:nnn {thesis_ausgabemodul} {bild_parameter_unbekannt}
  {Das ist ein Rechschreibfehler.}
\cs_new:cpn {bilder_ausgabe_intern:nn} #1#2 {\textbf{Das ist ein Bild.}}
\keys_define:nn {thesis/bild} {
    position .choices:nn = {gleitend,hier,links,rechts}
        { \tl_set_eq:NN \l__thesis_bild_position_tl \l_keys_choice_tl },
    breite .tl_set:N = \l__thesis_bild_breite_tl,
    datei  .tl_set:N = \l__thesis_bild_datei_tl,
    alt    .tl_set:N = \l__thesis_bild_alt_tl,
    grafik .tl_set:N = \l__thesis_bild_optionen_tl,
    symbol .initial:n = {🦀}, } \ExplSyntaxOff Das ist ein Beispil.
\begin{figure}
\caption{Das ist eine Beschriftunng.}
\end{figure}
\end{document}"
        .replace('\n', "\r\n");
    fs::write(dir.path().join(document), &source).unwrap();
    let mut session = LspSession::new(LanguageServer::LtexPlus, &executable, dir.path()).unwrap();
    session.set_language("de-DE").unwrap();
    session.start().unwrap();
    session.did_open(document, "latex", &source, 1).unwrap();
    let uri = session.document_uri(document).unwrap().to_owned();

    let check_spelling = |session: &mut LspSession, source: &str, word: &str| {
        let word_range = |word: &str| {
            let (line, text) = source
                .lines()
                .enumerate()
                .find(|(_, text)| text.contains(word))
                .unwrap();
            let column = text.split_once(word).unwrap().0.encode_utf16().count();
            json!({"start":{"line":line,"character":column},"end":{"line":line,"character":column + word.encode_utf16().count()}})
        };
        let prose = word_range(word);
        let caption = word_range("Beschriftunng");
        let message = word_range("Rechschreibfehler");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        while std::time::Instant::now() < deadline {
            for event in session
                .poll()
                .unwrap_or_else(|error| panic!("{error}; {}", session.stderr_tail()))
            {
                if let LspEvent::Diagnostics {
                    uri: from,
                    diagnostics,
                } = event
                {
                    if from != uri {
                        continue;
                    }
                    let spelling: Vec<_> = diagnostics
                        .iter()
                        .filter(|item| item["code"] == "GERMAN_SPELLER_RULE")
                        .collect();
                    if let Some(typo) = spelling.iter().find(|item| item["range"] == prose) {
                        assert_eq!(
                            spelling.len(),
                            3,
                            "Unexpected spelling diagnostics: {spelling:?}"
                        );
                        assert!(
                            spelling.iter().any(|item| item["range"] == caption),
                            "Caption was not checked: {spelling:?}"
                        );
                        assert!(
                            spelling.iter().any(|item| item["range"] == message),
                            "Message text was not checked: {spelling:?}"
                        );
                        return (*typo).clone();
                    }
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        panic!(
            "LTeX+ did not identify {word} at {prose}: {}",
            session.stderr_tail()
        );
    };
    check_spelling(&mut session, &source, "Beispil");
    let changed = source.replace("ein Beispil", "ein Dokumment");
    session.did_change(document, &changed, 2).unwrap();
    let mut diagnostic = check_spelling(&mut session, &changed, "Dokumment");
    let range = diagnostic["range"].clone();
    diagnostic["source"] = json!("LTeX");
    let request_id = session
        .request(
            "textDocument/codeAction",
            json!({"textDocument":{"uri":uri},"range":range,"context":{"diagnostics":[diagnostic]}}),
        )
        .unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
    while std::time::Instant::now() < deadline {
        for event in session.poll().unwrap() {
            if let LspEvent::Response {
                id, result, error, ..
            } = event
            {
                if id != request_id {
                    continue;
                }
                assert!(error.is_none(), "LTeX+ codeAction failed: {error:?}");
                let result = result.unwrap();
                assert!(
                    result
                        .as_array()
                        .is_some_and(|actions| actions.iter().any(|action| {
                            action.pointer("/edit/documentChanges/0/textDocument/version")
                                == Some(&json!(2))
                                && action.pointer("/edit/documentChanges/0/edits/0/range")
                                    == Some(&range)
                                && action.pointer("/edit/documentChanges/0/edits/0/newText")
                                    == Some(&json!("Dokument"))
                        })),
                    "Expected a spelling fix at {range}: {result}"
                );
                assert_eq!(
                    fs::read_to_string(dir.path().join(document)).unwrap(),
                    source
                );
                return;
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    panic!(
        "LTeX+ did not return a spelling fix: {}",
        session.stderr_tail()
    );
}

#[test]
fn lsp_language_can_reset_to_auto() {
    let dir = tempfile::tempdir().unwrap();
    let mut session = LspSession::new(LanguageServer::LtexPlus, "unused", dir.path()).unwrap();
    session.set_language("de-DE").unwrap();
    assert_eq!(session.language(), "de-DE");
    session.set_language("auto").unwrap();
    assert_eq!(session.language(), "auto");
}

#[test]
fn zotero_client_uses_read_only_loopback_requests() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = std::thread::spawn(move || {
        let cases = [
            (
                "/api/itemTypes",
                "",
                r#"[{"itemType":"article"},{"itemType":"attachment"},{"itemType":"book"},{"itemType":"note"},{"itemType":"annotation"}]"#,
            ),
            (
                "/api/users/0/collections/COLL1234/items/top?itemType=article%20%7C%7C%20book&start=30&limit=2&format=json&sort=date&direction=desc&q=A%20%26%20B&qmode=titleCreatorYear",
                "Total-Results: 35\r\nLink: <https://example.invalid/ignored>; rel=\"next\"\r\n",
                r#"[{"key":"BOOK1234","meta":{"parsedDate":"2011-05-00"},"data":{"itemType":"book","title":"A Book","creators":[{"firstName":"Ada","lastName":"Lovelace"},{"name":"Research Group"}],"date":"5/2011","publisher":"Press","DOI":"10.1234/example","abstractNote":"About the book"}},{"key":"ATT12345","data":{"itemType":"attachment","title":"PDF","parentItem":"BOOK1234"}}]"#,
            ),
            (
                "/api/users/0/collections?start=100&limit=100&format=json&sort=title&direction=asc",
                "Total-Results: 102\r\n",
                r#"[{"key":"COLL1234","data":{"name":"Collection","parentCollection":false}},{"key":"CHLD1234","data":{"name":"Subcollection","parentCollection":"COLL1234"}}]"#,
            ),
            (
                "/api/users/0/items/ABCD1234?format=bibtex",
                "",
                "@article{key,title={Test}}",
            ),
        ];
        for (path, headers, body) in cases {
            let (mut socket, _) = listener.accept().unwrap();
            let mut bytes = [0; 4096];
            let count = socket.read(&mut bytes).unwrap();
            let request = String::from_utf8_lossy(&bytes[..count]);
            assert!(
                request.starts_with(&format!("GET {path} HTTP/1.1\r\n")),
                "{request}"
            );
            assert!(request.contains("Host: localhost:23119"));
            assert!(request.contains("Zotero-API-Version: 3"));
            write!(
                socket,
                "HTTP/1.1 200 OK\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len(),
            )
            .unwrap();
        }
    });
    let client = ZoteroClient::local_fixture(port);
    let page = client
        .search(&ZoteroSearch {
            query: " A & B ".to_owned(),
            start: 30,
            limit: Some(2),
            collection_key: Some("COLL1234".to_owned()),
            sort: ZoteroSort::Year,
            ..ZoteroSearch::default()
        })
        .unwrap();
    assert_eq!(page.total, 35);
    assert_eq!(page.next_start, Some(32));
    assert_eq!(page.items.len(), 1);
    let item = &page.items[0];
    assert_eq!(item.title, "A Book");
    assert_eq!(item.creators, "Ada Lovelace, Research Group");
    assert_eq!(item.date, "5/2011");
    assert_eq!(item.year, "2011");
    assert_eq!(item.publication, "Press");
    assert_eq!(item.doi, "10.1234/example");
    assert_eq!(item.r#abstract, "About the book");
    let collections = client.collections(100).unwrap();
    assert_eq!(collections.total, 102);
    assert_eq!(collections.next_start, None);
    assert_eq!(collections.items[0].parent_key, None);
    assert_eq!(collections.items[1].parent_key.as_deref(), Some("COLL1234"));
    assert!(client
        .export("ABCD1234", false)
        .unwrap()
        .starts_with("@article"));
    server.join().unwrap();
}

#[test]
fn zotero_client_distinguishes_disabled_api_and_rejects_unvalidated_paths() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let client = ZoteroClient::local_fixture(listener.local_addr().unwrap().port());
    assert_eq!(
        client
            .search(&ZoteroSearch {
                collection_key: Some("../items".to_owned()),
                ..ZoteroSearch::default()
            })
            .unwrap_err()
            .code,
        "ZOTERO_INVALID_QUERY"
    );
    assert_eq!(
        client
            .search(&ZoteroSearch {
                item_type: Some("attachment".to_owned()),
                ..ZoteroSearch::default()
            })
            .unwrap_err()
            .code,
        "ZOTERO_INVALID_QUERY"
    );
    assert_eq!(
        client.export("X?format=json", false).unwrap_err().code,
        "ZOTERO_INVALID_KEY"
    );
    let server = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        let mut request = [0; 4096];
        let count = socket.read(&mut request).unwrap();
        assert!(request[..count].starts_with(b"GET /api/users/0/collections?"));
        write!(
            socket,
            "HTTP/1.0 403 Forbidden\r\nContent-Length: 0\r\n\r\n"
        )
        .unwrap();
    });
    assert_eq!(
        client.collections(0).unwrap_err().code,
        "ZOTERO_API_DISABLED"
    );
    server.join().unwrap();
}

#[cfg(windows)]
#[test]
fn invalidated_build_never_promotes_stale_artifact() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("main.tex"), "hello").unwrap();
    write_pdf_fixture(dir.path());
    let command = format!("Start-Sleep -Milliseconds 700; {WRITE_PDF_FIXTURE}");
    let mut request = custom_request(
        dir.path(),
        "powershell.exe".into(),
        vec!["-NoProfile".into(), "-Command".into(), command],
    );
    request.trusted_fingerprint = trust_fingerprint(&request).unwrap();
    let mut older = request.clone();
    older.revision = 2;
    let coordinator = std::sync::Arc::new(BuildCoordinator::new());
    let other = coordinator.clone();
    let handle = std::thread::spawn(move || other.build(request, &fake_distribution()).unwrap());
    std::thread::sleep(std::time::Duration::from_millis(250));
    coordinator.invalidate(dir.path(), 3);
    coordinator.invalidate(dir.path(), 2);
    let result = handle.join().unwrap();
    assert_eq!(result.state, BuildState::Superseded);
    assert_eq!(
        coordinator
            .build(older, &fake_distribution())
            .unwrap()
            .state,
        BuildState::Superseded
    );
    assert!(coordinator
        .last_good(dir.path(), BuildTarget::Pdf)
        .is_none());
}

#[cfg(windows)]
#[test]
fn retiring_a_workspace_rejects_late_tasks_and_keeps_the_preview() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("main.tex"), "hello").unwrap();
    write_pdf_fixture(dir.path());
    let mut request = custom_request(
        dir.path(),
        "powershell.exe".into(),
        vec![
            "-NoProfile".into(),
            "-Command".into(),
            WRITE_PDF_FIXTURE.into(),
        ],
    );
    request.trusted_fingerprint = trust_fingerprint(&request).unwrap();
    let coordinator = BuildCoordinator::new();
    let initial = coordinator
        .build(request.clone(), &fake_distribution())
        .unwrap()
        .artifact
        .unwrap();

    let reopened_revision = request.revision + 1;
    coordinator.retire_workspace(dir.path(), reopened_revision);
    let late = coordinator
        .build_with_progress_and_start(
            request.clone(),
            &fake_distribution(),
            |_| panic!("a retired request started a compiler"),
            |_| {},
        )
        .unwrap();
    assert_eq!(late.state, BuildState::Superseded);
    let retained = coordinator.last_good(dir.path(), BuildTarget::Pdf).unwrap();
    assert_eq!(retained.id, initial.id);
    assert!(retained.revision < reopened_revision);

    request.revision = reopened_revision;
    let updated = coordinator.build(request, &fake_distribution()).unwrap();
    assert_eq!(updated.state, BuildState::Succeeded, "{}", updated.log);
    assert_eq!(updated.artifact.unwrap().revision, reopened_revision);
}

#[cfg(windows)]
#[test]
fn queued_pdf_precedes_html_and_cancellation_stops_child() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("main.tex"), "hello").unwrap();
    write_pdf_fixture(dir.path());
    let coordinator = std::sync::Arc::new(BuildCoordinator::new());
    let make = |name: &'static str, target: BuildTarget, delay: u64| {
        let write_output = if target == BuildTarget::Pdf {
            WRITE_PDF_FIXTURE
        } else {
            "[IO.File]::WriteAllText('result.html','<html>hello</html>')"
        };
        let command = format!("Start-Sleep -Milliseconds {delay}; Add-Content -Path events.txt -Value '{name}'; {write_output}");
        let mut request = custom_request(
            dir.path(),
            "powershell.exe".into(),
            vec!["-NoProfile".into(), "-Command".into(), command],
        );
        request.target = target;
        if let BuildProfile::Custom { output_path, .. } = &mut request.profile {
            *output_path = if target == BuildTarget::Pdf {
                "result.pdf".into()
            } else {
                "result.html".into()
            };
        }
        request.trusted_fingerprint = trust_fingerprint(&request).unwrap();
        request
    };
    let first_request = make("first", BuildTarget::Pdf, 1200);
    let html_request = make("html", BuildTarget::Html, 100);
    let pdf_request = make("pdf", BuildTarget::Pdf, 100);
    let a = coordinator.clone();
    let first = std::thread::spawn(move || a.build(first_request, &fake_distribution()).unwrap());
    std::thread::sleep(std::time::Duration::from_millis(300));
    let a = coordinator.clone();
    let html = std::thread::spawn(move || a.build(html_request, &fake_distribution()).unwrap());
    std::thread::sleep(std::time::Duration::from_millis(100));
    let a = coordinator.clone();
    let pdf = std::thread::spawn(move || a.build(pdf_request, &fake_distribution()).unwrap());
    assert_eq!(first.join().unwrap().state, BuildState::Superseded);
    assert_eq!(pdf.join().unwrap().state, BuildState::Succeeded);
    assert_eq!(html.join().unwrap().state, BuildState::Succeeded);
    let events = fs::read_to_string(dir.path().join("events.txt")).unwrap();
    assert_eq!(
        events.lines().collect::<Vec<_>>(),
        vec!["first", "pdf", "html"]
    );

    let cancellation = make("canceled", BuildTarget::Pdf, 1500);
    let a = coordinator.clone();
    let handle = std::thread::spawn(move || a.build(cancellation, &fake_distribution()).unwrap());
    std::thread::sleep(std::time::Duration::from_millis(250));
    coordinator.cancel(dir.path());
    assert_eq!(handle.join().unwrap().state, BuildState::Canceled);
    assert!(!fs::read_to_string(dir.path().join("events.txt"))
        .unwrap()
        .contains("canceled"));
}

#[cfg(windows)]
#[test]
fn required_make4ht_missing_helper_retains_last_good() {
    if std::env::var("OPEN_LATEX_REQUIRE_MISSING_DVIPNG")
        .ok()
        .as_deref()
        != Some("1")
    {
        return;
    }
    let bin = PathBuf::from(
        std::env::var("OPEN_LATEX_TEST_TEX_BIN").expect("OPEN_LATEX_TEST_TEX_BIN required"),
    );
    assert!(
        !bin.join("dvipng.exe").exists(),
        "Negative fixture requires selected TeX without dvipng"
    );
    let distribution = detect_distributions(Some(&bin))
        .into_iter()
        .find(|d| d.bin_dir == bin.canonicalize().unwrap())
        .unwrap();
    assert_ne!(distribution.kind, DistributionKind::Miktex);
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path();
    fs::write(
        workspace.join("main.tex"),
        "\\documentclass{article}\n\\begin{document}Safe baseline.\\end{document}\n",
    )
    .unwrap();
    let coordinator = BuildCoordinator::new();
    let request = |revision| BuildRequest {
        workspace: workspace.into(),
        main_document: "main.tex".into(),
        target: BuildTarget::Html,
        profile: BuildProfile::Make4ht {
            use_project_mk4: false,
        },
        revision,
        package_mode: PackageMode::Never,
        trusted_fingerprint: None,
        output_directory: None,
    };
    let baseline = coordinator.build(request(1), &distribution).unwrap();
    assert_eq!(baseline.state, BuildState::Succeeded, "{}", baseline.log);
    let good = baseline.artifact.unwrap();
    fs::write(
        workspace.join("main.tex"),
        "\\documentclass{article}\n\\begin{document}\\[\\int_0^1 x^2\\,dx = \\frac{1}{3}\\]\\end{document}\n",
    )
    .unwrap();
    coordinator.invalidate(workspace, 2);
    let failed = coordinator.build(request(2), &distribution).unwrap();
    assert_eq!(failed.state, BuildState::Failed, "{}", failed.log);
    assert!(
        failed.log.to_ascii_lowercase().contains("dvipng"),
        "{}",
        failed.log
    );
    assert!(
        failed
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.message.to_ascii_lowercase().contains("dvipng")),
        "Missing helper did not reach Problems: {:?}\n{}",
        failed.diagnostics,
        failed.log
    );
    assert!(failed.artifact.is_none());
    assert_eq!(
        coordinator
            .last_good(workspace, BuildTarget::Html)
            .unwrap()
            .id,
        good.id
    );
}

#[cfg(windows)]
#[test]
fn required_make4ht_math_assets_with_selected_helper() {
    if std::env::var("OPEN_LATEX_REQUIRE_HTML_MATH_ASSETS")
        .ok()
        .as_deref()
        != Some("1")
    {
        eprintln!("SKIPPED required HTML math asset matrix; set OPEN_LATEX_REQUIRE_HTML_MATH_ASSETS=1 and OPEN_LATEX_TEST_TEX_BIN");
        return;
    }
    let bin = PathBuf::from(
        std::env::var("OPEN_LATEX_TEST_TEX_BIN").expect("OPEN_LATEX_TEST_TEX_BIN required"),
    );
    assert!(
        bin.join("dvipng.exe").is_file(),
        "Selected TeX must provide dvipng"
    );
    let distribution = detect_distributions(Some(&bin))
        .into_iter()
        .find(|d| d.bin_dir == bin.canonicalize().unwrap())
        .unwrap();
    assert_ne!(distribution.kind, DistributionKind::Miktex);
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path();
    fs::write(
        workspace.join("main.tex"),
        "\\documentclass{article}\n\\begin{document}\\[\\int_0^1 x^2\\,dx = \\frac{1}{3}\\]\\end{document}\n",
    )
    .unwrap();
    let result = BuildCoordinator::new()
        .build(
            BuildRequest {
                workspace: workspace.into(),
                main_document: "main.tex".into(),
                target: BuildTarget::Html,
                profile: BuildProfile::Make4ht {
                    use_project_mk4: false,
                },
                revision: 1,
                package_mode: PackageMode::Never,
                trusted_fingerprint: None,
                output_directory: None,
            },
            &distribution,
        )
        .unwrap();
    assert_eq!(result.state, BuildState::Succeeded, "{}", result.log);
    assert!(
        !result.log.contains("makedirectories error")
            && !result.log.contains("Die Syntax für den Dateinamen"),
        "make4ht attempted to copy into a malformed output directory: {}",
        result.log
    );
    let html_path = result.artifact.unwrap().path;
    let html = fs::read_to_string(&html_path).unwrap();
    assert!(!workspace.join("main.html").exists());
    assert!(!workspace.join("main.css").exists());
    let assets: Vec<_> = fs::read_dir(html_path.parent().unwrap())
        .unwrap()
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.extension().and_then(|extension| extension.to_str()) == Some("png"))
        .collect();
    assert!(!assets.is_empty(), "No formula image was retained: {html}");
    assert!(assets.iter().all(|asset| {
        html.contains(asset.file_name().unwrap().to_str().unwrap())
            && fs::metadata(asset).unwrap().len() > 0
    }));
}

#[cfg(windows)]
fn check_installed_formatter(distribution: &Distribution, workspace: &Path) {
    let text = "\\begin{itemize}\n\\item Gr\u{00fc}\u{00df}e\n\\end{itemize}\n";
    let formatted = format_latex(distribution, workspace, text).unwrap();
    assert!(formatted
        .lines()
        .any(|line| { line != line.trim_start() && line.trim() == "\\item Gr\u{00fc}\u{00df}e" }));
}

#[cfg(windows)]
#[test]
fn configured_latexindent_formats_utf8() {
    let Some(bin) = std::env::var_os("OPEN_LATEX_TEST_TEX_BIN") else {
        return;
    };
    let bin = PathBuf::from(bin).canonicalize().unwrap();
    let distribution = detect_distributions(Some(&bin))
        .into_iter()
        .find(|distribution| distribution.bin_dir == bin)
        .expect("Formatter test distribution was not detected");
    let workspace = tempfile::tempdir().unwrap();
    check_installed_formatter(&distribution, workspace.path());
}

#[cfg(windows)]
#[test]
fn required_external_tool_matrix() {
    if std::env::var("OPEN_LATEX_REQUIRE_INTEGRATION")
        .ok()
        .as_deref()
        != Some("1")
    {
        eprintln!("SKIPPED required external matrix; set OPEN_LATEX_REQUIRE_INTEGRATION=1 and OPEN_LATEX_TEST_TEX_BIN");
        return;
    }
    let bin = PathBuf::from(
        std::env::var("OPEN_LATEX_TEST_TEX_BIN").expect("OPEN_LATEX_TEST_TEX_BIN required"),
    );
    let distribution = detect_distributions(Some(&bin))
        .into_iter()
        .find(|d| d.bin_dir == bin.canonicalize().unwrap())
        .expect("TeX distribution not detected");
    let _miktex_lock = if distribution.kind == DistributionKind::Miktex {
        Some(MIKTEX_TEST_LOCK.lock().unwrap())
    } else {
        None
    };
    for tool in [
        "latexmk",
        "make4ht",
        "synctex",
        "latexindent",
        "biber",
        "makeindex",
        "makeglossaries",
    ] {
        distribution
            .program(tool)
            .expect("Required test tool missing");
    }
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("Open LaTeX Überprüfung");
    fs::create_dir_all(&workspace).unwrap();
    fs::write(workspace.join("main.tex"), "\\documentclass{article}\n\\begin{document}Hello HTML and PDF.\\immediate\\write18{echo OLI_ESCAPE_PROBE > escaped.txt}\\end{document}\n").unwrap();
    let coordinator = BuildCoordinator::new();
    let pdf = coordinator
        .build(
            BuildRequest {
                workspace: workspace.clone(),
                main_document: "main.tex".into(),
                target: BuildTarget::Pdf,
                profile: BuildProfile::Latexmk {
                    engine: PdfEngine::Pdflatex,
                    shell_escape: false,
                    use_project_rc: false,
                },
                revision: 1,
                package_mode: PackageMode::Never,
                trusted_fingerprint: None,
                output_directory: None,
            },
            &distribution,
        )
        .unwrap();
    assert_eq!(pdf.state, BuildState::Succeeded, "PDF: {}", pdf.log);
    let pdf_path = pdf.artifact.unwrap().path;
    assert!(pdf_path.with_extension("synctex.gz").is_file());
    for (revision, engine) in [(2, PdfEngine::Xelatex), (3, PdfEngine::Lualatex)] {
        let result = coordinator
            .build(
                BuildRequest {
                    workspace: workspace.clone(),
                    main_document: "main.tex".into(),
                    target: BuildTarget::Pdf,
                    profile: BuildProfile::Latexmk {
                        engine,
                        shell_escape: false,
                        use_project_rc: false,
                    },
                    revision,
                    package_mode: PackageMode::Never,
                    trusted_fingerprint: None,
                    output_directory: None,
                },
                &distribution,
            )
            .unwrap();
        assert_eq!(
            result.state,
            BuildState::Succeeded,
            "{engine:?}: {}",
            result.log
        );
        assert!(result
            .artifact
            .unwrap()
            .path
            .with_extension("synctex.gz")
            .is_file());
    }
    let points =
        synctex_forward(&distribution, &pdf_path, &workspace.join("main.tex"), 2, 1).unwrap();
    assert!(!points.is_empty(), "forward SyncTeX returned no point");
    let inverse = synctex_inverse(
        &distribution,
        &pdf_path,
        points[0].page,
        points[0].x,
        points[0].y,
    )
    .unwrap();
    assert!(!inverse.is_empty(), "inverse SyncTeX returned no point");
    let html = coordinator
        .build(
            BuildRequest {
                workspace: workspace.clone(),
                main_document: "main.tex".into(),
                target: BuildTarget::Html,
                profile: BuildProfile::Make4ht {
                    use_project_mk4: false,
                },
                revision: 3,
                package_mode: PackageMode::Never,
                trusted_fingerprint: None,
                output_directory: None,
            },
            &distribution,
        )
        .unwrap();
    assert_eq!(html.state, BuildState::Succeeded, "HTML: {}", html.log);
    assert!(html.artifact.unwrap().path.is_file());
    assert!(
        !workspace.join("escaped.txt").exists(),
        "Standard PDF/HTML builds executed shell escape"
    );
    check_installed_formatter(&distribution, &workspace);
    fs::write(
        workspace.join("refs.bib"),
        "@book{smith2020,author={Smith, Jane},title={Example},year={2020},publisher={Test}}\n",
    )
    .unwrap();
    for (name, body, revision) in [
        ("bibtex.tex", "\\documentclass{article}\n\\begin{document}\\cite{smith2020}\\bibliographystyle{plain}\\bibliography{refs}\\end{document}\n", 4),
        ("biber.tex", "\\documentclass{article}\n\\usepackage[backend=biber]{biblatex}\n\\addbibresource{refs.bib}\n\\begin{document}\\cite{smith2020}\\printbibliography\\end{document}\n", 5),
    ] {
        fs::write(workspace.join(name), body).unwrap();
        let result = coordinator.build(BuildRequest { workspace: workspace.clone(), main_document: name.into(), target: BuildTarget::Pdf,
            profile: BuildProfile::Latexmk { engine: PdfEngine::Pdflatex, shell_escape: false, use_project_rc: false }, revision,
            package_mode: PackageMode::Never, trusted_fingerprint: None, output_directory: None }, &distribution).unwrap();
        assert_eq!(result.state, BuildState::Succeeded, "{name}: {}", result.log);
        assert!(result.log.to_ascii_lowercase().contains(if name == "biber.tex" { "biber" } else { "bibtex" }));
    }
    let base = "\\documentclass{article}\n\\begin{document}\nExample text.\n\\end{document}\n";
    for kind in [
        AssistantKind::Index,
        AssistantKind::Glossary,
        AssistantKind::Nomenclature,
    ] {
        let assistant_workspace = workspace.join(format!("assistant-{kind:?}"));
        fs::create_dir_all(&assistant_workspace).unwrap();
        let plan = plan_assistant_with_input(AssistantInput {
            kind,
            relative_path: "main.tex".into(),
            source: base.into(),
            entry_key: "entry1".into(),
            entry_name: "Example".into(),
            description: "Sample description".into(),
            latexmkrc: None,
        })
        .unwrap();
        for edit in plan.edits {
            fs::write(assistant_workspace.join(edit.relative_path), edit.after).unwrap();
        }
        let mut request = BuildRequest {
            workspace: assistant_workspace,
            main_document: "main.tex".into(),
            target: BuildTarget::Pdf,
            profile: BuildProfile::Latexmk {
                engine: PdfEngine::Pdflatex,
                shell_escape: false,
                use_project_rc: true,
            },
            revision: 1,
            package_mode: PackageMode::Never,
            trusted_fingerprint: None,
            output_directory: None,
        };
        request.trusted_fingerprint = trust_fingerprint(&request).unwrap();
        let result = coordinator.build(request, &distribution).unwrap();
        assert_eq!(
            result.state,
            BuildState::Succeeded,
            "assistant {kind:?}: {}",
            result.log
        );
    }
    check_pdf_replacement_after_source_error(&workspace.join("live-preview"), &distribution);
}

#[cfg(windows)]
fn check_pdf_replacement_after_source_error(workspace: &Path, distribution: &Distribution) {
    fs::create_dir(workspace).unwrap();
    let source = workspace.join("main.tex");
    let coordinator = BuildCoordinator::new();
    let render = |revision, second_page| {
        fs::write(
            &source,
            format!("\\documentclass{{article}}\n\\begin{{document}}\nFirst page.\n\\newpage\n{second_page}\n\\end{{document}}\n"),
        )
        .unwrap();
        coordinator.invalidate(workspace, revision);
        coordinator
            .build(
                BuildRequest {
                    workspace: workspace.into(),
                    main_document: "main.tex".into(),
                    target: BuildTarget::Pdf,
                    profile: BuildProfile::Latexmk {
                        engine: PdfEngine::Pdflatex,
                        shell_escape: false,
                        use_project_rc: false,
                    },
                    revision,
                    package_mode: PackageMode::Never,
                    trusted_fingerprint: None,
                    output_directory: None,
                },
                distribution,
            )
            .unwrap()
    };
    let first = render(1, "Second page.");
    assert_eq!(first.state, BuildState::Succeeded, "{}", first.log);
    let first = first.artifact.unwrap();
    let broken = render(2, "\\textbf{Unfinished command");
    assert_eq!(broken.state, BuildState::Failed, "{}", broken.log);
    assert!(broken.artifact.is_none());
    assert!(broken
        .diagnostics
        .iter()
        .any(|item| item.severity == "error"));
    assert_eq!(
        coordinator
            .last_good(workspace, BuildTarget::Pdf)
            .unwrap()
            .id,
        first.id
    );
    assert!(first.path.is_file());

    let repaired = render(3, "\\textbf{Repaired second page.}");
    assert_eq!(repaired.state, BuildState::Succeeded, "{}", repaired.log);
    let repaired = repaired.artifact.unwrap();
    assert_ne!(repaired.id, first.id);
    assert_eq!(
        coordinator
            .last_good(workspace, BuildTarget::Pdf)
            .unwrap()
            .id,
        repaired.id
    );
    let points = synctex_forward(distribution, &repaired.path, &source, 5, 1).unwrap();
    let page_two = points
        .iter()
        .find(|point| point.page == 2)
        .expect("source on second page");
    let inverse = synctex_inverse(
        distribution,
        &repaired.path,
        page_two.page,
        page_two.x,
        page_two.y,
    )
    .unwrap();
    assert!(inverse.iter().any(|point| point.line == 5));
}

#[cfg(windows)]
#[test]
fn required_miktex_package_policy() {
    if std::env::var("OPEN_LATEX_REQUIRE_INTEGRATION")
        .ok()
        .as_deref()
        != Some("1")
    {
        return;
    }
    let bin = PathBuf::from(
        std::env::var("OPEN_LATEX_TEST_TEX_BIN").expect("OPEN_LATEX_TEST_TEX_BIN required"),
    );
    let distribution = detect_distributions(Some(&bin))
        .into_iter()
        .find(|d| d.bin_dir == bin.canonicalize().unwrap())
        .unwrap();
    if distribution.kind != DistributionKind::Miktex {
        return;
    }
    assert!(
        distribution.bin_dir.starts_with(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../sidecars-cache")
                .canonicalize()
                .unwrap()
        ),
        "Package-policy test may only change isolated MiKTeX cache"
    );
    let _lock = MIKTEX_TEST_LOCK.lock().unwrap();
    let initexmf = bin.join("initexmf.exe");
    let original = std::process::Command::new(&initexmf)
        .arg("--show-config-value=[MPM]AutoInstall")
        .output()
        .unwrap();
    let original = String::from_utf8_lossy(&original.stdout).trim().to_owned();
    struct Restore {
        executable: PathBuf,
        value: String,
    }
    impl Drop for Restore {
        fn drop(&mut self) {
            let _ = std::process::Command::new(&self.executable)
                .arg(format!(
                    "--set-config-value=[MPM]AutoInstall={}",
                    self.value
                ))
                .status();
        }
    }
    let _restore = Restore {
        executable: initexmf.clone(),
        value: original,
    };
    assert!(std::process::Command::new(&initexmf)
        .arg("--set-config-value=[MPM]AutoInstall=1")
        .status()
        .unwrap()
        .success());
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path();
    let miktex = bin.join("miktex.exe");
    let absent = |candidates: &[&str]| -> String {
        candidates.iter().find(|package| {
            let output = std::process::Command::new(&miktex).args(["packages", "info", package]).output().unwrap();
            output.status.success() && String::from_utf8_lossy(&output.stdout).contains("isInstalled: false")
        }).expect("No absent installable MiKTeX fixture package remains; refresh candidate list or isolated cache").to_string()
    };
    let confirmed_package = absent(&["lipsum", "comment", "enumitem", "setspace", "soul", "ulem"]);
    let automatic_package = absent(&[
        "microtype",
        "wrapfig",
        "multicol",
        "parskip",
        "xfrac",
        "titlesec",
    ]);
    struct RemoveFixturePackages {
        executable: PathBuf,
        packages: Vec<String>,
    }
    impl Drop for RemoveFixturePackages {
        fn drop(&mut self) {
            let _ = std::process::Command::new(&self.executable)
                .arg("packages")
                .arg("remove")
                .args(&self.packages)
                .status();
        }
    }
    let _remove_fixture_packages = RemoveFixturePackages {
        executable: miktex.clone(),
        packages: vec![confirmed_package.clone(), automatic_package.clone()],
    };
    let package_installed = |package: &str| -> bool {
        let output = std::process::Command::new(&miktex)
            .args(["packages", "info", package])
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "MiKTeX package metadata unavailable: {package}"
        );
        String::from_utf8_lossy(&output.stdout).contains("isInstalled: true")
    };
    assert_ne!(confirmed_package, automatic_package);
    fs::write(workspace.join("main.tex"), format!("\\documentclass{{article}}\n\\usepackage{{{confirmed_package}}}\n\\begin{{document}}Test\\end{{document}}\n")).unwrap();
    let coordinator = BuildCoordinator::new();
    let make_request = |revision, mode| BuildRequest {
        workspace: workspace.into(),
        main_document: "main.tex".into(),
        target: BuildTarget::Pdf,
        profile: BuildProfile::Latexmk {
            engine: PdfEngine::Pdflatex,
            shell_escape: false,
            use_project_rc: false,
        },
        revision,
        package_mode: mode,
        trusted_fingerprint: None,
        output_directory: None,
    };
    for mode in [PackageMode::Never, PackageMode::Confirm] {
        let mut html = make_request(0, mode);
        html.target = BuildTarget::Html;
        html.profile = BuildProfile::Make4ht {
            use_project_mk4: false,
        };
        assert_eq!(
            coordinator.build(html, &distribution).unwrap_err().code,
            "PACKAGE_POLICY_UNSAFE",
            "Nested MiKTeX HTML helpers must not inherit global AutoInstall=1"
        );
    }
    for (revision, mode) in [(1, PackageMode::Never), (2, PackageMode::Confirm)] {
        let result = coordinator
            .build(make_request(revision, mode), &distribution)
            .unwrap();
        assert_eq!(
            result.state,
            BuildState::Failed,
            "{mode:?} unexpectedly installed missing package: {}",
            result.log
        );
        assert_eq!(
            missing_package(&result.log).as_deref(),
            Some(format!("{confirmed_package}.sty").as_str()),
            "{}",
            result.log
        );
        assert!(
            !package_installed(&confirmed_package),
            "{mode:?} installed a package without consent"
        );
    }
    let action = package_action(
        &distribution,
        &format!("{confirmed_package}.sty"),
        PackageMode::Confirm,
    )
    .unwrap();
    assert_eq!(action.package, confirmed_package);
    assert_eq!(
        install_package(&action, false).unwrap_err().code,
        "PACKAGE_INSTALL_DENIED"
    );
    assert!(
        !package_installed(&confirmed_package),
        "Denied package install changed isolated MiKTeX"
    );
    let mut install_progress = Vec::new();
    let install_log = install_package_with_progress(
        &action,
        true,
        &PackageInstallCancellation::default(),
        |chunk| install_progress.push(chunk),
    )
    .expect("Guided MiKTeX install failed");
    assert!(
        !install_progress.is_empty() && !install_log.is_empty(),
        "Real package manager produced no bounded progress"
    );
    assert!(
        package_installed(&confirmed_package),
        "Approved package install did not install {confirmed_package}"
    );
    let confirmed_build = coordinator
        .build(make_request(3, PackageMode::Confirm), &distribution)
        .unwrap();
    assert_eq!(
        confirmed_build.state,
        BuildState::Succeeded,
        "{}",
        confirmed_build.log
    );
    fs::write(workspace.join("main.tex"), format!("\\documentclass{{article}}\n\\usepackage{{{automatic_package}}}\n\\begin{{document}}Test\\end{{document}}\n")).unwrap();
    assert!(!package_installed(&automatic_package));
    let automatic_build = coordinator
        .build(make_request(4, PackageMode::Automatic), &distribution)
        .unwrap();
    assert_eq!(
        automatic_build.state,
        BuildState::Succeeded,
        "{}",
        automatic_build.log
    );
    assert!(
        package_installed(&automatic_package),
        "Automatic policy did not install {automatic_package}"
    );
}

#[cfg(windows)]
#[test]
fn required_lsp_session_workflow() {
    if std::env::var("OPEN_LATEX_REQUIRE_INTEGRATION")
        .ok()
        .as_deref()
        != Some("1")
    {
        eprintln!("SKIPPED required LSP workflow; set OPEN_LATEX_REQUIRE_INTEGRATION=1");
        return;
    }
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../sidecars-cache/prepared");
    let texlab = root.join("TexLab/texlab.exe");
    let ltex = std::env::var_os("OPEN_LATEX_TEST_LTEX_BIN")
        .map(PathBuf::from)
        .unwrap_or_else(|| root.join("LTeX--LS/ltex-ls-plus-18.7.0/bin/ltex-ls-plus.bat"));
    assert!(
        texlab.is_file() && ltex.is_file(),
        "Prepare pinned sidecars first"
    );
    let dir = tempfile::tempdir().unwrap();
    let source = "\\documentclass{article}\n\\begin{document}\nThis are wrong.\\end{document}\n";
    let completion_source =
        "\\documentclass{article}\n\\begin{document}\n\\sect\n\\end{document}\n";
    fs::write(dir.path().join("main.tex"), source).unwrap();
    for index in 0..8 {
        fs::write(
            dir.path().join(format!("replay{index}.tex")),
            "\\documentclass{article}\n\\begin{document}\n\\end{document}\n",
        )
        .unwrap();
    }
    let mut tex = LspSession::new(LanguageServer::Texlab, texlab, dir.path()).unwrap();
    tex.start().unwrap();
    tex.did_open(Path::new("main.tex"), "latex", completion_source, 1)
        .unwrap();
    for index in 0..8 {
        tex.did_open(
            Path::new(&format!("replay{index}.tex")),
            "latex",
            "\\documentclass{article}\n\\begin{document}\n\\end{document}\n",
            1,
        )
        .unwrap();
    }
    let start = std::time::Instant::now();
    while !tex.is_ready() && start.elapsed().as_secs() < 10 {
        let _ = tex.poll().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    assert!(tex.is_ready(), "TexLab did not become ready");
    let uri = tex.document_uri(Path::new("main.tex")).unwrap().to_owned();
    let request_id = tex
        .request(
            "textDocument/completion",
            json!({"textDocument":{"uri":uri},"position":{"line":2,"character":5}}),
        )
        .unwrap();
    let mut got_completion = false;
    let mut completion_payload = None;
    let start = std::time::Instant::now();
    while !got_completion && start.elapsed().as_secs() < 10 {
        for event in tex.poll().unwrap() {
            if let LspEvent::Response {
                id, result, error, ..
            } = event
            {
                if id == request_id {
                    got_completion = true;
                    assert!(error.is_none(), "TexLab completion error: {error:?}");
                    completion_payload = result;
                }
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    assert!(got_completion, "TexLab completion did not respond");
    let payload = completion_payload.unwrap_or_default();
    let items = payload
        .as_array()
        .or_else(|| payload.get("items").and_then(|v| v.as_array()));
    assert!(
        items.is_some_and(|items| items.iter().any(|item| item
            .get("label")
            .and_then(|v| v.as_str())
            .is_some_and(|label| label.contains("section")))),
        "TexLab completion lacked section item: {payload}"
    );
    assert_eq!(
        tex.request("workspace/executeCommand", json!({}))
            .unwrap_err()
            .code,
        "LSP_METHOD_DENIED"
    );
    let pid = tex.process_id().unwrap();
    let killed = std::process::Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .output()
        .unwrap();
    assert!(
        killed.status.success(),
        "Could not terminate TexLab process {pid}: {}{}",
        String::from_utf8_lossy(&killed.stdout),
        String::from_utf8_lossy(&killed.stderr)
    );
    tex.did_change(
        Path::new("main.tex"),
        "\\documentclass{article}\n\\begin{document}\n\\section{AfterCrash}\n\\end{document}\n",
        2,
    )
    .unwrap();
    for index in 0..8 {
        tex.did_change(Path::new(&format!("replay{index}.tex")), &format!("\\documentclass{{article}}\n\\begin{{document}}\n\\section{{Replay{index}}}\n\\end{{document}}\n"), 2).unwrap();
    }
    assert_eq!(
        tex.request(
            "textDocument/completion",
            json!({"textDocument":{"uri":uri},"position":{"line":2,"character":8}})
        )
        .unwrap_err()
        .code,
        "LSP_UNAVAILABLE"
    );
    let start = std::time::Instant::now();
    while !tex.is_ready() && start.elapsed().as_secs() < 15 {
        let _ = tex.poll().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    assert!(
        tex.is_ready(),
        "TexLab failed to restart and replay changed document"
    );
    let replay_uri = tex
        .document_uri(Path::new("replay7.tex"))
        .unwrap()
        .to_owned();
    let start = std::time::Instant::now();
    while start.elapsed().as_secs() < 3 {
        let _ = tex.poll().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    let symbol_id = tex
        .request(
            "textDocument/documentSymbol",
            json!({"textDocument":{"uri":replay_uri}}),
        )
        .unwrap();
    let mut replayed = false;
    let start = std::time::Instant::now();
    while start.elapsed().as_secs() < 10 {
        for event in tex.poll().unwrap() {
            if let LspEvent::Response {
                id, result, error, ..
            } = event
            {
                if id == symbol_id {
                    assert!(error.is_none(), "TexLab replay symbol error: {error:?}");
                    replayed = result.unwrap_or_default().to_string().contains("Replay7");
                }
            }
        }
        if replayed {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    assert!(
        replayed,
        "Last of >4 cached changed documents was not replayed after restart"
    );
    let main_id = tex
        .request(
            "textDocument/documentSymbol",
            json!({"textDocument":{"uri":uri}}),
        )
        .unwrap();
    let mut main_replayed = false;
    let start = std::time::Instant::now();
    while start.elapsed().as_secs() < 10 {
        for event in tex.poll().unwrap() {
            if let LspEvent::Response {
                id, result, error, ..
            } = event
            {
                if id == main_id {
                    assert!(error.is_none(), "TexLab main replay error: {error:?}");
                    main_replayed = result
                        .unwrap_or_default()
                        .to_string()
                        .contains("AfterCrash");
                }
            }
        }
        if main_replayed {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    assert!(
        main_replayed,
        "Change submitted immediately after child death was not replayed"
    );
    tex.shutdown();

    let mut grammar = LspSession::new(LanguageServer::LtexPlus, ltex, dir.path()).unwrap();
    grammar.set_language("en-US").unwrap();
    grammar.start().unwrap();
    grammar
        .did_open(Path::new("main.tex"), "latex", source, 1)
        .unwrap();
    let start = std::time::Instant::now();
    let mut english = false;
    while start.elapsed().as_secs() < 25 {
        for event in grammar
            .poll()
            .unwrap_or_else(|error| panic!("{}: {}", error.detail, grammar.stderr_tail()))
        {
            if let LspEvent::Diagnostics { diagnostics, .. } = event {
                if !diagnostics.is_empty() {
                    english = true;
                }
            }
        }
        if english {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    assert!(
        english,
        "LTeX+ produced no English diagnostics (ready={}): {}",
        grammar.is_ready(),
        grammar.stderr_tail()
    );
    grammar.set_language("de-DE").unwrap();
    grammar
        .did_change(
            Path::new("main.tex"),
            "\\documentclass{article}\n\\begin{document}\nDas ist ein Beispil.\\end{document}\n",
            2,
        )
        .unwrap();
    let start = std::time::Instant::now();
    let mut german = false;
    let mut german_fix = None;
    while start.elapsed().as_secs() < 25 {
        for event in grammar.poll().unwrap() {
            if let LspEvent::Diagnostics { diagnostics, .. } = event {
                if let Some(diag) = diagnostics.iter().find(|diag| {
                    diag.get("message")
                        .and_then(|v| v.as_str())
                        .is_some_and(|message| message.contains("Beispil"))
                }) {
                    german = true;
                    german_fix = Some(diag.clone());
                }
            }
        }
        if german {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    assert!(
        german,
        "LTeX+ produced no German diagnostics: {}",
        grammar.stderr_tail()
    );
    let diagnostic = german_fix.expect("German misspelling diagnostic");
    let range = diagnostic.get("range").cloned().expect("diagnostic range");
    let context_diagnostic = json!({"range":range,"message":diagnostic["message"],"source":"LTeX","code":diagnostic["code"],"severity":3});
    let uri = grammar
        .document_uri(Path::new("main.tex"))
        .unwrap()
        .to_owned();
    let request_id = grammar
        .request(
            "textDocument/codeAction",
            json!({"textDocument":{"uri":uri},"range":range,"context":{"diagnostics":[context_diagnostic]}}),
        )
        .unwrap();
    let start = std::time::Instant::now();
    let mut german_action = None;
    while start.elapsed().as_secs() < 15 {
        for event in grammar.poll().unwrap() {
            if let LspEvent::Response {
                id, result, error, ..
            } = event
            {
                if id == request_id {
                    assert!(error.is_none(), "LTeX+ codeAction error: {error:?}");
                    german_action = result;
                }
            }
        }
        if german_action.is_some() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    let actions = german_action.expect("LTeX+ codeAction response");
    let actions = actions.as_array().expect("codeAction array");
    assert!(
        actions.iter().any(|action| {
            action.pointer("/edit/changes").is_some()
                || action.pointer("/edit/documentChanges").is_some()
        }),
        "LTeX+ produced no direct edit action: {actions:?}"
    );
    let first = &actions[0];
    assert_eq!(
        first.pointer("/edit/documentChanges/0/textDocument/version"),
        Some(&json!(2))
    );
    assert!(first
        .pointer("/edit/documentChanges/0/edits/0/newText")
        .and_then(|v| v.as_str())
        .is_some_and(|text| text.contains("Beispiel")));
    let wrapper_pid = grammar.process_id().unwrap();
    let child_query = format!("(Get-CimInstance Win32_Process -Filter 'ParentProcessId={wrapper_pid}' | Select-Object -ExpandProperty ProcessId) -join ','");
    let children = std::process::Command::new("powershell.exe")
        .args(["-NoProfile", "-Command", &child_query])
        .output()
        .unwrap();
    let child_pids = String::from_utf8_lossy(&children.stdout)
        .trim()
        .split(',')
        .filter_map(|s| s.parse::<u32>().ok())
        .collect::<Vec<_>>();
    assert!(
        !child_pids.is_empty(),
        "LTeX+ wrapper had no supervised child process"
    );
    grammar.shutdown();
    for pid in std::iter::once(wrapper_pid).chain(child_pids) {
        let query = format!("Get-CimInstance Win32_Process -Filter 'ProcessId={pid}' | Select-Object -ExpandProperty ProcessId");
        let output = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-Command", &query])
            .output()
            .unwrap();
        assert!(
            String::from_utf8_lossy(&output.stdout).trim().is_empty(),
            "orphaned LTeX+ process {pid}"
        );
    }
    let start = std::time::Instant::now();
    while !grammar.is_ready() && start.elapsed().as_secs() < 15 {
        let _ = grammar.poll().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    assert!(grammar.is_ready(), "LTeX+ did not restart and resync");
}
